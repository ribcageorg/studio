import type { BuiltinMountSpec, DriverSpec, RigMount, RigSpec, Vec3 } from '../spec/types';
import type { CatalogEntry } from './catalog';
import { matchFiducialFacing, TAG36H11_FAMILY } from './fiducials';

const ZERO_EPS = 1e-6;
const RPY_EPS = 1e-4;
const OPTICAL_ANGLE_EPS_DEG = 1e-3;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_IMPORT_SYMBOL_RE = /\bimport\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/;
const ENUM_DRIVER_BACKENDS = new Set(['real', 'mujoco']);
const PY_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);
const FALLBACK_TO_CUSTOM_CATEGORIES = new Set(['sensor', 'primitive', 'primitives', 'other']);

export type PythonCodegenMode = 'class' | 'script';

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
  mode?: PythonCodegenMode;
  className?: string;
  category?: string;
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

/**
 * Formats a fiducial mount transform as `rc.Fiducial.facing(...)` when the orientation
 * matches a cardinal robot side (with optional in-plane `roll_deg`), or falls back to
 * `rc.msgs.Transform.from_xyz(...) * rc.msgs.Transform.from_rpy(..., degrees=True)`.
 * Mirrors `ribcage.v1.rig_spec._format_fiducial_transform_expr`.
 */
