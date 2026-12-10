import * as THREE from 'three';
import {
  rosQuatToRosRpyDeg,
  rosRpyDegToRosQuat,
  threeMatrixToRosTransform,
  threeMatrixToRosWorldQuat,
} from '../spec/coords';
import type { Vec3 } from '../spec/types';

const RAD2DEG = 180 / Math.PI;

/** Magnetic capture window (degrees) for right-angle relative & world-flat rotation snapping. */
export const MAGNETIC_ROTATION_THRESHOLD_DEG = 6;

/** Magnetic capture window (meters) for coplanar / axis-zero translation snapping (±8 mm). */
export const MAGNETIC_TRANSLATION_ZERO_THRESHOLD_M = 0.008;

/** Default fine translation step (meters) when `Snap 5mm/5°` is enabled. */
export const STEP_TRANSLATION_M = 0.005;

/** Default fine rotation step (degrees) when `Snap 5mm/5°` is enabled. */
export const STEP_ROTATION_DEG = 5;

/** Default coarse rotation step (degrees) when coarse snapping is active. */
export const COARSE_ROTATION_STEP_DEG = 45;

export type RosAxis = 'x' | 'y' | 'z';

export type RotationSnapKind =
  | 'none'
  | 'relative-right-angle'
  | 'world-flat'
  | 'world-right-angle'
  | 'step';

export interface RightAngleOrientationRos {
  /** Unit quaternion in ROS Z-up space. */
  readonly quat: THREE.Quaternion;
  /** Canonical ROS extrinsic XYZ RPY in degrees (exact 90° multiples). */
  readonly rpyDeg: Readonly<Vec3>;
  /** True for the identity orientation `[0, 0, 0]`. */
  readonly isIdentity: boolean;
  /** True when local `+Z` aligns with world `+Z` `(0, 0, +1)` (world-flat / level). */
  readonly isWorldFlat: boolean;
}

export interface RotationSnapOptions {
  /** Raw local ROS extrinsic XYZ roll/pitch/yaw in degrees. */
  localRpyDeg: Readonly<Vec3>;
  /** Parent TF frame world orientation as a ROS Z-up quaternion (defaults to identity). */
  parentWorldQuatRos?: THREE.Quaternion;
  /** When true (Alt held), bypasses magnetic snapping and step quantization completely. */
  bypassSnap?: boolean;
  /** When true (`Snap 5mm/5°` toolbar toggle), quantizes unsnapped angles to `stepDeg`. */
  stepSnapEnabled?: boolean;
  /** Step quantization size in degrees (default 5°). */
  stepDeg?: number;
  /** When true, quantizes unsnapped angles to `coarseStepDeg` (default 45°). */
  coarseSnapEnabled?: boolean;
  /** Coarse quantization size in degrees (default 45°). */
  coarseStepDeg?: number;
  /** Right-angle magnetic capture threshold in degrees (default 6°). */
  rightAngleThresholdDeg?: number;
  /** Optional single ROS axis currently being rotated (`'x' | 'y' | 'z'`). */
  activeAxis?: RosAxis | null;
  /** Target parent TF frame name shown in the snap badge (e.g. `front_camera`). */
  targetFrameName?: string | null;
}

export interface RotationSnapResult {
  rpyDeg: Vec3;
  /** True when a magnetic right-angle snap (relative or world) is active. */
  snapped: boolean;
  /** True when step/coarse quantization adjusted at least one axis. */
  quantized: boolean;
  kind: RotationSnapKind;
  /** Crisp badge label when `snapped` is true, or null otherwise. */
  label: string | null;
  /** Geodesic or angular snap error in degrees (0 when unsnapped). */
  errorDeg: number;
}

export interface TranslationSnapOptions {
  /** Raw local ROS translation `[x, y, z]` in meters relative to the parent TF frame. */
  localXyz: Readonly<Vec3>;
  /** When true (Alt held), bypasses magnetic axis-zero snap and step quantization completely. */
  bypassSnap?: boolean;
  /** When true (`Snap 5mm/5°` toolbar toggle), quantizes remaining unsnapped axes to `stepMeters`. */
  stepSnapEnabled?: boolean;
  /** Step quantization size in meters (default 0.005 m / 5 mm). */
  stepMeters?: number;
  /** Axis-zero magnetic capture window in meters (default 0.008 m / 8 mm). */
  zeroThresholdMeters?: number;
  /** Target parent TF frame name shown in the snap badge (e.g. `front_camera`). */
  targetFrameName?: string | null;
}

