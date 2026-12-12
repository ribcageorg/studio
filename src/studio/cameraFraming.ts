import * as THREE from 'three';

/**
 * Target viewport fill ratio along the limiting screen dimension for Home framing.
 * Applied to the true projected mesh silhouette (~95% fill leaves ~2.5% margin per edge
 * on the limiting axis so CAD/line-art contour strokes and anti-aliasing never clip).
 */
export const HOME_TARGET_FILL_RATIO = 0.95;

/** Maximum allowed absolute NDC coordinate for any corner in legacy box-centered Perspective framing. */
export const HOME_MAX_PERSP_CORNER_NDC = 0.97;

/** Tiny numerical guard for degenerate zero-volume bounds (replaces legacy 0.32 m floor). */
export const MIN_FRAMING_HALF_EXTENT = 1e-3;

/** Exact point storage cutoff; larger meshes use a conservative 512-slice depth envelope. */
const EXACT_POINT_LIMIT = 4096;
const DEPTH_ENVELOPE_BINS = 512;

export interface CameraBasis {
  /** Camera right unit vector (+X in camera space). */
  right: THREE.Vector3;
  /** Camera up unit vector (+Y in camera space). */
  up: THREE.Vector3;
  /** Unit vector from target toward camera (+Z in Three.js camera space; -forward). */
  viewDir: THREE.Vector3;
}

export interface ProjectedBoxFramingInput {
  box: THREE.Box3;
  aspect: number;
  azimuth: number;
  elevation: number;
  fovDeg: number;
  targetFill?: number;
}

export interface ProjectedBoxFramingResult {
  /** Optically centered target in Orthographic projection (and box center for legacy box framing). */
  center: THREE.Vector3;
  /** Optically centered target in Perspective projection (shifted in the camera plane so min/max NDC are symmetric). */
  perspCenter: THREE.Vector3;
  halfSize: THREE.Vector3;
  boundingSphereRadius: number;
  /** Projected half-extents of the silhouette/AABB in the camera view basis. */
  projHalfW: number;
  projHalfH: number;
  projHalfD: number;
  /** Orthographic frustum half-height (at zoom = 1) achieving targetFill on the limiting axis. */
  orthoHalfH: number;
  /** Perspective camera distance from perspCenter (at zoom = 1) achieving targetFill on the limiting axis. */
  perspDistance: number;
  /** Safe orthographic camera orbit radius along the view axis. */
  orthoDistance: number;
  /** Recommended clipping planes for Ortho & Perspective across tiny sensors and large scenes. */
  orthoNear: number;
  orthoFar: number;
  perspNear: number;
  perspFar: number;
}

export interface ProjectedScreenCoverage {
  minNdcX: number;
  maxNdcX: number;
  minNdcY: number;
  maxNdcY: number;
  /** Center of projected silhouette/AABB bounds in NDC (0, 0 is viewport center). */
  projectedCenterNdc: { x: number; y: number };
  /** Projected position of the geometric AABB center in NDC (0, 0 is viewport center). */
  boxCenterNdc: { x: number; y: number };
  /** Horizontal fill ratio of viewport width: (maxNdcX - minNdcX) / 2. */
  fillX: number;
  /** Vertical fill ratio of viewport height: (maxNdcY - minNdcY) / 2. */
  fillY: number;
  /** Fill ratio along the limiting viewport dimension: max(fillX, fillY). */
  limitingFill: number;
  /** True when all projected vertices / AABB corners project inside the [-1, 1] NDC clip cube. */
  allCornersInView: boolean;
}

export interface FramingMeshSource {
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  matrixWorld: THREE.Matrix4;
  /** Optional world-space translation offset (e.g. collapsed/exploded sub-rig delta). */
  offset?: THREE.Vector3;
  /** Optional cached local bounding box for fast initial depth range estimation. */
  localBoundingBox?: THREE.Box3 | null;
}

/**
 * Compact view-space projected silhouette summary for a fixed camera orientation `(azimuth, elevation)`.
 * Enables O(1) exact recomputation of Ortho and Perspective framing across viewport aspect resizes
 * without re-scanning high-poly mesh vertex buffers.
 */
export interface ProjectedViewProfile {
  azimuth: number;
  elevation: number;
  vertexCount: number;
  worldBox: THREE.Box3;
  minU: number;
  maxU: number;
  minW: number;
  maxW: number;
  minD: number;
  maxD: number;
  /**
   * When `exact === true`, `sampleCount` holds every exact vertex `(u, w, d)`.
   * When `exact === false`, `sampleCount` holds packed non-empty conservative depth slices
   * with `(uMin, uMax, wMin, wMax)` and upper depth bound `dHi` guaranteeing zero clipping.
   */
  exact: boolean;
  sampleCount: number;
  sampleD: Float32Array;
  sampleUMin: Float32Array;
  sampleUMax: Float32Array;
  sampleWMin: Float32Array;
  sampleWMax: Float32Array;
}

export interface ProjectedProfileFramingInput {
  profile: ProjectedViewProfile;
  aspect: number;
  fovDeg: number;
  targetFill?: number;
}

export interface ProjectedPointsFramingInput {
  points: readonly THREE.Vector3[] | Float32Array;
  aspect: number;
  azimuth: number;
  elevation: number;
  fovDeg: number;
  targetFill?: number;
}

/**
 * Computes the orthonormal right-handed Three.js camera basis for an orbit camera at
 * `(azimuth, elevation)` looking at `target` with world-up `(0, 1, 0)`.
 * Matches `StudioViewport.updateCameraTransform()`.
 */
export function computeCameraBasis(azimuth: number, elevation: number): CameraBasis {
  const cosEl = Math.cos(elevation);
  const sinEl = Math.sin(elevation);
  const cosAz = Math.cos(azimuth);
  const sinAz = Math.sin(azimuth);

  const viewDir = new THREE.Vector3(cosEl * cosAz, sinEl, cosEl * sinAz).normalize();
  const right = new THREE.Vector3(sinAz, 0, -cosAz).normalize();
  const up = new THREE.Vector3(-sinEl * cosAz, cosEl, -sinEl * sinAz).normalize();
  return { right, up, viewDir };
}

function isFramingMeshCandidate(obj: THREE.Object3D): obj is THREE.Mesh {
  if (!(obj as THREE.Mesh).isMesh) return false;
  // Skip duplicate structural wireframe overlay meshes (they share exact geometry with `fill`).
  if (obj.userData?.partRole === 'wireframe') return false;
  const geo = (obj as THREE.Mesh).geometry;
  if (!geo) return false;
  const pos = geo.getAttribute('position');
  return Boolean(pos && pos.count > 0);
}

