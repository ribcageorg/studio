import * as THREE from 'three';
import { rosRpyDegToRosQuat } from '../../spec/coords';
import type { FiducialSpec, RigSpec, Vec3 } from '../../spec/types';
import { TAG36H11_BIT_X, TAG36H11_BIT_Y, TAG36H11_CODES } from './tag36h11Data';

export const TAG36H11_FAMILY = 'tag36h11';
export const DEFAULT_FIDUCIAL_FAMILY = TAG36H11_FAMILY;
export const DEFAULT_FIDUCIAL_SIZE_M = 0.12;
export const DEFAULT_FIDUCIAL_THICKNESS_M = 0.004;
export const DEFAULT_FIDUCIAL_QUIET_ZONE_CELLS = 1;
export const MIN_FIDUCIAL_SIZE_M = 0.01;
export const MAX_FIDUCIAL_SIZE_M = 2.0;

export interface FiducialGrid {
  /** Number of columns (e.g. 10 for tag36h11 with 1-cell quiet zone, 8 without). */
  width: number;
  /** Number of rows (e.g. 10 for tag36h11 with 1-cell quiet zone, 8 without). */
  height: number;
  /**
   * Row-major monochrome grid (`0` = black, `255` = white).
   * Row 0 is the TOP of the upright tag (`+Y_tag`), row `height - 1` is the BOTTOM (`-Y_tag`).
   * Col 0 is the LEFT of the upright tag (`-X_tag`), col `width - 1` is the RIGHT (`+X_tag`).
   */
  cells: Uint8Array;
}

export interface FiducialFamilyDef {
  /** Canonical declarative family identifier (e.g. `"tag36h11"`, future `"aruco_4x4_50"`). */
  readonly id: string;
  /** Human-readable label shown in Studio UI & selectors. */
  readonly label: string;
  /** Short badge/tag label (e.g. `"AprilTag"`). */
  readonly groupLabel: string;
  /** Default mount name prefix when attaching a new tag of this family (e.g. `"apriltag"`). */
  readonly defaultMountPrefix: string;
  /** Inclusive minimum valid integer tag ID. */
  readonly minId: number;
  /** Inclusive maximum valid integer tag ID. */
  readonly maxId: number;
  /** Number of cells across the outer black border square (`size_m` physical reference). */
  readonly borderCells: number;
  /** Number of white quiet-zone cells on each side of the black border square. */
  readonly quietZoneCells: number;
  /** Total cells per side (`borderCells + 2 * quietZoneCells`). */
  readonly totalCells: number;
  /** Optional minimum Hamming distance metadata. */
  readonly minHamming?: number;
  /** Validate a tag ID against this family, throwing RangeError / TypeError on invalid input. */
  validateTagId(tagId: number): number;
  /** Clamp and round a numeric input to a valid integer tag ID for this family. */
  clampTagId(tagId: number): number;
  /** Generate the bit-accurate binary grid (`0` = black, `255` = white). */
  generateGrid(
    tagId: number,
    options?: { includeQuietZone?: boolean; quietZoneCells?: number },
  ): FiducialGrid;
}

export interface FiducialPlaqueDimensions {
  /** Physical side length (m) of the outer black border square (`size_m`). */
  borderSizeM: number;
  /** Physical side length (m) of one grid cell (`size_m / borderCells`). */
  cellSizeM: number;
  /** Physical side length (m) of the full plaque including white quiet zone (`1.25 * size_m` for tag36h11). */
  totalSizeM: number;
  /** Backing thickness (m) extending into `-Z` behind the `z = 0` front face. */
  backingThicknessM: number;
}

export type FiducialFacePresetId = 'left' | 'right' | 'front' | 'rear' | 'top' | 'bottom';

