import * as THREE from 'three';
import {
  computeFrameTransformsThree,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
} from '../spec/coords';
import type { RigSpec, Vec3 } from '../spec/types';
import { computePrimitiveLinkTransforms } from '../viewer/lineArt';
import {
  getBaseLinks,
  rigPathKey,
  wouldCreateFrameCycle,
  wouldCreateMountCycle,
} from './state';
import { snapDragConnectTransform } from './snapMath';

export type TfVisibilityMode = 'auto' | 'all' | 'off';

export type TfFrameKind = 'root' | 'link' | 'custom';

export type TfFrameProminence = 'primary' | 'auxiliary';

export type TfFrameId = string;

export interface RigRuntimeTfData {
  linkTransforms?: ReadonlyMap<string, THREE.Matrix4>;
  linkParents?: ReadonlyMap<string, string>;
  /** World transform of the rig wrapper (including any active explode offset). */
  worldMatrix: THREE.Matrix4;
}

export interface FloorItemTfInput {
  id: string;
  name: string;
  spec: RigSpec;
  /** World transform of the unattached floor item's root wrapper. */
  worldMatrix: THREE.Matrix4;
  /** Optional runtime TF data keyed by sub-mount path (`''` for the floor item root). */
  runtimeBySubPath?: ReadonlyMap<string, RigRuntimeTfData>;
}

export interface TfFrameNode {
  id: TfFrameId;
  rigPath: string[];
  rigKey: string;
  rigName: string;
  frameName: string;
  /** Non-empty only for TF frames belonging to an unattached floor item. */
  floorItemId?: string;
  /** Display name of the owning unattached floor item, when applicable. */
  floorItemName?: string;
  /** Parent frame name within the same rig, or null for this rig's root_link. */
  parentFrameName: string | null;
  /** Parent TfFrameId within the same rig, or crossRigParentId for mounted rig root. */
  parentId: TfFrameId | null;
  /** Non-null only for a mounted sub-rig's root_link, pointing to the host parent frame. */
  crossRigParentId: TfFrameId | null;
  kind: TfFrameKind;
  prominence: TfFrameProminence;
  /** Frame transform relative to its owning rig's root_link (Three.js Y-up conjugated basis). */
  localMatrix: THREE.Matrix4;
  /** Frame transform in scene world coordinates (Three.js Y-up conjugated basis). */
  worldMatrix: THREE.Matrix4;
  worldPosition: THREE.Vector3;
  worldQuaternion: THREE.Quaternion;
}

export interface TfTreeEdge {
  id: string;
  parentId: TfFrameId;
  childId: TfFrameId;
  rigPath: string[];
  rigKey: string;
  floorItemId?: string;
  isCrossRigMount: boolean;
  mountPath?: string[];
  prominence: TfFrameProminence;
}

export interface TfTreeGraph {
  nodes: TfFrameNode[];
  nodeById: Map<TfFrameId, TfFrameNode>;
  edges: TfTreeEdge[];
  mountEdges: TfTreeEdge[];
  nodesByRigKey: Map<string, TfFrameNode[]>;
  rigKeys: string[];
}

export interface AncestorChainResult {
  nodeIds: Set<TfFrameId>;
  edgeIds: Set<string>;
  orderedNodeIds: TfFrameId[];
  labels: string[];
}

export interface HoverMountConnectionReveal {
  /** Cross-rig mount edges touching the hovered rig (its parent mount + any child mounts). */
  mountEdges: TfTreeEdge[];
  /** Edge IDs of those cross-rig mount edges. */
  mountEdgeIds: Set<string>;
  /**
   * Single connected endpoint TF frame IDs on the *other* rig(s) to reveal alongside
   * the hovered rig's own TF tree — without revealing the rest of the other rig's tree.
   */
  counterpartNodeIds: Set<TfFrameId>;
}

export interface MagneticTetherCandidate {
  hostNode: TfFrameNode;
  distanceMeters: number;
  distanceMm: number;
  snapMode: 'flush' | 'offset';
  hostLabel: string;
  childLabel: string;
  readout: string;
}