/**
 * Collects visible rig meshes from a list of root Object3Ds, skipping hidden subtrees,
 * non-mesh helpers/lines/sprites, and duplicate wireframe overlays.
 */
export function collectVisibleRigMeshSources(
  roots: readonly THREE.Object3D[],
  offset?: THREE.Vector3,
): FramingMeshSource[] {
  const sources: FramingMeshSource[] = [];
  const clonedOffset = offset && offset.lengthSq() > 0 ? offset.clone() : undefined;

  const visit = (obj: THREE.Object3D): void => {
    if (!obj.visible) return;
    if (isFramingMeshCandidate(obj)) {
      const geo = obj.geometry;
      const pos = geo.getAttribute('position') as
        | THREE.BufferAttribute
        | THREE.InterleavedBufferAttribute;
      if (!geo.boundingBox) {
        geo.computeBoundingBox();
      }
      sources.push({
        position: pos,
        matrixWorld: obj.matrixWorld,
        offset: clonedOffset,
        localBoundingBox: geo.boundingBox,
      });
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i]!);
    }
  };

  for (let i = 0; i < roots.length; i += 1) {
    visit(roots[i]!);
  }
  return sources;
}

/**
 * Computes a tight world-space AABB strictly over visible rig mesh vertices
 * (ignoring hidden objects, wireframe overlays, lines, and helper objects).
 */
export function computeVisibleMeshesBounds(roots: readonly THREE.Object3D[]): THREE.Box3 {
  const box = new THREE.Box3();
  const sources = collectVisibleRigMeshSources(roots);
  if (sources.length === 0) return box;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    const pos = src.position;
    const e = src.matrixWorld.elements;
    const m0 = e[0]!, m1 = e[1]!, m2 = e[2]!;
    const m4 = e[4]!, m5 = e[5]!, m6 = e[6]!;
    const m8 = e[8]!, m9 = e[9]!, m10 = e[10]!;
    const ox = e[12]! + (src.offset ? src.offset.x : 0);
    const oy = e[13]! + (src.offset ? src.offset.y : 0);
    const oz = e[14]! + (src.offset ? src.offset.z : 0);

    const isDirect =
      !(pos as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
      pos.itemSize === 3 &&
      !pos.normalized &&
      pos.array instanceof Float32Array;

    if (isDirect) {
      const arr = pos.array as Float32Array;
      const len = pos.count * 3;
      for (let i = 0; i < len; i += 3) {
        const vx = arr[i]!;
        const vy = arr[i + 1]!;
        const vz = arr[i + 2]!;
        const wx = m0 * vx + m4 * vy + m8 * vz + ox;
        const wy = m1 * vx + m5 * vy + m9 * vz + oy;
        const wz = m2 * vx + m6 * vy + m10 * vz + oz;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      }
    } else {
      for (let i = 0; i < pos.count; i += 1) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        const wx = m0 * vx + m4 * vy + m8 * vz + ox;
        const wy = m1 * vx + m5 * vy + m9 * vz + oy;
        const wz = m2 * vx + m6 * vy + m10 * vz + oz;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      }
    }
  }

  if (Number.isFinite(minX)) {
    box.min.set(minX, minY, minZ);
    box.max.set(maxX, maxY, maxZ);
  }
  return box;
}

interface ProfileAccumulator {
  azimuth: number;
  elevation: number;
  basis: CameraBasis;
  exact: boolean;
  vertexCount: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  minU: number;
  maxU: number;
  minW: number;
  maxW: number;
  minD: number;
  maxD: number;
  // Exact mode buffers
  uList: number[];
  wList: number[];
  dList: number[];
  // Depth-binned conservative outer envelope buffers
  boundMinD: number;
  boundMaxD: number;
  invBinWidth: number;
  binWidth: number;
  binCount: number;
  binPopulated: Uint8Array;
  binUMin: Float32Array;
  binUMax: Float32Array;
  binWMin: Float32Array;
  binWMax: Float32Array;
  binDMax: Float32Array;
}

function estimateDepthBoundsFromSources(
  sources: readonly FramingMeshSource[],
  viewDir: THREE.Vector3,
): { minD: number; maxD: number; totalVertices: number } {
  let minD = Infinity;
  let maxD = -Infinity;
  let totalVertices = 0;
  const dx = viewDir.x;
  const dy = viewDir.y;
  const dz = viewDir.z;

  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    totalVertices += src.position.count;
    const lb = src.localBoundingBox;
    if (!lb || lb.isEmpty()) continue;

    const e = src.matrixWorld.elements;
    const d0 = dx * e[0]! + dy * e[1]! + dz * e[2]!;
    const d1 = dx * e[4]! + dy * e[5]! + dz * e[6]!;
    const d2 = dx * e[8]! + dy * e[9]! + dz * e[10]!;
    const dc =
      dx * (e[12]! + (src.offset ? src.offset.x : 0)) +
      dy * (e[13]! + (src.offset ? src.offset.y : 0)) +
      dz * (e[14]! + (src.offset ? src.offset.z : 0));

    const cx = 0.5 * (lb.min.x + lb.max.x);
    const cy = 0.5 * (lb.min.y + lb.max.y);
    const cz = 0.5 * (lb.min.z + lb.max.z);
    const hx = 0.5 * (lb.max.x - lb.min.x);
    const hy = 0.5 * (lb.max.y - lb.min.y);
    const hz = 0.5 * (lb.max.z - lb.min.z);

    const centerD = d0 * cx + d1 * cy + d2 * cz + dc;
    const halfD = Math.abs(d0) * hx + Math.abs(d1) * hy + Math.abs(d2) * hz;
    if (Number.isFinite(centerD) && Number.isFinite(halfD)) {
      const lo = centerD - halfD;
      const hi = centerD + halfD;
      if (lo < minD) minD = lo;
      if (hi > maxD) maxD = hi;
    }
  }

  return { minD, maxD, totalVertices };
}

