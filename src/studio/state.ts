import { collectRigLinks } from '../spec/loader';
import type { FiducialSpec, MountHintSpec, RigFrame, RigMount, RigSpec, Vec3 } from '../spec/types';
import { getFiducialSpec, normalizeFiducialSpec } from './fiducials';

export interface FloorItem {
  id: string;
  name: string;
  catalogId?: string;
  spec: RigSpec;
  xyz: Vec3;
  rpy_deg: Vec3;
}

export type StudioSelection =
  | { kind: 'link'; name: string; rigPath?: string[]; activeMountPath?: string[] }
  | { kind: 'frame'; name: string; rigPath?: string[] }
  | { kind: 'mount'; name: string; mountPath?: string[] }
  | { kind: 'floor'; id: string; name: string; frameName?: string; rigPath?: string[] };

export interface ConnectedMountInfo {
  mount: RigMount;
  mountPath: string[];
}

export interface ResolvedActiveMount {
  mount: RigMount;
  mountPath: string[];
  allConnectedMounts: ConnectedMountInfo[];
  isHostLink: boolean;
}

export function rigPathKey(rigPath?: readonly string[] | null): string {
  return rigPath && rigPath.length > 0 ? rigPath.join('/') : '';
}

export function getSelectionRigPath(selection: StudioSelection | null | undefined): string[] {
  if (!selection) return [];
  if (selection.kind === 'floor') return [];
  if (selection.kind === 'mount') {
    return selection.mountPath && selection.mountPath.length > 0
      ? [...selection.mountPath]
      : [selection.name];
  }
  return selection.rigPath ? [...selection.rigPath] : [];
}

export function getSelectionMountPath(
  selection: Extract<StudioSelection, { kind: 'mount' }>,
): string[] {
  return selection.mountPath && selection.mountPath.length > 0
    ? [...selection.mountPath]
    : [selection.name];
}

export function selectionsEqual(
  a: StudioSelection | null | undefined,
  b: StudioSelection | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'floor' && b.kind === 'floor') {
    return (
      a.id === b.id &&
      (a.frameName ?? null) === (b.frameName ?? null) &&
      rigPathKey(a.rigPath) === rigPathKey(b.rigPath)
    );
  }
  if (a.kind === 'floor' || b.kind === 'floor') return false;
  if (a.name !== b.name) return false;
  return rigPathKey(getSelectionRigPath(a)) === rigPathKey(getSelectionRigPath(b));
}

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

export const OPTICAL_FRAME_XYZ: Readonly<Vec3> = [0, 0, 0];
export const OPTICAL_FRAME_RPY_DEG: Readonly<Vec3> = [-90, 0, -90];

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