export type WireConnectionResolution =
  | {
      kind: 'reparent-mount';
      sourceMountPath: string[];
      targetRigPath: string[];
      targetParentFrame: string;
      xyz: Vec3;
      rpy_deg: Vec3;
    }
  | {
      kind: 'reparent-frame';
      rigPath: string[];
      frameName: string;
      targetParentFrame: string;
    }
  | {
      kind: 'attach-floor-item';
      floorItemId: string;
      targetRigPath: string[];
      targetParentFrame: string;
      xyz: Vec3;
      rpy_deg: Vec3;
    }
  | {
      kind: 'invalid';
      reason: string;
    };

export const FLOOR_RIG_KEY_PREFIX = '__floor__/';

export function makeFloorRigKey(
  floorItemId: string,
  subMountPath?: readonly string[],
): string {
  const sub = subMountPath && subMountPath.length > 0 ? `/${subMountPath.join('/')}` : '';
  return `${FLOOR_RIG_KEY_PREFIX}${floorItemId}${sub}`;
}

export function makeFloorTfFrameId(
  floorItemId: string,
  subMountPath: readonly string[],
  frameName: string,
): TfFrameId {
  return `${makeFloorRigKey(floorItemId, subMountPath)}::${frameName}`;
}

export function isFloorRigKey(rigKey: string | null | undefined): boolean {
  return Boolean(rigKey && rigKey.startsWith(FLOOR_RIG_KEY_PREFIX));
}

const PRIMARY_LINK_PATTERN =
  /(^|[._-])(base|root|trunk|torso|body|chassis|head|upper|lower|camera|cam|optical|lidar|mid360|radar|imu|gps|gnss|sensor|mount|bracket|mast|wrist|hand|tcp|ee|end_effector|gripper|tool|flange|link0|link7|link8|payload)($|[._-])/i;

const AUXILIARY_LINK_PATTERN =
  /(hip|thigh|calf|calflower|foot|toe|knee|ankle|shin|wheel|tire|caster|rotor|propeller|prop|blade|finger|knuckle|motor|bearing|dummy)/i;

export function makeTfFrameId(rigPath: readonly string[], frameName: string): TfFrameId {
  return `${rigPathKey(rigPath)}::${frameName}`;
}

export function parseTfFrameId(id: TfFrameId): { rigPath: string[]; frameName: string } {
  const sep = id.indexOf('::');
  if (sep === -1) {
    return { rigPath: [], frameName: id };
  }
  const rigPart = id.slice(0, sep);
  const frameName = id.slice(sep + 2);
  return {
    rigPath: rigPart.length > 0 ? rigPart.split('/') : [],
    frameName,
  };
}

export function formatQualifiedFrameLabel(rigPath: readonly string[], frameName: string): string {
  return rigPath.length === 0 ? frameName : `${rigPath.join('.')}.${frameName}`;
}

/**
 * Classifies a TF frame's prominence for Auto mode so dense kinematic rigs (e.g. quadrupeds
 * with 32+ leg/rotor links) keep key/sensor/attachment/custom frames crisp while dimming
 * auxiliary kinematic links.
 */
export function classifyTfFrameProminence(params: {
  frameName: string;
  kind: TfFrameKind;
  hasAttachedChild: boolean;
  totalLinkCount: number;
}): TfFrameProminence {
  if (params.kind === 'root' || params.kind === 'custom' || params.hasAttachedChild) {
    return 'primary';
  }
  if (AUXILIARY_LINK_PATTERN.test(params.frameName)) {
    return 'auxiliary';
  }
  if (PRIMARY_LINK_PATTERN.test(params.frameName)) {
    return 'primary';
  }
  return params.totalLinkCount <= 8 ? 'primary' : 'auxiliary';
}

function collectPrimitiveJointParents(spec: RigSpec): Map<string, string> {
  const map = new Map<string, string>();
  if (spec.base.kind === 'primitives' && spec.base.joints) {
    for (const joint of spec.base.joints) {
      if (joint.child && joint.parent && joint.child !== joint.parent) {
        map.set(joint.child, joint.parent);
      }
    }
  }
  return map;
}

/**
 * Builds the complete multi-rig 3D TF tree graph across the root rig, all mounted
 * sub-rigs (supporting arbitrary mount depth >= 2), and any unattached floor items.
 */