function createProfileAccumulator(
  azimuth: number,
  elevation: number,
  basis: CameraBasis,
  exact: boolean,
  boundMinD: number,
  boundMaxD: number,
): ProfileAccumulator {
  const spanD = Number.isFinite(boundMinD) && Number.isFinite(boundMaxD) ? boundMaxD - boundMinD : 0;
  const binCount = exact ? 0 : spanD > 1e-9 ? DEPTH_ENVELOPE_BINS : 1;
  const binWidth = binCount > 1 ? spanD / binCount : 0;
  const invBinWidth = binWidth > 0 ? 1 / binWidth : 0;

  const binPopulated = new Uint8Array(binCount);
  const binUMin = new Float32Array(binCount);
  const binUMax = new Float32Array(binCount);
  const binWMin = new Float32Array(binCount);
  const binWMax = new Float32Array(binCount);
  const binDMax = new Float32Array(binCount);
  binUMin.fill(Infinity);
  binUMax.fill(-Infinity);
  binWMin.fill(Infinity);
  binWMax.fill(-Infinity);
  binDMax.fill(-Infinity);

  return {
    azimuth,
    elevation,
    basis,
    exact,
    vertexCount: 0,
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
    minU: Infinity,
    maxU: -Infinity,
    minW: Infinity,
    maxW: -Infinity,
    minD: Infinity,
    maxD: -Infinity,
    uList: [],
    wList: [],
    dList: [],
    boundMinD: Number.isFinite(boundMinD) ? boundMinD : 0,
    boundMaxD: Number.isFinite(boundMaxD) ? boundMaxD : 0,
    invBinWidth,
    binWidth,
    binCount,
    binPopulated,
    binUMin,
    binUMax,
    binWMin,
    binWMax,
    binDMax,
  };
}

function cloneProfileAccumulator(src: ProfileAccumulator): ProfileAccumulator {
  return {
    azimuth: src.azimuth,
    elevation: src.elevation,
    basis: src.basis,
    exact: src.exact,
    vertexCount: src.vertexCount,
    minX: src.minX,
    minY: src.minY,
    minZ: src.minZ,
    maxX: src.maxX,
    maxY: src.maxY,
    maxZ: src.maxZ,
    minU: src.minU,
    maxU: src.maxU,
    minW: src.minW,
    maxW: src.maxW,
    minD: src.minD,
    maxD: src.maxD,
    uList: src.exact ? src.uList.slice() : [],
    wList: src.exact ? src.wList.slice() : [],
    dList: src.exact ? src.dList.slice() : [],
    boundMinD: src.boundMinD,
    boundMaxD: src.boundMaxD,
    invBinWidth: src.invBinWidth,
    binWidth: src.binWidth,
    binCount: src.binCount,
    binPopulated: src.binPopulated.slice(),
    binUMin: src.binUMin.slice(),
    binUMax: src.binUMax.slice(),
    binWMin: src.binWMin.slice(),
    binWMax: src.binWMax.slice(),
    binDMax: src.binDMax.slice(),
  };
}

function accumulateMeshSources(
  acc: ProfileAccumulator,
  sources: readonly FramingMeshSource[],
): void {
  const { right, up, viewDir } = acc.basis;
  const rx = right.x, ry = right.y, rz = right.z;
  const ux = up.x, uy = up.y, uz = up.z;
  const dx = viewDir.x, dy = viewDir.y, dz = viewDir.z;

  const exact = acc.exact;
  const uList = acc.uList;
  const wList = acc.wList;
  const dList = acc.dList;
  const boundMinD = acc.boundMinD;
  const invBinWidth = acc.invBinWidth;
  const lastBin = acc.binCount - 1;
  const binPopulated = acc.binPopulated;
  const binUMin = acc.binUMin;
  const binUMax = acc.binUMax;
  const binWMin = acc.binWMin;
  const binWMax = acc.binWMax;
  const binDMax = acc.binDMax;

  let minX = acc.minX, minY = acc.minY, minZ = acc.minZ;
  let maxX = acc.maxX, maxY = acc.maxY, maxZ = acc.maxZ;
  let minU = acc.minU, maxU = acc.maxU;
  let minW = acc.minW, maxW = acc.maxW;
  let minD = acc.minD, maxD = acc.maxD;
  let vertexCount = acc.vertexCount;

  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    const pos = src.position;
    const count = pos.count;
    if (count === 0) continue;

    const e = src.matrixWorld.elements;
    const m0 = e[0]!, m1 = e[1]!, m2 = e[2]!;
    const m4 = e[4]!, m5 = e[5]!, m6 = e[6]!;
    const m8 = e[8]!, m9 = e[9]!, m10 = e[10]!;
    const ox = e[12]! + (src.offset ? src.offset.x : 0);
    const oy = e[13]! + (src.offset ? src.offset.y : 0);
    const oz = e[14]! + (src.offset ? src.offset.z : 0);

    // Pre-multiply camera basis vectors by matrixWorld once per mesh for fast inner loop
    const r0 = rx * m0 + ry * m1 + rz * m2;
    const r1 = rx * m4 + ry * m5 + rz * m6;
    const r2 = rx * m8 + ry * m9 + rz * m10;
    const rc = rx * ox + ry * oy + rz * oz;

    const w0 = ux * m0 + uy * m1 + uz * m2;
    const w1 = ux * m4 + uy * m5 + uz * m6;
    const w2 = ux * m8 + uy * m9 + uz * m10;
    const wc = ux * ox + uy * oy + uz * oz;

    const d0 = dx * m0 + dy * m1 + dz * m2;
    const d1 = dx * m4 + dy * m5 + dz * m6;
    const d2 = dx * m8 + dy * m9 + dz * m10;
    const dc = dx * ox + dy * oy + dz * oz;

    const isDirect =
      !(pos as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
      pos.itemSize === 3 &&
      !pos.normalized &&
      pos.array instanceof Float32Array;

    if (isDirect) {
      const arr = pos.array as Float32Array;
      const len = count * 3;
      for (let i = 0; i < len; i += 3) {
        const vx = arr[i]!;
        const vy = arr[i + 1]!;
        const vz = arr[i + 2]!;
        const wx = m0 * vx + m4 * vy + m8 * vz + ox;
        const wy = m1 * vx + m5 * vy + m9 * vz + oy;
        const wz = m2 * vx + m6 * vy + m10 * vz + oz;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;

        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;

        const u = r0 * vx + r1 * vy + r2 * vz + rc;
        const w = w0 * vx + w1 * vy + w2 * vz + wc;
        const d = d0 * vx + d1 * vy + d2 * vz + dc;

        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (w < minW) minW = w;
        if (w > maxW) maxW = w;
        if (d < minD) minD = d;
        if (d > maxD) maxD = d;
        vertexCount += 1;

        if (exact) {
          uList.push(u);
          wList.push(w);
          dList.push(d);
        } else {
          let b = invBinWidth > 0 ? Math.floor((d - boundMinD) * invBinWidth) : 0;
          if (b < 0) b = 0;
          else if (b > lastBin) b = lastBin;
          binPopulated[b] = 1;
          if (u < binUMin[b]!) binUMin[b] = u;
          if (u > binUMax[b]!) binUMax[b] = u;
          if (w < binWMin[b]!) binWMin[b] = w;
          if (w > binWMax[b]!) binWMax[b] = w;
          if (d > binDMax[b]!) binDMax[b] = d;
        }
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        const wx = m0 * vx + m4 * vy + m8 * vz + ox;
        const wy = m1 * vx + m5 * vy + m9 * vz + oy;
        const wz = m2 * vx + m6 * vy + m10 * vz + oz;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;

        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;

        const u = r0 * vx + r1 * vy + r2 * vz + rc;
        const w = w0 * vx + w1 * vy + w2 * vz + wc;
        const d = d0 * vx + d1 * vy + d2 * vz + dc;

        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (w < minW) minW = w;
        if (w > maxW) maxW = w;
        if (d < minD) minD = d;
        if (d > maxD) maxD = d;
        vertexCount += 1;

        if (exact) {
          uList.push(u);
          wList.push(w);
          dList.push(d);
        } else {
          let b = invBinWidth > 0 ? Math.floor((d - boundMinD) * invBinWidth) : 0;
          if (b < 0) b = 0;
          else if (b > lastBin) b = lastBin;
          binPopulated[b] = 1;
          if (u < binUMin[b]!) binUMin[b] = u;
          if (u > binUMax[b]!) binUMax[b] = u;
          if (w < binWMin[b]!) binWMin[b] = w;
          if (w > binWMax[b]!) binWMax[b] = w;
          if (d > binDMax[b]!) binDMax[b] = d;
        }
      }
    }
  }

  acc.minX = minX;
  acc.minY = minY;
  acc.minZ = minZ;
  acc.maxX = maxX;
  acc.maxY = maxY;
  acc.maxZ = maxZ;
  acc.minU = minU;
  acc.maxU = maxU;
  acc.minW = minW;
  acc.maxW = maxW;
  acc.minD = minD;
  acc.maxD = maxD;
  acc.vertexCount = vertexCount;
}

