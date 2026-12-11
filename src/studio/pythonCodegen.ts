import type { BuiltinMountSpec, DriverSpec, RigMount, RigSpec, Vec3 } from '../spec/types';
import type { CatalogEntry } from './catalog';

const ZERO_EPS = 1e-6;
const RPY_EPS = 1e-4;
const OPTICAL_ANGLE_EPS_DEG = 1e-3;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_IMPORT_SYMBOL_RE = /\bimport\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/;
const ENUM_DRIVER_BACKENDS = new Set(['real', 'mujoco']);

export interface GenerateRigPythonOptions {
  catalog?: readonly Pick<
    CatalogEntry,
    | 'id'
    | 'python_attr'
    | 'urdf'
    | 'urdf_source'
    | 'python_preset'
    | 'python_import'
    | 'default_name'
    | 'accepts_name'
    | 'builtin_mounts'
  >[];
}

interface ResolvedPresetMeta {
  presetRef: string;
  pythonImport: string | null;
  defaultName: string | null;
  acceptsName: boolean;
  builtinMounts: readonly BuiltinMountSpec[];
}

function resolvePresetDeclarativeMeta(
  spec: RigSpec,
  baseRef: string,
  catalogId: string | undefined,
  options?: GenerateRigPythonOptions,
): ResolvedPresetMeta {
  const specPresetRef = spec.python_preset?.trim() || baseRef.trim();
  const matchedEntry = options?.catalog?.find(
    (entry) =>
      (entry.python_preset && entry.python_preset.trim() === specPresetRef) ||
      (catalogId && entry.id === catalogId),
  );
  const presetRef =
    spec.python_preset?.trim() || matchedEntry?.python_preset?.trim() || baseRef.trim();
  const pythonImport = spec.python_import?.trim() || matchedEntry?.python_import?.trim() || null;
  const defaultName = spec.default_name?.trim() || matchedEntry?.default_name?.trim() || null;
  const acceptsName =
    spec.accepts_name !== undefined
      ? spec.accepts_name
      : matchedEntry?.accepts_name !== undefined
        ? matchedEntry.accepts_name
        : false;
  const builtinMounts =
    spec.builtin_mounts && spec.builtin_mounts.length > 0
      ? spec.builtin_mounts
      : (matchedEntry?.builtin_mounts ?? []);
  return {
    presetRef,
    pythonImport,
    defaultName,
    acceptsName,
    builtinMounts,
  };
}

function isPathKey(key: string | undefined): boolean {
  if (!key) return false;
  return key === 'path' || key.endsWith('_path');
}

function isUri(val: string): boolean {
  return URI_SCHEME_RE.test(val);
}

function vec3ApproxEqual(a: Readonly<Vec3>, b: Readonly<Vec3>, eps: number): boolean {
  return (
    Math.abs(a[0] - b[0]) <= eps &&
    Math.abs(a[1] - b[1]) <= eps &&
    Math.abs(a[2] - b[2]) <= eps
  );
}

function shallowEqualRecords(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  const recA = a ?? {};
  const recB = b ?? {};
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
    if (JSON.stringify(recA[k]) !== JSON.stringify(recB[k])) return false;
  }
  return true;
}

function matchesBuiltinMount(mount: RigMount, builtin: BuiltinMountSpec): boolean {
  if (mount.name !== builtin.name || mount.parent !== builtin.parent) {
    return false;
  }
  if (!vec3ApproxEqual(mount.xyz, builtin.xyz, ZERO_EPS)) {
    return false;
  }
  if (!vec3ApproxEqual(mount.rpy_deg, builtin.rpy_deg, RPY_EPS)) {
    return false;
  }
  const child = mount.rig;
  if (child.name !== builtin.child_name) {
    return false;
  }
  if (builtin.child_ref) {
    if (child.base.kind !== 'preset') {
      return false;
    }
    const childRef = child.python_preset?.trim() || child.base.ref.trim();
    if (childRef !== builtin.child_ref) {
      return false;
    }
  }
  if (child.base.kind === 'preset' && !shallowEqualRecords(child.base.kwargs, builtin.child_kwargs)) {
    return false;
  }
  if (child.frames.length > 0 || child.mounts.length > 0 || child.bounds != null) {
    return false;
  }
  return true;
}