export function buildTfTreeGraph(
  rootSpec: RigSpec | null,
  rigRuntimeMap?: ReadonlyMap<string, RigRuntimeTfData>,
  floorItems?: readonly FloorItemTfInput[],
): TfTreeGraph {
  const nodes: TfFrameNode[] = [];
  const nodeById = new Map<TfFrameId, TfFrameNode>();
  const edges: TfTreeEdge[] = [];
  const mountEdges: TfTreeEdge[] = [];
  const nodesByRigKey = new Map<string, TfFrameNode[]>();
  const rigKeys: string[] = [];

  interface FloorVisitContext {
    id: string;
    name: string;
    runtimeBySubPath?: ReadonlyMap<string, RigRuntimeTfData>;
  }

  const visitRig = (
    spec: RigSpec,
    rigPath: string[],
    parentRigWorldMatrix: THREE.Matrix4,
    hostParentFrameId: TfFrameId | null,
    mountLocalMatrix?: THREE.Matrix4,
    floorCtx?: FloorVisitContext,
  ): void => {
    const subKey = rigPathKey(rigPath);
    const key = floorCtx ? makeFloorRigKey(floorCtx.id, rigPath) : subKey;
    rigKeys.push(key);
    const runtime = floorCtx
      ? floorCtx.runtimeBySubPath?.get(subKey)
      : rigRuntimeMap?.get(subKey);

    const rigWorldMatrix = runtime
      ? runtime.worldMatrix.clone()
      : mountLocalMatrix
        ? parentRigWorldMatrix.clone().multiply(mountLocalMatrix)
        : parentRigWorldMatrix.clone();

    const makeId = (path: readonly string[], frame: string): TfFrameId =>
      floorCtx ? makeFloorTfFrameId(floorCtx.id, path, frame) : makeTfFrameId(path, frame);

    const baseLinkTransforms =
      runtime?.linkTransforms ??
      (spec.base.kind === 'primitives' ? computePrimitiveLinkTransforms(spec) : undefined);
    const localFrameMap = computeFrameTransformsThree(spec, baseLinkTransforms);
    const baseLinks = getBaseLinks(spec);
    const customFrameMap = new Map(spec.frames.map((f) => [f.name, f]));

    // Combine GLB link parents with primitive joint parents
    const mergedLinkParents = new Map<string, string>(collectPrimitiveJointParents(spec));
    if (runtime?.linkParents) {
      for (const [child, parent] of runtime.linkParents) {
        if (!mergedLinkParents.has(child)) {
          mergedLinkParents.set(child, parent);
        }
      }
    }

    // Track which frames have custom child frames or child mounts attached to them
    const attachedParents = new Set<string>();
    for (const frame of spec.frames) {
      attachedParents.add(frame.parent);
    }
    for (const mount of spec.mounts) {
      attachedParents.add(mount.parent);
    }

    const orderedNames: string[] = [];
    const seen = new Set<string>();
    const addName = (name: string) => {
      if (name && !seen.has(name)) {
        seen.add(name);
        orderedNames.push(name);
      }
    };
    addName(spec.root_link);
    for (const lnk of baseLinks) addName(lnk);
    for (const frame of spec.frames) addName(frame.name);

    const totalLinkCount = baseLinks.length;
    const rigNodes: TfFrameNode[] = [];

    for (const frameName of orderedNames) {
      const id = makeId(rigPath, frameName);
      const isRoot = frameName === spec.root_link;
      const customFrame = customFrameMap.get(frameName);
      const kind: TfFrameKind = customFrame ? 'custom' : isRoot ? 'root' : 'link';

      let parentFrameName: string | null = null;
      if (customFrame) {
        parentFrameName = seen.has(customFrame.parent) ? customFrame.parent : spec.root_link;
      } else if (!isRoot) {
        const rawParent = mergedLinkParents.get(frameName);
        if (rawParent && rawParent !== frameName && seen.has(rawParent)) {
          parentFrameName = rawParent;
        } else {
          parentFrameName = spec.root_link;
        }
      }

      const crossRigParentId = isRoot ? hostParentFrameId : null;
      const parentId = isRoot
        ? crossRigParentId
        : parentFrameName
          ? makeId(rigPath, parentFrameName)
          : null;

      const localMatrix =
        localFrameMap.get(frameName)?.clone() ?? new THREE.Matrix4().identity();
      const worldMatrix = rigWorldMatrix.clone().multiply(localMatrix);
      const worldPosition = new THREE.Vector3();
      const worldQuaternion = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      worldMatrix.decompose(worldPosition, worldQuaternion, scale);

      const prominence = classifyTfFrameProminence({
        frameName,
        kind,
        hasAttachedChild: attachedParents.has(frameName),
        totalLinkCount,
      });

      const node: TfFrameNode = {
        id,
        rigPath: [...rigPath],
        rigKey: key,
        rigName: spec.name,
        frameName,
        ...(floorCtx ? { floorItemId: floorCtx.id, floorItemName: floorCtx.name } : {}),
        parentFrameName,
        parentId,
        crossRigParentId,
        kind,
        prominence,
        localMatrix,
        worldMatrix,
        worldPosition,
        worldQuaternion,
      };
      nodes.push(node);
      nodeById.set(id, node);
      rigNodes.push(node);
    }

    nodesByRigKey.set(key, rigNodes);

    // Emit intra-rig edges (parent -> child)
    for (const node of rigNodes) {
      if (!node.parentFrameName || !node.parentId || node.crossRigParentId) continue;
      const parentNode = nodeById.get(node.parentId);
      if (!parentNode) continue;
      const edgeProminence: TfFrameProminence =
        node.prominence === 'primary' && parentNode.prominence === 'primary'
          ? 'primary'
          : 'auxiliary';
      edges.push({
        id: `${node.parentId}->${node.id}`,
        parentId: node.parentId,
        childId: node.id,
        rigPath: [...rigPath],
        rigKey: key,
        ...(floorCtx ? { floorItemId: floorCtx.id } : {}),
        isCrossRigMount: false,
        prominence: edgeProminence,
      });
    }

    // Recurse into child mounts (depth >= 1, depth >= 2, ...)
    for (const mount of spec.mounts) {
      const childPath = [...rigPath, mount.name];
      const hostFrameId = makeId(
        rigPath,
        seen.has(mount.parent) ? mount.parent : spec.root_link,
      );
      const hostFrameNode = nodeById.get(hostFrameId);
      const hostFrameWorldMat = hostFrameNode
        ? hostFrameNode.worldMatrix.clone()
        : rigWorldMatrix.clone();
      const mountLocal = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);

      visitRig(mount.rig, childPath, hostFrameWorldMat, hostFrameId, mountLocal, floorCtx);

      const childRootId = makeId(childPath, mount.rig.root_link);
      mountEdges.push({
        id: `${hostFrameId}->${childRootId}`,
        parentId: hostFrameId,
        childId: childRootId,
        rigPath: childPath,
        rigKey: floorCtx ? makeFloorRigKey(floorCtx.id, childPath) : rigPathKey(childPath),
        ...(floorCtx ? { floorItemId: floorCtx.id } : {}),
        isCrossRigMount: true,
        mountPath: childPath,
        prominence: 'primary',
      });
    }
  };

  if (rootSpec) {
    visitRig(rootSpec, [], new THREE.Matrix4().identity(), null);
  }

  if (floorItems) {
    for (const fi of floorItems) {
      visitRig(fi.spec, [], fi.worldMatrix.clone(), null, undefined, {
        id: fi.id,
        name: fi.name,
        runtimeBySubPath: fi.runtimeBySubPath,
      });
    }
  }

  return {
    nodes,
    nodeById,
    edges,
    mountEdges,
    nodesByRigKey,
    rigKeys,
  };
}