function finalizeProfileAccumulator(acc: ProfileAccumulator): ProjectedViewProfile {
  const worldBox = new THREE.Box3();
  if (acc.vertexCount > 0 && Number.isFinite(acc.minX)) {
    worldBox.min.set(acc.minX, acc.minY, acc.minZ);
    worldBox.max.set(acc.maxX, acc.maxY, acc.maxZ);
  }

  if (acc.vertexCount === 0) {
    const empty = new Float32Array(0);
    return {
      azimuth: acc.azimuth,
      elevation: acc.elevation,
      vertexCount: 0,
      worldBox,
      minU: 0,
      maxU: 0,
      minW: 0,
      maxW: 0,
      minD: 0,
      maxD: 0,
      exact: true,
      sampleCount: 0,
      sampleD: empty,
      sampleUMin: empty,
      sampleUMax: empty,
      sampleWMin: empty,
      sampleWMax: empty,
    };
  }

  if (acc.exact) {
    const n = acc.uList.length;
    const sampleU = new Float32Array(n);
    const sampleW = new Float32Array(n);
    const sampleD = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      sampleU[i] = acc.uList[i]!;
      sampleW[i] = acc.wList[i]!;
      sampleD[i] = acc.dList[i]!;
    }
    return {
      azimuth: acc.azimuth,
      elevation: acc.elevation,
      vertexCount: acc.vertexCount,
      worldBox,
      minU: acc.minU,
      maxU: acc.maxU,
      minW: acc.minW,
      maxW: acc.maxW,
      minD: acc.minD,
      maxD: acc.maxD,
      exact: true,
      sampleCount: n,
      sampleD,
      sampleUMin: sampleU,
      sampleUMax: sampleU,
      sampleWMin: sampleW,
      sampleWMax: sampleW,
    };
  }

  let populated = 0;
  for (let b = 0; b < acc.binCount; b += 1) {
    if (acc.binPopulated[b]) populated += 1;
  }
  const sampleD = new Float32Array(populated);
  const sampleUMin = new Float32Array(populated);
  const sampleUMax = new Float32Array(populated);
  const sampleWMin = new Float32Array(populated);
  const sampleWMax = new Float32Array(populated);

  let k = 0;
  for (let b = 0; b < acc.binCount; b += 1) {
    if (!acc.binPopulated[b]) continue;
    // Use the exact max depth observed in this bin as the conservative upper depth bound
    // for all vertices in this bin: guaranteed >= d for every vertex in bin b, and <= maxD.
    sampleD[k] = acc.binDMax[b]!;
    sampleUMin[k] = acc.binUMin[b]!;
    sampleUMax[k] = acc.binUMax[b]!;
    sampleWMin[k] = acc.binWMin[b]!;
    sampleWMax[k] = acc.binWMax[b]!;
    k += 1;
  }

  return {
    azimuth: acc.azimuth,
    elevation: acc.elevation,
    vertexCount: acc.vertexCount,
    worldBox,
    minU: acc.minU,
    maxU: acc.maxU,
    minW: acc.minW,
    maxW: acc.maxW,
    minD: acc.minD,
    maxD: acc.maxD,
    exact: false,
    sampleCount: populated,
    sampleD,
    sampleUMin,
    sampleUMax,
    sampleWMin,
    sampleWMax,
  };
}

/**
 * Projects all vertices of `sources` into the view basis for `(azimuth, elevation)`
 * in a single zero-allocation pass, returning a compact `ProjectedViewProfile`.
 */
export function buildProjectedViewProfile(
  sources: readonly FramingMeshSource[],
  azimuth: number,
  elevation: number,
): ProjectedViewProfile {
  const basis = computeCameraBasis(azimuth, elevation);
  const est = estimateDepthBoundsFromSources(sources, basis.viewDir);
  const exact = est.totalVertices <= EXACT_POINT_LIMIT || !Number.isFinite(est.minD);
  const acc = createProfileAccumulator(azimuth, elevation, basis, exact, est.minD, est.maxD);
  accumulateMeshSources(acc, sources);
  return finalizeProfileAccumulator(acc);
}

/**
 * Builds collapsed and exploded `ProjectedViewProfile`s while scanning static root/floor
 * meshes only ONCE (important for high-poly robots like G1 with >1M vertices).
 */