function formatSnapTarget(name?: string | null): string {
  const trimmed = name?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'PARENT';
}

export interface TranslationSnapResult {
  xyz: Vec3;
  /** Local ROS axes magnetically locked to `0.000 m`, in canonical `x, y, z` order. */
  snappedAxes: RosAxis[];
  /** True when at least one local ROS axis snapped to `0.000 m`. */
  snapped: boolean;
  /** True when step quantization adjusted at least one remaining unsnapped axis. */
  quantized: boolean;
  /** Crisp readout label (e.g. `Y = 0.000m`, `X = 0.000m · Z = 0.000m`), or null when unsnapped. */
  label: string | null;
}

export type DragConnectSnapKind =
  | 'none'
  | 'flush'
  | 'relative-right-angle'
  | 'world-flat'
  | 'world-right-angle';

export interface DragConnectSnapResult {
  xyz: Vec3;
  rpy_deg: Vec3;
  snapped: boolean;
  kind: DragConnectSnapKind;
  label: string | null;
}

const SIGNED_UNIT_AXES: readonly THREE.Vector3[] = [
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(-1, 0, 0),
  new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(0, -1, 0),
  new THREE.Vector3(0, 0, 1),
  new THREE.Vector3(0, 0, -1),
];

function normalizeZero(n: number): number {
  return Math.abs(n) < 1e-9 ? 0 : n;
}

function round5(n: number): number {
  const r = Math.round(n * 1e5) / 1e5;
  return normalizeZero(r);
}

function cleanAngleDeg(deg: number): number {
  const nearestInt = Math.round(deg);
  if (Math.abs(deg - nearestInt) < 1e-5) {
    return normalizeZero(nearestInt);
  }
  return round5(deg);
}

function normalizeAngle180(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (Math.abs(a + 180) < 1e-6) {
    a = deg < 0 ? -180 : 180;
  }
  return cleanAngleDeg(a);
}

function shortestAngleDiffDeg(a: number, b: number): number {
  let d = ((a - b + 180) % 360 + 360) % 360 - 180;
  if (d < -180) d += 360;
  return d;
}

function snapCanonical180Sign(canonicalDeg: number, rawDeg: number): number {
  if (Math.abs(Math.abs(canonicalDeg) - 180) < 1e-5) {
    return rawDeg < 0 ? -180 : 180;
  }
  return normalizeZero(canonicalDeg);
}

function buildRightAngleOrientationsRos(): readonly RightAngleOrientationRos[] {
  const list: RightAngleOrientationRos[] = [];
  const zAxis = new THREE.Vector3();
  const mat = new THREE.Matrix4();

  for (const xAxis of SIGNED_UNIT_AXES) {
    for (const yAxis of SIGNED_UNIT_AXES) {
      if (Math.abs(xAxis.dot(yAxis)) > 0.5) continue;
      zAxis.crossVectors(xAxis, yAxis);
      mat.makeBasis(xAxis, yAxis, zAxis);
      const quat = new THREE.Quaternion().setFromRotationMatrix(mat).normalize();
      const rawRpy = rosQuatToRosRpyDeg(quat);
      const canonicalRpy: Vec3 = [
        normalizeZero(Math.round(rawRpy[0] / 90) * 90),
        normalizeZero(Math.round(rawRpy[1] / 90) * 90),
        normalizeZero(Math.round(rawRpy[2] / 90) * 90),
      ];
      // Canonicalize -180 to +180 in the lookup table; sign is matched to input when snapping.
      for (let i = 0; i < 3; i++) {
        if (canonicalRpy[i] === -180) canonicalRpy[i] = 180;
      }

      list.push({
        quat,
        rpyDeg: canonicalRpy,
        isIdentity: xAxis.x === 1 && yAxis.y === 1 && zAxis.z === 1,
        isWorldFlat: zAxis.z > 0.999,
      });
    }
  }
  return list;
}