/**
 * Computes the full ancestor chain (`root -> ... -> targetFrameId`) for highlighting
 * both TF frame squares and dashed edges (including across mount boundaries).
 */
export function computeAncestorChain(
  graph: TfTreeGraph,
  targetFrameId: TfFrameId | null,
): AncestorChainResult {
  const nodeIds = new Set<TfFrameId>();
  const edgeIds = new Set<string>();
  const orderedReverse: TfFrameId[] = [];
  const labelsReverse: string[] = [];

  if (!targetFrameId) {
    return { nodeIds, edgeIds, orderedNodeIds: [], labels: [] };
  }

  let cur = graph.nodeById.get(targetFrameId) ?? null;
  while (cur && !nodeIds.has(cur.id)) {
    nodeIds.add(cur.id);
    orderedReverse.push(cur.id);
    labelsReverse.push(formatQualifiedFrameLabel(cur.rigPath, cur.frameName));

    if (cur.parentId && graph.nodeById.has(cur.parentId)) {
      edgeIds.add(`${cur.parentId}->${cur.id}`);
      cur = graph.nodeById.get(cur.parentId) ?? null;
    } else {
      cur = null;
    }
  }

  return {
    nodeIds,
    edgeIds,
    orderedNodeIds: orderedReverse.reverse(),
    labels: labelsReverse.reverse(),
  };
}