export function buildCollapsedAndExplodedProfiles(
  staticSources: readonly FramingMeshSource[],
  collapsedSubSources: readonly FramingMeshSource[],
  explodedSubSources: readonly FramingMeshSource[],
  azimuth: number,
  elevation: number,
): { collapsedProfile: ProjectedViewProfile; explodedProfile: ProjectedViewProfile } {
  const basis = computeCameraBasis(azimuth, elevation);
  if (collapsedSubSources.length === 0 && explodedSubSources.length === 0) {
    const profile = buildProjectedViewProfile(staticSources, azimuth, elevation);
    return { collapsedProfile: profile, explodedProfile: profile };
  }

  const staticEst = estimateDepthBoundsFromSources(staticSources, basis.viewDir);
  const colSubEst = estimateDepthBoundsFromSources(collapsedSubSources, basis.viewDir);
  const expSubEst = estimateDepthBoundsFromSources(explodedSubSources, basis.viewDir);

  const minD = Math.min(staticEst.minD, colSubEst.minD, expSubEst.minD);
  const maxD = Math.max(staticEst.maxD, colSubEst.maxD, expSubEst.maxD);
  const maxTotalVerts =
    staticEst.totalVertices + Math.max(colSubEst.totalVertices, expSubEst.totalVertices);
  const exact = maxTotalVerts <= EXACT_POINT_LIMIT || !Number.isFinite(minD);

  const staticAcc = createProfileAccumulator(azimuth, elevation, basis, exact, minD, maxD);
  accumulateMeshSources(staticAcc, staticSources);

  const collapsedAcc = cloneProfileAccumulator(staticAcc);
  accumulateMeshSources(collapsedAcc, collapsedSubSources);

  const explodedAcc = staticAcc;
  accumulateMeshSources(explodedAcc, explodedSubSources);

  return {
    collapsedProfile: finalizeProfileAccumulator(collapsedAcc),
    explodedProfile: finalizeProfileAccumulator(explodedAcc),
  };
}

/**
 * Solves exact optical centering offset `delta` along one camera axis (`u` or `w`)
 * at fixed perspective camera distance `dist` so `minNdc + maxNdc === 0` (balanced margins
 * with zero clipping).
 */