/**
 * All 24 exact right-angle orientations (chiral octahedral group O ⊂ SO(3)) in ROS Z-up space.
 */
export const RIGHT_ANGLE_ORIENTATIONS_ROS: readonly RightAngleOrientationRos[] =
  buildRightAngleOrientationsRos();

/**
 * Computes the geodesic angular distance in degrees `[0, 180]` between two ROS quaternions.
 */
export function geodesicAngleDeg(qA: THREE.Quaternion, qB: THREE.Quaternion): number {
  const a = qA.clone().normalize();
  const b = qB.clone().normalize();
  const dot = Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w));
  return 2 * Math.acos(dot) * RAD2DEG;
}

/**
 * Finds the nearest of the 24 exact right-angle orientations to a ROS quaternion.
 */
export function findNearestRightAngleOrientationRos(qRos: THREE.Quaternion): {
  orientation: RightAngleOrientationRos;
  errorDeg: number;
} {
  const qNorm = qRos.clone().normalize();
  let best = RIGHT_ANGLE_ORIENTATIONS_ROS[0]!;
  let bestErr = Infinity;

  for (const candidate of RIGHT_ANGLE_ORIENTATIONS_ROS) {
    const err = geodesicAngleDeg(qNorm, candidate.quat);
    if (err < bestErr) {
      bestErr = err;
      best = candidate;
    }
  }
  return { orientation: best, errorDeg: bestErr };
}

function isQuatWorldRightAngleAligned(qRos: THREE.Quaternion, toleranceDeg = 1e-2): boolean {
  return findNearestRightAngleOrientationRos(qRos).errorDeg <= toleranceDeg;
}

function quantizeAngleDeg(deg: number, stepDeg: number): number {
  if (stepDeg <= 0) return cleanAngleDeg(deg);
  return normalizeAngle180(Math.round(deg / stepDeg) * stepDeg);
}

/**
 * Magnetically snaps local ROS extrinsic XYZ `rpy_deg` (`roll`, `pitch`, `yaw`) to:
 * 1. Exact relative right angles (`0°, ±90°, ±180°`) within `±6°` (both full 3D and per-axis).
 * 2. Exact world-absolute right angles (`SNAP 0° WORLD FLAT` when world `+Z` is upright,
 *    `SNAP 90° WORLD` otherwise) within `±6°` geodesic angle, converting `inv(q_parent) * q_world`
 *    back into exact local parent-frame ROS extrinsic XYZ `rpy_deg`.
 * 3. Optional `5°` fine step (`stepSnapEnabled`) or `45°` coarse step (`coarseSnapEnabled`)
 *    quantization outside the `±6°` right-angle capture window.
 *
 * When `bypassSnap` is true (`Alt` held), returns the raw angles untouched.
 */
