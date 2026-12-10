import { collectRigLinks } from '../spec/loader';
import type { RigFrame, RigMount, RigSpec, Vec3 } from '../spec/types';

export type StudioSelection =
  | { kind: 'link'; name: string }
  | { kind: 'frame'; name: string }
  | { kind: 'mount'; name: string };

export interface TransformPatch {
  name?: string;
  parent?: string;
  xyz?: Vec3;
  rpy_deg?: Vec3;
}

function roundCoord(v: number): number {
  const r = Math.round(v * 1e5) / 1e5;
  return Math.abs(r) < 1e-9 ? 0 : r;
}

function cleanVec3(v: Vec3): Vec3 {
  return [roundCoord(v[0]), roundCoord(v[1]), roundCoord(v[2])];
}

export function cloneRigSpec(spec: RigSpec): RigSpec {
  return structuredClone(spec);
}

/**
 * Returns the rig's own base URDF/GLB link names (excluding user-added custom TF frames
 * and child-mount scoped links like `go2.lidar.mid360_base`).
 */
export function getBaseLinks(spec: RigSpec): string[] {
  const customFrames = new Set(spec.frames.map((f) => f.name));
  const mountPrefixes = spec.mounts.map((m) => `${spec.name}.${m.name}.`);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!name || seen.has(name) || customFrames.has(name)) return;
    if (mountPrefixes.some((p) => name.startsWith(p))) return;
    seen.add(name);
    ordered.push(name);
  };

  add(spec.root_link);
  if (spec.assets?.link_nodes) {
    for (const lnk of spec.assets.link_nodes) add(lnk);
  }
  if (spec.base.kind === 'primitives' && spec.base.links) {
    for (const lnk of spec.base.links) add(lnk);
  }
  if (spec.links) {
    for (const lnk of spec.links) add(lnk);
  }
  return ordered;
}

/**
 * Returns all connection-point frame names on the root rig: base links + custom TF frames.
 */
export function getAllConnectionPoints(spec: RigSpec): string[] {
  const baseLinks = getBaseLinks(spec);
  const seen = new Set(baseLinks);
  const out = [...baseLinks];
  for (const f of spec.frames) {
    if (!seen.has(f.name)) {
      seen.add(f.name);
      out.push(f.name);
    }
  }
  return out;
}

/**
 * Returns all custom frames that are descendants of `frameName` (transitively).
 */
export function getFrameDescendants(spec: RigSpec, frameName: string): Set<string> {
  const descendants = new Set<string>();
  const queue = [frameName];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const frame of spec.frames) {
      if (frame.parent === cur && !descendants.has(frame.name)) {
        descendants.add(frame.name);
        queue.push(frame.name);
      }
    }
  }
  return descendants;
}

/**
 * Returns all valid parent link/frame names for reparenting `frameName` without creating a cycle.
 */
export function getValidParentsForFrame(spec: RigSpec, frameName: string): string[] {
  const forbidden = getFrameDescendants(spec, frameName);
  forbidden.add(frameName);
  return getAllConnectionPoints(spec).filter((name) => !forbidden.has(name));
}

export function wouldCreateFrameCycle(
  spec: RigSpec,
  frameName: string,
  candidateParent: string,
): boolean {
  if (candidateParent === frameName) return true;
  return getFrameDescendants(spec, frameName).has(candidateParent);
}