function solvePerspectiveAxisCenterShift(
  sampleMin: Float32Array,
  sampleMax: Float32Array,
  sampleD: Float32Array,
  count: number,
  midCoord: number,
  midD: number,
  dist: number,
  minCoord: number,
  maxCoord: number,
): number {
  const minRel = minCoord - midCoord;
  const maxRel = maxCoord - midCoord;
  if (count === 0 || maxRel - minRel <= 1e-12) {
    return 0;
  }

  let lo = minRel;
  let hi = maxRel;
  for (let iter = 0; iter < 28; iter += 1) {
    const mid = 0.5 * (lo + hi);
    let minRatio = Infinity;
    let maxRatio = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const z = dist - (sampleD[i]! - midD);
      if (z <= 1e-9) continue;
      const invZ = 1 / z;
      const rLo = (sampleMin[i]! - midCoord - mid) * invZ;
      const rHi = (sampleMax[i]! - midCoord - mid) * invZ;
      if (rLo < minRatio) minRatio = rLo;
      if (rHi > maxRatio) maxRatio = rHi;
    }
    if (minRatio + maxRatio > 0) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Computes tight, optically-centered Orthographic and Perspective Home framing directly
 * from a projected mesh silhouette `ProjectedViewProfile`.
 *
 * - Orthographic target is the exact projected visual midpoint `(midU, midW, midD)`.
 * - Perspective distance & target `(perspCenter, perspDistance)` are solved exactly so
 *   every actual mesh vertex stays inside `[-targetFill, +targetFill]` with balanced
 *   symmetric margins (`minNdc + maxNdc === 0`) on both axes and zero vertex clipping.
 */
export function computeProjectedProfileFraming(
  input: ProjectedProfileFramingInput,
): ProjectedBoxFramingResult {
  const { profile } = input;
  const { right, up, viewDir } = computeCameraBasis(profile.azimuth, profile.elevation);

  const safeAspect =
    Number.isFinite(input.aspect) && input.aspect > 0 ? Math.max(0.05, input.aspect) : 1;
  const fill = THREE.MathUtils.clamp(input.targetFill ?? HOME_TARGET_FILL_RATIO, 0.1, 0.99);
  const tanV = Math.max(1e-4, Math.tan(THREE.MathUtils.degToRad(input.fovDeg * 0.5)));
  const tanH = tanV * safeAspect;

  if (profile.vertexCount === 0 || profile.sampleCount === 0) {
    const fallbackBox = new THREE.Box3(
      new THREE.Vector3(-MIN_FRAMING_HALF_EXTENT, -MIN_FRAMING_HALF_EXTENT, -MIN_FRAMING_HALF_EXTENT),
      new THREE.Vector3(MIN_FRAMING_HALF_EXTENT, MIN_FRAMING_HALF_EXTENT, MIN_FRAMING_HALF_EXTENT),
    );
    return computeProjectedBoxFraming({
      box: fallbackBox,
      aspect: safeAspect,
      azimuth: profile.azimuth,
      elevation: profile.elevation,
      fovDeg: input.fovDeg,
      targetFill: fill,
    });
  }

  const midU = 0.5 * (profile.minU + profile.maxU);
  const midW = 0.5 * (profile.minW + profile.maxW);
  const midD = 0.5 * (profile.minD + profile.maxD);

  const projHalfW = Math.max(0, 0.5 * (profile.maxU - profile.minU));
  const projHalfH = Math.max(0, 0.5 * (profile.maxW - profile.minW));
  const projHalfD = Math.max(0, 0.5 * (profile.maxD - profile.minD));

  const center = new THREE.Vector3()
    .addScaledVector(right, midU)
    .addScaledVector(up, midW)
    .addScaledVector(viewDir, midD);

  const halfSize = !profile.worldBox.isEmpty()
    ? profile.worldBox.getSize(new THREE.Vector3()).multiplyScalar(0.5)
    : new THREE.Vector3(projHalfW, projHalfH, projHalfD);
  const boundingSphereRadius = Math.max(
    MIN_FRAMING_HALF_EXTENT,
    Math.hypot(projHalfW, projHalfH, projHalfD),
  );

  const orthoHalfH = Math.max(
    MIN_FRAMING_HALF_EXTENT,
    projHalfH / fill,
    projHalfW / (fill * safeAspect),
  );

  // Exact single-pass closed-form minimum perspective distance fitting every vertex inside [-fill, +fill]
  const kH = fill * tanH;
  const kV = fill * tanV;

  let mXPlus = -Infinity;
  let mXMinus = Infinity;
  let mYPlus = -Infinity;
  let mYMinus = Infinity;

  const n = profile.sampleCount;
  const sD = profile.sampleD;
  const sUMin = profile.sampleUMin;
  const sUMax = profile.sampleUMax;
  const sWMin = profile.sampleWMin;
  const sWMax = profile.sampleWMax;

  for (let i = 0; i < n; i += 1) {
    const dRel = sD[i]! - midD;
    const uHi = sUMax[i]! - midU;
    const uLo = sUMin[i]! - midU;
    const wHi = sWMax[i]! - midW;
    const wLo = sWMin[i]! - midW;

    const xp = uHi + kH * dRel;
    const xm = uLo - kH * dRel;
    const yp = wHi + kV * dRel;
    const ym = wLo - kV * dRel;

    if (xp > mXPlus) mXPlus = xp;
    if (xm < mXMinus) mXMinus = xm;
    if (yp > mYPlus) mYPlus = yp;
    if (ym < mYMinus) mYMinus = ym;
  }

  const minDistFloor = Math.max(MIN_FRAMING_HALF_EXTENT / tanV, projHalfD + 1e-4);
  const distX = (mXPlus - mXMinus) / (2 * kH);
  const distY = (mYPlus - mYMinus) / (2 * kV);
  const perspDistance = Math.max(minDistFloor, distX, distY);

  // Exact optical centering in Perspective on BOTH horizontal & vertical axes
  const deltaU = solvePerspectiveAxisCenterShift(
    sUMin,
    sUMax,
    sD,
    n,
    midU,
    midD,
    perspDistance,
    profile.minU,
    profile.maxU,
  );
  const deltaW = solvePerspectiveAxisCenterShift(
    sWMin,
    sWMax,
    sD,
    n,
    midW,
    midD,
    perspDistance,
    profile.minW,
    profile.maxW,
  );

  const perspCenter = center
    .clone()
    .addScaledVector(right, deltaU)
    .addScaledVector(up, deltaW);

  const sceneExtent = Math.max(
    MIN_FRAMING_HALF_EXTENT,
    boundingSphereRadius,
    orthoHalfH * Math.max(1, safeAspect),
  );
  const orthoDistance = Math.max(0.25, sceneExtent * 4.0);
  const orthoNear = Math.max(1e-4, Math.min(0.01, orthoDistance * 0.005));
  const orthoFar = Math.max(40, orthoDistance * 4.0 + sceneExtent * 4.0);

  const minVertexZ = Math.max(1e-4, perspDistance - projHalfD);
  const perspNear = Math.max(1e-4, Math.min(0.1, perspDistance * 0.01, minVertexZ * 0.25));
  const perspFar = Math.max(60, perspDistance * 14 + boundingSphereRadius * 6);

  return {
    center,
    perspCenter,
    halfSize,
    boundingSphereRadius,
    projHalfW,
    projHalfH,
    projHalfD,
    orthoHalfH,
    perspDistance,
    orthoDistance,
    orthoNear,
    orthoFar,
    perspNear,
    perspFar,
  };
}

/**
 * Computes tight, optically-centered Home framing directly from a 3D point cloud
 * (either `THREE.Vector3[]` or a packed `Float32Array` of `[x0, y0, z0, ...]`).
 */
export function computeProjectedPointsFraming(
  input: ProjectedPointsFramingInput,
): ProjectedBoxFramingResult {
  const { points, azimuth, elevation, aspect, fovDeg, targetFill } = input;
  let floatArr: Float32Array;
  if (points instanceof Float32Array) {
    floatArr = points;
  } else {
    floatArr = new Float32Array(points.length * 3);
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i]!;
      floatArr[i * 3] = p.x;
      floatArr[i * 3 + 1] = p.y;
      floatArr[i * 3 + 2] = p.z;
    }
  }

  const count = Math.floor(floatArr.length / 3);
  if (count === 0) {
    const emptyProfile = buildProjectedViewProfile([], azimuth, elevation);
    return computeProjectedProfileFraming({
      profile: emptyProfile,
      aspect,
      fovDeg,
      targetFill,
    });
  }

  const attr = new THREE.BufferAttribute(floatArr, 3);
  const localBox = new THREE.Box3();
  for (let i = 0; i < count; i += 1) {
    const x = floatArr[i * 3]!;
    const y = floatArr[i * 3 + 1]!;
    const z = floatArr[i * 3 + 2]!;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      localBox.min.set(
        Math.min(localBox.min.x, x),
        Math.min(localBox.min.y, y),
        Math.min(localBox.min.z, z),
      );
      localBox.max.set(
        Math.max(localBox.max.x, x),
        Math.max(localBox.max.y, y),
        Math.max(localBox.max.z, z),
      );
    }
  }

  const profile = buildProjectedViewProfile(
    [
      {
        position: attr,
        matrixWorld: new THREE.Matrix4(),
        localBoundingBox: localBox.isEmpty() ? null : localBox,
      },
    ],
    azimuth,
    elevation,
  );
  return computeProjectedProfileFraming({
    profile,
    aspect,
    fovDeg,
    targetFill,
  });
}

/**
 * Computes view-projected Home camera framing for an axis-aligned bounding box
 * given the viewport aspect ratio and camera orientation.
 *
 * Retained for fallback (empty/placeholder rigs without mesh geometry) and box-level callers.
 * - Centers directly on `box.getCenter()`.
 * - Projects all 8 AABB corners into the Home view camera basis.
 * - Sizes Orthographic `halfH` and Perspective `perspDistance` (including near-side depth
 *   foreshortening) so the AABB fills `targetFill` of the limiting viewport axis
 *   without clipping any AABB corner.
 */