/**
 * Computes which rig keys should display their 3D TF trees given the current visibility mode,
 * selected/active rig, hovered rig, and any rigs currently involved in a drag or wire-connect gesture.
 */
export function computeVisibleTfRigKeys(
  mode: TfVisibilityMode,
  activeRigKey: string | null,
  allRigKeys: readonly string[],
  connectingRigKeys?: readonly string[],
  hoveredRigKey?: string | null,
): Set<string> {
  const visible = new Set<string>();
  const hasConnecting = Boolean(connectingRigKeys && connectingRigKeys.length > 0);

  if (mode === 'off') {
    if (hasConnecting) {
      for (const k of connectingRigKeys!) visible.add(k);
    }
    return visible;
  }

  if (mode === 'all') {
    for (const k of allRigKeys) visible.add(k);
    return visible;
  }

  // Auto mode: show explicitly selected rig, currently hovered rig, and active drag/wire rigs.
  // When idle (no selection, no hover, no connecting gesture), keep the scene uncluttered.
  if (activeRigKey !== null && allRigKeys.includes(activeRigKey)) {
    visible.add(activeRigKey);
  }
  if (
    hoveredRigKey !== undefined &&
    hoveredRigKey !== null &&
    allRigKeys.includes(hoveredRigKey)
  ) {
    visible.add(hoveredRigKey);
  }
  if (hasConnecting) {
    for (const k of connectingRigKeys!) {
      if (allRigKeys.includes(k)) {
        visible.add(k);
      }
    }
  }
  return visible;
}

/**
 * Computes every cross-rig mount edge touching `hoveredRigKey` (both its parent mount
 * `host_parent_frame -> hovered_rig.root` if it is a mounted sub-rig, AND any direct
 * child mounts `hovered_rig.attach_frame -> child_rig.root` attached to it), together
 * with the single counterpart endpoint TF frame ID on the *other* rig for each edge.
 */
export function computeHoverMountConnections(
  graph: TfTreeGraph,
  hoveredRigKey: string | null,
): HoverMountConnectionReveal {
  const mountEdges: TfTreeEdge[] = [];
  const mountEdgeIds = new Set<string>();
  const counterpartNodeIds = new Set<TfFrameId>();

  if (hoveredRigKey === null) {
    return { mountEdges, mountEdgeIds, counterpartNodeIds };
  }

  for (const mEdge of graph.mountEdges) {
    const pNode = graph.nodeById.get(mEdge.parentId);
    const cNode = graph.nodeById.get(mEdge.childId);
    if (!pNode || !cNode) continue;

    if (pNode.rigKey === hoveredRigKey) {
      mountEdges.push(mEdge);
      mountEdgeIds.add(mEdge.id);
      counterpartNodeIds.add(cNode.id);
    } else if (cNode.rigKey === hoveredRigKey) {
      mountEdges.push(mEdge);
      mountEdgeIds.add(mEdge.id);
      counterpartNodeIds.add(pNode.id);
    }
  }

  return { mountEdges, mountEdgeIds, counterpartNodeIds };
}

/**
 * Finds the closest eligible TF frame on any host rig (blocking self/descendant cycles)
 * for magnetic tether preview & flush-vs-offset snap release.
 */
