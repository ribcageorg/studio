import * as THREE from 'three';

/** Target viewport fill ratio along the limiting screen dimension for Home framing (~86%, within 84–88%). */
export const HOME_TARGET_FILL_RATIO = 0.86;

/** Maximum allowed absolute NDC coordinate for any AABB corner in Perspective Home framing. */
export const HOME_MAX_PERSP_CORNER_NDC = 0.94;

/** Tiny numerical guard for degenerate zero-volume bounds (replaces legacy 0.32 m floor). */
export const MIN_FRAMING_HALF_EXTENT = 1e-3;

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
  center: THREE.Vector3;
  halfSize: THREE.Vector3;
  boundingSphereRadius: number;
  /** Projected half-extents of the AABB in the camera view basis. */
  projHalfW: number;
  projHalfH: number;
  projHalfD: number;
  /** Orthographic frustum half-height (at zoom = 1) achieving targetFill on the limiting axis. */
  orthoHalfH: number;
  /** Perspective camera distance from center (at zoom = 1) achieving targetFill on the limiting axis. */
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
  /** Center of projected AABB bounds in NDC (0, 0 is viewport center). */
  projectedCenterNdc: { x: number; y: number };
  /** Projected position of the geometric AABB center in NDC (0, 0 is viewport center). */
  boxCenterNdc: { x: number; y: number };
  /** Horizontal fill ratio of viewport width: (maxNdcX - minNdcX) / 2. */
  fillX: number;
  /** Vertical fill ratio of viewport height: (maxNdcY - minNdcY) / 2. */
  fillY: number;
  /** Fill ratio along the limiting viewport dimension: max(fillX, fillY). */
  limitingFill: number;
  /** True when all 8 AABB corners project inside the [-1, 1] NDC clip cube. */
  allCornersInView: boolean;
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

/**
 * Computes tight, view-projected Home camera framing for an axis-aligned bounding box
 * given the viewport aspect ratio and camera orientation.
 *
 * - Centers directly on `box.getCenter()`.
 * - Projects all 8 AABB corners into the Home view camera basis.
 * - Sizes Orthographic `halfH` and Perspective `perspDistance` (including near-side depth
 *   foreshortening) so the assembly fills `targetFill` (~86%) of the limiting viewport axis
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
  const fill = THREE.MathUtils.clamp(input.targetFill ?? HOME_TARGET_FILL_RATIO, 0.1, 0.95);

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

  const perspNear = Math.max(1e-3, Math.min(0.1, perspDistance * 0.01));
  const perspFar = Math.max(60, perspDistance * 14 + boundingSphereRadius * 6);

  return {
    center,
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