export function sanitizeIdentifier(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

export function generateUniqueFrameName(spec: RigSpec, baseName = 'custom_frame'): string {
  const existing = new Set<string>([
    ...getBaseLinks(spec),
    ...spec.frames.map((f) => f.name),
  ]);
  const cleanBase = sanitizeIdentifier(baseName, 'custom_frame');
  if (!existing.has(cleanBase)) return cleanBase;
  let i = 2;
  while (existing.has(`${cleanBase}_${i}`)) i++;
  return `${cleanBase}_${i}`;
}

export function generateUniqueMountName(spec: RigSpec, baseName: string): string {
  const existing = new Set<string>(spec.mounts.map((m) => m.name));
  const cleanBase = sanitizeIdentifier(baseName, 'mount');
  if (!existing.has(cleanBase)) return cleanBase;
  let i = 2;
  while (existing.has(`${cleanBase}_${i}`)) i++;
  return `${cleanBase}_${i}`;
}

export function addCustomFrame(
  spec: RigSpec,
  options: {
    name?: string;
    parent: string;
    xyz?: Vec3;
    rpy_deg?: Vec3;
  },
): { spec: RigSpec; frame: RigFrame } {
  const next = cloneRigSpec(spec);
  const name = options.name
    ? generateUniqueFrameName(next, options.name)
    : generateUniqueFrameName(next, 'tf_frame');
  const validParents = new Set(getAllConnectionPoints(next));
  const parent = validParents.has(options.parent) ? options.parent : next.root_link;

  const frame: RigFrame = {
    name,
    parent,
    xyz: cleanVec3(options.xyz ?? [0, 0, 0.06]),
    rpy_deg: cleanVec3(options.rpy_deg ?? [0, 0, 0]),
  };
  next.frames.push(frame);
  next.links = collectRigLinks(next);
  return { spec: next, frame };
}

export function updateCustomFrame(
  spec: RigSpec,
  currentName: string,
  patch: TransformPatch,
): { spec: RigSpec; frame: RigFrame } {
  const next = cloneRigSpec(spec);
  const idx = next.frames.findIndex((f) => f.name === currentName);
  if (idx === -1) {
    throw new Error(`Custom TF frame "${currentName}" not found`);
  }
  const target = next.frames[idx]!;

  if (patch.parent !== undefined && patch.parent !== target.parent) {
    if (wouldCreateFrameCycle(next, currentName, patch.parent)) {
      throw new Error(`Cannot parent frame "${currentName}" under "${patch.parent}" (cycle)`);
    }
    target.parent = patch.parent;
  }

  if (patch.xyz !== undefined) {
    target.xyz = cleanVec3(patch.xyz);
  }
  if (patch.rpy_deg !== undefined) {
    target.rpy_deg = cleanVec3(patch.rpy_deg);
  }

  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (trimmed.length > 0 && trimmed !== currentName) {
      const taken = new Set<string>([
        ...getBaseLinks(next),
        ...next.frames.filter((_, i) => i !== idx).map((f) => f.name),
      ]);
      if (taken.has(trimmed)) {
        throw new Error(`Frame or link "${trimmed}" already exists`);
      }
      target.name = trimmed;
      for (const f of next.frames) {
        if (f.parent === currentName) f.parent = trimmed;
      }
      for (const m of next.mounts) {
        if (m.parent === currentName) m.parent = trimmed;
      }
    }
  }

  next.links = collectRigLinks(next);
  return { spec: next, frame: target };
}

export function removeCustomFrame(spec: RigSpec, frameName: string): RigSpec {
  const next = cloneRigSpec(spec);
  const idx = next.frames.findIndex((f) => f.name === frameName);
  if (idx === -1) return next;
  const removed = next.frames[idx]!;
  next.frames.splice(idx, 1);

  // Re-parent any dependent child frames & mounts to the removed frame's parent
  for (const f of next.frames) {
    if (f.parent === frameName) {
      f.parent = removed.parent;
    }
  }
  for (const m of next.mounts) {
    if (m.parent === frameName) {
      m.parent = removed.parent;
    }
  }
  next.links = collectRigLinks(next);
  return next;
}

export function attachSubRig(
  spec: RigSpec,
  childRig: RigSpec,
  options: {
    name?: string;
    parent: string;
    xyz?: Vec3;
    rpy_deg?: Vec3;
  },
): { spec: RigSpec; mount: RigMount } {
  const next = cloneRigSpec(spec);
  const validParents = new Set(getAllConnectionPoints(next));
  const parent = validParents.has(options.parent) ? options.parent : next.root_link;

  const defaultName =
    options.name ??
    (childRig.name === 'mid360' ? 'lidar' : childRig.name);
  const name = generateUniqueMountName(next, defaultName);

  const mount: RigMount = {
    name,
    parent,
    xyz: cleanVec3(options.xyz ?? [0, 0, 0]),
    rpy_deg: cleanVec3(options.rpy_deg ?? [0, 0, 0]),
    rig: cloneRigSpec(childRig),
  };
  next.mounts.push(mount);
  next.links = collectRigLinks(next);
  return { spec: next, mount };
}

export function updateMount(
  spec: RigSpec,
  currentName: string,
  patch: TransformPatch,
): { spec: RigSpec; mount: RigMount } {
  const next = cloneRigSpec(spec);
  const idx = next.mounts.findIndex((m) => m.name === currentName);
  if (idx === -1) {
    throw new Error(`Mount "${currentName}" not found`);
  }
  const target = next.mounts[idx]!;

  if (patch.parent !== undefined) {
    const validParents = new Set(getAllConnectionPoints(next));
    if (validParents.has(patch.parent)) {
      target.parent = patch.parent;
    }
  }
  if (patch.xyz !== undefined) {
    target.xyz = cleanVec3(patch.xyz);
  }
  if (patch.rpy_deg !== undefined) {
    target.rpy_deg = cleanVec3(patch.rpy_deg);
  }
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (trimmed.length > 0 && trimmed !== currentName) {
      const taken = new Set(next.mounts.filter((_, i) => i !== idx).map((m) => m.name));
      if (taken.has(trimmed)) {
        throw new Error(`Mount "${trimmed}" already exists`);
      }
      target.name = trimmed;
    }
  }

  next.links = collectRigLinks(next);
  return { spec: next, mount: target };
}

export function removeMount(spec: RigSpec, mountName: string): RigSpec {
  const next = cloneRigSpec(spec);
  const idx = next.mounts.findIndex((m) => m.name === mountName);
  if (idx === -1) return next;
  next.mounts.splice(idx, 1);
  next.links = collectRigLinks(next);
  return next;
}