export function computeProjectedBoxFraming(
  input: ProjectedBoxFramingInput,
): ProjectedBoxFramingResult {
  const center = input.box.getCenter(new THREE.Vector3());
  const halfSize = input.box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  const boundingSphereRadius = Math.max(MIN_FRAMING_HALF_EXTENT, halfSize.length());

  const { right, up, viewDir } = computeCameraBasis(input.azimuth, input.elevation);

  const projHalfW =
    Math.abs(right.x) * halfSize.x +
    Math.abs(right.y) * halfSize.y +
    Math.abs(right.z) * halfSize.z;
  const projHalfH =
    Math.abs(up.x) * halfSize.x +
    Math.abs(up.y) * halfSize.y +
    Math.abs(up.z) * halfSize.z;
  const projHalfD =
    Math.abs(viewDir.x) * halfSize.x +
    Math.abs(viewDir.y) * halfSize.y +
    Math.abs(viewDir.z) * halfSize.z;

  const safeAspect =
    Number.isFinite(input.aspect) && input.aspect > 0 ? Math.max(0.05, input.aspect) : 1;
  const fill = THREE.MathUtils.clamp(input.targetFill ?? HOME_TARGET_FILL_RATIO, 0.1, 0.99);

  const orthoHalfH = Math.max(
    MIN_FRAMING_HALF_EXTENT,
    projHalfH / fill,
    projHalfW / (fill * safeAspect),
  );

  const tanV = Math.max(1e-4, Math.tan(THREE.MathUtils.degToRad(input.fovDeg * 0.5)));
  const tanH = tanV * safeAspect;

  const corners: Array<{ u: number; w: number; d: number }> = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const cx = sx * halfSize.x;
        const cy = sy * halfSize.y;
        const cz = sz * halfSize.z;
        corners.push({
          u: cx * right.x + cy * right.y + cz * right.z,
          w: cx * up.x + cy * up.y + cz * up.z,
          d: cx * viewDir.x + cy * viewDir.y + cz * viewDir.z,
        });
      }
    }
  }

  const minDistFloor = Math.max(MIN_FRAMING_HALF_EXTENT / tanV, projHalfD + 1e-4);
  let hi = minDistFloor;
  let loMargin = minDistFloor;
  const maxCornerNdc = Math.max(fill, HOME_MAX_PERSP_CORNER_NDC);

  for (const c of corners) {
    const absU = Math.abs(c.u);
    const absW = Math.abs(c.w);
    hi = Math.max(hi, c.d + absU / (fill * tanH), c.d + absW / (fill * tanV));
    loMargin = Math.max(
      loMargin,
      c.d + absU / (maxCornerNdc * tanH),
      c.d + absW / (maxCornerNdc * tanV),
    );
  }

  const projectedFillAt = (dist: number): number => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const c of corners) {
      const z = dist - c.d;
      if (z <= 1e-6) return Infinity;
      const nx = c.u / (z * tanH);
      const ny = c.w / (z * tanV);
      if (nx < minX) minX = nx;
      if (nx > maxX) maxX = nx;
      if (ny < minY) minY = ny;
      if (ny > maxY) maxY = ny;
    }
    return Math.max((maxX - minX) * 0.5, (maxY - minY) * 0.5);
  };

  let perspDistance = hi;
  if (projectedFillAt(loMargin) <= fill) {
    perspDistance = loMargin;
  } else {
    let lo = loMargin;
    let upper = hi;
    for (let iter = 0; iter < 28; iter++) {
      const mid = 0.5 * (lo + upper);
      if (projectedFillAt(mid) > fill) {
        lo = mid;
      } else {
        upper = mid;
      }
    }
    perspDistance = upper;
  }

  const sceneExtent = Math.max(
    MIN_FRAMING_HALF_EXTENT,
    boundingSphereRadius,
    orthoHalfH * Math.max(1, safeAspect),
  );
  const orthoDistance = Math.max(0.25, sceneExtent * 4.0);
  const orthoNear = Math.max(1e-4, Math.min(0.01, orthoDistance * 0.005));
  const orthoFar = Math.max(40, orthoDistance * 4.0 + sceneExtent * 4.0);

  const minVertexZ = Math.max(1e-4, perspDistance - projHalfD);
  const perspNear = Math.max(1e-4, Math.min(0.1, perspDistance * 0.01, minVertexZ * 0.25));
  const perspFar = Math.max(60, perspDistance * 14 + boundingSphereRadius * 6);

  return {
    center,
    perspCenter: center.clone(),
    halfSize,
    boundingSphereRadius,
    projHalfW,
    projHalfH,
    projHalfD,
    orthoHalfH,
    perspDistance,
    orthoDistance,
    orthoNear,
    orthoFar,
    perspNear,
    perspFar,
  };
}

/**
 * Projects all 8 corners and geometric center of an AABB through a Three.js camera
 * to measure exact viewport centering and screen-space fill ratio.
 */
export function measureProjectedBoxCoverage(
  box: THREE.Box3,
  camera: THREE.Camera,
): ProjectedScreenCoverage {
  camera.updateMatrixWorld(true);
  const min = box.min;
  const max = box.max;
  const center = box.getCenter(new THREE.Vector3()).project(camera);

  let minNdcX = Infinity;
  let maxNdcX = -Infinity;
  let minNdcY = Infinity;
  let maxNdcY = -Infinity;
  let allCornersInView = true;

  const pt = new THREE.Vector3();
  for (const x of [min.x, max.x]) {
    for (const y of [min.y, max.y]) {
      for (const z of [min.z, max.z]) {
        pt.set(x, y, z).project(camera);
        if (pt.x < minNdcX) minNdcX = pt.x;
        if (pt.x > maxNdcX) maxNdcX = pt.x;
        if (pt.y < minNdcY) minNdcY = pt.y;
        if (pt.y > maxNdcY) maxNdcY = pt.y;
        if (
          !Number.isFinite(pt.x) ||
          !Number.isFinite(pt.y) ||
          !Number.isFinite(pt.z) ||
          Math.abs(pt.x) > 1.0001 ||
          Math.abs(pt.y) > 1.0001 ||
          pt.z < -1.0001 ||
          pt.z > 1.0001
        ) {
          allCornersInView = false;
        }
      }
    }
  }

  const fillX = (maxNdcX - minNdcX) * 0.5;
  const fillY = (maxNdcY - minNdcY) * 0.5;

  return {
    minNdcX,
    maxNdcX,
    minNdcY,
    maxNdcY,
    projectedCenterNdc: {
      x: (minNdcX + maxNdcX) * 0.5,
      y: (minNdcY + maxNdcY) * 0.5,
    },
    boxCenterNdc: {
      x: center.x,
      y: center.y,
    },
    fillX,
    fillY,
    limitingFill: Math.max(fillX, fillY),
    allCornersInView,
  };
}

/**
 * Projects all vertices of visible rig meshes under `roots` through a Three.js camera
 * to measure exact screen-space silhouette coverage, centering, and non-clipping.
 * Falls back to `measureProjectedBoxCoverage` if no visible mesh vertices exist.
 */
