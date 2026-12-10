import * as THREE from 'three';

export interface ExplodeOptions {
  /** Multiplier applied to the root rig bounding radius for explode travel distance. */
  distanceMultiplier?: number;
  /** Minimum travel distance in meters (Three.js world units). */
  minDistance?: number;
  /** Upward (+Y in Three.js) lift bias added before normalizing the radial vector. */
  upwardBias?: number;
}

const DEFAULT_FALLBACK_DIR = new THREE.Vector3(0.45, 1.0, 0.25).normalize();

/**
 * Computes the unit radial outward direction for an attached sub-rig relative
 * to the main rig center, with a gentle upward lift bias so exploded assemblies
 * stay readable from isometric angles.
 */
export function computeRadialExplodeDirection(
  mountPosition: THREE.Vector3,
  mainCenter: THREE.Vector3,
  upwardBias = 0.28,
): THREE.Vector3 {
  const delta = mountPosition.clone().sub(mainCenter);
  if (delta.lengthSq() < 1e-8) {
    return DEFAULT_FALLBACK_DIR.clone();
  }
  const radial = delta.normalize();
  radial.y += upwardBias;
  if (radial.lengthSq() < 1e-8) {
    return DEFAULT_FALLBACK_DIR.clone();
  }
  return radial.normalize();
}

/**
 * Computes the world-space displacement vector for a sub-rig at a given
 * interpolation factor in [0, 1].
 */
export function computeExplodeOffset(
  mountPosition: THREE.Vector3,
  mainCenter: THREE.Vector3,
  rootRadius: number,
  factor: number,
  options?: ExplodeOptions,
): THREE.Vector3 {
  const clampedFactor = Math.max(0, Math.min(1, factor));
  if (clampedFactor === 0) {
    return new THREE.Vector3(0, 0, 0);
  }
  const distanceMultiplier = options?.distanceMultiplier ?? 0.52;
  const minDistance = options?.minDistance ?? 0.18;
  const upwardBias = options?.upwardBias ?? 0.28;

  const dir = computeRadialExplodeDirection(mountPosition, mainCenter, upwardBias);
  const travelDistance = Math.max(minDistance, Math.max(0, rootRadius) * distanceMultiplier);
  return dir.multiplyScalar(travelDistance * clampedFactor);
}

/**
 * Frame-rate-independent exponential smoothing toward target explode factor (0 or 1).
 */
export function stepExplodeFactor(
  current: number,
  target: number,
  dtSeconds: number,
  speed = 11,
): number {
  const clampedTarget = Math.max(0, Math.min(1, target));
  const clampedDt = Math.max(0, Math.min(0.1, dtSeconds));
  const alpha = 1 - Math.exp(-Math.max(0.01, speed) * clampedDt);
  const next = current + (clampedTarget - current) * alpha;
  if (Math.abs(clampedTarget - next) < 1e-4) {
    return clampedTarget;
  }
  return next;
}