export interface FiducialFacePreset {
  readonly id: FiducialFacePresetId;
  readonly label: string;
  /** ROS REP-103 extrinsic XYZ (= intrinsic ZYX) Euler angles in degrees. */
  readonly rpy_deg: Readonly<Vec3>;
  /** Expected outward normal (`+Z_tag`) in parent ROS REP-103 coordinates. */
  readonly normalRos: Readonly<Vec3>;
  /** Expected upright up axis (`+Y_tag`) in parent ROS REP-103 coordinates. */
  readonly upRos: Readonly<Vec3>;
  /** Expected right axis (`+X_tag = +Y_tag × +Z_tag`) in parent ROS REP-103 coordinates. */
  readonly rightRos: Readonly<Vec3>;
}

/**
 * Quick face-orientation presets mapping the canonical tag frame (`+X` right, `+Y` up,
 * `+Z` outward normal) onto the 6 canonical ROS REP-103 parent directions:
 * - Side/Front/Rear faces keep the tag upright (`+Y_tag = +Z_ros`).
 * - Top/Bottom faces align tag top (`+Y_tag`) with robot forward (`+X_ros`).
 */
export const FIDUCIAL_FACE_PRESETS: readonly FiducialFacePreset[] = [
  {
    id: 'left',
    label: 'Left',
    rpy_deg: [90, 0, 180],
    normalRos: [0, 1, 0],
    upRos: [0, 0, 1],
    rightRos: [-1, 0, 0],
  },
  {
    id: 'right',
    label: 'Right',
    rpy_deg: [90, 0, 0],
    normalRos: [0, -1, 0],
    upRos: [0, 0, 1],
    rightRos: [1, 0, 0],
  },
  {
    id: 'front',
    label: 'Front',
    rpy_deg: [90, 0, 90],
    normalRos: [1, 0, 0],
    upRos: [0, 0, 1],
    rightRos: [0, 1, 0],
  },
  {
    id: 'rear',
    label: 'Rear',
    rpy_deg: [90, 0, -90],
    normalRos: [-1, 0, 0],
    upRos: [0, 0, 1],
    rightRos: [0, -1, 0],
  },
  {
    id: 'top',
    label: 'Top',
    rpy_deg: [0, 0, -90],
    normalRos: [0, 0, 1],
    upRos: [1, 0, 0],
    rightRos: [0, -1, 0],
  },
  {
    id: 'bottom',
    label: 'Bottom',
    rpy_deg: [180, 0, 90],
    normalRos: [0, 0, -1],
    upRos: [1, 0, 0],
    rightRos: [0, 1, 0],
  },
];

const FACE_PRESET_QUATS = new Map<FiducialFacePresetId, THREE.Quaternion>(
  FIDUCIAL_FACE_PRESETS.map((preset) => [preset.id, rosRpyDegToRosQuat(preset.rpy_deg)]),
);

export function getFiducialFacePreset(id: FiducialFacePresetId): FiducialFacePreset {
  const found = FIDUCIAL_FACE_PRESETS.find((p) => p.id === id);
  if (!found) {
    throw new Error(`Unknown fiducial face preset "${id}"`);
  }
  return found;
}

/**
 * Matches an arbitrary ROS `rpy_deg` orientation against the 6 canonical face presets
 * using quaternion equivalence (immune to Euler angle wraparound / gimbal aliases).
 */
export function matchFiducialFacePreset(
  rpyDeg: Readonly<Vec3>,
  toleranceDeg = 0.75,
): FiducialFacePresetId | null {
  const qCurrent = rosRpyDegToRosQuat(rpyDeg);
  const cosHalfTol = Math.cos(((toleranceDeg * Math.PI) / 180) * 0.5);
  for (const preset of FIDUCIAL_FACE_PRESETS) {
    const qPreset = FACE_PRESET_QUATS.get(preset.id);
    if (!qPreset) continue;
    if (Math.abs(qCurrent.dot(qPreset)) >= cosHalfTol) {
      return preset.id;
    }
  }
  return null;
}