function cleanFloat(v: number): number {
  const rounded = Math.round(v * 1e6) / 1e6;
  return Math.abs(rounded) <= ZERO_EPS ? 0 : rounded;
}

function fmtNum(v: number): string {
  const c = cleanFloat(v);
  if (c === 0) return '0.0';
  const s = String(c);
  return s.includes('.') || s.includes('e') ? s : `${s}.0`;
}

function pyStr(s: string): string {
  return JSON.stringify(s);
}

function pyLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'None';
  if (typeof val === 'boolean') return val ? 'True' : 'False';
  if (typeof val === 'number') return fmtNum(val);
  if (typeof val === 'string') return pyStr(val);
  if (Array.isArray(val)) {
    return `[${val.map((x) => pyLiteral(x)).join(', ')}]`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => `${pyStr(k)}: ${pyLiteral(v)}`)
      .join(', ');
    return `{${entries}}`;
  }
  return pyStr(String(val));
}

function pyTupleNums(nums: readonly number[]): string {
  const parts = nums.map((n) => fmtNum(n));
  return parts.length === 1 ? `(${parts[0]},)` : `(${parts.join(', ')})`;
}

function pyTupleStrings(items: readonly string[]): string {
  const parts = items.map((s) => pyStr(s));
  return parts.length === 1 ? `(${parts[0]},)` : `(${parts.join(', ')})`;
}

function angularDiffDeg(a: number, b: number): number {
  const diff = ((((a - b) % 360) + 540) % 360) - 180;
  return Math.abs(diff);
}

function isZeroTranslation(xyz: Readonly<Vec3>): boolean {
  return (
    Math.abs(xyz[0] ?? 0) <= ZERO_EPS &&
    Math.abs(xyz[1] ?? 0) <= ZERO_EPS &&
    Math.abs(xyz[2] ?? 0) <= ZERO_EPS
  );
}

/**
 * Checks whether an extrinsic XYZ (intrinsic ZYX) RPY rotation in degrees matches
 * REP-103 `Transform.optical()` (`rpy_deg = [-90, 0, -90]`) within `1e-3` deg,
 * accounting for 360° angle wrapping and Euler-angle duals (e.g. `[90, 180, 90]`).
 */
export function isOpticalRotationDeg(rpyDeg: Readonly<Vec3>): boolean {
  const roll = rpyDeg[0] ?? 0;
  const pitch = rpyDeg[1] ?? 0;
  const yaw = rpyDeg[2] ?? 0;
  if (
    angularDiffDeg(roll, -90) <= OPTICAL_ANGLE_EPS_DEG &&
    angularDiffDeg(pitch, 0) <= OPTICAL_ANGLE_EPS_DEG &&
    angularDiffDeg(yaw, -90) <= OPTICAL_ANGLE_EPS_DEG
  ) {
    return true;
  }

  const halfRad = Math.PI / 360;
  const cr = Math.cos(roll * halfRad);
  const sr = Math.sin(roll * halfRad);
  const cp = Math.cos(pitch * halfRad);
  const sp = Math.sin(pitch * halfRad);
  const cy = Math.cos(yaw * halfRad);
  const sy = Math.sin(yaw * halfRad);

  const qx = sr * cp * cy - cr * sp * sy;
  const qy = cr * sp * cy + sr * cp * sy;
  const qz = cr * cp * sy - sr * sp * cy;
  const qw = cr * cp * cy + sr * sp * sy;

  // Unit quaternion for Transform.optical(): Rz(-90°) * Rx(-90°) -> (-0.5, 0.5, -0.5, 0.5)
  const dot = -0.5 * qx + 0.5 * qy - 0.5 * qz + 0.5 * qw;
  const sign = dot < 0 ? -1 : 1;
  const ox = -0.5 * sign;
  const oy = 0.5 * sign;
  const oz = -0.5 * sign;
  const ow = 0.5 * sign;

  const diffNorm = Math.hypot(qx - ox, qy - oy, qz - oz, qw - ow);
  const sumNorm = Math.hypot(qx + ox, qy + oy, qz + oz, qw + ow);
  const angleDeg = 4 * Math.atan2(diffNorm, sumNorm) * (180 / Math.PI);
  return angleDeg <= OPTICAL_ANGLE_EPS_DEG;
}