export function addOpticalFrame(
  spec: RigSpec,
  options: {
    parent: string;
    name?: string;
  },
): { spec: RigSpec; frame: RigFrame } {
  const validParents = new Set(getAllConnectionPoints(spec));
  const parent = validParents.has(options.parent) ? options.parent : spec.root_link;
  return addCustomFrame(spec, {
    name: options.name ?? `${parent}.optical`,
    parent,
    xyz: [...OPTICAL_FRAME_XYZ],
    rpy_deg: [...OPTICAL_FRAME_RPY_DEG],
  });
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

export interface ResolvedMountPlacement {
  parent: string;
  xyz: Vec3;
  rpy_deg: Vec3;
  mountName: string;
  matchedHint: MountHintSpec | null;
}

export interface ResolveMountPlacementOptions {
  /** Explicit parent frame requested (e.g. drop target or selected link/frame). */
  preferredParent?: string | null;
  /** Whether the target rig is the root rig (required by `root_only: true` hints). */
  isRootTarget?: boolean;
  /** Optional fallback mount hints from catalog metadata if `childRig.mount_hints` is absent. */
  catalogMountHints?: readonly MountHintSpec[] | null;
  /** Optional fallback default mount name from catalog metadata if `childRig.default_mount_name` is absent. */
  catalogDefaultMountName?: string | null;
  /** Explicit translation override (e.g. from drag-and-drop placement). */
  xyzOverride?: Vec3;
  /** Explicit rotation override (e.g. from drag-and-drop placement). */
  rpyOverride?: Vec3;
}

/**
 * Resolves declarative default mount parent, pose, and mount name from `mount_hints`
 * and `default_mount_name` on the child rig (with optional catalog metadata fallback),
 * matched against the target rig's actual TF frames.
 */
export function resolveMountPlacement(
  targetRig: RigSpec,
  childRig: RigSpec,
  options?: ResolveMountPlacementOptions,
): ResolvedMountPlacement {
  const validParents = new Set(getAllConnectionPoints(targetRig));
  const isRootTarget = options?.isRootTarget ?? true;
  const hints =
    childRig.mount_hints && childRig.mount_hints.length > 0
      ? childRig.mount_hints
      : (options?.catalogMountHints ?? []);
  const baseDefaultMountName =
    childRig.default_mount_name?.trim() ||
    options?.catalogDefaultMountName?.trim() ||
    childRig.name;

  const explicitParent = options?.preferredParent?.trim() || null;

  if (explicitParent) {
    const resolvedParent = validParents.has(explicitParent)
      ? explicitParent
      : targetRig.root_link;
    const matchedHint =
      hints.find(
        (h) => h.parent === resolvedParent && (!h.root_only || isRootTarget),
      ) ?? null;
    return {
      parent: resolvedParent,
      xyz: cleanVec3(options?.xyzOverride ?? matchedHint?.xyz ?? [0, 0, 0]),
      rpy_deg: cleanVec3(options?.rpyOverride ?? matchedHint?.rpy_deg ?? [0, 0, 0]),
      mountName: matchedHint?.mount_name?.trim() || baseDefaultMountName,
      matchedHint,
    };
  }

  const matchedHint =
    hints.find(
      (h) => validParents.has(h.parent) && (!h.root_only || isRootTarget),
    ) ?? null;

  return {
    parent: matchedHint?.parent ?? targetRig.root_link,
    xyz: cleanVec3(options?.xyzOverride ?? matchedHint?.xyz ?? [0, 0, 0]),
    rpy_deg: cleanVec3(options?.rpyOverride ?? matchedHint?.rpy_deg ?? [0, 0, 0]),
    mountName: matchedHint?.mount_name?.trim() || baseDefaultMountName,
    matchedHint,
  };
}

export interface ResolvedMountTarget {
  targetRigPath: string[];
  placement: ResolvedMountPlacement;
}

export interface ResolveMountTargetAcrossRigsOptions {
  /** Explicit target rig path (e.g. from drop target, quick-attach, or explicit selection). */
  explicitRigPath?: readonly string[] | null;
  /** Explicit parent frame requested (e.g. drop target or selected link/frame). */
  preferredParent?: string | null;
  /** Optional fallback mount hints from catalog metadata if `childRig.mount_hints` is absent. */
  catalogMountHints?: readonly MountHintSpec[] | null;
  /** Optional fallback default mount name from catalog metadata if `childRig.default_mount_name` is absent. */
  catalogDefaultMountName?: string | null;
  /** Explicit translation override (e.g. from drag-and-drop placement). */
  xyzOverride?: Vec3;
  /** Explicit rotation override (e.g. from drag-and-drop placement). */
  rpyOverride?: Vec3;
}

/**
 * Resolves the target rig path and mount placement for attaching `childRig` into `rootSpec`.
 *
 * - When `explicitRigPath` or `preferredParent` is provided, honors that explicit target.
 * - Otherwise, evaluates `childRig.mount_hints` (with catalog fallback) in priority order
 *   across the root rig and all mounted sub-rigs in breadth-first (BFS) order so sub-rig
 *   attachment frames (e.g. `compute.top_mount` for `ReSpeaker`, `compute.lidar_mount` for
 *   `Mid360`) are automatically targeted when present.
 */
export function resolveMountTargetAcrossRigs(
  rootSpec: RigSpec,
  childRig: RigSpec,
  options?: ResolveMountTargetAcrossRigsOptions,
): ResolvedMountTarget {
  const hasExplicitRig = options?.explicitRigPath !== undefined && options?.explicitRigPath !== null;
  const explicitParent = options?.preferredParent?.trim() || null;

  if (hasExplicitRig || explicitParent) {
    const requestedPath = hasExplicitRig ? [...options!.explicitRigPath!] : [];
    const resolvedRig = getRigSpecAtPath(rootSpec, requestedPath);
    const targetRigPath = resolvedRig ? requestedPath : [];
    const targetRig = resolvedRig ?? rootSpec;
    return {
      targetRigPath,
      placement: resolveMountPlacement(targetRig, childRig, {
        preferredParent: explicitParent,
        isRootTarget: targetRigPath.length === 0,
        catalogMountHints: options?.catalogMountHints,
        catalogDefaultMountName: options?.catalogDefaultMountName,
        xyzOverride: options?.xyzOverride,
        rpyOverride: options?.rpyOverride,
      }),
    };
  }

  const hints =
    childRig.mount_hints && childRig.mount_hints.length > 0
      ? childRig.mount_hints
      : (options?.catalogMountHints ?? []);

  if (hints.length > 0) {
    // Collect root rig + all mounted sub-rigs in breadth-first order
    const queue: Array<{ rigPath: string[]; spec: RigSpec }> = [{ rigPath: [], spec: rootSpec }];
    const candidates: Array<{
      rigPath: string[];
      spec: RigSpec;
      isRoot: boolean;
      validParents: Set<string>;
    }> = [];

    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!;
      candidates.push({
        rigPath: current.rigPath,
        spec: current.spec,
        isRoot: current.rigPath.length === 0,
        validParents: new Set(getAllConnectionPoints(current.spec)),
      });
      for (const mount of current.spec.mounts) {
        queue.push({
          rigPath: [...current.rigPath, mount.name],
          spec: mount.rig,
        });
      }
    }

    for (const hint of hints) {
      for (const cand of candidates) {
        if (hint.root_only && !cand.isRoot) continue;
        if (cand.validParents.has(hint.parent)) {
          return {
            targetRigPath: cand.rigPath,
            placement: resolveMountPlacement(cand.spec, childRig, {
              preferredParent: hint.parent,
              isRootTarget: cand.isRoot,
              catalogMountHints: options?.catalogMountHints,
              catalogDefaultMountName: options?.catalogDefaultMountName,
              xyzOverride: options?.xyzOverride,
              rpyOverride: options?.rpyOverride,
            }),
          };
        }
      }
    }
  }

  return {
    targetRigPath: [],
    placement: resolveMountPlacement(rootSpec, childRig, {
      isRootTarget: true,
      catalogMountHints: options?.catalogMountHints,
      catalogDefaultMountName: options?.catalogDefaultMountName,
      xyzOverride: options?.xyzOverride,
      rpyOverride: options?.rpyOverride,
    }),
  };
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
    (childRig.default_mount_name?.trim() || childRig.name);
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

/**
 * Resolves the RigSpec at `rigPath` (`[]` = root rig, `['arm']` = child mount, `['arm', 'wrist']` = depth-2 mount).
 */
export function getRigSpecAtPath(root: RigSpec, rigPath: readonly string[]): RigSpec | null {
  let cur: RigSpec = root;
  for (const seg of rigPath) {
    const mount = cur.mounts.find((m) => m.name === seg);
    if (!mount) return null;
    cur = mount.rig;
  }
  return cur;
}

/**
 * Resolves the RigMount entry at `mountPath` (must be non-empty).
 */
export function getMountAtPath(root: RigSpec, mountPath: readonly string[]): RigMount | null {
  if (mountPath.length === 0) return null;
  let cur: RigSpec = root;
  let found: RigMount | null = null;
  for (const seg of mountPath) {
    found = cur.mounts.find((m) => m.name === seg) ?? null;
    if (!found) return null;
    cur = found.rig;
  }
  return found;
}

/**
 * Returns all direct child mounts whose `parent` frame equals `frameName` on the rig at `rigPath`.
 */
export function getMountsAttachedToFrame(
  root: RigSpec,
  rigPath: readonly string[],
  frameName: string,
): ConnectedMountInfo[] {
  const ownerRig = getRigSpecAtPath(root, rigPath);
  if (!ownerRig) return [];
  return ownerRig.mounts
    .filter((m) => m.parent === frameName)
    .map((mount) => ({
      mount,
      mountPath: [...rigPath, mount.name],
    }));
}

/**
 * Normalizes a TF selection so selecting a mounted sub-rig's root link TF square
 * (e.g. `mid360_base` on `rigPath: ['lidar']`) directly resolves to selecting that mount
 * (`{ kind: 'mount', name: 'lidar', mountPath: ['lidar'] }`).
 */
export function normalizeCrossRigSelection(
  root: RigSpec | null | undefined,
  selection: StudioSelection | null,
): StudioSelection | null {
  if (!root || !selection) return selection;
  if (selection.kind === 'link') {
    const rigPath = selection.rigPath ?? [];
    if (rigPath.length > 0) {
      const subSpec = getRigSpecAtPath(root, rigPath);
      if (subSpec && subSpec.root_link === selection.name) {
        return {
          kind: 'mount',
          name: rigPath[rigPath.length - 1]!,
          mountPath: [...rigPath],
        };
      }
    }
  }
  return selection;
}

/**
 * Resolves the active mount controlled by `selection`, covering both direct `{ kind: 'mount' }`
 * selections and host `{ kind: 'link' }` selections that mount one or more child rigs.
 */
export function resolveActiveMountForSelection(
  root: RigSpec | null | undefined,
  selection: StudioSelection | null,
): ResolvedActiveMount | null {
  if (!root || !selection) return null;
  if (selection.kind === 'mount') {
    const mountPath = getSelectionMountPath(selection);
    const mount = getMountAtPath(root, mountPath);
    if (!mount) return null;
    return {
      mount,
      mountPath,
      allConnectedMounts: [{ mount, mountPath }],
      isHostLink: false,
    };
  }
  if (selection.kind === 'link') {
    const rigPath = selection.rigPath ?? [];
    const connected = getMountsAttachedToFrame(root, rigPath, selection.name);
    if (connected.length > 0) {
      const preferredKey = selection.activeMountPath ? rigPathKey(selection.activeMountPath) : null;
      const active =
        (preferredKey
          ? connected.find((entry) => rigPathKey(entry.mountPath) === preferredKey)
          : undefined) ?? connected[0]!;
      return {
        mount: active.mount,
        mountPath: active.mountPath,
        allConnectedMounts: connected,
        isHostLink: true,
      };
    }
    // Selecting ANY built-in (non-custom) link TF on a mounted sub-rig (e.g. `mid360_link`
    // on a Livox Mid-360) enables rig-level move/rotate gizmo & drag on its mount TF.
    if (rigPath.length > 0) {
      const ownMount = getMountAtPath(root, rigPath);
      if (ownMount) {
        return {
          mount: ownMount,
          mountPath: [...rigPath],
          allConnectedMounts: [{ mount: ownMount, mountPath: [...rigPath] }],
          isHostLink: false,
        };
      }
    }
    return null;
  }
  return null;
}

export function generateUniqueFloorItemName(
  existing: readonly FloorItem[],
  baseName: string,
): string {
  const taken = new Set(existing.map((f) => f.name));
  const cleanBase = sanitizeIdentifier(baseName, 'item');
  if (!taken.has(cleanBase)) return cleanBase;
  let i = 2;
  while (taken.has(`${cleanBase}_${i}`)) i++;
  return `${cleanBase}_${i}`;
}

export function createFloorItem(
  existing: readonly FloorItem[],
  spec: RigSpec,
  options: {
    catalogId?: string;
    name?: string;
    xyz?: Vec3;
    rpy_deg?: Vec3;
  } = {},
): FloorItem {
  const name = generateUniqueFloorItemName(existing, options.name ?? spec.name);
  const usedIds = new Set(existing.map((f) => f.id));
  let id = `floor:${name}`;
  let idx = 2;
  while (usedIds.has(id)) {
    id = `floor:${name}_${idx++}`;
  }
  return {
    id,
    name,
    ...(options.catalogId ? { catalogId: options.catalogId } : {}),
    spec: cloneRigSpec(spec),
    xyz: cleanVec3(options.xyz ?? [0, 0, 0]),
    rpy_deg: cleanVec3(options.rpy_deg ?? [0, 0, 0]),
  };
}

export function updateFloorItem(
  items: readonly FloorItem[],
  id: string,
  patch: { name?: string; xyz?: Vec3; rpy_deg?: Vec3 },
): FloorItem[] {
  return items.map((item) => {
    if (item.id !== id) return item;
    const nextName =
      patch.name !== undefined && patch.name.trim().length > 0
        ? patch.name.trim()
        : item.name;
    return {
      ...item,
      name: nextName,
      xyz: patch.xyz !== undefined ? cleanVec3(patch.xyz) : [...item.xyz],
      rpy_deg: patch.rpy_deg !== undefined ? cleanVec3(patch.rpy_deg) : [...item.rpy_deg],
    };
  });
}

export function removeFloorItem(items: readonly FloorItem[], id: string): FloorItem[] {
  return items.filter((item) => item.id !== id);
}

/**
 * Returns true if reparenting `sourceMountPath` onto a host rig at `targetRigPath`
 * would create a self-mount or ancestor->descendant cycle.
 */
export function wouldCreateMountCycle(
  sourceMountPath: readonly string[],
  targetRigPath: readonly string[],
): boolean {
  if (sourceMountPath.length === 0) return true;
  if (targetRigPath.length < sourceMountPath.length) return false;
  return sourceMountPath.every((seg, i) => targetRigPath[i] === seg);
}

function replaceRigSpecAtPath(
  root: RigSpec,
  rigPath: readonly string[],
  updated: RigSpec,
): RigSpec {
  if (rigPath.length === 0) {
    const next = cloneRigSpec(updated);
    next.links = collectRigLinks(next);
    return next;
  }
  const next = cloneRigSpec(root);
  const parentRig = getRigSpecAtPath(next, rigPath.slice(0, -1));
  const mountName = rigPath[rigPath.length - 1]!;
  if (!parentRig) {
    throw new Error(`Parent rig path "${rigPath.slice(0, -1).join('/')}" not found`);
  }
  const mount = parentRig.mounts.find((m) => m.name === mountName);
  if (!mount) {
    throw new Error(`Mount "${mountName}" not found along path "${rigPath.join('/')}"`);
  }
  mount.rig = cloneRigSpec(updated);
  next.links = collectRigLinks(next);
  return next;
}

export function addCustomFrameAtPath(
  root: RigSpec,
  rigPath: readonly string[],
  options: {
    name?: string;
    parent: string;
    xyz?: Vec3;
    rpy_deg?: Vec3;
  },
): { spec: RigSpec; frame: RigFrame } {
  const targetRig = getRigSpecAtPath(root, rigPath);
  if (!targetRig) {
    throw new Error(`Rig path "${rigPath.join('/')}" not found`);
  }
  const res = addCustomFrame(targetRig, options);
  return {
    spec: replaceRigSpecAtPath(root, rigPath, res.spec),
    frame: res.frame,
  };
}

export function addOpticalFrameAtPath(
  root: RigSpec,
  rigPath: readonly string[],
  options: {
    parent: string;
    name?: string;
  },
): { spec: RigSpec; frame: RigFrame } {
  const targetRig = getRigSpecAtPath(root, rigPath);
  if (!targetRig) {
    throw new Error(`Rig path "${rigPath.join('/')}" not found`);
  }
  const res = addOpticalFrame(targetRig, options);
  return {
    spec: replaceRigSpecAtPath(root, rigPath, res.spec),
    frame: res.frame,
  };
}

export function updateCustomFrameAtPath(
  root: RigSpec,
  rigPath: readonly string[],
  currentName: string,
  patch: TransformPatch,
): { spec: RigSpec; frame: RigFrame } {
  const targetRig = getRigSpecAtPath(root, rigPath);
  if (!targetRig) {
    throw new Error(`Rig path "${rigPath.join('/')}" not found`);
  }
  const res = updateCustomFrame(targetRig, currentName, patch);
  return {
    spec: replaceRigSpecAtPath(root, rigPath, res.spec),
    frame: res.frame,
  };
}

export function removeCustomFrameAtPath(
  root: RigSpec,
  rigPath: readonly string[],
  frameName: string,
): RigSpec {
  const targetRig = getRigSpecAtPath(root, rigPath);
  if (!targetRig) return cloneRigSpec(root);
  const updatedRig = removeCustomFrame(targetRig, frameName);
  return replaceRigSpecAtPath(root, rigPath, updatedRig);
}

export function attachSubRigAtPath(
  root: RigSpec,
  targetRigPath: readonly string[],
  childRig: RigSpec,
  options: {
    name?: string;
    parent: string;
    xyz?: Vec3;
    rpy_deg?: Vec3;
  },
): { spec: RigSpec; mount: RigMount; mountPath: string[] } {
  const targetRig = getRigSpecAtPath(root, targetRigPath);
  if (!targetRig) {
    throw new Error(`Target rig path "${targetRigPath.join('/')}" not found`);
  }
  const res = attachSubRig(targetRig, childRig, options);
  return {
    spec: replaceRigSpecAtPath(root, targetRigPath, res.spec),
    mount: res.mount,
    mountPath: [...targetRigPath, res.mount.name],
  };
}

export function updateMountAtPath(
  root: RigSpec,
  mountPath: readonly string[],
  patch: TransformPatch,
): { spec: RigSpec; mount: RigMount; mountPath: string[] } {
  if (mountPath.length === 0) {
    throw new Error('Cannot update empty mount path');
  }
  const ownerRigPath = mountPath.slice(0, -1);
  const currentName = mountPath[mountPath.length - 1]!;
  const ownerRig = getRigSpecAtPath(root, ownerRigPath);
  if (!ownerRig) {
    throw new Error(`Owner rig path "${ownerRigPath.join('/')}" not found`);
  }
  const res = updateMount(ownerRig, currentName, patch);
  return {
    spec: replaceRigSpecAtPath(root, ownerRigPath, res.spec),
    mount: res.mount,
    mountPath: [...ownerRigPath, res.mount.name],
  };
}

export function updateMountFiducialAtPath(
  root: RigSpec,
  mountPath: readonly string[],
  patch: Partial<FiducialSpec>,
): { spec: RigSpec; mount: RigMount; mountPath: string[] } {
  if (mountPath.length === 0) {
    throw new Error('Cannot update fiducial on empty mount path');
  }
  const next = cloneRigSpec(root);
  const targetMount = getMountAtPath(next, mountPath);
  if (!targetMount) {
    throw new Error(`Mount "${mountPath.join('/')}" not found`);
  }
  const existing = getFiducialSpec(targetMount.rig);
  if (!existing) {
    throw new Error(`Mount "${mountPath.join('/')}" is not a fiducial mount`);
  }
  const merged = normalizeFiducialSpec({
    family: patch.family ?? existing.family,
    tag_id: patch.tag_id ?? existing.tag_id,
    size_m: patch.size_m ?? existing.size_m,
    ...(patch.thickness_m !== undefined
      ? { thickness_m: patch.thickness_m }
      : existing.thickness_m !== undefined
        ? { thickness_m: existing.thickness_m }
        : {}),
    ...(patch.quiet_zone_cells !== undefined
      ? { quiet_zone_cells: patch.quiet_zone_cells }
      : existing.quiet_zone_cells !== undefined
        ? { quiet_zone_cells: existing.quiet_zone_cells }
        : {}),
  });
  targetMount.rig.base = {
    kind: 'fiducial',
    family: merged.family,
    tag_id: merged.tag_id,
    size_m: merged.size_m,
    ...(merged.thickness_m !== undefined ? { thickness_m: merged.thickness_m } : {}),
    ...(merged.quiet_zone_cells !== undefined ? { quiet_zone_cells: merged.quiet_zone_cells } : {}),
  };
  next.links = collectRigLinks(next);
  return {
    spec: next,
    mount: targetMount,
    mountPath: [...mountPath],
  };
}

export function removeMountAtPath(root: RigSpec, mountPath: readonly string[]): RigSpec {
  if (mountPath.length === 0) return cloneRigSpec(root);
  const ownerRigPath = mountPath.slice(0, -1);
  const mountName = mountPath[mountPath.length - 1]!;
  const ownerRig = getRigSpecAtPath(root, ownerRigPath);
  if (!ownerRig) return cloneRigSpec(root);
  const updatedOwner = removeMount(ownerRig, mountName);
  return replaceRigSpecAtPath(root, ownerRigPath, updatedOwner);
}

/**
 * Reparents an existing mounted sub-rig at `sourceMountPath` onto `targetParentFrame`
 * on the host rig at `targetRigPath` (supporting depth >= 2 mounts and preventing cycles).
 */
export function reparentMount(
  root: RigSpec,
  sourceMountPath: readonly string[],
  targetRigPath: readonly string[],
  targetParentFrame: string,
  transform?: { xyz: Vec3; rpy_deg: Vec3 },
): { spec: RigSpec; mount: RigMount; mountPath: string[] } {
  if (sourceMountPath.length === 0) {
    throw new Error('Cannot reparent root rig');
  }
  if (wouldCreateMountCycle(sourceMountPath, targetRigPath)) {
    throw new Error(
      `Cannot mount "${sourceMountPath.join('/')}" onto "${targetRigPath.join('/')}" (cycle)`,
    );
  }

  const next = cloneRigSpec(root);
  const oldOwnerPath = sourceMountPath.slice(0, -1);
  const oldMountName = sourceMountPath[sourceMountPath.length - 1]!;
  const oldOwner = getRigSpecAtPath(next, oldOwnerPath);
  if (!oldOwner) {
    throw new Error(`Source mount owner "${oldOwnerPath.join('/')}" not found`);
  }
  const idx = oldOwner.mounts.findIndex((m) => m.name === oldMountName);
  if (idx === -1) {
    throw new Error(`Source mount "${sourceMountPath.join('/')}" not found`);
  }
  const [detached] = oldOwner.mounts.splice(idx, 1);
  if (!detached) {
    throw new Error(`Source mount "${sourceMountPath.join('/')}" not found`);
  }

  const targetOwner = getRigSpecAtPath(next, targetRigPath);
  if (!targetOwner) {
    throw new Error(`Target host rig "${targetRigPath.join('/')}" not found`);
  }

  const validParents = new Set(getAllConnectionPoints(targetOwner));
  const resolvedParent = validParents.has(targetParentFrame)
    ? targetParentFrame
    : targetOwner.root_link;

  const sameOwner = rigPathKey(oldOwnerPath) === rigPathKey(targetRigPath);
  const resolvedName = sameOwner
    ? detached.name
    : generateUniqueMountName(targetOwner, detached.name);

  const movedMount: RigMount = {
    name: resolvedName,
    parent: resolvedParent,
    xyz: cleanVec3(transform?.xyz ?? [0, 0, 0]),
    rpy_deg: cleanVec3(transform?.rpy_deg ?? [0, 0, 0]),
    rig: detached.rig,
  };
  targetOwner.mounts.push(movedMount);
  next.links = collectRigLinks(next);

  return {
    spec: next,
    mount: movedMount,
    mountPath: [...targetRigPath, movedMount.name],
  };
}

export const DEFAULT_STARTUP_RIG_ENTRY_IDS = {
  base: 'go2_webrtc',
  compute: 'go2_compute',
  lidar: 'mid360',
  respeaker: 'respeaker',
} as const;

export interface DefaultComposedGo2Parts {
  go2: RigSpec;
  compute: RigSpec;
  lidar: RigSpec;
  respeaker: RigSpec;
}

/**
 * Composes the default Studio startup assembly from existing catalog entries:
 * Go2 (`go2_webrtc`) -> `compute` (`go2_compute` on `base`) ->
 * `lidar` (`mid360` on `lidar_mount`) and `respeaker` (`respeaker` on `top_mount`).
 */
export function composeDefaultGo2StartupRig(parts: DefaultComposedGo2Parts): RigSpec {
  const computeWithLidar = attachSubRig(parts.compute, parts.lidar, {
    name: 'lidar',
    parent: 'lidar_mount',
    xyz: [0, 0, 0],
    rpy_deg: [0, 0, 0],
  }).spec;
  const computeComplete = attachSubRig(computeWithLidar, parts.respeaker, {
    name: 'respeaker',
    parent: 'top_mount',
    xyz: [0, 0, 0],
    rpy_deg: [0, 0, 0],
  }).spec;
  return attachSubRig(parts.go2, computeComplete, {
    name: 'compute',
    parent: 'base',
    xyz: [0, 0, 0],
    rpy_deg: [0, 0, 0],
  }).spec;
}

export interface ComposedGo2RealSenseParts {
  go2: RigSpec;
  realsense: RigSpec;
}

/**
 * Composes a Unitree Go2 (WebRTC) with an Intel RealSense D435i mounted on `front_camera`.
 */
export function composeGo2RealSenseRig(
  parts: ComposedGo2RealSenseParts,
  transform?: { xyz?: Vec3; rpy_deg?: Vec3 },
): RigSpec {
  return attachSubRig(parts.go2, parts.realsense, {
    name: 'realsense',
    parent: 'front_camera',
    xyz: transform?.xyz ?? [0, 0, 0.025],
    rpy_deg: transform?.rpy_deg ?? [0, 0, 0],
  }).spec;
}