export function findMagneticTetherCandidate(params: {
  draggedRootWorldPos: THREE.Vector3;
  draggedRigLabel: string;
  draggedRootFrameName: string;
  sourceMountPath: readonly string[] | null;
  candidateNodes: readonly TfFrameNode[];
  tetherRadiusMeters: number;
  flushSnapRadiusMeters: number;
  altKey: boolean;
  preferPrimaryBonusMeters?: number;
}): MagneticTetherCandidate | null {
  const primaryBonus = params.preferPrimaryBonusMeters ?? 0.015;
  let bestNode: TfFrameNode | null = null;
  let bestScore = Infinity;
  let bestDistance = Infinity;

  for (const node of params.candidateNodes) {
    if (node.floorItemId) {
      continue;
    }
    if (
      params.sourceMountPath !== null &&
      wouldCreateMountCycle(params.sourceMountPath, node.rigPath)
    ) {
      continue;
    }

    const dist = params.draggedRootWorldPos.distanceTo(node.worldPosition);
    if (dist > params.tetherRadiusMeters) continue;

    // Slight tie-break bonus so primary attachment frames beat nearby auxiliary rotors/hips
    const score = dist - (node.prominence === 'primary' ? primaryBonus : 0);
    if (score < bestScore) {
      bestScore = score;
      bestDistance = dist;
      bestNode = node;
    }
  }

  if (!bestNode) return null;

  const distanceMm = Math.round(bestDistance * 1000);
  const snapMode: 'flush' | 'offset' =
    !params.altKey && bestDistance <= params.flushSnapRadiusMeters ? 'flush' : 'offset';

  const hostLabel = formatQualifiedFrameLabel(bestNode.rigPath, bestNode.frameName);
  const childLabel = `${params.draggedRigLabel}.${params.draggedRootFrameName}`;
  const readout =
    snapMode === 'flush'
      ? `SNAP · ${hostLabel}`
      : `SNAP · ${hostLabel} (${distanceMm}mm)`;

  return {
    hostNode: bestNode,
    distanceMeters: bestDistance,
    distanceMm,
    snapMode,
    hostLabel,
    childLabel,
    readout,
  };
}

function round5(n: number): number {
  const r = Math.round(n * 1e5) / 1e5;
  return Math.abs(r) < 1e-9 ? 0 : r;
}

/**
 * Computes canonical `rig.spec.v1` mount transform (`xyz`, `rpy_deg`) in the host parent frame's
 * ROS Z-up coordinate system from world Three.js matrices.
 *
 * - `snapMode === 'flush'`: snaps flush to `[0, 0, 0] / [0, 0, 0]`.
 * - `snapMode === 'offset'`: preserves spatial offset `xyz` and (unless `bypassSnap` is true)
 *   magnetically snaps orientation to a relative or world right angle only when within ±6°
 *   geodesic angle, leaving deliberate tilts untouched.
 */
export function computeMountedTransformFromWorld(
  hostFrameWorldMatrix: THREE.Matrix4,
  childWorldMatrix: THREE.Matrix4,
  snapMode: 'flush' | 'offset',
  options?: { bypassSnap?: boolean },
): { xyz: Vec3; rpy_deg: Vec3 } {
  const res = snapDragConnectTransform({
    hostFrameWorldMatrix,
    childWorldMatrix,
    snapMode,
    bypassSnap: options?.bypassSnap,
  });
  return {
    xyz: res.xyz,
    rpy_deg: res.rpy_deg,
  };
}

/**
 * Resolves a precision frame-to-frame wire connection between `sourceFrameId` and `targetFrameId`.
 * Produces a canonical `mount(child, at=parent_frame, xyz, rpy)` reparenting action (supporting
 * depth >= 2 mounts and preventing self/descendant cycles) or same-rig custom frame reparenting.
 */