export function formatPythonTransformExpr(
  xyz: Readonly<Vec3>,
  rpyDeg: Readonly<Vec3>,
): string | null {
  const xyzAxes = ['x', 'y', 'z'] as const;
  const xyzParts: string[] = [];
  for (let i = 0; i < 3; i++) {
    const val = xyz[i] ?? 0;
    if (Math.abs(val) > ZERO_EPS) {
      xyzParts.push(`${xyzAxes[i]}=${fmtNum(val)}`);
    }
  }

  const exprs: string[] = [];
  if (xyzParts.length > 0) {
    exprs.push(`Transform.from_xyz(${xyzParts.join(', ')})`);
  }

  if (isOpticalRotationDeg(rpyDeg)) {
    exprs.push('Transform.optical()');
  } else {
    const rpyAxes = ['roll', 'pitch', 'yaw'] as const;
    const rpyParts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const val = rpyDeg[i] ?? 0;
      if (Math.abs(val) > ZERO_EPS) {
        rpyParts.push(`${rpyAxes[i]}=${fmtNum(val)}`);
      }
    }
    if (rpyParts.length > 0) {
      exprs.push(`Transform.from_rpy(${rpyParts.join(', ')}, degrees=True)`);
    }
  }

  if (exprs.length === 0) return null;
  return exprs.join(' * ');
}

function sanitizeIdent(raw: string): string {
  let ident = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (!ident || /^\d/.test(ident)) {
    ident = `m_${ident}`;
  }
  return ident;
}

function formatKwargExpr(val: unknown, imports: Set<string>, key?: string): string {
  if (typeof val === 'string' && isPathKey(key) && val.length > 0 && !isUri(val)) {
    imports.add('from pathlib import Path');
    return `Path(${pyStr(val)})`;
  }
  if (Array.isArray(val)) {
    return `[${val.map((v) => formatKwargExpr(v, imports, key)).join(', ')}]`;
  }
  if (val !== null && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => `${pyStr(k)}: ${formatKwargExpr(v, imports, k)}`)
      .join(', ');
    return `{${entries}}`;
  }
  return pyLiteral(val);
}

function formatDriverArg(driver: DriverSpec, imports: Set<string>): string {
  if (typeof driver === 'string') {
    return pyStr(driver);
  }
  imports.add('import ribcage as rc');
  const parts: string[] = [pyStr(driver.target)];
  for (const [k, v] of Object.entries(driver.kwargs ?? {})) {
    parts.push(`${k}=${formatKwargExpr(v, imports, k)}`);
  }
  return `rc.DriverSpec(${parts.join(', ')})`;
}