export function snapRotation(options: RotationSnapOptions): RotationSnapResult {
  const rawRpy: Vec3 = [
    cleanAngleDeg(options.localRpyDeg[0]),
    cleanAngleDeg(options.localRpyDeg[1]),
    cleanAngleDeg(options.localRpyDeg[2]),
  ];

  if (options.bypassSnap) {
    return {
      rpyDeg: rawRpy,
      snapped: false,
      quantized: false,
      kind: 'none',
      label: null,
      errorDeg: 0,
    };
  }

  const thresholdDeg = options.rightAngleThresholdDeg ?? MAGNETIC_ROTATION_THRESHOLD_DEG;
  const qParent = options.parentWorldQuatRos
    ? options.parentWorldQuatRos.clone().normalize()
    : new THREE.Quaternion();
  const qLocal = rosRpyDegToRosQuat(rawRpy).normalize();
  const qWorld = qParent.clone().multiply(qLocal).normalize();

  // 1. Full-3D relative right-angle candidate (24 orientations in parent TF frame)
  const relBest = findNearestRightAngleOrientationRos(qLocal);
  const hasRelFull = relBest.errorDeg <= thresholdDeg;

  // 2. Full-3D world right-angle candidate (24 orientations in world ROS frame)
  const worldBest = findNearestRightAngleOrientationRos(qWorld);
  const hasWorldFull = worldBest.errorDeg <= thresholdDeg;

  const parentWorldAligned = isQuatWorldRightAngleAligned(qParent);

  if (hasRelFull || hasWorldFull) {
    let pickWorld = false;
    if (hasRelFull && hasWorldFull) {
      if (Math.abs(relBest.errorDeg - worldBest.errorDeg) <= 1e-3) {
        // Equal error: prefer relative when parent is already world-aligned; prefer world when parent is tilted
        pickWorld = !parentWorldAligned;
      } else {
        pickWorld = worldBest.errorDeg < relBest.errorDeg;
      }
    } else {
      pickWorld = hasWorldFull;
    }

    if (pickWorld) {
      const qLocalSnapped = qParent.clone().invert().multiply(worldBest.orientation.quat).normalize();
      const snappedRaw = rosQuatToRosRpyDeg(qLocalSnapped);
      const snappedRpy: Vec3 = [
        cleanAngleDeg(snappedRaw[0]),
        cleanAngleDeg(snappedRaw[1]),
        cleanAngleDeg(snappedRaw[2]),
      ];
      const isFlat = worldBest.orientation.isWorldFlat;
      return {
        rpyDeg: snappedRpy,
        snapped: true,
        quantized: false,
        kind: isFlat ? 'world-flat' : 'world-right-angle',
        label: isFlat ? 'SNAP 0° · WORLD' : 'SNAP 90° · WORLD',
        errorDeg: round5(worldBest.errorDeg),
      };
    }

    const canonical = relBest.orientation.rpyDeg;
    const snappedRpy: Vec3 = [
      snapCanonical180Sign(canonical[0], rawRpy[0]),
      snapCanonical180Sign(canonical[1], rawRpy[1]),
      snapCanonical180Sign(canonical[2], rawRpy[2]),
    ];
    const target = formatSnapTarget(options.targetFrameName);
    return {
      rpyDeg: snappedRpy,
      snapped: true,
      quantized: false,
      kind: 'relative-right-angle',
      label: relBest.orientation.isIdentity ? `SNAP 0° · ${target}` : `SNAP 90° · ${target}`,
      errorDeg: round5(relBest.errorDeg),
    };
  }

  // 3. Per-axis relative 90° snap when another axis is intentionally tilted (e.g. pitch=30°, yaw=87° -> 90°)
  const axisKeys: readonly RosAxis[] = ['x', 'y', 'z'];
  const perAxisRpy: Vec3 = [...rawRpy];
  let anyPerAxisSnapped = false;
  let maxPerAxisErr = 0;
  let perAxisQuantized = false;

  const activeStepDeg = options.coarseSnapEnabled
    ? (options.coarseStepDeg ?? COARSE_ROTATION_STEP_DEG)
    : options.stepSnapEnabled
      ? (options.stepDeg ?? STEP_ROTATION_DEG)
      : null;

  for (let i = 0; i < 3; i++) {
    const axisKey = axisKeys[i]!;
    const val = rawRpy[i]!;
    const nearest90 = Math.round(val / 90) * 90;
    const err = Math.abs(shortestAngleDiffDeg(val, nearest90));
    const eligible = options.activeAxis
      ? axisKey === options.activeAxis && err <= thresholdDeg
      : err > 1e-4 && err <= thresholdDeg;

    if (eligible) {
      perAxisRpy[i] = snapCanonical180Sign(normalizeAngle180(nearest90), val);
      anyPerAxisSnapped = true;
      if (err > maxPerAxisErr) maxPerAxisErr = err;
    } else if (activeStepDeg !== null) {
      const q = quantizeAngleDeg(val, activeStepDeg);
      if (Math.abs(q - val) > 1e-5) {
        perAxisQuantized = true;
      }
      perAxisRpy[i] = q;
    }
  }

  if (anyPerAxisSnapped) {
    const allZero =
      perAxisRpy[0] === 0 && perAxisRpy[1] === 0 && perAxisRpy[2] === 0;
    const target = formatSnapTarget(options.targetFrameName);
    return {
      rpyDeg: perAxisRpy,
      snapped: true,
      quantized: perAxisQuantized,
      kind: 'relative-right-angle',
      label: allZero ? `SNAP 0° · ${target}` : `SNAP 90° · ${target}`,
      errorDeg: round5(maxPerAxisErr),
    };
  }

  // 4. Coarse (45°) or fine (5°) step quantization outside the ±6° right-angle magnet
  if (activeStepDeg !== null) {
    const qRpy: Vec3 = [
      quantizeAngleDeg(rawRpy[0], activeStepDeg),
      quantizeAngleDeg(rawRpy[1], activeStepDeg),
      quantizeAngleDeg(rawRpy[2], activeStepDeg),
    ];
    const changed =
      Math.abs(qRpy[0] - rawRpy[0]) > 1e-5 ||
      Math.abs(qRpy[1] - rawRpy[1]) > 1e-5 ||
      Math.abs(qRpy[2] - rawRpy[2]) > 1e-5;
    return {
      rpyDeg: qRpy,
      snapped: false,
      quantized: changed,
      kind: 'step',
      label: null,
      errorDeg: 0,
    };
  }

  return {
    rpyDeg: rawRpy,
    snapped: false,
    quantized: false,
    kind: 'none',
    label: null,
    errorDeg: 0,
  };
}