export function formatFiducialTransformExpr(
  xyz: Readonly<Vec3>,
  rpyDeg: Readonly<Vec3>,
  imports: Set<string>,
): string | null {
  const x = cleanFloat(xyz[0] ?? 0);
  const y = cleanFloat(xyz[1] ?? 0);
  const z = cleanFloat(xyz[2] ?? 0);
  const r = Math.abs(Math.round((rpyDeg[0] ?? 0) * 1e4) / 1e4) <= RPY_EPS ? 0 : Math.round((rpyDeg[0] ?? 0) * 1e4) / 1e4;
  const p = Math.abs(Math.round((rpyDeg[1] ?? 0) * 1e4) / 1e4) <= RPY_EPS ? 0 : Math.round((rpyDeg[1] ?? 0) * 1e4) / 1e4;
  const yw = Math.abs(Math.round((rpyDeg[2] ?? 0) * 1e4) / 1e4) <= RPY_EPS ? 0 : Math.round((rpyDeg[2] ?? 0) * 1e4) / 1e4;

  const matched = matchFiducialFacing([r, p, yw]);
  if (matched !== null) {
    imports.add('import ribcage as rc');
    const args: string[] = [pyStr(matched.side)];
    if (x !== 0) args.push(`x=${fmtNum(x)}`);
    if (y !== 0) args.push(`y=${fmtNum(y)}`);
    if (z !== 0) args.push(`z=${fmtNum(z)}`);
    if (matched.rollDeg !== 0) args.push(`roll_deg=${fmtNum(matched.rollDeg)}`);
    return `rc.Fiducial.facing(${args.join(', ')})`;
  }

  const parts: string[] = [];
  if (x !== 0 || y !== 0 || z !== 0) {
    const xyzArgs: string[] = [];
    if (x !== 0) xyzArgs.push(`x=${fmtNum(x)}`);
    if (y !== 0) xyzArgs.push(`y=${fmtNum(y)}`);
    if (z !== 0) xyzArgs.push(`z=${fmtNum(z)}`);
    parts.push(`rc.msgs.Transform.from_xyz(${xyzArgs.join(', ')})`);
  }
  if (r !== 0 || p !== 0 || yw !== 0) {
    const rpyArgs: string[] = [];
    if (r !== 0) rpyArgs.push(`roll=${fmtNum(r)}`);
    if (p !== 0) rpyArgs.push(`pitch=${fmtNum(p)}`);
    if (yw !== 0) rpyArgs.push(`yaw=${fmtNum(yw)}`);
    rpyArgs.push('degrees=True');
    parts.push(`rc.msgs.Transform.from_rpy(${rpyArgs.join(', ')})`);
  }
  if (parts.length === 0) return null;
  imports.add('import ribcage as rc');
  return parts.join(' * ');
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

type CompiledBaseInfo =
  | {
      kind: 'preset';
      className: string;
      importLine: string;
      defaultName: string | null;
      acceptsName: boolean;
      kwargsArgs: string[];
    }
  | {
      kind: 'catalog';
      attr: string;
      isDefaultName: boolean;
    }
  | {
      kind: 'urdf';
      path: string;
      packageDirs?: Record<string, string>;
      mjcfPath?: string;
    }
  | {
      kind: 'mjcf';
      path: string;
    }
  | {
      kind: 'fiducial';
      family: string;
      tagId: number;
      sizeM: number;
      thicknessM?: number;
      quietZoneCells?: number;
      defaultName: string;
      parentClass: 'rc.AprilTag' | 'rc.Fiducial';
      initArgs: string[];
    }
  | {
      kind: 'primitives';
      rigKwargs: string[];
    }
  | {
      kind: 'fallback';
      rigKwargs: string[];
    };

interface FiducialParamSpec {
  mountName: string;
  paramName: string;
  family: string;
  tagId: number;
  sizeM: number;
  thicknessM?: number;
  quietZoneCells?: number;
  defaultExpr: string;
}

interface CompiledMount {
  mount: RigMount;
  detachFirst: boolean;
  child: CompiledRigNode;
  transformExpr: string | null;
}

interface CompiledRigNode {
  spec: RigSpec;
  ctorExpr: string;
  baseInfo: CompiledBaseInfo;
  contractCname: string | null;
  driverOps: string[];
  frameOps: string[];
  removedBuiltinDetaches: string[];
  mounts: CompiledMount[];
  boundsExpr: string | null;
}

function hasNodeMutations(node: CompiledRigNode): boolean {
  return (
    node.contractCname !== null ||
    node.driverOps.length > 0 ||
    node.frameOps.length > 0 ||
    node.removedBuiltinDetaches.length > 0 ||
    node.mounts.length > 0 ||
    node.boundsExpr !== null
  );
}

function hasNodeDetaches(node: CompiledRigNode): boolean {
  return node.removedBuiltinDetaches.length > 0 || node.mounts.some((m) => m.detachFirst);
}

function extractImportedSymbols(imports: Iterable<string>): Set<string> {
  const symbols = new Set<string>();
  for (const imp of imports) {
    const trimmed = imp.trim();
    const fromMatch = trimmed.match(/^from\s+\S+\s+import\s+(.+)$/);
    if (fromMatch?.[1]) {
      for (const part of fromMatch[1].split(',')) {
        const piece = part.trim();
        const asMatch = piece.match(/^[A-Za-z_][A-Za-z0-9_]*\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
        if (asMatch?.[1]) {
          symbols.add(asMatch[1]);
        } else if (PY_IDENT_RE.test(piece)) {
          symbols.add(piece);
        }
      }
      continue;
    }
    const importMatch = trimmed.match(/^import\s+(.+)$/);
    if (importMatch?.[1]) {
      for (const part of importMatch[1].split(',')) {
        const piece = part.trim();
        const asMatch = piece.match(/^[A-Za-z0-9_.]+\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
        if (asMatch?.[1]) {
          symbols.add(asMatch[1]);
        } else {
          const top = piece.split('.')[0]?.trim();
          if (top && PY_IDENT_RE.test(top)) {
            symbols.add(top);
          }
        }
      }
    }
  }
  return symbols;
}

function allocVarName(rawName: string, usedNames: Set<string>): string {
  const base = sanitizeIdent(rawName);
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let suffix = 2;
  while (usedNames.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  const chosen = `${base}_${suffix}`;
  usedNames.add(chosen);
  return chosen;
}

function toPascalCaseIdent(raw: string): string {
  const tokens = raw.split(/[^A-Za-z0-9]+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return 'CustomRig';
  const joined = tokens.map((t) => t[0]!.toUpperCase() + t.slice(1)).join('');
  if (/^\d/.test(joined)) {
    return `Rig${joined}`;
  }
  return joined;
}

function pathFileStem(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/').replace(/[?#].*$/, '');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (!base) return null;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  return stem || null;
}

function resolveRigCategory(spec: RigSpec, options?: GenerateRigPythonOptions): string {
  const explicit = options?.category?.trim();
  if (explicit) return explicit;
  if (spec.mounts.length > 0) return 'composed';
  const specCat = spec.category?.trim();
  if (specCat && !FALLBACK_TO_CUSTOM_CATEGORIES.has(specCat.toLowerCase())) {
    return specCat;
  }
  return 'custom';
}

function deriveClassName(
  spec: RigSpec,
  baseInfo: CompiledBaseInfo,
  reservedSymbols: Set<string>,
  explicitClassName?: string,
): string {
  const baseClassName = baseInfo.kind === 'preset' ? baseInfo.className : null;
  const defaultName = baseInfo.kind === 'preset' ? baseInfo.defaultName : null;

  let candidate: string;
  if (explicitClassName?.trim()) {
    candidate = toPascalCaseIdent(explicitClassName.trim());
  } else {
    const fromSpec = toPascalCaseIdent(spec.name);
    const startsWithDigit = /^\d/.test(spec.name.replace(/^[^A-Za-z0-9]+/, ''));
    if (
      baseClassName &&
      ((defaultName && spec.name === defaultName) ||
        fromSpec.toLowerCase() === baseClassName.toLowerCase())
    ) {
      candidate = baseClassName.endsWith('Rig') ? baseClassName : `${baseClassName}Rig`;
    } else if (fromSpec.endsWith('Rig') || (startsWithDigit && fromSpec.startsWith('Rig'))) {
      candidate = fromSpec;
    } else {
      candidate = `${fromSpec}Rig`;
    }
  }

  const isForbidden = (name: string): boolean =>
    name === baseClassName || PY_KEYWORDS.has(name) || reservedSymbols.has(name);

  if (isForbidden(candidate)) {
    const withRig = candidate.endsWith('Rig') ? candidate : `${candidate}Rig`;
    if (!isForbidden(withRig)) {
      candidate = withRig;
    } else {
      let suffix = 2;
      while (isForbidden(`${withRig}${suffix}`)) {
        suffix += 1;
      }
      candidate = `${withRig}${suffix}`;
    }
  }

  return candidate;
}

function compileRigNode(
  spec: RigSpec,
  imports: Set<string>,
  options?: GenerateRigPythonOptions,
): CompiledRigNode {
  const base = spec.base;
  const rigName = spec.name;
  let isPreset = false;
  const builtinMountMap = new Map<string, BuiltinMountSpec>();
  const catalogPythonAttr = resolveCatalogPythonAttr(spec, options);

  let ctorExpr = '';
  let baseInfo: CompiledBaseInfo;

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
      const kwargsArgs: string[] = [];
      if (presetMeta.acceptsName && presetMeta.defaultName !== rigName) {
        callArgs.push(`name=${pyStr(rigName)}`);
      }
      for (const bm of presetMeta.builtinMounts) {
        builtinMountMap.set(bm.name, bm);
      }
      for (const [k, v] of Object.entries(base.kwargs ?? {})) {
        const kwArg = `${k}=${formatKwargExpr(v, imports, k)}`;
        callArgs.push(kwArg);
        kwargsArgs.push(kwArg);
      }
      ctorExpr = `${clsOrFnName}(${callArgs.join(', ')})`;
      baseInfo = {
        kind: 'preset',
        className: clsOrFnName,
        importLine,
        defaultName: presetMeta.defaultName,
        acceptsName: presetMeta.acceptsName,
        kwargsArgs,
      };
    } else {
      imports.add('import ribcage as rc');
      const rigKwargs = [`root_link=${pyStr(spec.root_link)}`];
      ctorExpr = `rc.Rig(${[pyStr(rigName), ...rigKwargs].join(', ')})`;
      baseInfo = { kind: 'fallback', rigKwargs };
    }
  } else if (catalogPythonAttr) {
    imports.add('import ribcage as rc');
    imports.add('from ribcage import robots');
    const defaultRobotName = spec.default_name?.trim();
    const isDefaultName =
      rigName === catalogPythonAttr ||
      rigName === `robot_${catalogPythonAttr}` ||
      Boolean(defaultRobotName && rigName === defaultRobotName);
    ctorExpr = isDefaultName
      ? `rc.Rig.from_urdf(robots.${catalogPythonAttr})`
      : `rc.Rig.from_urdf(robots.${catalogPythonAttr}, name=${pyStr(rigName)})`;
    baseInfo = { kind: 'catalog', attr: catalogPythonAttr, isDefaultName };
  } else if (base.kind === 'catalog') {
    const robotId = base.robot;
    imports.add('import ribcage as rc');
    imports.add('from ribcage import robots');
    const isDefaultName = rigName === robotId || rigName === `robot_${robotId}`;
    ctorExpr = isDefaultName
      ? `rc.Rig.from_urdf(robots.${robotId})`
      : `rc.Rig.from_urdf(robots.${robotId}, name=${pyStr(rigName)})`;
    baseInfo = { kind: 'catalog', attr: robotId, isDefaultName };
  } else if (base.kind === 'urdf') {
    imports.add('import ribcage as rc');
    const args: string[] = [pyStr(base.path), `name=${pyStr(rigName)}`];
    if (base.package_dirs && Object.keys(base.package_dirs).length > 0) {
      args.push(`package_dirs=${pyLiteral(base.package_dirs)}`);
    }
    if (base.mjcf_path) {
      args.push(`mjcf=${pyStr(base.mjcf_path)}`);
    }
    ctorExpr = `rc.Rig.from_urdf(${args.join(', ')})`;
    baseInfo = {
      kind: 'urdf',
      path: base.path,
      packageDirs:
        base.package_dirs && Object.keys(base.package_dirs).length > 0
          ? base.package_dirs
          : undefined,
      mjcfPath: base.mjcf_path,
    };
  } else if (base.kind === 'mjcf') {
    imports.add('import ribcage as rc');
    const args: string[] = [pyStr(base.path), `name=${pyStr(rigName)}`];
    ctorExpr = `rc.Rig.from_mjcf(${args.join(', ')})`;
    baseInfo = { kind: 'mjcf', path: base.path };
  } else if (base.kind === 'fiducial') {
    imports.add('import ribcage as rc');
    const family = base.family;
    const tagId = Math.trunc(base.tag_id);
    const sizeM = base.size_m;
    const isAprilTag = family === TAG36H11_FAMILY;
    const parentClass: 'rc.AprilTag' | 'rc.Fiducial' = isAprilTag ? 'rc.AprilTag' : 'rc.Fiducial';
    const defaultName = isAprilTag ? `apriltag_${tagId}` : `${family}_${tagId}`;
    const fArgs: string[] = [String(tagId)];
    if (!isAprilTag) {
      fArgs.push(`family=${pyStr(family)}`);
    }
    fArgs.push(`size_m=${fmtNum(sizeM)}`);
    if (base.thickness_m !== undefined) {
      fArgs.push(`thickness_m=${fmtNum(base.thickness_m)}`);
    }
    if (base.quiet_zone_cells !== undefined) {
      fArgs.push(`quiet_zone_cells=${Math.trunc(base.quiet_zone_cells)}`);
    }
    const ctorArgs = rigName !== defaultName ? [...fArgs, `name=${pyStr(rigName)}`] : fArgs;
    ctorExpr = `${parentClass}(${ctorArgs.join(', ')})`;
    baseInfo = {
      kind: 'fiducial',
      family,
      tagId,
      sizeM,
      thicknessM: base.thickness_m,
      quietZoneCells: base.quiet_zone_cells,
      defaultName,
      parentClass,
      initArgs: fArgs,
    };
  } else {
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

    const rigKwargs: string[] = [];
    const baseLinks = base.links && base.links.length > 0 ? base.links : [spec.root_link];
    rigKwargs.push(`links=${pyTupleStrings(baseLinks)}`);
    rigKwargs.push(`root_link=${pyStr(spec.root_link)}`);
    if (jointExprs.length > 0) {
      rigKwargs.push(`joints=(${jointExprs.join(', ')},)`);
    }
    if (bodyExprs.length > 0) {
      rigKwargs.push(`bodies=(${bodyExprs.join(', ')},)`);
    }
    if (base.mjcf_path) {
      rigKwargs.push(`mjcf=${pyStr(base.mjcf_path)}`);
    }
    ctorExpr = `rc.Rig(${[pyStr(rigName), ...rigKwargs].join(', ')})`;
    baseInfo = { kind: 'primitives', rigKwargs };
  }

  let contractCname: string | null = null;
  const driverOps: string[] = [];
  if (!isPreset) {
    if (spec.contract?.ref) {
      const colonIdx = spec.contract.ref.indexOf(':');
      if (colonIdx > 0) {
        const cmod = spec.contract.ref.slice(0, colonIdx);
        const cname = spec.contract.ref.slice(colonIdx + 1);
        imports.add(`from ${cmod} import ${cname}`);
        contractCname = cname;
      }
    }

    const driverEntries = Object.entries(spec.drivers ?? {});
    if (driverEntries.length > 0) {
      const enumDrivers: string[] = [];
      const extraDriverOps: string[] = [];
      for (const [worldKey, driverVal] of driverEntries) {
        if (ENUM_DRIVER_BACKENDS.has(worldKey)) {
          enumDrivers.push(`${worldKey}=${formatDriverArg(driverVal, imports)}`);
        } else {
          imports.add('import ribcage as rc');
          const extraExpr =
            typeof driverVal === 'string'
              ? `rc.DriverSpec(${pyStr(driverVal)})`
              : formatDriverArg(driverVal, imports);
          extraDriverOps.push(`._spec_extra_drivers[${pyStr(worldKey)}] = ${extraExpr}`);
        }
      }
      if (enumDrivers.length > 0) {
        driverOps.push(`.set_drivers(${enumDrivers.join(', ')})`);
      }
      driverOps.push(...extraDriverOps);
    }
  }

  const frameOps: string[] = [];
  for (const frame of spec.frames) {
    if (isZeroTranslation(frame.xyz) && isOpticalRotationDeg(frame.rpy_deg)) {
      const opticalPrefix = `${frame.parent}.`;
      if (frame.name === `${opticalPrefix}optical`) {
        frameOps.push(`.frame(${pyStr(frame.parent)}).add_optical_frame()`);
        continue;
      }
      if (frame.name.startsWith(opticalPrefix)) {
        const suffix = frame.name.slice(opticalPrefix.length);
        if (suffix.length > 0 && !suffix.includes('.')) {
          frameOps.push(
            `.frame(${pyStr(frame.parent)}).add_optical_frame(name=${pyStr(suffix)})`,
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
    frameOps.push(`.add_frame(${fArgs.join(', ')})`);
  }

  const removedBuiltinDetaches: string[] = [];
  if (builtinMountMap.size > 0) {
    const presentMountNames = new Set(spec.mounts.map((m) => m.name));
    for (const builtinName of builtinMountMap.keys()) {
      if (!presentMountNames.has(builtinName)) {
        removedBuiltinDetaches.push(builtinName);
      }
    }
  }

  const mounts: CompiledMount[] = [];
  for (const mount of spec.mounts) {
    const builtin = builtinMountMap.get(mount.name);
    let detachFirst = false;
    if (builtin) {
      if (matchesBuiltinMount(mount, builtin)) {
        continue;
      }
      detachFirst = true;
    }

    const child = compileRigNode(mount.rig, imports, options);
    let transformExpr: string | null;
    if (child.baseInfo.kind === 'fiducial') {
      transformExpr = formatFiducialTransformExpr(mount.xyz, mount.rpy_deg, imports);
    } else {
      transformExpr = formatPythonTransformExpr(mount.xyz, mount.rpy_deg);
      if (transformExpr) {
        imports.add('from ribcage.msgs import Transform');
      }
    }
    mounts.push({ mount, detachFirst, child, transformExpr });
  }

  let boundsExpr: string | null = null;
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
    boundsExpr = `RigBounds(${bArgs.join(', ')})`;
  }

  return {
    spec,
    ctorExpr,
    baseInfo,
    contractCname,
    driverOps,
    frameOps,
    removedBuiltinDetaches,
    mounts,
    boundsExpr,
  };
}

function emitNodeMutations(
  node: CompiledRigNode,
  targetVar: string,
  lines: string[],
  usedNames: Set<string>,
  indent = '',
  fiducialParams?: FiducialParamSpec[],
  reservedParamNames?: ReadonlySet<string>,
): void {
  if (node.contractCname !== null) {
    lines.push(`${indent}${targetVar}.contract = ${node.contractCname}`);
  }
  for (const op of node.driverOps) {
    lines.push(`${indent}${targetVar}${op}`);
  }
  for (const op of node.frameOps) {
    lines.push(`${indent}${targetVar}${op}`);
  }
  for (const builtinName of node.removedBuiltinDetaches) {
    lines.push(`${indent}${targetVar}.detach(${pyStr(builtinName)})`);
  }
  const usedParamNames = new Set<string>([
    ...PY_KEYWORDS,
    'self',
    ...(reservedParamNames ?? []),
    ...(fiducialParams?.map((fp) => fp.paramName) ?? []),
  ]);
  for (const cm of node.mounts) {
    if (cm.detachFirst) {
      lines.push(`${indent}${targetVar}.detach(${pyStr(cm.mount.name)})`);
    }

    if (
      fiducialParams &&
      cm.child.baseInfo.kind === 'fiducial' &&
      !hasNodeMutations(cm.child)
    ) {
      const fb = cm.child.baseInfo;
      const paramName = allocVarName(cm.mount.name, usedParamNames);
      usedNames.add(paramName);
      const defaultExpr =
        fb.family === TAG36H11_FAMILY
          ? String(fb.tagId)
          : `rc.Fiducial(${fb.tagId}, family=${pyStr(fb.family)})`;

      fiducialParams.push({
        mountName: cm.mount.name,
        paramName,
        family: fb.family,
        tagId: fb.tagId,
        sizeM: fb.sizeM,
        thicknessM: fb.thicknessM,
        quietZoneCells: fb.quietZoneCells,
        defaultExpr,
      });

      const resolveArgs: string[] = [paramName, `size_m=${fmtNum(fb.sizeM)}`];
      if (fb.family !== TAG36H11_FAMILY) {
        resolveArgs.push(`family=${pyStr(fb.family)}`);
      }
      if (fb.thicknessM !== undefined) {
        resolveArgs.push(`thickness_m=${fmtNum(fb.thicknessM)}`);
      }
      if (fb.quietZoneCells !== undefined) {
        resolveArgs.push(`quiet_zone_cells=${Math.trunc(fb.quietZoneCells)}`);
      }
      const childExpr = `rc.Fiducial.resolve(${resolveArgs.join(', ')})`;

      const attachArgs = [childExpr, `name=${pyStr(cm.mount.name)}`];
      if (cm.transformExpr) {
        attachArgs.push(`transform=${cm.transformExpr}`);
      }
      if (PY_IDENT_RE.test(cm.mount.parent) && !PY_KEYWORDS.has(cm.mount.parent)) {
        lines.push(`${indent}${targetVar}.frames.${cm.mount.parent}.attach(${attachArgs.join(', ')})`);
      } else {
        lines.push(
          `${indent}${targetVar}.frame(${pyStr(cm.mount.parent)}).attach(${attachArgs.join(', ')})`,
        );
      }
      continue;
    }

    let childExpr: string;
    if (!hasNodeMutations(cm.child)) {
      childExpr = cm.child.ctorExpr;
    } else {
      const childVar = allocVarName(cm.mount.name, usedNames);
      lines.push(`${indent}${childVar} = ${cm.child.ctorExpr}`);
      emitNodeMutations(cm.child, childVar, lines, usedNames, indent);
      childExpr = childVar;
    }

    const mArgs = [
      childExpr,
      `parent=${pyStr(cm.mount.parent)}`,
      `name=${pyStr(cm.mount.name)}`,
    ];
    if (cm.transformExpr) {
      mArgs.push(`transform=${cm.transformExpr}`);
    }
    lines.push(`${indent}${targetVar}.attach(${mArgs.join(', ')})`);
  }
  if (node.boundsExpr !== null) {
    lines.push(`${indent}${targetVar}.bounds = ${node.boundsExpr}`);
  }
}

function formatPathAttrExpr(rawPath: string, imports: Set<string>): string {
  if (isUri(rawPath)) {
    return pyStr(rawPath);
  }
  imports.add('from pathlib import Path');
  return `Path(${pyStr(rawPath)})`;
}

function formatImportHeader(imports: Set<string>): string {
  const allImports = Array.from(imports);
  const stdImports = allImports
    .filter((imp) => imp.startsWith('from pathlib') || imp.startsWith('from typing'))
    .sort();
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
  return sections.join('\n\n');
}

function renderClassMode(
  root: CompiledRigNode,
  varName: string,
  imports: Set<string>,
  options?: GenerateRigPythonOptions,
): string {
  imports.add('import ribcage as rc');
  const category = resolveRigCategory(root.spec, options);
  const baseInfo = root.baseInfo;
  const hasMutations = hasNodeMutations(root);

  // Determine structural shape & any class-mode-specific imports before allocating local vars
  let parentClass = 'rc.Rig';
  let useInit = false;
  let initUsesName = false;
  let initUsesKwargs = false;
  let defaultNameLitForInit = 'None';
  const classAttrs: string[] = [];
  let putMutationsInInit = false;

  if (baseInfo.kind === 'preset') {
    parentClass = baseInfo.className;
    const hasCustomName = baseInfo.acceptsName && baseInfo.defaultName !== root.spec.name;
    const hasDetaches = hasNodeDetaches(root);
    const hasPresetKwargs = baseInfo.kwargsArgs.length > 0;

    if (hasDetaches || hasCustomName || hasPresetKwargs) {
      useInit = true;
      putMutationsInInit = true;
      initUsesKwargs = true;
      imports.add('from typing import Any');
      if (baseInfo.acceptsName) {
        initUsesName = true;
        defaultNameLitForInit = hasCustomName
          ? pyStr(root.spec.name)
          : baseInfo.defaultName
            ? pyStr(baseInfo.defaultName)
            : 'None';
      }
    }
  } else if (baseInfo.kind === 'catalog') {
    classAttrs.push(`urdf = robots.${baseInfo.attr}`);
    if (!baseInfo.isDefaultName) {
      useInit = true;
      initUsesName = true;
      initUsesKwargs = true;
      defaultNameLitForInit = pyStr(root.spec.name);
      imports.add('from typing import Any');
    }
  } else if (baseInfo.kind === 'urdf') {
    const urdfExpr = formatPathAttrExpr(baseInfo.path, imports);
    if (baseInfo.packageDirs) {
      useInit = true;
      putMutationsInInit = true;
      initUsesName = true;
      initUsesKwargs = true;
      defaultNameLitForInit = pyStr(root.spec.name);
      imports.add('from typing import Any');
    } else {
      classAttrs.push(`urdf = ${urdfExpr}`);
      if (baseInfo.mjcfPath) {
        classAttrs.push(`mjcf = ${formatPathAttrExpr(baseInfo.mjcfPath, imports)}`);
      }
      const stem = pathFileStem(baseInfo.path);
      if (root.spec.name && root.spec.name !== stem) {
        useInit = true;
        initUsesName = true;
        initUsesKwargs = true;
        defaultNameLitForInit = pyStr(root.spec.name);
        imports.add('from typing import Any');
      }
    }
  } else if (baseInfo.kind === 'mjcf') {
    const mjcfExpr = formatPathAttrExpr(baseInfo.path, imports);
    classAttrs.push(`mjcf = ${mjcfExpr}`);
    const stem = pathFileStem(baseInfo.path);
    if (root.spec.name && root.spec.name !== stem) {
      useInit = true;
      initUsesName = true;
      initUsesKwargs = true;
      defaultNameLitForInit = pyStr(root.spec.name);
      imports.add('from typing import Any');
    }
  } else if (baseInfo.kind === 'fiducial') {
    parentClass = baseInfo.parentClass;
    useInit = true;
    initUsesName = true;
    defaultNameLitForInit = pyStr(root.spec.name || baseInfo.defaultName);
    putMutationsInInit = true;
  } else {
    // primitives or fallback rc.Rig(...)
    useInit = true;
    initUsesName = true;
    defaultNameLitForInit = root.spec.name ? pyStr(root.spec.name) : 'None';
    putMutationsInInit = true;
  }

  const importedSymbols = extractImportedSymbols(imports);
  const className = deriveClassName(root.spec, baseInfo, importedSymbols, options?.className);

  const reservedParamNames = new Set<string>();
  if (initUsesKwargs) reservedParamNames.add('kwargs');
  if (initUsesName || !useInit) reservedParamNames.add('name');
  if (baseInfo.kind !== 'fiducial' && (!putMutationsInInit || baseInfo.kind === 'primitives' || baseInfo.kind === 'fallback')) {
    for (const rigKw of [
      'links',
      'joints',
      'root_link',
      'bodies',
      'urdf',
      'mjcf',
      'package_dirs',
      'drivers',
      'contract',
      'bounds',
      'specs',
    ]) {
      reservedParamNames.add(rigKw);
    }
  }

  const usedNames = new Set<string>([
    ...PY_KEYWORDS,
    ...importedSymbols,
    'self',
    varName,
    className,
    ...reservedParamNames,
  ]);

  const fiducialParams: FiducialParamSpec[] = [];
  const mutLines: string[] = [];
  if (hasMutations) {
    emitNodeMutations(
      root,
      'self',
      mutLines,
      usedNames,
      '        ',
      fiducialParams,
      reservedParamNames,
    );
  }

  // Primitives/fallback with promoted fiducial params forward kwargs via super().__init__ into build()
  if (
    (baseInfo.kind === 'primitives' || baseInfo.kind === 'fallback') &&
    fiducialParams.length > 0
  ) {
    putMutationsInInit = false;
  }

  const kwSig = fiducialParams
    .map((fp) => `${fp.paramName}: int | rc.Fiducial = ${fp.defaultExpr}`)
    .join(', ');
  const forwardKwargs = fiducialParams.map((fp) => `${fp.paramName}=${fp.paramName}`);

  const buildDef =
    fiducialParams.length > 0
      ? `    def build(self, *, ${kwSig}) -> None:`
      : '    def build(self) -> None:';

  let initSignature = '';
  let superInitCall = '';
  if (useInit) {
    const sigParts: string[] = ['self'];
    if (initUsesName) {
      sigParts.push(`name: str | None = ${defaultNameLitForInit}`);
    }
    if (fiducialParams.length > 0) {
      sigParts.push('*');
      sigParts.push(kwSig);
    }
    if (initUsesKwargs) {
      sigParts.push('**kwargs: Any');
    }
    initSignature = `def __init__(${sigParts.join(', ')}) -> None:`;

    if (baseInfo.kind === 'preset') {
      const superArgs: string[] = [];
      if (initUsesName) superArgs.push('name=name');
      superArgs.push(...baseInfo.kwargsArgs);
      if (initUsesKwargs) superArgs.push('**kwargs');
      superInitCall = `super().__init__(${superArgs.join(', ')})`;
    } else if (baseInfo.kind === 'catalog' || baseInfo.kind === 'mjcf') {
      const superArgs = ['name=name', ...forwardKwargs, '**kwargs'];
      superInitCall = `super().__init__(${superArgs.join(', ')})`;
    } else if (baseInfo.kind === 'urdf') {
      if (baseInfo.packageDirs) {
        const urdfExpr = formatPathAttrExpr(baseInfo.path, imports);
        const superArgs = [
          'name=name',
          `urdf=${urdfExpr}`,
          `package_dirs=${pyLiteral(baseInfo.packageDirs)}`,
        ];
        if (baseInfo.mjcfPath) {
          superArgs.push(`mjcf=${formatPathAttrExpr(baseInfo.mjcfPath, imports)}`);
        }
        superArgs.push('**kwargs');
        superInitCall = `super().__init__(${superArgs.join(', ')})`;
      } else {
        const superArgs = ['name=name', ...forwardKwargs, '**kwargs'];
        superInitCall = `super().__init__(${superArgs.join(', ')})`;
      }
    } else if (baseInfo.kind === 'fiducial') {
      superInitCall = `super().__init__(${[...baseInfo.initArgs, 'name=name'].join(', ')})`;
    } else {
      superInitCall = `super().__init__(${['name=name', ...baseInfo.rigKwargs, ...forwardKwargs].join(', ')})`;
    }
  }

  const classLines: string[] = [
    `@rc.rig(category=${pyStr(category)})`,
    `class ${className}(${parentClass}):`,
  ];

  const blocks: string[][] = [];
  if (classAttrs.length > 0) {
    blocks.push(classAttrs.map((a) => `    ${a}`));
  }

  if (useInit) {
    const initBlock: string[] = [`    ${initSignature}`, `        ${superInitCall}`];
    if (putMutationsInInit && hasMutations) {
      initBlock.push(...mutLines);
    }
    blocks.push(initBlock);
  }

  if (!putMutationsInInit && hasMutations) {
    const buildBlock: string[] = [buildDef];
    if (baseInfo.kind === 'preset') {
      buildBlock.push('        super().build()');
    }
    buildBlock.push(...mutLines);
    blocks.push(buildBlock);
  }

  if (blocks.length === 0) {
    classLines.push('    pass');
  } else {
    blocks.forEach((block, idx) => {
      if (idx > 0) classLines.push('');
      classLines.push(...block);
    });
  }

  const header = formatImportHeader(imports);
  const body = classLines.join('\n');
  return header ? `${header}\n\n\n${body}\n` : `${body}\n`;
}

function renderScriptMode(root: CompiledRigNode, varName: string, imports: Set<string>): string {
  const importedSymbols = extractImportedSymbols(imports);
  const usedNames = new Set<string>([...PY_KEYWORDS, ...importedSymbols, 'self', varName]);

  const bodyLines: string[] = [`${varName} = ${root.ctorExpr}`];
  emitNodeMutations(root, varName, bodyLines, usedNames, '');

  const header = formatImportHeader(imports);
  const body = bodyLines.join('\n');
  return header ? `${header}\n\n${body}\n` : `${body}\n`;
}

/**
 * Generates clean, deterministic, idiomatic `ribcage` Python code reconstructing a `RigSpec`,
 * mirroring `ribcage`'s `Rig.to_python_code()`.
 *
 * Defaults to `'script'` mode (or `'class'` when `options.className` is explicitly provided)
 * so existing callers remain backward compatible; Studio's Export Python modal passes
 * `mode: 'class'` by default.
 */
export function generateRigPythonCode(
  spec: RigSpec,
  varName = 'rig',
  options?: GenerateRigPythonOptions,
): string {
  const effectiveMode: PythonCodegenMode =
    options?.mode ?? (options?.className ? 'class' : 'script');
  const imports = new Set<string>();
  const root = compileRigNode(spec, imports, options);

  if (effectiveMode === 'class') {
    return renderClassMode(root, varName, imports, options);
  }
  return renderScriptMode(root, varName, imports);
}