function normalizeCatalogUrdfRef(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const bakedMatch = parsed.pathname.match(/\/catalog\/(urdf\/[^/?#]+)$/i);
      if (bakedMatch) return bakedMatch[1]!.toLowerCase();
      return trimmed;
    } catch {
      return trimmed;
    }
  }
  const stripped = trimmed
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/^catalog\//i, '');
  return stripped.toLowerCase();
}

function resolveCatalogPythonAttr(
  spec: RigSpec,
  options?: GenerateRigPythonOptions,
): string | null {
  if (spec.base.kind === 'catalog') {
    const robot = spec.base.robot.trim();
    return PY_IDENT_RE.test(robot) ? robot : null;
  }
  if (spec.base.kind === 'urdf') {
    const fromSpec = spec.python_attr?.trim();
    if (fromSpec && PY_IDENT_RE.test(fromSpec)) {
      return fromSpec;
    }
    const specUrdfSource = spec.urdf_source ?? spec.assets?.urdf_source;
    const rawCandidates = [
      spec.base.path,
      ...(spec.assets?.urdf ? [spec.assets.urdf] : []),
      ...(specUrdfSource?.urdf_url ? [specUrdfSource.urdf_url] : []),
    ];
    const urdfCandidates = new Set<string>(rawCandidates);
    const normalizedCandidates = new Set<string>(
      rawCandidates.map(normalizeCatalogUrdfRef).filter((v) => v.length > 0),
    );
    if (options?.catalog) {
      for (const entry of options.catalog) {
        const attr = entry.python_attr?.trim();
        if (!attr || !PY_IDENT_RE.test(attr)) continue;
        if (
          (entry.urdf &&
            (urdfCandidates.has(entry.urdf) ||
              normalizedCandidates.has(normalizeCatalogUrdfRef(entry.urdf)))) ||
          (entry.urdf_source?.urdf_url &&
            (urdfCandidates.has(entry.urdf_source.urdf_url) ||
              normalizedCandidates.has(normalizeCatalogUrdfRef(entry.urdf_source.urdf_url))))
        ) {
          return attr;
        }
        if (
          specUrdfSource &&
          entry.urdf_source &&
          specUrdfSource.repo &&
          specUrdfSource.urdf_path &&
          specUrdfSource.repo === entry.urdf_source.repo &&
          specUrdfSource.urdf_path === entry.urdf_source.urdf_path
        ) {
          return attr;
        }
      }
    }
  }
  return null;
}

function emitRigCode(
  spec: RigSpec,
  varName: string,
  imports: Set<string>,
  lines: string[],
  counter: { value: number },
  options?: GenerateRigPythonOptions,
): void {
  const base = spec.base;
  const rigName = spec.name;
  let isPreset = false;
  const builtinMountMap = new Map<string, BuiltinMountSpec>();
  const catalogPythonAttr = resolveCatalogPythonAttr(spec, options);

  if (base.kind === 'preset') {
    isPreset = true;
    const presetMeta = resolvePresetDeclarativeMeta(spec, base.ref, base.catalog_id, options);
    const ref = presetMeta.presetRef;
    const colonIdx = ref.indexOf(':');
    let clsOrFnName: string | null = null;
    let importLine: string | null = null;

    if (colonIdx > 0) {
      const modPath = ref.slice(0, colonIdx);
      clsOrFnName = ref.slice(colonIdx + 1);
      importLine = presetMeta.pythonImport ?? `from ${modPath} import ${clsOrFnName}`;
    } else if (presetMeta.pythonImport) {
      const symMatch = presetMeta.pythonImport.match(PY_IMPORT_SYMBOL_RE);
      if (symMatch?.[1]) {
        clsOrFnName = symMatch[1];
        importLine = presetMeta.pythonImport;
      }
    }

    if (clsOrFnName && importLine) {
      imports.add(importLine);

      const callArgs: string[] = [];
      if (presetMeta.acceptsName && presetMeta.defaultName !== rigName) {
        callArgs.push(`name=${pyStr(rigName)}`);
      }
      for (const bm of presetMeta.builtinMounts) {
        builtinMountMap.set(bm.name, bm);
      }
      for (const [k, v] of Object.entries(base.kwargs ?? {})) {
        callArgs.push(`${k}=${formatKwargExpr(v, imports, k)}`);
      }
      lines.push(`${varName} = ${clsOrFnName}(${callArgs.join(', ')})`);
    } else {
      imports.add('import ribcage as rc');
      lines.push(`${varName} = rc.Rig(${pyStr(rigName)}, root_link=${pyStr(spec.root_link)})`);
    }
  } else if (catalogPythonAttr) {
    imports.add('import ribcage as rc');
    imports.add('from ribcage import robots');
    const defaultRobotName = spec.default_name?.trim();
    if (
      rigName === catalogPythonAttr ||
      rigName === `robot_${catalogPythonAttr}` ||
      (defaultRobotName && rigName === defaultRobotName)
    ) {
      lines.push(`${varName} = rc.Rig.from_urdf(robots.${catalogPythonAttr})`);
    } else {
      lines.push(
        `${varName} = rc.Rig.from_urdf(robots.${catalogPythonAttr}, name=${pyStr(rigName)})`,
      );
    }
  } else if (base.kind === 'catalog') {
    const robotId = base.robot;
    imports.add('import ribcage as rc');
    imports.add('from ribcage import robots');
    if (rigName === robotId || rigName === `robot_${robotId}`) {
      lines.push(`${varName} = rc.Rig.from_urdf(robots.${robotId})`);
    } else {
      lines.push(`${varName} = rc.Rig.from_urdf(robots.${robotId}, name=${pyStr(rigName)})`);
    }
  } else if (base.kind === 'urdf') {
    imports.add('import ribcage as rc');
    const args: string[] = [pyStr(base.path), `name=${pyStr(rigName)}`];
    if (base.package_dirs && Object.keys(base.package_dirs).length > 0) {
      args.push(`package_dirs=${pyLiteral(base.package_dirs)}`);
    }
    if (base.mjcf_path) {
      args.push(`mjcf_path=${pyStr(base.mjcf_path)}`);
    }
    lines.push(`${varName} = rc.Rig.from_urdf(${args.join(', ')})`);
  } else if (base.kind === 'mjcf') {
    imports.add('import ribcage as rc');
    const args: string[] = [pyStr(base.path), `name=${pyStr(rigName)}`];
    lines.push(`${varName} = rc.Rig.from_mjcf(${args.join(', ')})`);
  } else if (base.kind === 'primitives') {
    imports.add('import ribcage as rc');
    const bodyExprs: string[] = [];
    if (base.bodies.length > 0) {
      imports.add('from ribcage.rig import RigBody');
    }
    for (const b of base.bodies) {
      const shp = b.shape;
      const sArgs: string[] = [];
      let sCls = 'rc.Box';
      if (shp.kind === 'box') {
        sCls = 'rc.Box';
        sArgs.push(`size=${pyTupleNums(shp.size)}`);
      } else if (shp.kind === 'cylinder' || shp.kind === 'capsule') {
        sCls = 'rc.Cylinder';
        sArgs.push(`radius=${fmtNum(shp.radius)}`);
        sArgs.push(`height=${fmtNum(shp.height)}`);
      } else {
        sCls = 'rc.Sphere';
        sArgs.push(`radius=${fmtNum(shp.radius)}`);
      }
      const sTf = formatPythonTransformExpr(shp.xyz ?? [0, 0, 0], shp.rpy_deg ?? [0, 0, 0]);
      if (sTf) {
        imports.add('from ribcage.msgs import Transform');
        sArgs.push(`pose=${sTf}`);
      }
      if (shp.rgba) sArgs.push(`rgba=${pyTupleNums(shp.rgba)}`);
      if (shp.name) sArgs.push(`name=${pyStr(shp.name)}`);
      if (shp.shape_kind) sArgs.push(`kind=${pyStr(shp.shape_kind)}`);
      if (shp.kind === 'box' && shp.architectural) sArgs.push('architectural=True');

      const rbArgs: string[] = [`shape=${sCls}(${sArgs.join(', ')})`, `link=${pyStr(b.link)}`];
      const bTf = formatPythonTransformExpr(b.xyz ?? [0, 0, 0], b.rpy_deg ?? [0, 0, 0]);
      if (bTf) {
        imports.add('from ribcage.msgs import Transform');
        rbArgs.push(`pose=${bTf}`);
      }
      if (b.name) rbArgs.push(`name=${pyStr(b.name)}`);
      if (b.rgba) rbArgs.push(`rgba=${pyTupleNums(b.rgba)}`);
      if (b.collision === false) rbArgs.push('collision=False');
      if (b.visual === false) rbArgs.push('visual=False');
      if (b.mass !== undefined && b.mass !== null) rbArgs.push(`mass=${fmtNum(b.mass)}`);
      if (b.friction) rbArgs.push(`friction=${pyTupleNums(b.friction)}`);
      bodyExprs.push(`RigBody(${rbArgs.join(', ')})`);
    }

    const jointExprs: string[] = [];
    if (base.joints && base.joints.length > 0) {
      imports.add('from ribcage.rig import RigJoint');
      for (const j of base.joints) {
        const jArgs: string[] = [
          `name=${pyStr(j.name)}`,
          `joint_type=${pyStr(j.joint_type)}`,
          `parent=${pyStr(j.parent)}`,
          `child=${pyStr(j.child)}`,
        ];
        const jTf = formatPythonTransformExpr(j.xyz, j.rpy_deg);
        if (jTf) {
          imports.add('from ribcage.msgs import Transform');
          jArgs.push(`origin=${jTf}`);
        }
        if (j.axis) {
          imports.add('from ribcage.msgs import Vec3');
          jArgs.push(
            `axis=Vec3(${fmtNum(j.axis[0])}, ${fmtNum(j.axis[1])}, ${fmtNum(j.axis[2])})`,
          );
        }
        for (const lim of ['lower', 'upper', 'effort', 'velocity'] as const) {
          const v = j[lim];
          if (v !== undefined && v !== null) {
            jArgs.push(`${lim}=${fmtNum(v)}`);
          }
        }
        jointExprs.push(`RigJoint(${jArgs.join(', ')})`);
      }
    }

    const rigArgs: string[] = [pyStr(rigName)];
    const baseLinks = base.links && base.links.length > 0 ? base.links : [spec.root_link];
    rigArgs.push(`links=${pyTupleStrings(baseLinks)}`);
    rigArgs.push(`root_link=${pyStr(spec.root_link)}`);
    if (jointExprs.length > 0) {
      rigArgs.push(`joints=(${jointExprs.join(', ')},)`);
    }
    if (bodyExprs.length > 0) {
      rigArgs.push(`bodies=(${bodyExprs.join(', ')},)`);
    }
    if (base.mjcf_path) {
      rigArgs.push(`mjcf_path=${pyStr(base.mjcf_path)}`);
    }
    lines.push(`${varName} = rc.Rig(${rigArgs.join(', ')})`);
  }

  // Emit explicit contract & drivers for non-preset rigs (presets already bind their own defaults)
  if (!isPreset) {
    if (spec.contract?.ref) {
      const colonIdx = spec.contract.ref.indexOf(':');
      if (colonIdx > 0) {
        const cmod = spec.contract.ref.slice(0, colonIdx);
        const cname = spec.contract.ref.slice(colonIdx + 1);
        imports.add(`from ${cmod} import ${cname}`);
        lines.push(`${varName}.contract = ${cname}`);
      }
    }

    const driverEntries = Object.entries(spec.drivers ?? {});
    if (driverEntries.length > 0) {
      const enumDrivers: string[] = [];
      const extraDriverLines: string[] = [];
      for (const [worldKey, driverVal] of driverEntries) {
        if (ENUM_DRIVER_BACKENDS.has(worldKey)) {
          enumDrivers.push(`${worldKey}=${formatDriverArg(driverVal, imports)}`);
        } else {
          imports.add('import ribcage as rc');
          const extraExpr =
            typeof driverVal === 'string'
              ? `rc.DriverSpec(${pyStr(driverVal)})`
              : formatDriverArg(driverVal, imports);
          extraDriverLines.push(`${varName}._spec_extra_drivers[${pyStr(worldKey)}] = ${extraExpr}`);
        }
      }
      if (enumDrivers.length > 0) {
        lines.push(`${varName}.set_drivers(${enumDrivers.join(', ')})`);
      }
      lines.push(...extraDriverLines);
    }
  }

  // Emit custom TF frames
  for (const frame of spec.frames) {
    if (isZeroTranslation(frame.xyz) && isOpticalRotationDeg(frame.rpy_deg)) {
      const opticalPrefix = `${frame.parent}.`;
      if (frame.name === `${opticalPrefix}optical`) {
        lines.push(`${varName}.frame(${pyStr(frame.parent)}).add_optical_frame()`);
        continue;
      }
      if (frame.name.startsWith(opticalPrefix)) {
        const suffix = frame.name.slice(opticalPrefix.length);
        if (suffix.length > 0 && !suffix.includes('.')) {
          lines.push(
            `${varName}.frame(${pyStr(frame.parent)}).add_optical_frame(name=${pyStr(suffix)})`,
          );
          continue;
        }
      }
    }

    const tfExpr = formatPythonTransformExpr(frame.xyz, frame.rpy_deg);
    const fArgs = [pyStr(frame.name), `parent=${pyStr(frame.parent)}`];
    if (tfExpr) {
      imports.add('from ribcage.msgs import Transform');
      fArgs.push(`transform=${tfExpr}`);
    }
    lines.push(`${varName}.add_frame(${fArgs.join(', ')})`);
  }

  // Emit detaches for any built-in preset mounts that were explicitly removed
  if (builtinMountMap.size > 0) {
    const presentMountNames = new Set(spec.mounts.map((m) => m.name));
    for (const builtinName of builtinMountMap.keys()) {
      if (!presentMountNames.has(builtinName)) {
        lines.push(`${varName}.detach(${pyStr(builtinName)})`);
      }
    }
  }

  // Emit child mounts recursively (skipping unmodified built-in preset mounts)
  for (const mount of spec.mounts) {
    const builtin = builtinMountMap.get(mount.name);
    if (builtin) {
      if (matchesBuiltinMount(mount, builtin)) {
        continue;
      }
      lines.push(`${varName}.detach(${pyStr(mount.name)})`);
    }

    counter.value += 1;
    const childVar = `${sanitizeIdent(mount.name)}_${counter.value}`;
    emitRigCode(mount.rig, childVar, imports, lines, counter, options);
    const mArgs = [childVar, `parent=${pyStr(mount.parent)}`, `name=${pyStr(mount.name)}`];
    const tfExpr = formatPythonTransformExpr(mount.xyz, mount.rpy_deg);
    if (tfExpr) {
      imports.add('from ribcage.msgs import Transform');
      mArgs.push(`transform=${tfExpr}`);
    }
    lines.push(`${varName}.attach(${mArgs.join(', ')})`);
  }

  // Emit explicit RigBounds override if present
  if (spec.bounds) {
    imports.add('from ribcage.rig import RigBounds');
    const bArgs = [
      `length=${fmtNum(spec.bounds.length)}`,
      `width=${fmtNum(spec.bounds.width)}`,
      `height=${fmtNum(spec.bounds.height)}`,
    ];
    const bTf = formatPythonTransformExpr(spec.bounds.xyz, spec.bounds.rpy_deg);
    if (bTf) {
      imports.add('from ribcage.msgs import Transform');
      bArgs.push(`origin=${bTf}`);
    }
    lines.push(`${varName}.bounds = RigBounds(${bArgs.join(', ')})`);
  }
}

/**
 * Generates clean, deterministic, idiomatic `ribcage` Python code reconstructing a `RigSpec`,
 * mirroring `ribcage`'s `Rig.to_python_code()`.
 */
export function generateRigPythonCode(
  spec: RigSpec,
  varName = 'rig',
  options?: GenerateRigPythonOptions,
): string {
  const imports = new Set<string>();
  const bodyLines: string[] = [];
  emitRigCode(spec, varName, imports, bodyLines, { value: 0 }, options);

  const allImports = Array.from(imports);
  const stdImports = allImports.filter((imp) => imp.startsWith('from pathlib')).sort();
  const rcImports = allImports
    .filter((imp) => imp.startsWith('import ribcage') || imp.startsWith('from ribcage'))
    .sort();
  const domainImports = allImports
    .filter((imp) => !stdImports.includes(imp) && !rcImports.includes(imp))
    .sort();

  const sections: string[] = [];
  for (const grp of [stdImports, rcImports, domainImports]) {
    if (grp.length > 0) sections.push(grp.join('\n'));
  }
  const header = sections.join('\n\n');
  const body = bodyLines.join('\n');
  return header ? `${header}\n\n${body}\n` : `${body}\n`;
}
