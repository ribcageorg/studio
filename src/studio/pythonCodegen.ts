import type { DriverSpec, RigSpec, Vec3 } from '../spec/types';

const ZERO_EPS = 1e-6;

/** Known default rig names for ribcage starter presets so redundant `name=...` is omitted. */
const KNOWN_PRESET_DEFAULT_NAMES: Record<string, string> = {
  'rigs.go2:go2_webrtc': 'go2',
  'rigs.go2:go2_dds': 'go2',
  'rigs.go2_mid360:go2_webrtc_mid360_rig': 'go2',
  'hardware.mid360.rig:mid360_rig': 'mid360',
  'rigs.rover:make_rover': 'rover',
};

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

  const rpyAxes = ['roll', 'pitch', 'yaw'] as const;
  const rpyParts: string[] = [];
  for (let i = 0; i < 3; i++) {
    const val = rpyDeg[i] ?? 0;
    if (Math.abs(val) > ZERO_EPS) {
      rpyParts.push(`${rpyAxes[i]}=${fmtNum(val)}`);
    }
  }

  const exprs: string[] = [];
  if (xyzParts.length > 0) {
    exprs.push(`Transform.from_xyz(${xyzParts.join(', ')})`);
  }
  if (rpyParts.length > 0) {
    exprs.push(`Transform.from_rpy(${rpyParts.join(', ')}, degrees=True)`);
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

function formatDriverArg(driver: DriverSpec, imports: Set<string>): string {
  if (typeof driver === 'string') {
    return pyStr(driver);
  }
  imports.add('import ribcage as rc');
  const parts: string[] = [pyStr(driver.target)];
  for (const [k, v] of Object.entries(driver.kwargs ?? {})) {
    if (typeof v === 'string' && (k.endsWith('_path') || k === 'path')) {
      imports.add('from pathlib import Path');
      parts.push(`${k}=Path(${pyStr(v)})`);
    } else {
      parts.push(`${k}=${pyLiteral(v)}`);
    }
  }
  return `rc.DriverSpec(${parts.join(', ')})`;
}

function emitRigCode(
  spec: RigSpec,
  varName: string,
  imports: Set<string>,
  lines: string[],
  counter: { value: number },
): void {
  const base = spec.base;
  const rigName = spec.name;
  let isPreset = false;

  if (base.kind === 'preset') {
    isPreset = true;
    const ref = base.ref;
    const colonIdx = ref.indexOf(':');
    if (colonIdx > 0) {
      const modPath = ref.slice(0, colonIdx);
      const fnName = ref.slice(colonIdx + 1);
      imports.add(`from ${modPath} import ${fnName}`);

      const callArgs: string[] = [];
      const defaultName = KNOWN_PRESET_DEFAULT_NAMES[ref];
      if (defaultName !== undefined && defaultName !== rigName) {
        callArgs.push(`name=${pyStr(rigName)}`);
      }
      for (const [k, v] of Object.entries(base.kwargs ?? {})) {
        if (typeof v === 'string' && (k.endsWith('_path') || k === 'path')) {
          imports.add('from pathlib import Path');
          callArgs.push(`${k}=Path(${pyStr(v)})`);
        } else {
          callArgs.push(`${k}=${pyLiteral(v)}`);
        }
      }
      lines.push(`${varName} = ${fnName}(${callArgs.join(', ')})`);
    } else {
      imports.add('import ribcage as rc');
      lines.push(`${varName} = rc.Rig(${pyStr(rigName)}, root_link=${pyStr(spec.root_link)})`);
    }
  } else if (base.kind === 'catalog') {
    const robotId = base.robot;
    imports.add('import ribcage as rc');
    imports.add('from ribcage import robots');
    if (rigName === robotId) {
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
      const formatted = driverEntries.map(
        ([worldKey, driverVal]) => `${worldKey}=${formatDriverArg(driverVal, imports)}`,
      );
      lines.push(`${varName}.set_drivers(${formatted.join(', ')})`);
    }
  }

  // Emit custom TF frames
  for (const frame of spec.frames) {
    const tfExpr = formatPythonTransformExpr(frame.xyz, frame.rpy_deg);
    const fArgs = [pyStr(frame.name), `parent=${pyStr(frame.parent)}`];
    if (tfExpr) {
      imports.add('from ribcage.msgs import Transform');
      fArgs.push(`transform=${tfExpr}`);
    }
    lines.push(`${varName}.add_frame(${fArgs.join(', ')})`);
  }

  // Emit child mounts recursively
  for (const mount of spec.mounts) {
    counter.value += 1;
    const childVar = `${sanitizeIdent(mount.name)}_${counter.value}`;
    emitRigCode(mount.rig, childVar, imports, lines, counter);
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
export function generateRigPythonCode(spec: RigSpec, varName = 'rig'): string {
  const imports = new Set<string>();
  const bodyLines: string[] = [];
  emitRigCode(spec, varName, imports, bodyLines, { value: 0 });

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