export function measureProjectedMeshesCoverage(
  roots: readonly THREE.Object3D[],
  camera: THREE.Camera,
  fallbackBox?: THREE.Box3,
): ProjectedScreenCoverage | null {
  camera.updateMatrixWorld(true);
  for (let i = 0; i < roots.length; i += 1) {
    roots[i]!.updateMatrixWorld(true);
  }

  const sources = collectVisibleRigMeshSources(roots);
  if (sources.length === 0) {
    if (fallbackBox && !fallbackBox.isEmpty()) {
      return measureProjectedBoxCoverage(fallbackBox, camera);
    }
    return null;
  }

  const vpMatrix = new THREE.Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  const mvpMatrix = new THREE.Matrix4();

  let minNdcX = Infinity;
  let maxNdcX = -Infinity;
  let minNdcY = Infinity;
  let maxNdcY = -Infinity;
  let allCornersInView = true;
  let validCount = 0;

  let minWX = Infinity, minWY = Infinity, minWZ = Infinity;
  let maxWX = -Infinity, maxWY = -Infinity, maxWZ = -Infinity;

  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    const pos = src.position;
    const count = pos.count;
    if (count === 0) continue;

    mvpMatrix.multiplyMatrices(vpMatrix, src.matrixWorld);
    const e = mvpMatrix.elements;
    const e0 = e[0]!, e1 = e[1]!, e2 = e[2]!, e3 = e[3]!;
    const e4 = e[4]!, e5 = e[5]!, e6 = e[6]!, e7 = e[7]!;
    const e8 = e[8]!, e9 = e[9]!, e10 = e[10]!, e11 = e[11]!;
    const e12 = e[12]!, e13 = e[13]!, e14 = e[14]!, e15 = e[15]!;

    const w = src.matrixWorld.elements;
    const w0 = w[0]!, w1 = w[1]!, w2 = w[2]!;
    const w4 = w[4]!, w5 = w[5]!, w6 = w[6]!;
    const w8 = w[8]!, w9 = w[9]!, w10 = w[10]!;
    const w12 = w[12]!, w13 = w[13]!, w14 = w[14]!;

    const isDirect =
      !(pos as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
      pos.itemSize === 3 &&
      !pos.normalized &&
      pos.array instanceof Float32Array;

    if (isDirect) {
      const arr = pos.array as Float32Array;
      const len = count * 3;
      for (let i = 0; i < len; i += 3) {
        const vx = arr[i]!;
        const vy = arr[i + 1]!;
        const vz = arr[i + 2]!;
        const cw = e3 * vx + e7 * vy + e11 * vz + e15;
        if (!Number.isFinite(cw) || Math.abs(cw) < 1e-12) {
          allCornersInView = false;
          continue;
        }
        const invW = 1 / cw;
        const nx = (e0 * vx + e4 * vy + e8 * vz + e12) * invW;
        const ny = (e1 * vx + e5 * vy + e9 * vz + e13) * invW;
        const nz = (e2 * vx + e6 * vy + e10 * vz + e14) * invW;
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) continue;

        validCount += 1;
        if (nx < minNdcX) minNdcX = nx;
        if (nx > maxNdcX) maxNdcX = nx;
        if (ny < minNdcY) minNdcY = ny;
        if (ny > maxNdcY) maxNdcY = ny;
        if (
          cw <= 0 ||
          Math.abs(nx) > 1.0001 ||
          Math.abs(ny) > 1.0001 ||
          nz < -1.0001 ||
          nz > 1.0001
        ) {
          allCornersInView = false;
        }

        const wx = w0 * vx + w4 * vy + w8 * vz + w12;
        const wy = w1 * vx + w5 * vy + w9 * vz + w13;
        const wz = w2 * vx + w6 * vy + w10 * vz + w14;
        if (wx < minWX) minWX = wx;
        if (wx > maxWX) maxWX = wx;
        if (wy < minWY) minWY = wy;
        if (wy > maxWY) maxWY = wy;
        if (wz < minWZ) minWZ = wz;
        if (wz > maxWZ) maxWZ = wz;
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        const cw = e3 * vx + e7 * vy + e11 * vz + e15;
        if (!Number.isFinite(cw) || Math.abs(cw) < 1e-12) {
          allCornersInView = false;
          continue;
        }
        const invW = 1 / cw;
        const nx = (e0 * vx + e4 * vy + e8 * vz + e12) * invW;
        const ny = (e1 * vx + e5 * vy + e9 * vz + e13) * invW;
        const nz = (e2 * vx + e6 * vy + e10 * vz + e14) * invW;
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) continue;

        validCount += 1;
        if (nx < minNdcX) minNdcX = nx;
        if (nx > maxNdcX) maxNdcX = nx;
        if (ny < minNdcY) minNdcY = ny;
        if (ny > maxNdcY) maxNdcY = ny;
        if (
          cw <= 0 ||
          Math.abs(nx) > 1.0001 ||
          Math.abs(ny) > 1.0001 ||
          nz < -1.0001 ||
          nz > 1.0001
        ) {
          allCornersInView = false;
        }

        const wx = w0 * vx + w4 * vy + w8 * vz + w12;
        const wy = w1 * vx + w5 * vy + w9 * vz + w13;
        const wz = w2 * vx + w6 * vy + w10 * vz + w14;
        if (wx < minWX) minWX = wx;
        if (wx > maxWX) maxWX = wx;
        if (wy < minWY) minWY = wy;
        if (wy > maxWY) maxWY = wy;
        if (wz < minWZ) minWZ = wz;
        if (wz > maxWZ) maxWZ = wz;
      }
    }
  }

  if (validCount === 0) {
    if (fallbackBox && !fallbackBox.isEmpty()) {
      return measureProjectedBoxCoverage(fallbackBox, camera);
    }
    return null;
  }

  const boxCenter = new THREE.Vector3(
    0.5 * (minWX + maxWX),
    0.5 * (minWY + maxWY),
    0.5 * (minWZ + maxWZ),
  ).project(camera);

  const fillX = (maxNdcX - minNdcX) * 0.5;
  const fillY = (maxNdcY - minNdcY) * 0.5;

  return {
    minNdcX,
    maxNdcX,
    minNdcY,
    maxNdcY,
    projectedCenterNdc: {
      x: (minNdcX + maxNdcX) * 0.5,
      y: (minNdcY + maxNdcY) * 0.5,
    },
    boxCenterNdc: {
      x: boxCenter.x,
      y: boxCenter.y,
    },
    fillX,
    fillY,
    limitingFill: Math.max(fillX, fillY),
    allCornersInView,
  };
}