/**
 * Magnetically snaps each local ROS translation axis (`X`, `Y`, `Z`) independently to `0.000 m`
 * (coplanar / centered on the parent TF frame's YZ, XZ, or XY plane) whenever within `±8 mm`.
 *
 * When `stepSnapEnabled` (`Snap 5mm/5°`) is enabled, remaining unsnapped axes quantize to `5 mm`
 * while the `±8 mm` axis-zero magnet cleanly pulls near-zero axes to exact `0.000 m`.
 * When `bypassSnap` is true (`Alt` held), returns raw coordinates untouched.
 */
export function snapTranslation(options: TranslationSnapOptions): TranslationSnapResult {
  const rawXyz: Vec3 = [
    round5(options.localXyz[0]),
    round5(options.localXyz[1]),
    round5(options.localXyz[2]),
  ];

  if (options.bypassSnap) {
    return {
      xyz: rawXyz,
      snappedAxes: [],
      snapped: false,
      quantized: false,
      label: null,
    };
  }

  const zeroThreshold = options.zeroThresholdMeters ?? MAGNETIC_TRANSLATION_ZERO_THRESHOLD_M;
  const stepMeters = options.stepMeters ?? STEP_TRANSLATION_M;
  const axisKeys: readonly RosAxis[] = ['x', 'y', 'z'];

  const out: Vec3 = [0, 0, 0];
  const snappedAxes: RosAxis[] = [];
  let quantized = false;

  for (let i = 0; i < 3; i++) {
    const v = rawXyz[i]!;
    if (Math.abs(v) <= zeroThreshold) {
      out[i] = 0;
      snappedAxes.push(axisKeys[i]!);
    } else if (options.stepSnapEnabled && stepMeters > 0) {
      const q = round5(Math.round(v / stepMeters) * stepMeters);
      if (Math.abs(q - v) > 1e-6) {
        quantized = true;
      }
      out[i] = q;
    } else {
      out[i] = v;
    }
  }

  const target = formatSnapTarget(options.targetFrameName);
  const label =
    snappedAxes.length > 0
      ? `SNAP ${snappedAxes.map((ax) => `${ax.toUpperCase()}=0`).join(' ')} · ${target}`
      : null;

  return {
    xyz: out,
    snappedAxes,
    snapped: snappedAxes.length > 0,
    quantized,
    label,
  };
}

/**
 * Computes canonical `rig.spec.v1` mount transform (`xyz`, `rpy_deg`) for drag-to-connect release:
 * - `snapMode === 'flush'`: snaps flush to `xyz = [0, 0, 0], rpy_deg = [0, 0, 0]`.
 * - `snapMode === 'offset'` with `bypassSnap === true` (`Alt` held): preserves exact raw spatial
 *   offset and orientation relative to the target TF frame.
 * - `snapMode === 'offset'` without `Alt`: preserves the spatial offset `xyz` and magnetically
 *   snaps orientation to a relative or world right angle only when within `±6°` geodesic angle
 *   (`worldThresholdDeg` / `MAGNETIC_ROTATION_THRESHOLD_DEG`); outside that capture window,
 *   preserves deliberate tilts untouched (`snapped: false, kind: 'none', label: null`).
 */