export function resolveWireConnection(
  spec: RigSpec,
  graph: TfTreeGraph,
  sourceFrameId: TfFrameId,
  targetFrameId: TfFrameId,
): WireConnectionResolution {
  if (sourceFrameId === targetFrameId) {
    return { kind: 'invalid', reason: 'Cannot connect a frame to itself' };
  }
  const source = graph.nodeById.get(sourceFrameId);
  const target = graph.nodeById.get(targetFrameId);
  if (!source || !target) {
    return { kind: 'invalid', reason: 'Source or target TF frame not found' };
  }

  // Unattached floor item <-> host rig connection: attach the floor item onto the host rig frame
  if (source.floorItemId || target.floorItemId) {
    if (source.floorItemId && target.floorItemId) {
      return {
        kind: 'invalid',
        reason: 'Connect a floor item frame to a host rig frame to attach it',
      };
    }
    const floorNode = source.floorItemId ? source : target;
    const hostNode = source.floorItemId ? target : source;
    const floorItemId = floorNode.floorItemId!;

    let xyz: Vec3 = [0, 0, 0];
    let rpy_deg: Vec3 = [0, 0, 0];
    const isFloorRoot = floorNode.rigPath.length === 0 && floorNode.kind === 'root';
    if (!isFloorRoot) {
      const floorRootKey = makeFloorRigKey(floorItemId);
      const floorRootNode = graph.nodesByRigKey.get(floorRootKey)?.find((n) => n.kind === 'root');
      const relMat = floorRootNode
        ? floorRootNode.worldMatrix.clone().invert().multiply(floorNode.worldMatrix)
        : floorNode.localMatrix.clone();
      const invRel = relMat.invert();
      const tf = threeMatrixToRosTransform(invRel);
      xyz = [round5(tf.xyz[0]), round5(tf.xyz[1]), round5(tf.xyz[2])];
      rpy_deg = [round5(tf.rpy_deg[0]), round5(tf.rpy_deg[1]), round5(tf.rpy_deg[2])];
    }

    return {
      kind: 'attach-floor-item',
      floorItemId,
      targetRigPath: [...hostNode.rigPath],
      targetParentFrame: hostNode.frameName,
      xyz,
      rpy_deg,
    };
  }

  // Same rig: allow reparenting a custom TF frame cleanly (with cycle check)
  if (source.rigKey === target.rigKey) {
    if (source.kind === 'custom') {
      const ownerSpec = resolveOwnerSpec(spec, source.rigPath);
      if (ownerSpec && !wouldCreateFrameCycle(ownerSpec, source.frameName, target.frameName)) {
        return {
          kind: 'reparent-frame',
          rigPath: [...source.rigPath],
          frameName: source.frameName,
          targetParentFrame: target.frameName,
        };
      }
      return {
        kind: 'invalid',
        reason: `Cannot parent "${source.frameName}" under "${target.frameName}" (cycle)`,
      };
    }
    return {
      kind: 'invalid',
      reason: 'Select a frame on another rig to connect rigs',
    };
  }

  // Cross-rig connection:
  // If source is on a mounted sub-rig, reparent source's rig onto target's frame (unless cycle).
  // If source is on root rig and target is on a mounted sub-rig, reparent target's rig onto source's frame!
  let childNode: TfFrameNode;
  let hostNode: TfFrameNode;

  if (source.rigPath.length > 0 && !wouldCreateMountCycle(source.rigPath, target.rigPath)) {
    childNode = source;
    hostNode = target;
  } else if (target.rigPath.length > 0 && !wouldCreateMountCycle(target.rigPath, source.rigPath)) {
    childNode = target;
    hostNode = source;
  } else {
    return {
      kind: 'invalid',
      reason: `Cannot connect "${source.rigName}" to "${target.rigName}" (would create a cycle)`,
    };
  }

  // Align `childNode` flush with `hostNode`:
  // T_world(childNode) = T_world(hostNode) * T_mount * T_local(childNode)
  // => T_mount = T_local(childNode)^-1 (identity when childNode is child rig's root_link!)
  const isChildRoot = childNode.kind === 'root';
  let xyz: Vec3 = [0, 0, 0];
  let rpy_deg: Vec3 = [0, 0, 0];
  if (!isChildRoot) {
    const invLocal = childNode.localMatrix.clone().invert();
    const tf = threeMatrixToRosTransform(invLocal);
    xyz = [round5(tf.xyz[0]), round5(tf.xyz[1]), round5(tf.xyz[2])];
    rpy_deg = [round5(tf.rpy_deg[0]), round5(tf.rpy_deg[1]), round5(tf.rpy_deg[2])];
  }

  return {
    kind: 'reparent-mount',
    sourceMountPath: [...childNode.rigPath],
    targetRigPath: [...hostNode.rigPath],
    targetParentFrame: hostNode.frameName,
    xyz,
    rpy_deg,
  };
}

function resolveOwnerSpec(root: RigSpec, rigPath: readonly string[]): RigSpec | null {
  let cur: RigSpec = root;
  for (const seg of rigPath) {
    const m = cur.mounts.find((item) => item.name === seg);
    if (!m) return null;
    cur = m.rig;
  }
  return cur;
}