type Mat3 = [
  [number, number, number],
  [number, number, number],
  [number, number, number],
];

function rpyDegToRotMat(rollDeg: number, pitchDeg: number, yawDeg: number): Mat3 {
  const r = (rollDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  const cr = Math.cos(r);
  const sr = Math.sin(r);
  const cp = Math.cos(p);
  const sp = Math.sin(p);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  return [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
}

const FACING_ORDER: readonly FiducialFacePresetId[] = [
  'front',
  'rear',
  'left',
  'right',
  'top',
  'bottom',
];

const FACING_ROT_MATS: ReadonlyArray<{ side: FiducialFacePresetId; mat: Mat3 }> = FACING_ORDER.map(
  (side) => {
    const preset = getFiducialFacePreset(side);
    return {
      side,
      mat: rpyDegToRotMat(preset.rpy_deg[0], preset.rpy_deg[1], preset.rpy_deg[2]),
    };
  },
);

/**
 * Matches an arbitrary ROS `rpy_deg` orientation against `ribcage`'s `Fiducial.facing(side, ..., roll_deg=...)`
 * by checking alignment of local `+Z` outward normal with each cardinal robot face and extracting
 * any in-plane rotation `rollDeg` around local `+Z`. Mirrors `ribcage.v1.apriltag.match_fiducial_facing`.
 */
export function matchFiducialFacing(
  rpyDeg: Readonly<Vec3>,
  tol = 1e-3,
): { side: FiducialFacePresetId; rollDeg: number } | null {
  const rot = rpyDegToRotMat(rpyDeg[0] ?? 0, rpyDeg[1] ?? 0, rpyDeg[2] ?? 0);
  const zx = rot[0][2];
  const zy = rot[1][2];
  const zz = rot[2][2];

  for (const { side, mat } of FACING_ROT_MATS) {
    const dot = zx * mat[0][2] + zy * mat[1][2] + zz * mat[2][2];
    if (dot >= 1.0 - tol) {
      // rel = base_rot.T @ rot; we only need rel[0][0] and rel[1][0]
      const rel00 =
        mat[0][0] * rot[0][0] + mat[1][0] * rot[1][0] + mat[2][0] * rot[2][0];
      const rel10 =
        mat[0][1] * rot[0][0] + mat[1][1] * rot[1][0] + mat[2][1] * rot[2][0];
      let rollDeg = (Math.atan2(rel10, rel00) * 180) / Math.PI;
      if (Math.abs(rollDeg) < 1e-3) {
        rollDeg = 0;
      } else if (Math.abs(Math.abs(rollDeg) - 180) < 1e-3) {
        rollDeg = 180;
      } else {
        rollDeg = Math.round(rollDeg * 1e4) / 1e4;
      }
      return { side, rollDeg };
    }
  }
  return null;
}

const TAG36H11_BORDER_CELLS = 8;
const TAG36H11_QUIET_ZONE_CELLS = 1;
const TAG36H11_TOTAL_CELLS = TAG36H11_BORDER_CELLS + 2 * TAG36H11_QUIET_ZONE_CELLS;

function validateTag36h11Id(tagId: number): number {
  if (typeof tagId !== 'number' || !Number.isInteger(tagId)) {
    throw new TypeError(`tag_id must be an integer, got ${String(tagId)}`);
  }
  if (tagId < 0 || tagId >= TAG36H11_CODES.length) {
    throw new RangeError(
      `tag_id must be in [0, ${TAG36H11_CODES.length - 1}] for ${TAG36H11_FAMILY}, got ${tagId}`,
    );
  }
  return tagId;
}

function clampTag36h11Id(tagId: number): number {
  if (!Number.isFinite(tagId)) return 0;
  return Math.max(0, Math.min(TAG36H11_CODES.length - 1, Math.round(tagId)));
}

/**
 * Generates the exact canonical AprilRobotics `tag36h11` binary grid (`0` = black, `255` = white),
 * matching `ribcage.v1.apriltag.tag36h11_grid(tag_id)` bit-for-bit using `BigInt` shifts
 * (mandatory because `tag36h11` codes are 36-bit integers exceeding JS 32-bit bitwise ops).
 */
export function generateTag36h11Grid(
  tagId: number,
  options?: { includeQuietZone?: boolean; quietZoneCells?: number },
): FiducialGrid {
  const tid = validateTag36h11Id(tagId);
  const includeQuietZone = options?.includeQuietZone ?? true;
  const qz = includeQuietZone
    ? Math.max(0, Math.trunc(options?.quietZoneCells ?? TAG36H11_QUIET_ZONE_CELLS))
    : 0;
  const code = TAG36H11_CODES[tid]!;

  const total = TAG36H11_BORDER_CELLS + 2 * qz;
  const full = new Uint8Array(total * total);

  // Outer white quiet zone (qz cells on each side)
  if (qz > 0) {
    for (let r = 0; r < total; r++) {
      for (let c = 0; c < total; c++) {
        if (r < qz || r >= total - qz || c < qz || c >= total - qz) {
          full[r * total + c] = 255;
        }
      }
    }
  }

  // 6x6 payload placed inside the 8x8 black border (borderStart = qz)
  for (let bitIdx = 0; bitIdx < 36; bitIdx++) {
    const shift = BigInt(35 - bitIdx);
    if (((code >> shift) & 1n) === 1n) {
      const row = TAG36H11_BIT_Y[bitIdx]! + qz;
      const col = TAG36H11_BIT_X[bitIdx]! + qz;
      full[row * total + col] = 255;
    }
  }

  return { width: total, height: total, cells: full };
}

export const TAG36H11_FAMILY_DEF: FiducialFamilyDef = {
  id: TAG36H11_FAMILY,
  label: 'AprilTag tag36h11',
  groupLabel: 'AprilTag',
  defaultMountPrefix: 'apriltag',
  minId: 0,
  maxId: TAG36H11_CODES.length - 1,
  borderCells: TAG36H11_BORDER_CELLS,
  quietZoneCells: TAG36H11_QUIET_ZONE_CELLS,
  totalCells: TAG36H11_TOTAL_CELLS,
  minHamming: 11,
  validateTagId: validateTag36h11Id,
  clampTagId: clampTag36h11Id,
  generateGrid: generateTag36h11Grid,
};

const fiducialFamilyRegistry = new Map<string, FiducialFamilyDef>([
  [TAG36H11_FAMILY_DEF.id, TAG36H11_FAMILY_DEF],
]);

/**
 * Registers an additional fiducial family (e.g. ArUco `aruco_4x4_50` or other AprilTag families)
 * so the UI selector, validator, and 3D plaque renderer support it automatically.
 */
export function registerFiducialFamily(def: FiducialFamilyDef): void {
  fiducialFamilyRegistry.set(def.id, def);
}

/**
 * Unregisters a dynamically added fiducial family (intended for tests).
 */
export function unregisterFiducialFamily(familyId: string): boolean {
  if (familyId === TAG36H11_FAMILY) return false;
  return fiducialFamilyRegistry.delete(familyId);
}

export function getFiducialFamily(familyId: string): FiducialFamilyDef | undefined {
  return fiducialFamilyRegistry.get(familyId);
}

export function listFiducialFamilies(): FiducialFamilyDef[] {
  return Array.from(fiducialFamilyRegistry.values());
}

export function clampFiducialSizeM(sizeM: number): number {
  if (!Number.isFinite(sizeM) || sizeM <= 0) return DEFAULT_FIDUCIAL_SIZE_M;
  const clamped = Math.max(MIN_FIDUCIAL_SIZE_M, Math.min(MAX_FIDUCIAL_SIZE_M, sizeM));
  return Math.round(clamped * 10000) / 10000;
}

export function normalizeFiducialSpec(raw: Partial<FiducialSpec> | null | undefined): FiducialSpec {
  const requestedFamily = typeof raw?.family === 'string' ? raw.family.trim() : '';
  const familyDef = getFiducialFamily(requestedFamily) ?? TAG36H11_FAMILY_DEF;
  const tagId = familyDef.clampTagId(typeof raw?.tag_id === 'number' ? raw.tag_id : 0);
  const sizeM = clampFiducialSizeM(
    typeof raw?.size_m === 'number' ? raw.size_m : DEFAULT_FIDUCIAL_SIZE_M,
  );
  const thicknessM =
    typeof raw?.thickness_m === 'number' && Number.isFinite(raw.thickness_m) && raw.thickness_m > 0
      ? Math.round(raw.thickness_m * 1e6) / 1e6
      : undefined;
  const quietZoneCells =
    typeof raw?.quiet_zone_cells === 'number' &&
    Number.isInteger(raw.quiet_zone_cells) &&
    raw.quiet_zone_cells >= 0
      ? raw.quiet_zone_cells
      : undefined;
  return {
    family: familyDef.id,
    tag_id: tagId,
    size_m: sizeM,
    ...(thicknessM !== undefined ? { thickness_m: thicknessM } : {}),
    ...(quietZoneCells !== undefined ? { quiet_zone_cells: quietZoneCells } : {}),
  };
}

export function computeFiducialPlaqueDimensions(
  spec: Pick<FiducialSpec, 'family' | 'size_m' | 'thickness_m' | 'quiet_zone_cells'>,
): FiducialPlaqueDimensions {
  const familyDef = getFiducialFamily(spec.family) ?? TAG36H11_FAMILY_DEF;
  const borderSizeM =
    Number.isFinite(spec.size_m) && spec.size_m > 0 ? spec.size_m : DEFAULT_FIDUCIAL_SIZE_M;
  const qz =
    typeof spec.quiet_zone_cells === 'number' &&
    Number.isInteger(spec.quiet_zone_cells) &&
    spec.quiet_zone_cells >= 0
      ? spec.quiet_zone_cells
      : familyDef.quietZoneCells;
  const totalCells = familyDef.borderCells + 2 * qz;
  const cellSizeM = borderSizeM / familyDef.borderCells;
  const totalSizeM = borderSizeM * (totalCells / familyDef.borderCells);
  const backingThicknessM =
    typeof spec.thickness_m === 'number' && Number.isFinite(spec.thickness_m) && spec.thickness_m > 0
      ? spec.thickness_m
      : Math.max(0.002, Math.min(0.006, borderSizeM * 0.03));
  return {
    borderSizeM,
    cellSizeM,
    totalSizeM,
    backingThicknessM,
  };
}

/**
 * Returns canonical `(TL, TR, BR, BL)` 3D black-border corners in the tag frame (`z = 0`),
 * matching `ribcage.v1.apriltag.tag36h11_corner_points_3d(size_m)`.
 */
export function fiducialBorderCornerPoints3d(sizeM: number): [Vec3, Vec3, Vec3, Vec3] {
  if (!Number.isFinite(sizeM) || sizeM <= 0) {
    throw new RangeError(`size_m must be finite and > 0, got ${String(sizeM)}`);
  }
  const h = 0.5 * sizeM;
  return [
    [-h, h, 0],
    [h, h, 0],
    [h, -h, 0],
    [-h, -h, 0],
  ];
}

export function generateFiducialGrid(
  spec: Pick<FiducialSpec, 'family' | 'tag_id' | 'quiet_zone_cells'>,
  options?: { includeQuietZone?: boolean; quietZoneCells?: number },
): FiducialGrid {
  const familyDef = getFiducialFamily(spec.family);
  if (!familyDef) {
    throw new Error(`Unsupported fiducial family "${spec.family}"`);
  }
  const effectiveOptions =
    options?.quietZoneCells !== undefined || spec.quiet_zone_cells === undefined
      ? options
      : { ...options, quietZoneCells: spec.quiet_zone_cells };
  return familyDef.generateGrid(spec.tag_id, effectiveOptions);
}

export function getFiducialSpec(spec: RigSpec | null | undefined): FiducialSpec | null {
  if (!spec || spec.base.kind !== 'fiducial') return null;
  return {
    family: spec.base.family,
    tag_id: spec.base.tag_id,
    size_m: spec.base.size_m,
    ...(spec.base.thickness_m !== undefined ? { thickness_m: spec.base.thickness_m } : {}),
    ...(spec.base.quiet_zone_cells !== undefined
      ? { quiet_zone_cells: spec.base.quiet_zone_cells }
      : {}),
  };
}

export function isFiducialRigSpec(spec: RigSpec | null | undefined): boolean {
  return spec?.base.kind === 'fiducial';
}

/**
 * Collects all `tag_id` values currently in use for `family` across a rig tree
 * (root + all nested mounted sub-rigs).
 */
export function collectUsedFiducialTagIds(
  root: RigSpec | null | undefined,
  family: string,
): Set<number> {
  const used = new Set<number>();
  if (!root) return used;
  const visit = (rig: RigSpec) => {
    if (rig.base.kind === 'fiducial' && rig.base.family === family) {
      used.add(rig.base.tag_id);
    }
    for (const mount of rig.mounts) {
      visit(mount.rig);
    }
  };
  visit(root);
  return used;
}

/**
 * Allocates the lowest unused integer `tag_id` for `family` across `root`,
 * falling back to `familyDef.minId` if the entire range is occupied.
 */
export function allocateNextFiducialTagId(
  root: RigSpec | null | undefined,
  family = DEFAULT_FIDUCIAL_FAMILY,
): number {
  const familyDef = getFiducialFamily(family) ?? TAG36H11_FAMILY_DEF;
  const used = collectUsedFiducialTagIds(root, familyDef.id);
  for (let id = familyDef.minId; id <= familyDef.maxId; id++) {
    if (!used.has(id)) {
      return id;
    }
  }
  return familyDef.minId;
}

export function createFiducialRigSpec(options?: {
  family?: string;
  tag_id?: number;
  size_m?: number;
  thickness_m?: number;
  quiet_zone_cells?: number;
  name?: string;
}): RigSpec {
  const fiducial = normalizeFiducialSpec({
    family: options?.family ?? DEFAULT_FIDUCIAL_FAMILY,
    tag_id: options?.tag_id ?? 0,
    size_m: options?.size_m ?? DEFAULT_FIDUCIAL_SIZE_M,
    ...(options?.thickness_m !== undefined ? { thickness_m: options.thickness_m } : {}),
    ...(options?.quiet_zone_cells !== undefined
      ? { quiet_zone_cells: options.quiet_zone_cells }
      : {}),
  });
  const familyDef = getFiducialFamily(fiducial.family) ?? TAG36H11_FAMILY_DEF;
  const defaultName = `${familyDef.defaultMountPrefix}_${fiducial.tag_id}`;
  const name = options?.name?.trim() || defaultName;
  const rootLink = 'tag';

  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link: rootLink,
    base: {
      kind: 'fiducial',
      family: fiducial.family,
      tag_id: fiducial.tag_id,
      size_m: fiducial.size_m,
      ...(fiducial.thickness_m !== undefined ? { thickness_m: fiducial.thickness_m } : {}),
      ...(fiducial.quiet_zone_cells !== undefined
        ? { quiet_zone_cells: fiducial.quiet_zone_cells }
        : {}),
    },
    frames: [],
    mounts: [],
    links: [rootLink],
    category: 'fiducial',
    default_name: defaultName,
    default_mount_name: defaultName,
  };
}