export function snapDragConnectTransform(params: {
  hostFrameWorldMatrix: THREE.Matrix4;
  childWorldMatrix: THREE.Matrix4;
  snapMode: 'flush' | 'offset';
  bypassSnap?: boolean;
  worldThresholdDeg?: number;
  targetFrameName?: string | null;
}): DragConnectSnapResult {
  const target = formatSnapTarget(params.targetFrameName);
  if (params.snapMode === 'flush') {
    return {
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
      snapped: true,
      kind: 'flush',
      label: `SNAP · ${target}`,
    };
  }

  const localThreeMat = params.hostFrameWorldMatrix
    .clone()
    .invert()
    .multiply(params.childWorldMatrix);
  const rawTf = threeMatrixToRosTransform(localThreeMat);
  const cleanXyz: Vec3 = [round5(rawTf.xyz[0]), round5(rawTf.xyz[1]), round5(rawTf.xyz[2])];
  const cleanRawRpy: Vec3 = [
    cleanAngleDeg(rawTf.rpy_deg[0]),
    cleanAngleDeg(rawTf.rpy_deg[1]),
    cleanAngleDeg(rawTf.rpy_deg[2]),
  ];

  if (params.bypassSnap) {
    return {
      xyz: cleanXyz,
      rpy_deg: cleanRawRpy,
      snapped: false,
      kind: 'none',
      label: null,
    };
  }

  const thresholdDeg = params.worldThresholdDeg ?? MAGNETIC_ROTATION_THRESHOLD_DEG;
  const qParent = threeMatrixToRosWorldQuat(params.hostFrameWorldMatrix);
  const qLocal = rosRpyDegToRosQuat(cleanRawRpy).normalize();
  const qWorld = qParent.clone().multiply(qLocal).normalize();

  const relBest = findNearestRightAngleOrientationRos(qLocal);
  const worldBest = findNearestRightAngleOrientationRos(qWorld);
  const parentWorldAligned = isQuatWorldRightAngleAligned(qParent);

  const relQualifies = relBest.errorDeg <= thresholdDeg;
  const worldQualifies = worldBest.errorDeg <= thresholdDeg;

  if (!relQualifies && !worldQualifies) {
    return {
      xyz: cleanXyz,
      rpy_deg: cleanRawRpy,
      snapped: false,
      kind: 'none',
      label: null,
    };
  }

  let pickWorld = false;
  if (relQualifies && worldQualifies) {
    if (Math.abs(relBest.errorDeg - worldBest.errorDeg) <= 1e-3) {
      pickWorld = !parentWorldAligned;
    } else {
      pickWorld = worldBest.errorDeg < relBest.errorDeg;
    }
  } else {
    pickWorld = worldQualifies;
  }

  if (pickWorld) {
    const qLocalSnapped = qParent
      .clone()
      .invert()
      .multiply(worldBest.orientation.quat)
      .normalize();
    const snappedRaw = rosQuatToRosRpyDeg(qLocalSnapped);
    const snappedRpy: Vec3 = [
      cleanAngleDeg(snappedRaw[0]),
      cleanAngleDeg(snappedRaw[1]),
      cleanAngleDeg(snappedRaw[2]),
    ];
    const isFlat = worldBest.orientation.isWorldFlat;
    return {
      xyz: cleanXyz,
      rpy_deg: snappedRpy,
      snapped: true,
      kind: isFlat ? 'world-flat' : 'world-right-angle',
      label: isFlat ? 'SNAP 0° · WORLD' : 'SNAP 90° · WORLD',
    };
  }

  const canonical = relBest.orientation.rpyDeg;
  const snappedRpy: Vec3 = [
    snapCanonical180Sign(canonical[0], cleanRawRpy[0]),
    snapCanonical180Sign(canonical[1], cleanRawRpy[1]),
    snapCanonical180Sign(canonical[2], cleanRawRpy[2]),
  ];
  return {
    xyz: cleanXyz,
    rpy_deg: snappedRpy,
    snapped: true,
    kind: 'relative-right-angle',
    label: relBest.orientation.isIdentity ? `SNAP 0° · ${target}` : `SNAP 90° · ${target}`,
  };
}
