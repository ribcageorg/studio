import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import {
  computeFrameTransformsThree,
  GLTF_Y_UP_TO_ROS_Z_UP_MATRIX,
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
  threeMatrixToRosWorldQuat,
  threePosToRos,
} from '../spec/coords';
import {
  getInMemoryRigModel,
  isEphemeralInMemoryGlbUri,
} from '../spec/inMemoryRigRegistry';
import { resolveRegisteredInMemoryGlbUri } from '../spec/remoteUrdfHydration';
import type { RigMount, RigSpec, ThemeMode, Vec3 } from '../spec/types';
import { createEl } from '../shared/dom';
import { getThemePalette } from '../shared/theme';
import { computeExplodeOffset, stepExplodeFactor } from '../viewer/explode';
import {
  normalizeAngle,
  resolveViewCubeAngles,
  shortestAngleDelta,
  VIEW_CUBE_MAX_ELEVATION,
  ViewCube,
  type ViewCubeTargetId,
} from '../viewer/ViewCube';
import { RigContourPass } from '../viewer/contourPass';
import {
  applyStudioRendererToneMapping,
  buildLineArtRigVisual,
  createStudioEnvironmentMap,
  createStudioLightingRig,
  DEFAULT_RIG_RENDER_STYLE,
  prewarmGlbAsset,
  RIG_RENDER_STYLES,
  type LineArtRigVisual,
  type RigHighlightState,
  type RigRenderStyle,
  type StudioEnvironmentHandle,
  type StudioLightingRig,
} from '../viewer/lineArt';
import {
  getAllConnectionPoints,
  getRigSpecAtPath,
  getSelectionMountPath,
  getSelectionRigPath,
  normalizeCrossRigSelection,
  resolveActiveMountForSelection,
  rigPathKey,
  wouldCreateMountCycle,
  type FloorItem,
  type StudioSelection,
} from './state';
import {
  buildFloorDropReticle,
  createStudioFloorGrid,
  DEFAULT_FLOOR_GRID_STYLE,
  FLOOR_GRID_STYLES,
  normalizeFloorGridStyle,
  parseFloorGridStyle,
  type FloorGridStyle,
  type StudioFloorGrid,
} from './floorGrid';
import {
  buildCollapsedAndExplodedProfiles,
  buildProjectedViewProfile,
  collectVisibleRigMeshSources,
  computeCameraBasis,
  computeProjectedBoxFraming,
  computeProjectedPointsFraming,
  computeProjectedProfileFraming,
  computeVisibleMeshesBounds,
  HOME_MAX_PERSP_CORNER_NDC,
  HOME_TARGET_FILL_RATIO,
  measureProjectedBoxCoverage,
  measureProjectedMeshesCoverage,
  MIN_FRAMING_HALF_EXTENT,
  type CameraBasis,
  type FramingMeshSource,
  type ProjectedBoxFramingInput,
  type ProjectedBoxFramingResult,
  type ProjectedPointsFramingInput,
  type ProjectedProfileFramingInput,
  type ProjectedScreenCoverage,
  type ProjectedViewProfile,
} from './cameraFraming';
import {
  buildTfTreeGraph,
  computeAncestorChain,
  computeHoverMountConnections,
  computeMountedTransformFromWorld,
  computeVisibleTfRigKeys,
  findMagneticTetherCandidate,
  formatQualifiedFrameLabel,
  isFloorRigKey,
  makeFloorRigKey,
  makeFloorTfFrameId,
  makeTfFrameId,
  parseTfFrameId,
  resolveWireConnection,
  type FloorItemTfInput,
  type MagneticTetherCandidate,
  type RigRuntimeTfData,
  type TfFrameId,
  type TfFrameNode,
  type TfFrameProminence,
  type TfTreeGraph,
  type TfVisibilityMode,
} from './tfTree';
import {
  snapDragConnectTransform,
  snapRotation,
  snapTranslation,
  type RosAxis,
} from './snapMath';
import {
  buildCoplanarSnapGuides,
  buildOrientedFrameSquare,
  buildRosTriadGroup,
  buildTwoPassDashedEdges,
  buildTwoPassSolidEdges,
  disposeObjectTree,
  type FrameSquareEmphasis,
} from './tfVisuals';

export type GizmoMode = 'translate' | 'rotate';
export type CameraProjectionMode = 'ortho' | 'persp';

export interface SnapTargetRef {
  id: TfFrameId;
  rigPath: string[];
  frameName: string;
}

export interface ProjectedSnapTarget extends SnapTargetRef {
  label: string;
  x: number;
  y: number;
  isCustomFrame: boolean;
  isRoot: boolean;
  isSubRig: boolean;
  isMountPoint: boolean;
  prominence: TfFrameProminence;
}
export const CAMERA_PROJECTION_MODES: readonly CameraProjectionMode[] = ['ortho', 'persp'];
export const DEFAULT_CAMERA_PROJECTION: CameraProjectionMode = 'ortho';

export type WheelZoomMode = 'modifier' | 'always' | 'none';

export function parseWheelZoomMode(raw: string | null | undefined): WheelZoomMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'modifier' || normalized === 'always' || normalized === 'none') {
    return normalized;
  }
  return undefined;
}

export type CameraViewPreset = 'home' | 'iso' | ViewCubeTargetId;
export interface CameraViewAngles {
  azimuth: number;
  elevation: number;
}
export type CameraViewInput = CameraViewPreset | CameraViewAngles | string;

export function parseCameraProjectionMode(
  raw: string | null | undefined,
): CameraProjectionMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'ortho' || normalized === 'orthographic') return 'ortho';
  if (normalized === 'persp' || normalized === 'perspective') return 'persp';
  return undefined;
}

export function parseCameraView(
  raw: CameraViewInput | null | undefined,
): CameraViewAngles | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'object') {
    if (Number.isFinite(raw.azimuth) && Number.isFinite(raw.elevation)) {
      return {
        azimuth: normalizeAngle(raw.azimuth),
        elevation: Math.max(-VIEW_CUBE_MAX_ELEVATION, Math.min(VIEW_CUBE_MAX_ELEVATION, raw.elevation)),
      };
    }
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'iso' || normalized === 'isometric' || normalized === 'home' || normalized === 'default') {
    return { azimuth: DEFAULT_AZIMUTH, elevation: DEFAULT_ELEVATION };
  }
  const cubeAngles = resolveViewCubeAngles(normalized as ViewCubeTargetId, DEFAULT_AZIMUTH);
  if (cubeAngles) {
    return { azimuth: cubeAngles.azimuth, elevation: cubeAngles.elevation };
  }
  const parts = normalized.split(',').map((part) => part.trim().replace(/deg$/i, '').trim());
  if (parts.length === 2) {
    const azDeg = Number(parts[0]);
    const elDeg = Number(parts[1]);
    if (Number.isFinite(azDeg) && Number.isFinite(elDeg)) {
      const azRad = normalizeAngle((azDeg * Math.PI) / 180);
      const elRad = Math.max(
        -VIEW_CUBE_MAX_ELEVATION,
        Math.min(VIEW_CUBE_MAX_ELEVATION, (elDeg * Math.PI) / 180),
      );
      return { azimuth: azRad, elevation: elRad };
    }
  }
  return undefined;
}

export function parseCameraAttribute(
  raw: string | null | undefined,
): { projection?: CameraProjectionMode; view?: CameraViewAngles } {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const directProj = parseCameraProjectionMode(trimmed);
  if (directProj) {
    return { projection: directProj };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const left = trimmed.slice(0, colonIdx).trim();
    const right = trimmed.slice(colonIdx + 1).trim();
    const projection = parseCameraProjectionMode(left);
    const view = parseCameraView(right);
    if (projection || view) {
      return { projection, view };
    }
  }
  const directView = parseCameraView(trimmed);
  if (directView) {
    return { view: directView };
  }
  return {};
}

export type { ViewCubeTargetId, FloorGridStyle };
export {
  FLOOR_GRID_STYLES,
  DEFAULT_FLOOR_GRID_STYLE,
  normalizeFloorGridStyle,
  parseFloorGridStyle,
};

export const STUDIO_CATALOG_MIME = 'application/x-ribcage-catalog-id';

export type EditableStudioSelection = Extract<
  StudioSelection,
  { kind: 'frame' | 'mount' | 'floor' }
>;

export interface StudioViewportCallbacks {
  onSelect?: (selection: StudioSelection | null) => void;
  onLiveTransformChange?: (
    selection: EditableStudioSelection,
    xyz: Vec3,
    rpyDeg: Vec3,
  ) => void;
  onTransformCommit?: (
    selection: EditableStudioSelection,
    xyz: Vec3,
    rpyDeg: Vec3,
  ) => void;
  onDropCatalogItem?: (
    catalogId: string,
    parentFrame: string,
    options?: { targetRigPath?: string[]; xyz?: Vec3; rpy_deg?: Vec3 },
  ) => void;
  onDropCatalogItemOnFloor?: (
    catalogId: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ) => void;
  onMoveFloorItem?: (
    floorItemId: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ) => void;
  onAttachFloorItemToFrame?: (
    floorItemId: string,
    targetRigPath: string[],
    targetParentFrame: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ) => void;
  onDeleteFloorItem?: (floorItemId: string) => void;
  onAddChildFrame?: (rigPath: string[], parentFrame: string) => void;
  onRenameCustomFrame?: (rigPath: string[], currentName: string, nextName: string) => void;
  onDeleteCustomFrame?: (rigPath: string[], frameName: string) => void;
  onDeleteMount?: (mountPath: string[]) => void;
  onReparentMount?: (
    sourceMountPath: string[],
    targetRigPath: string[],
    targetParentFrame: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ) => void;
  onReparentCustomFrame?: (
    rigPath: string[],
    frameName: string,
    targetParentFrame: string,
  ) => void;
  onTfModeChange?: (mode: TfVisibilityMode) => void;
  onRenderStyleChange?: (style: RigRenderStyle) => void;
  onFloorGridStyleChange?: (style: FloorGridStyle) => void;
  onCameraProjectionChange?: (mode: CameraProjectionMode) => void;
  onHoverRigChange?: (rigKey: string | null) => void;
  onRenderFrame?: (info: ViewportRenderFrameInfo) => void;
  onConnectError?: (message: string) => void;
  getActiveDragCatalogId?: () => string | null;
  getActiveDragCatalogSpec?: () => RigSpec | null;
  onCancelCatalogDrag?: () => void;
  isModalOpen?: () => boolean;
}

export interface ProjectedRigAnchor {
  rigKey: string;
  x: number;
  y: number;
  visible: boolean;
}

export interface ViewportRenderFrameInfo {
  explodeFactor: number;
  anchors: Map<string, ProjectedRigAnchor>;
}

export {
  buildCollapsedAndExplodedProfiles,
  buildProjectedViewProfile,
  collectVisibleRigMeshSources,
  computeCameraBasis,
  computeProjectedBoxFraming,
  computeProjectedPointsFraming,
  computeProjectedProfileFraming,
  computeVisibleMeshesBounds,
  HOME_MAX_PERSP_CORNER_NDC,
  HOME_TARGET_FILL_RATIO,
  measureProjectedBoxCoverage,
  measureProjectedMeshesCoverage,
  MIN_FRAMING_HALF_EXTENT,
  type CameraBasis,
  type FramingMeshSource,
  type ProjectedBoxFramingInput,
  type ProjectedBoxFramingResult,
  type ProjectedPointsFramingInput,
  type ProjectedProfileFramingInput,
  type ProjectedScreenCoverage,
  type ProjectedViewProfile,
};

export interface StudioViewportOptions {
  theme?: ThemeMode;
  exploded?: boolean;
  gizmoMode?: GizmoMode;
  snapEnabled?: boolean;
  tfMode?: TfVisibilityMode;
  renderStyle?: RigRenderStyle;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  floorGridStyle?: FloorGridStyle;
  cameraProjection?: CameraProjectionMode;
  /** Initial / Home camera view preset ('iso', 'front', 'top', ...) or angles ({ azimuth, elevation } rad or "azDeg,elDeg"). */
  cameraView?: CameraViewInput;
  /** Mount the 3D ViewCube navigation widget (defaults to true; when false, ViewCube DOM is omitted). */
  showViewCube?: boolean;
  /** Mount the Home camera reset button (defaults to true; when false, Home button DOM is omitted). */
  showHome?: boolean;
  /** Lightweight inspect-only mode for docs embeds (disables gizmos, drag-to-mount, floor editing, catalog drops, and Studio editor HUD). */
  readOnly?: boolean;
  /** Render with a transparent WebGL background for seamless page blending (defaults to true in readOnly mode, false in full Studio). */
  transparentBackground?: boolean;
  /** Wheel zoom mode: 'always' (default in Studio), 'modifier' (default in readOnly), or 'none'. */
  wheelZoom?: WheelZoomMode;
  /** Start with RAF loop paused (e.g. off-screen embeds). */
  paused?: boolean;
  /** Start suspended because the 3D workspace tab is hidden (zero idle rendering/resizing). */
  workspaceHidden?: boolean;
  /** In readOnly mode with TF off, dim non-hovered rigs when hovering a specific device. */
  hoverFocusDim?: boolean;
  /**
   * Deprecated no-op: dynamic Home-mode framing now tracks explodeFactor automatically
   * without pre-shrinking the collapsed view.
   */
  includeExplodedFraming?: boolean;
  /** Reserve symmetric left/right horizontal margin (in px, on wide viewports >760px) for side callout columns. */
  framingHorizontalInsetPx?: number;
  /** When true, apply `framingHorizontalInsetPx` only to exploded framing (used for hover-explode + callouts). */
  framingInsetOnExplodeOnly?: boolean;
  callbacks?: StudioViewportCallbacks;
}

export interface StudioViewportCaptureOptions {
  /** Minimum pixel ratio for crisp exports (defaults to 2, capped for safe GPU buffer dimensions). */
  pixelRatio?: number;
}

export interface TetherPreviewOptions {
  hostFrameId?: TfFrameId;
  hostFrameName?: string;
  hostRigPath?: string[];
  childRigLabel: string;
  childRootFrameName: string;
  /** World offset from host frame in ROS meters (default e.g. [0.04, -0.02, 0.06]). */
  offsetRos?: Vec3;
  childWorldPos?: THREE.Vector3;
  altKey?: boolean;
}

interface MountedSubRigVisual {
  mountName: string;
  mountPath: string[];
  topLevelMountName: string;
  parentFrame: string;
  parentSubRig: MountedSubRigVisual | null;
  spec: RigSpec;
  visualKey: string;
  inMemoryMaster: THREE.Object3D | undefined;
  wrapper: THREE.Group;
  visual: LineArtRigVisual;
  anchorLocal: THREE.Vector3;
  baseWorldPosition: THREE.Vector3;
  worldMatrix: THREE.Matrix4;
  guideLine: THREE.Line;
  guideGeo: THREE.BufferGeometry;
  guideMat: THREE.LineDashedMaterial;
}

function resolveRigVisualIdentity(
  spec: RigSpec,
  effectiveBaseUrl?: string,
): { visualKey: string; inMemoryMaster: THREE.Object3D | undefined } {
  const glb = spec.assets?.glb ?? '';
  let resolvedGlb = glb;
  let inMemoryMaster: THREE.Object3D | undefined;
  if (glb && isEphemeralInMemoryGlbUri(glb)) {
    const regUri = resolveRegisteredInMemoryGlbUri(glb);
    if (regUri) {
      resolvedGlb = regUri;
      inMemoryMaster = getInMemoryRigModel(regUri);
    }
  }
  const visualKey = JSON.stringify({
    glb: resolvedGlb,
    coord: spec.assets?.coordinate_system ?? '',
    sourceHash: spec.assets?.source_hash ?? '',
    linkNodes: spec.assets?.link_nodes ?? null,
    pose: spec.pose ?? null,
    urdf: spec.assets?.urdf ?? null,
    urdfSource: spec.urdf_source?.urdf_url ?? spec.assets?.urdf_source?.urdf_url ?? null,
    baseUrl: resolvedGlb ? '' : (effectiveBaseUrl ?? ''),
    base: resolvedGlb ? spec.base.kind : spec.base,
    fiducial: spec.fiducial ?? null,
  });
  return { visualKey, inMemoryMaster };
}

interface RenderedMountEdgeHit {
  mountPath: string[];
  mountName: string;
  startWorld: THREE.Vector3;
  endWorld: THREE.Vector3;
}

interface ActiveMountDrag {
  subRig: MountedSubRigVisual;
  descendants: MountedSubRigVisual[];
  dragPlane: THREE.Plane;
  grabOffset: THREE.Vector3;
  initialPositions: Map<MountedSubRigVisual, THREE.Vector3>;
  currentRootWorldPos: THREE.Vector3;
  currentQuaternion: THREE.Quaternion;
  altKey: boolean;
  tether: MagneticTetherCandidate | null;
}

interface ActiveCatalogDrag {
  catalogId: string;
  childRigLabel: string;
  childRootFrameName: string;
  cursorWorldPos: THREE.Vector3;
  childWorldPos: THREE.Vector3;
  childQuaternion: THREE.Quaternion;
  altKey: boolean;
  tether: MagneticTetherCandidate | null;
  floorPlacement: boolean;
}

interface FloorItemVisual {
  id: string;
  name: string;
  item: FloorItem;
  wrapper: THREE.Group;
  rootVisual: LineArtRigVisual;
  subRigVisuals: Array<{
    mountPath: string[];
    visual: LineArtRigVisual;
    localMatrix: THREE.Matrix4;
  }>;
  visuals: LineArtRigVisual[];
  pickMeshes: THREE.Mesh[];
  localMinY: number;
}

interface ActiveFloorDrag {
  floorVisual: FloorItemVisual;
  grabOffsetXZ: THREE.Vector2;
  initialPos: THREE.Vector3;
  initialQuaternion: THREE.Quaternion;
  currentRootWorldPos: THREE.Vector3;
  currentQuaternion: THREE.Quaternion;
  lastClientX: number;
  lastClientY: number;
  altKey: boolean;
  tether: MagneticTetherCandidate | null;
}

interface ActiveWireConnect {
  sourceFrameId: TfFrameId;
  mode: 'click' | 'drag';
  pointerStageX: number;
  pointerStageY: number;
  hoveredTargetFrameId: TfFrameId | null;
  hoveredTargetValid: boolean;
  hoveredTargetReason?: string;
}

interface ActiveSnapFeedback {
  kind: 'translation' | 'rotation' | 'drag-connect';
  label: string;
  worldPos: THREE.Vector3;
  snappedAxes: RosAxis[];
  parentWorldMat: THREE.Matrix4 | null;
  localXyz: Vec3 | null;
}

interface CameraSnapAnimation {
  startTime: number;
  durationMs: number;
  startAzimuth: number;
  deltaAzimuth: number;
  startElevation: number;
  targetElevation: number;
  startTarget: THREE.Vector3;
  targetTarget: THREE.Vector3;
  startRadius: number;
  targetRadius: number;
  startZoom: number;
  targetZoom: number;
  startOrthoHalfH: number;
  targetOrthoHalfH: number;
  startPerspDistance: number;
  targetPerspDistance: number;
}

const DEFAULT_AZIMUTH = Math.PI * 0.25;
const DEFAULT_ELEVATION = 0.48;
const MIN_ELEVATION = -VIEW_CUBE_MAX_ELEVATION;
const MAX_ELEVATION = VIEW_CUBE_MAX_ELEVATION;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5.0;
const CAMERA_SNAP_DURATION_MS = 240;
const PERSP_FOV_DEG = 38;
const PERSP_HALF_FOV_TAN = Math.tan(THREE.MathUtils.degToRad(PERSP_FOV_DEG * 0.5));
const MAX_FLOOR_DROP_RADIUS = 8.0;

const SVG_NS = 'http://www.w3.org/2000/svg';

type RotateAxisName = 'X' | 'Y' | 'Z';

const ROTATE_AXES: readonly RotateAxisName[] = ['X', 'Y', 'Z'];
const ROTATE_ARC_RADIUS = 0.5;
const ROTATE_ARC_TUBE = 0.0115;
const ROTATE_ARC_SPAN = Math.PI * 0.36; // ~65 deg torus body + dual ~9 deg arrowheads ~= 83 deg quarter-arc
const ROTATE_ARROW_RADIUS = 0.032;
const ROTATE_ARROW_HEIGHT = 0.082;
const ROTATE_ARROW_OVERLAP = 0.008;
const ROTATE_PICKER_TUBE = 0.085;
const ROTATE_PICKER_SPAN = Math.PI * 0.52;

interface TransformControlsGizmoInternal extends THREE.Object3D {
  gizmo?: Record<string, THREE.Object3D>;
  picker?: Record<string, THREE.Object3D>;
  helper?: Record<string, THREE.Object3D>;
}

function applyRotateAxisBasis(geometry: THREE.BufferGeometry, axis: RotateAxisName): void {
  // Matches TransformControlsGizmo's canonical rotate handle orientation so
  // updateMatrixWorld() rotates each quarter-arc symmetrically toward the camera:
  //   X: YZ plane centered at +Z
  //   Y: XZ plane centered at +Z (rotateZ(-PI/2))
  //   Z: XY plane centered at +X (rotateY(+PI/2))
  if (axis === 'Y') {
    geometry.rotateZ(-Math.PI / 2);
  } else if (axis === 'Z') {
    geometry.rotateY(Math.PI / 2);
  }
}

function buildRotateQuarterArcGeometry(
  radius: number,
  tube: number,
  arcSpan: number,
  radialSegments: number,
  tubularSegments: number,
  axis: RotateAxisName,
): THREE.BufferGeometry {
  const geo = new THREE.TorusGeometry(radius, tube, radialSegments, tubularSegments, arcSpan);
  // Center on +X in XY plane, then rotate into YZ plane centered on +Z
  geo.rotateZ(-arcSpan / 2);
  geo.rotateY(-Math.PI / 2);
  applyRotateAxisBasis(geo, axis);
  return geo;
}

function buildRotateQuarterArcArrowGeometry(
  radius: number,
  arcSpan: number,
  sign: 1 | -1,
  axis: RotateAxisName,
): THREE.BufferGeometry {
  const halfArc = arcSpan / 2;
  const cone = new THREE.ConeGeometry(ROTATE_ARROW_RADIUS, ROTATE_ARROW_HEIGHT, 12);
  // Cone points along +Y by default; shift so base slightly overlaps torus end
  cone.translate(0, ROTATE_ARROW_HEIGHT * 0.5 - ROTATE_ARROW_OVERLAP, 0);
  // Orient +Y along the outward tangent at alpha = sign * halfArc in YZ plane
  cone.rotateX(sign === 1 ? -halfArc : Math.PI + halfArc);
  cone.translate(0, sign * radius * Math.sin(halfArc), radius * Math.cos(halfArc));
  applyRotateAxisBasis(cone, axis);
  return cone;
}

function findTransformControlsGizmo(
  controls: TransformControls,
): TransformControlsGizmoInternal | null {
  const direct = (controls as unknown as { _gizmo?: TransformControlsGizmoInternal })._gizmo;
  if (direct && direct.gizmo && direct.picker) {
    return direct;
  }
  const helper = controls.getHelper();
  for (const child of helper.children) {
    const candidate = child as TransformControlsGizmoInternal;
    if (candidate.gizmo && candidate.picker) {
      return candidate;
    }
  }
  return null;
}

/**
 * Restyles Three.js `TransformControls`'s `rotate` gizmo and hit picker into
 * sleek RGB quarter-arcs (`X`, `Y`, `Z`) with dual tangent arrowheads while
 * removing full-circle `E` (yellow screen-space) and `XYZE` (gray trackball)
 * rings so small mounted sensors stay completely unobstructed.
 */
export function restyleRotateGizmo(controls: TransformControls): void {
  const gizmoRoot = findTransformControlsGizmo(controls);
  if (!gizmoRoot) return;

  const rotateGizmo = gizmoRoot.gizmo?.['rotate'];
  const rotatePicker = gizmoRoot.picker?.['rotate'];
  const rotateHelper = gizmoRoot.helper?.['rotate'];

  if (rotateGizmo) {
    const axisMaterials = new Map<RotateAxisName, THREE.Material>();
    for (const child of rotateGizmo.children) {
      if (
        child instanceof THREE.Mesh &&
        (child.name === 'X' || child.name === 'Y' || child.name === 'Z') &&
        !Array.isArray(child.material)
      ) {
        axisMaterials.set(child.name, child.material);
      }
    }

    const preservedMats = new Set(axisMaterials.values());
    for (const child of [...rotateGizmo.children]) {
      rotateGizmo.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const m of mats) {
          if (!preservedMats.has(m)) {
            m.dispose();
          }
        }
      }
    }

    for (const axis of ROTATE_AXES) {
      const mat = axisMaterials.get(axis);
      if (!mat) continue;

      const arcMesh = new THREE.Mesh(
        buildRotateQuarterArcGeometry(
          ROTATE_ARC_RADIUS,
          ROTATE_ARC_TUBE,
          ROTATE_ARC_SPAN,
          8,
          28,
          axis,
        ),
        mat,
      );
      arcMesh.name = axis;
      arcMesh.renderOrder = Infinity;
      arcMesh.userData.gizmoRole = 'rotate_arc';

      const arrowPosMesh = new THREE.Mesh(
        buildRotateQuarterArcArrowGeometry(ROTATE_ARC_RADIUS, ROTATE_ARC_SPAN, 1, axis),
        mat,
      );
      arrowPosMesh.name = axis;
      arrowPosMesh.renderOrder = Infinity;
      arrowPosMesh.userData.gizmoRole = 'rotate_arrow_pos';

      const arrowNegMesh = new THREE.Mesh(
        buildRotateQuarterArcArrowGeometry(ROTATE_ARC_RADIUS, ROTATE_ARC_SPAN, -1, axis),
        mat,
      );
      arrowNegMesh.name = axis;
      arrowNegMesh.renderOrder = Infinity;
      arrowNegMesh.userData.gizmoRole = 'rotate_arrow_neg';

      rotateGizmo.add(arcMesh, arrowPosMesh, arrowNegMesh);
    }
  }

  if (rotatePicker) {
    let pickerMat: THREE.Material | null = null;
    for (const child of rotatePicker.children) {
      if (child instanceof THREE.Mesh && !Array.isArray(child.material)) {
        pickerMat = child.material;
        break;
      }
    }

    for (const child of [...rotatePicker.children]) {
      rotatePicker.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const m of mats) {
          if (m !== pickerMat) {
            m.dispose();
          }
        }
      }
    }

    if (pickerMat) {
      for (const axis of ROTATE_AXES) {
        const pickerMesh = new THREE.Mesh(
          buildRotateQuarterArcGeometry(
            ROTATE_ARC_RADIUS,
            ROTATE_PICKER_TUBE,
            ROTATE_PICKER_SPAN,
            6,
            18,
            axis,
          ),
          pickerMat,
        );
        pickerMesh.name = axis;
        pickerMesh.renderOrder = Infinity;
        pickerMesh.userData.gizmoRole = 'rotate_picker';
        rotatePicker.add(pickerMesh);
      }
    }
  }

  if (rotateHelper) {
    for (const child of [...rotateHelper.children]) {
      if (child.name === 'E' || child.name === 'XYZE') {
        rotateHelper.remove(child);
      }
    }
  }
}

export class StudioViewport {
  private readonly container: HTMLElement;
  private readonly callbacks: StudioViewportCallbacks;

  private theme: ThemeMode;
  private gizmoMode: GizmoMode;
  private snapEnabled: boolean;
  private tfMode: TfVisibilityMode;
  private renderStyle: RigRenderStyle;
  private floorGridStyle: FloorGridStyle;
  private cameraProjection: CameraProjectionMode;
  private explodedTarget = 0;
  private explodeFactor = 0;

  private spec: RigSpec | null = null;
  private floorItems: FloorItem[] = [];
  private selection: StudioSelection | null = null;
  private destroyed = false;
  private loadGeneration = 0;
  private floorLoadGeneration = 0;

  // DOM
  private canvasEl!: HTMLCanvasElement;
  private snapOverlayEl!: HTMLElement;
  private wireSvgEl!: SVGSVGElement;
  private framePillEl!: HTMLElement;
  private tetherReadoutEl!: HTMLElement;
  private snapReadoutEl!: HTMLElement;
  private viewportBarEl!: HTMLElement;
  private styleToggleEl!: HTMLElement;
  private styleButtons = new Map<RigRenderStyle, HTMLButtonElement>();
  private gridToggleEl!: HTMLElement;
  private gridToggleBtn: HTMLButtonElement | null = null;
  private cameraToggleEl!: HTMLElement;
  private cameraButtons = new Map<CameraProjectionMode, HTMLButtonElement>();
  private tfToggleEl!: HTMLElement;
  private tfModeButtons = new Map<TfVisibilityMode, HTMLButtonElement>();
  private hudStatusEl!: HTMLElement;
  private hudAxisLegendEl!: HTMLElement;
  private emptyHintEl!: HTMLElement;
  private viewCube: ViewCube | null = null;
  private standaloneHomeBtnEl: HTMLButtonElement | null = null;

  // Inline pill state
  private pillRenderedKey: string | null = null;
  private pillEditingName = false;
  private pillNameInputEl: HTMLInputElement | null = null;

  // Three.js
  private renderer: THREE.WebGLRenderer | null = null;
  private contourPass: RigContourPass | null = null;
  private scene = new THREE.Scene();
  private lightingRig: StudioLightingRig | null = null;
  private studioEnv: StudioEnvironmentHandle | null = null;
  private floorGrid: StudioFloorGrid | null = null;
  private floorY = 0;
  private floorDropReticle: THREE.Group | null = null;
  private orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
  private perspCamera = new THREE.PerspectiveCamera(PERSP_FOV_DEG, 1, 0.01, 100);
  private cameraZoom = 1.0;
  private assemblyGroup = new THREE.Group();
  private floorGroup = new THREE.Group();
  private guidesGroup = new THREE.Group();
  private tfTreeGroup = new THREE.Group();
  private tetherGroup = new THREE.Group();
  private catalogDragPreviewGroup = new THREE.Group();
  private snapGuidesGroup = new THREE.Group();
  private gizmoAnchor = new THREE.Group();
  private rosAxesGroup = buildRosTriadGroup(0.13, { name: 'studio:ros_axes' });
  private hoverRosAxesGroup = buildRosTriadGroup(0.11, {
    opacity: 0.92,
    name: 'studio:hover_ros_axes',
  });
  private transformControls: TransformControls | null = null;

  private glbCache = new Map<string, Promise<THREE.Object3D>>();
  private rootVisual: LineArtRigVisual | null = null;
  private rootVisualKey: string | null = null;
  private rootVisualInMemoryMaster: THREE.Object3D | undefined = undefined;
  private subRigs: MountedSubRigVisual[] = [];
  private floorItemVisuals: FloorItemVisual[] = [];
  private frameTransforms = new Map<string, THREE.Matrix4>();
  private tfGraph: TfTreeGraph | null = null;
  private renderedTfNodes: TfFrameNode[] = [];
  private tfSquarePickMeshes: THREE.Mesh[] = [];
  private renderedMountEdges: RenderedMountEdgeHit[] = [];
  private allPickMeshes: THREE.Mesh[] = [];

  // Camera framing & interaction
  private baseOrbitTarget = new THREE.Vector3(0, 0, 0);
  private orbitTarget = new THREE.Vector3(0, 0, 0);
  private baseOrbitRadius = 4.0;
  private orbitRadius = 4.0;
  private homeAzimuth = DEFAULT_AZIMUTH;
  private homeElevation = DEFAULT_ELEVATION;
  private framedAzimuth = DEFAULT_AZIMUTH;
  private framedElevation = DEFAULT_ELEVATION;
  private azimuth = DEFAULT_AZIMUTH;
  private elevation = DEFAULT_ELEVATION;
  private cameraAnim: CameraSnapAnimation | null = null;
  private fitRadius = 0.45;
  private framingBox: THREE.Box3 | null = null;
  private collapsedFramingBox: THREE.Box3 | null = null;
  private explodedFramingBox: THREE.Box3 | null = null;
  private collapsedFramingProfile: ProjectedViewProfile | null = null;
  private explodedFramingProfile: ProjectedViewProfile | null = null;
  private collapsedFraming: ProjectedBoxFramingResult | null = null;
  private explodedFraming: ProjectedBoxFramingResult | null = null;
  private inHomeMode = true;
  private inAutoFramingPose = true;
  private framingBoundsRadius = 0.45;
  private framingProjHalfD = 0.45;
  private baseOrthoHalfH = 0.64;
  private activeOrthoHalfH = 0.64;
  private basePerspDistance = 0.64 / PERSP_HALF_FOV_TAN;
  private activePerspDistance = 0.64 / PERSP_HALF_FOV_TAN;
  private rootCenter = new THREE.Vector3(0, 0, 0);
  private rootRadius = 0.4;
  private hasFramedOnce = false;

  // Pointer & hover state
  private pointerMode:
    | 'none'
    | 'orbit'
    | 'pan'
    | 'pinch'
    | 'pending-mount-drag'
    | 'drag-mount'
    | 'pending-floor-drag'
    | 'drag-floor'
    | 'drag-wire' = 'none';
  private dragPointerId: number | null = null;
  private activeTouchPointers = new Map<number, { x: number; y: number }>();
  private lastPinchDistance: number | null = null;
  private downX = 0;
  private downY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private isGizmoDragging = false;
  private gizmoSyncGuard = false;
  private gizmoLastTransform: { xyz: Vec3; rpy_deg: Vec3 } | null = null;
  private gizmoRawWorldMat: THREE.Matrix4 | null = null;
  private isAltKeyDown = false;
  private isShiftKeyDown = false;
  private activeSnapFeedback: ActiveSnapFeedback | null = null;
  private hoveredFrameId: TfFrameId | null = null;
  private hoveredMountEdgeKey: string | null = null;
  private hoveredRigKey: string | null = null;

  // Drag-and-drop, mount reparent drag, floor drag, wire-connect, and preview states
  private isDragOverActive = false;
  private activeSnapTarget: SnapTargetRef | null = null;
  private dragDepth = 0;
  private catalogDrag: ActiveCatalogDrag | null = null;
  private catalogDragPreviewVisuals: LineArtRigVisual[] = [];
  private catalogDragPreviewCatalogId: string | null = null;
  private catalogDragPreviewBuildGen = 0;
  private catalogDragPreviewMinY = 0;
  private mountDrag: ActiveMountDrag | null = null;
  private floorDrag: ActiveFloorDrag | null = null;
  private wireConnect: ActiveWireConnect | null = null;
  private tetherPreview: ActiveCatalogDrag | null = null;

  // Loop & observers
  private rafId: number | null = null;
  private rafGeneration = 0;
  private needsRender = false;
  private paused = false;
  private workspaceHidden = false;
  private lastFrameTime = 0;
  private resizeObserver: ResizeObserver | null = null;
  private raycaster = new THREE.Raycaster();
  private pointerNdc = new THREE.Vector2();
  private readonly fetchImpl?: typeof fetch;
  private readonly baseUrl?: string;
  private readonly readOnly: boolean;
  private readonly transparentBackground: boolean;
  private readonly hoverFocusDim: boolean;
  private readonly framingHorizontalInsetPx: number;
  private readonly framingInsetOnExplodeOnly: boolean;
  private readonly showViewCube: boolean;
  private readonly showHome: boolean;
  private wheelZoom: WheelZoomMode;
  private rootAnchorLocal = new THREE.Vector3();

  private get camera(): THREE.Camera {
    return this.cameraProjection === 'persp' ? this.perspCamera : this.orthoCamera;
  }

  constructor(container: HTMLElement, options: StudioViewportOptions = {}) {
    this.container = container;
    this.callbacks = options.callbacks ?? {};
    this.fetchImpl = options.fetchImpl;
    this.baseUrl = options.baseUrl;
    this.readOnly = Boolean(options.readOnly);
    this.transparentBackground = options.transparentBackground ?? this.readOnly;
    this.hoverFocusDim = Boolean(options.hoverFocusDim);
    this.framingHorizontalInsetPx = Math.max(0, options.framingHorizontalInsetPx ?? 0);
    this.framingInsetOnExplodeOnly = Boolean(options.framingInsetOnExplodeOnly);
    this.showViewCube = options.showViewCube ?? true;
    this.showHome = options.showHome ?? true;
    this.wheelZoom = options.wheelZoom ?? (this.readOnly ? 'modifier' : 'always');
    this.workspaceHidden = Boolean(options.workspaceHidden);
    this.paused = Boolean(options.paused || this.workspaceHidden);
    this.theme = options.theme ?? 'dark';
    this.gizmoMode = options.gizmoMode ?? 'translate';
    this.snapEnabled = options.snapEnabled ?? true;
    this.tfMode = options.tfMode ?? 'auto';
    this.renderStyle = options.renderStyle ?? DEFAULT_RIG_RENDER_STYLE;
    this.floorGridStyle = normalizeFloorGridStyle(
      options.floorGridStyle,
      DEFAULT_FLOOR_GRID_STYLE,
    );
    this.cameraProjection = options.cameraProjection ?? DEFAULT_CAMERA_PROJECTION;
    const initialView = parseCameraView(options.cameraView);
    if (initialView) {
      this.homeAzimuth = initialView.azimuth;
      this.homeElevation = initialView.elevation;
      this.framedAzimuth = initialView.azimuth;
      this.framedElevation = initialView.elevation;
      this.azimuth = initialView.azimuth;
      this.elevation = initialView.elevation;
    }
    this.explodedTarget = options.exploded ? 1 : 0;
    this.explodeFactor = this.explodedTarget;

    this.buildDom();
    this.initThree();
    this.bindEvents();
    this.needsRender = true;
    if (!this.paused) {
      this.requestRender();
    }
  }

  private buildDom(): void {
    this.container.innerHTML = '';
    this.container.classList.add('studio-viewport-stage');

    this.canvasEl = createEl('canvas', 'studio-viewport-canvas');
    this.canvasEl.setAttribute('aria-label', 'Interactive 3D Rig Studio Viewport');

    this.snapOverlayEl = createEl('div', 'studio-snap-overlay');
    this.snapOverlayEl.setAttribute('aria-hidden', 'true');

    this.wireSvgEl = document.createElementNS(SVG_NS, 'svg');
    this.wireSvgEl.setAttribute('class', 'studio-wire-overlay');
    this.wireSvgEl.setAttribute('aria-hidden', 'true');

    this.framePillEl = createEl('div', 'studio-frame-pill');
    this.framePillEl.setAttribute('data-frame-pill', 'true');
    this.framePillEl.style.display = 'none';

    this.tetherReadoutEl = createEl('div', 'studio-tether-readout');
    this.tetherReadoutEl.setAttribute('data-tether-readout', 'true');
    this.tetherReadoutEl.style.display = 'none';

    this.snapReadoutEl = createEl('div', 'studio-snap-readout');
    this.snapReadoutEl.setAttribute('data-snap-readout', 'true');
    this.snapReadoutEl.setAttribute('aria-live', 'polite');
    this.snapReadoutEl.style.display = 'none';

    this.hudAxisLegendEl = createEl('div', 'studio-viewport-axes-legend');
    this.hudAxisLegendEl.innerHTML =
      '<span class="axis-tag is-x">+X FWD</span>' +
      '<span class="axis-tag is-y">+Y LEFT</span>' +
      '<span class="axis-tag is-z">+Z UP</span>';

    // Top-right 0px viewport bar: muted prefix labels outside bordered segmented controls
    this.viewportBarEl = createEl('div', 'studio-viewport-bar');

    const styleControl = createEl('div', 'studio-viewport-control');
    styleControl.appendChild(createEl('span', 'studio-viewport-control-label', 'STYLE'));
    this.styleToggleEl = createEl('div', 'studio-viewport-style-toggle');
    this.styleToggleEl.setAttribute('role', 'group');
    this.styleToggleEl.setAttribute('aria-label', '3D Rendering Style');
    this.styleToggleEl.setAttribute('data-render-style-toggle', 'true');
    const styleLabels: Record<RigRenderStyle, string> = {
      shaded: 'Shaded',
      cad: 'CAD',
      muted: 'Muted',
      wireframe: 'Wireframe',
    };
    for (const style of RIG_RENDER_STYLES) {
      const btn = createEl('button', 'studio-style-toggle-btn', styleLabels[style]);
      btn.type = 'button';
      btn.setAttribute('data-render-style', style);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setRenderStyle(style);
      });
      this.styleButtons.set(style, btn);
      this.styleToggleEl.appendChild(btn);
    }
    this.syncStyleButtons();
    styleControl.appendChild(this.styleToggleEl);

    // Floor Grid on/off toggle
    const gridControl = createEl('div', 'studio-viewport-control');
    this.gridToggleEl = createEl('div', 'studio-viewport-grid-toggle');
    this.gridToggleEl.setAttribute('data-floor-grid-toggle', 'true');
    const gridBtn = createEl('button', 'studio-grid-toggle-btn', 'Grid');
    gridBtn.type = 'button';
    gridBtn.setAttribute('data-floor-grid-toggle-btn', 'true');
    gridBtn.setAttribute('aria-label', 'Toggle floor grid');
    gridBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setFloorGridStyle(this.floorGridStyle === 'grid' ? 'off' : 'grid');
    });
    this.gridToggleBtn = gridBtn;
    this.gridToggleEl.appendChild(gridBtn);
    this.syncGridButtons();
    gridControl.appendChild(this.gridToggleEl);

    // Camera Projection control (Ortho vs Persp)
    const camControl = createEl('div', 'studio-viewport-control');
    camControl.appendChild(createEl('span', 'studio-viewport-control-label', 'CAM'));
    this.cameraToggleEl = createEl('div', 'studio-viewport-cam-toggle');
    this.cameraToggleEl.setAttribute('role', 'group');
    this.cameraToggleEl.setAttribute('aria-label', 'Camera Projection');
    this.cameraToggleEl.setAttribute('data-camera-projection-toggle', 'true');
    const camLabels: Record<CameraProjectionMode, string> = {
      ortho: 'Ortho',
      persp: 'Persp',
    };
    for (const camMode of CAMERA_PROJECTION_MODES) {
      const btn = createEl('button', 'studio-cam-toggle-btn', camLabels[camMode]);
      btn.type = 'button';
      btn.setAttribute('data-camera-projection', camMode);
      btn.title =
        camMode === 'ortho'
          ? 'Orthographic projection (P to toggle)'
          : 'Perspective projection (P to toggle)';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setCameraProjection(camMode);
      });
      this.cameraButtons.set(camMode, btn);
      this.cameraToggleEl.appendChild(btn);
    }
    this.syncCameraButtons();
    camControl.appendChild(this.cameraToggleEl);

    // Compact 0px TF visibility toggle in top-right of viewport
    const tfControl = createEl('div', 'studio-viewport-control');
    tfControl.appendChild(createEl('span', 'studio-viewport-control-label', 'TF'));
    this.tfToggleEl = createEl('div', 'studio-viewport-tf-toggle');
    this.tfToggleEl.setAttribute('role', 'group');
    this.tfToggleEl.setAttribute('aria-label', '3D TF Tree visibility');
    const modes: Array<{ mode: TfVisibilityMode; label: string }> = [
      { mode: 'auto', label: 'Auto' },
      { mode: 'all', label: 'All' },
      { mode: 'off', label: 'Off' },
    ];
    for (const item of modes) {
      const btn = createEl('button', 'studio-tf-toggle-btn', item.label);
      btn.type = 'button';
      btn.setAttribute('data-tf-mode', item.mode);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setTfMode(item.mode);
      });
      this.tfModeButtons.set(item.mode, btn);
      this.tfToggleEl.appendChild(btn);
    }
    this.syncTfModeButtons();
    tfControl.appendChild(this.tfToggleEl);

    this.viewportBarEl.append(styleControl, gridControl, camControl, tfControl);

    this.emptyHintEl = createEl('div', 'studio-empty-hint');
    this.emptyHintEl.setAttribute('data-empty-canvas-hint', 'true');
    this.emptyHintEl.appendChild(
      createEl(
        'div',
        'studio-empty-hint-box',
        'Empty canvas — drag or load a rig from Catalog',
      ),
    );

    this.hudStatusEl = createEl(
      'div',
      'studio-viewport-hud',
      'L-DRAG ORBIT · R-DRAG PAN · WHEEL ZOOM · CLICK TF SQUARE · G/R GIZMO · T TF MODE',
    );

    if (this.showViewCube) {
      this.viewCube = new ViewCube({
        theme: this.theme,
        azimuth: this.azimuth,
        elevation: this.elevation,
        showHome: this.showHome,
        callbacks: {
          onSelectView: (viewId) => {
            this.snapToView(viewId);
          },
          onHome: () => {
            this.snapToHome();
          },
          onDragStart: () => {
            this.cancelCameraAnimation();
          },
          onDragOrbit: (dx, dy) => {
            this.applyOrbitDelta(dx, dy);
          },
        },
      });
    } else {
      this.viewCube = null;
      if (this.showHome) {
        const homeBtn = createEl('button', 'studio-view-cube-home is-standalone');
        homeBtn.type = 'button';
        homeBtn.setAttribute('data-view-cube-home', 'true');
        homeBtn.setAttribute('aria-label', 'Reset camera to Home view');
        homeBtn.title = 'Reset camera to Home view';
        homeBtn.innerHTML =
          '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
          '<path d="M2.2 7.6L8 2.6l5.8 5M4 6.5V13h3v-3.4h2V13h3V6.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="square" stroke-linejoin="miter"/>' +
          '</svg>';
        homeBtn.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
        });
        homeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.snapToHome();
        });
        this.standaloneHomeBtnEl = homeBtn;
      } else {
        this.standaloneHomeBtnEl = null;
      }
    }

    if (this.readOnly) {
      this.container.classList.add('is-readonly');
      this.container.append(this.canvasEl, this.framePillEl);
      if (this.viewCube) {
        this.container.appendChild(this.viewCube.element);
      } else if (this.standaloneHomeBtnEl) {
        this.container.appendChild(this.standaloneHomeBtnEl);
      }
    } else {
      const topOverlay = createEl('div', 'studio-viewport-top-overlay');
      const topHud = createEl('div', 'studio-viewport-top-hud');
      topHud.append(this.hudAxisLegendEl, this.viewportBarEl);
      topOverlay.appendChild(topHud);

      if (this.viewCube) {
        const viewCubeSlot = createEl('div', 'studio-viewport-viewcube-slot');
        viewCubeSlot.appendChild(this.viewCube.element);
        topOverlay.appendChild(viewCubeSlot);
      } else if (this.standaloneHomeBtnEl) {
        const viewCubeSlot = createEl('div', 'studio-viewport-viewcube-slot');
        viewCubeSlot.appendChild(this.standaloneHomeBtnEl);
        topOverlay.appendChild(viewCubeSlot);
      }

      this.container.append(
        this.canvasEl,
        this.emptyHintEl,
        this.snapOverlayEl,
        this.wireSvgEl,
        this.tetherReadoutEl,
        this.snapReadoutEl,
        this.framePillEl,
        topOverlay,
        this.hudStatusEl,
      );
    }
  }

  private syncEmptyCanvasHint(): void {
    this.emptyHintEl.classList.toggle(
      'is-visible',
      this.spec === null && this.floorItems.length === 0,
    );
  }

  private rebuildRosTriads(axesHex: { x: number; y: number; z: number }): void {
    const prevSelVis = this.rosAxesGroup.visible;
    const prevSelPos = this.rosAxesGroup.position.clone();
    const prevSelQuat = this.rosAxesGroup.quaternion.clone();
    this.scene.remove(this.rosAxesGroup);
    disposeObjectTree(this.rosAxesGroup);
    this.rosAxesGroup = buildRosTriadGroup(0.13, { name: 'studio:ros_axes', axesHex });
    this.rosAxesGroup.visible = prevSelVis;
    this.rosAxesGroup.position.copy(prevSelPos);
    this.rosAxesGroup.quaternion.copy(prevSelQuat);
    this.scene.add(this.rosAxesGroup);

    const prevHovVis = this.hoverRosAxesGroup.visible;
    const prevHovPos = this.hoverRosAxesGroup.position.clone();
    const prevHovQuat = this.hoverRosAxesGroup.quaternion.clone();
    this.scene.remove(this.hoverRosAxesGroup);
    disposeObjectTree(this.hoverRosAxesGroup);
    this.hoverRosAxesGroup = buildRosTriadGroup(0.11, {
      opacity: 0.92,
      name: 'studio:hover_ros_axes',
      axesHex,
    });
    this.hoverRosAxesGroup.visible = prevHovVis;
    this.hoverRosAxesGroup.position.copy(prevHovPos);
    this.hoverRosAxesGroup.quaternion.copy(prevHovQuat);
    this.scene.add(this.hoverRosAxesGroup);
  }

  private syncTfModeButtons(): void {
    for (const [mode, btn] of this.tfModeButtons) {
      const active = mode === this.tfMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  private syncStyleButtons(): void {
    for (const [style, btn] of this.styleButtons) {
      const active = style === this.renderStyle;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    this.container.setAttribute('data-render-style', this.renderStyle);
  }

  private syncGridButtons(): void {
    const active = this.floorGridStyle === 'grid';
    if (this.gridToggleBtn) {
      this.gridToggleBtn.classList.toggle('is-active', active);
      this.gridToggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      this.gridToggleBtn.setAttribute('data-floor-grid', this.floorGridStyle);
      this.gridToggleBtn.title = active ? 'Hide floor grid' : 'Show floor grid';
    }
    this.container.setAttribute('data-floor-grid', this.floorGridStyle);
  }

  private syncCameraButtons(): void {
    for (const [mode, btn] of this.cameraButtons) {
      const active = mode === this.cameraProjection;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    this.container.setAttribute('data-camera-projection', this.cameraProjection);
  }

  private rebuildFloorDropReticle(palette: ReturnType<typeof getThemePalette>): void {
    if (this.floorDropReticle) {
      this.scene.remove(this.floorDropReticle);
      disposeObjectTree(this.floorDropReticle);
      this.floorDropReticle = null;
    }
    const reticle = buildFloorDropReticle(palette, 0.16);
    reticle.visible = false;
    this.floorDropReticle = reticle;
    this.scene.add(reticle);
  }

  private initThree(): void {
    const palette = getThemePalette(this.theme);
    this.scene.background = this.transparentBackground ? null : new THREE.Color(palette.bg0Hex);
    this.lightingRig = createStudioLightingRig(palette);
    this.scene.add(this.lightingRig.group);
    this.floorGrid = createStudioFloorGrid(palette, this.floorGridStyle);
    this.floorGrid.setElevationY(this.floorY);
    this.scene.add(this.floorGrid.group);
    if (!this.readOnly) {
      this.rebuildFloorDropReticle(palette);
    }
    this.scene.add(this.assemblyGroup);
    this.floorGroup.name = 'studio:floor_items';
    this.scene.add(this.floorGroup);
    this.scene.add(this.guidesGroup);
    this.scene.add(this.tfTreeGroup);
    this.scene.add(this.tetherGroup);
    this.catalogDragPreviewGroup.name = 'studio:catalog_drag_preview';
    this.catalogDragPreviewGroup.visible = false;
    this.scene.add(this.catalogDragPreviewGroup);
    this.snapGuidesGroup.name = 'studio:snap_guides';
    this.snapGuidesGroup.visible = false;
    this.scene.add(this.snapGuidesGroup);
    this.gizmoAnchor.name = 'studio:gizmo_anchor';
    this.scene.add(this.gizmoAnchor);

    this.rosAxesGroup.visible = false;
    this.hoverRosAxesGroup.visible = false;
    this.rebuildRosTriads(palette.axesHex);
    this.contourPass = new RigContourPass(palette, this.renderStyle);
    this.contourPass.attachToScene(this.scene);

    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvasEl,
        antialias: true,
        alpha: this.transparentBackground,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      if (this.transparentBackground) {
        this.renderer.setClearColor(0, 0);
      } else {
        this.renderer.setClearColor(palette.bg0Hex, 1);
      }
      this.studioEnv = createStudioEnvironmentMap(this.renderer);
      if (this.studioEnv) {
        this.scene.environment = this.studioEnv.envMap;
      }
      applyStudioRendererToneMapping(this.renderer, this.scene, palette);
    } catch {
      this.renderer = null;
    }

    if (!this.readOnly) {
      try {
        this.transformControls = new TransformControls(this.camera, this.canvasEl);
        restyleRotateGizmo(this.transformControls);
        this.transformControls.setMode(this.gizmoMode);
        this.transformControls.setSpace('local');
        this.transformControls.setSize(0.72);
        this.applySnapSettings();

        const helper = this.transformControls.getHelper();
        helper.name = 'studio:transform_controls_helper';
        this.scene.add(helper);

        this.transformControls.addEventListener('change', () => {
          this.requestRender();
        });

        this.transformControls.addEventListener('dragging-changed', (event) => {
          const dragging = Boolean(event.value);
          this.isGizmoDragging = dragging;
          if (dragging) {
            this.gizmoRawWorldMat = null;
            this.requestRender();
            return;
          }
          this.gizmoRawWorldMat = null;
          this.clearActiveSnapFeedback();
          if (this.gizmoLastTransform) {
            const editable = this.getEditableSelectionTarget();
            if (editable) {
              this.callbacks.onTransformCommit?.(
                editable,
                this.gizmoLastTransform.xyz,
                this.gizmoLastTransform.rpy_deg,
              );
            }
            this.gizmoLastTransform = null;
          }
          this.requestRender();
        });

        this.transformControls.addEventListener('objectChange', () => {
          this.handleGizmoObjectChange();
        });
      } catch {
        this.transformControls = null;
      }
    }

    this.resizeViewport();
    this.updateCameraTransform();
  }

  private applySnapSettings(): void {
    if (!this.transformControls) return;
    // Keep TransformControls unquantized so snapMath handles parent-TF magnetic right-angle,
    // world-flat, coplanar axis-zero, 5mm/5° step quantization, and live Alt bypass cleanly.
    this.transformControls.setTranslationSnap(null);
    this.transformControls.setRotationSnap(null);
  }

  private bindEvents(): void {
    this.canvasEl.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvasEl.addEventListener('contextmenu', this.handleContextMenu);
    this.canvasEl.addEventListener('pointerleave', this.handleCanvasPointerLeave);

    if (!this.readOnly) {
      window.addEventListener('keydown', this.handleKeyDown);
      window.addEventListener('keyup', this.handleKeyUp);
      window.addEventListener('blur', this.handleWindowBlur);
      this.framePillEl.addEventListener('pointerleave', this.handlePillPointerLeave);

      this.container.addEventListener('dragenter', this.handleDragEnter);
      this.container.addEventListener('dragover', this.handleDragOver);
      this.container.addEventListener('dragleave', this.handleDragLeave);
      this.container.addEventListener('drop', this.handleDrop);
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.destroyed || this.workspaceHidden) return;
        this.resizeViewport();
        this.updateOverlayPositions();
        this.requestRender();
      });
      this.resizeObserver.observe(this.container);
    }
    window.addEventListener('resize', this.handleWindowResize);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private unbindEvents(): void {
    this.canvasEl.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.removeEventListener('wheel', this.handleWheel);
    this.canvasEl.removeEventListener('contextmenu', this.handleContextMenu);
    this.canvasEl.removeEventListener('pointerleave', this.handleCanvasPointerLeave);

    if (!this.readOnly) {
      window.removeEventListener('keydown', this.handleKeyDown);
      window.removeEventListener('keyup', this.handleKeyUp);
      window.removeEventListener('blur', this.handleWindowBlur);
      this.framePillEl.removeEventListener('pointerleave', this.handlePillPointerLeave);

      this.container.removeEventListener('dragenter', this.handleDragEnter);
      this.container.removeEventListener('dragover', this.handleDragOver);
      this.container.removeEventListener('dragleave', this.handleDragLeave);
      this.container.removeEventListener('drop', this.handleDrop);
    }

    window.removeEventListener('resize', this.handleWindowResize);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.activeTouchPointers.clear();
    this.lastPinchDistance = null;
  }

  private updateModifierSnapState(nextAlt: boolean, nextShift: boolean): void {
    const altChanged = this.isAltKeyDown !== nextAlt;
    const shiftChanged = this.isShiftKeyDown !== nextShift;
    this.isAltKeyDown = nextAlt;
    this.isShiftKeyDown = nextShift;

    if (!altChanged && !shiftChanged) return;

    if (this.gizmoRawWorldMat && this.getEditableSelectionTarget()) {
      this.applyGizmoTransformFromRawWorldMat(this.gizmoRawWorldMat);
      this.requestRender();
    }

    if (this.floorDrag) {
      this.updateFloorDrag(
        this.floorDrag.lastClientX,
        this.floorDrag.lastClientY,
        this.isAltKeyDown,
        this.isShiftKeyDown,
      );
    }

    if (altChanged && this.mountDrag && this.tfGraph) {
      this.mountDrag.altKey = this.isAltKeyDown;
      this.mountDrag.tether = findMagneticTetherCandidate({
        draggedRootWorldPos: this.mountDrag.currentRootWorldPos,
        draggedRigLabel: this.mountDrag.subRig.mountName,
        draggedRootFrameName: this.mountDrag.subRig.spec.root_link,
        sourceMountPath: this.mountDrag.subRig.mountPath,
        candidateNodes: this.tfGraph.nodes,
        tetherRadiusMeters: Math.max(0.4, this.fitRadius * 1.0),
        flushSnapRadiusMeters: 0.012,
        altKey: this.isAltKeyDown,
      });
      this.rebuildTfTreeVisuals();
      this.rebuildTetherVisuals();
      this.updateOverlayPositions();
      this.requestRender();
    }

    if (altChanged && this.catalogDrag) {
      this.catalogDrag.altKey = this.isAltKeyDown;
      if (this.spec && this.tfGraph) {
        const tether = findMagneticTetherCandidate({
          draggedRootWorldPos: this.catalogDrag.cursorWorldPos,
          draggedRigLabel: this.catalogDrag.childRigLabel,
          draggedRootFrameName: this.catalogDrag.childRootFrameName,
          sourceMountPath: null,
          candidateNodes: this.tfGraph.nodes,
          tetherRadiusMeters: Math.max(0.42, this.fitRadius * 1.05),
          flushSnapRadiusMeters: 0.012,
          altKey: this.isAltKeyDown,
        });
        this.catalogDrag.tether = tether;
        if (tether && tether.snapMode === 'flush') {
          this.catalogDrag.childWorldPos.copy(tether.hostNode.worldPosition);
          this.catalogDrag.childQuaternion.copy(tether.hostNode.worldQuaternion);
        } else {
          this.catalogDrag.childWorldPos.copy(this.catalogDrag.cursorWorldPos);
          if (tether) {
            this.catalogDrag.childQuaternion.copy(tether.hostNode.worldQuaternion);
          } else {
            this.catalogDrag.childQuaternion.identity();
          }
        }
        this.activeSnapTarget = tether
          ? {
              id: tether.hostNode.id,
              rigPath: [...tether.hostNode.rigPath],
              frameName: tether.hostNode.frameName,
            }
          : null;
      }
      this.syncCatalogDragPreviewTransform();
      this.rebuildTfTreeVisuals();
      this.rebuildTetherVisuals();
      this.updateOverlayPositions();
      this.requestRender();
    }
  }

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    const nextAlt = e.key === 'Alt' ? false : e.altKey;
    const nextShift = e.key === 'Shift' ? false : e.shiftKey;
    this.updateModifierSnapState(nextAlt, nextShift);
  };

  private readonly handleWindowBlur = (): void => {
    this.updateModifierSnapState(false, false);
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    const nextAlt = e.key === 'Alt' || e.altKey;
    const nextShift = e.key === 'Shift' || e.shiftKey;
    this.updateModifierSnapState(nextAlt, nextShift);

    if (e.key === 'Escape') {
      if (this.callbacks.isModalOpen?.()) {
        return;
      }
      if (this.wireConnect) {
        e.preventDefault();
        this.cancelWireConnect();
        return;
      }
      if (this.mountDrag) {
        e.preventDefault();
        this.cancelMountDrag();
        return;
      }
      if (this.floorDrag) {
        e.preventDefault();
        this.cancelFloorDrag();
        return;
      }
      if (this.catalogDrag || this.catalogDragPreviewCatalogId || this.callbacks.getActiveDragCatalogId?.()) {
        e.preventDefault();
        this.cancelCatalogDrag();
        this.callbacks.onCancelCatalogDrag?.();
        return;
      }
      if (this.tetherPreview) {
        e.preventDefault();
        this.setTetherPreview(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );
      if (!isEditable && this.selection !== null) {
        e.preventDefault();
        this.callbacks.onSelect?.(null);
      }
    }
  };

  private readonly handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    if (this.wireConnect) {
      this.cancelWireConnect();
    }
  };

  private clearHoverState(): void {
    const rigChanged = this.hoveredRigKey !== null;
    const anyChanged =
      rigChanged || this.hoveredFrameId !== null || this.hoveredMountEdgeKey !== null;
    if (!anyChanged) return;
    this.hoveredFrameId = null;
    this.hoveredMountEdgeKey = null;
    this.hoveredRigKey = null;
    this.canvasEl.style.cursor = '';
    if (rigChanged) {
      this.syncSelectionVisuals(false);
      this.callbacks.onHoverRigChange?.(null);
    }
    this.rebuildTfTreeVisuals();
    if (this.readOnly) {
      this.updateOverlayPositions();
    }
    this.requestRender();
  }

  private readonly handleCanvasPointerLeave = (e: PointerEvent): void => {
    const related = e.relatedTarget as Node | null;
    if (related && this.framePillEl.contains(related)) {
      return;
    }
    this.clearHoverState();
  };

  private readonly handlePillPointerLeave = (e: PointerEvent): void => {
    const related = e.relatedTarget as Node | null;
    if (
      related &&
      (related === this.canvasEl ||
        this.canvasEl.contains(related) ||
        this.framePillEl.contains(related))
    ) {
      return;
    }
    this.clearHoverState();
  };

  private readonly handlePointerDown = (e: PointerEvent): void => {
    this.isAltKeyDown = e.altKey;
    this.isShiftKeyDown = e.shiftKey;

    // Active click-to-connect wire mode: clicking selects target or cancels
    if (this.wireConnect && this.wireConnect.mode === 'click') {
      if (e.button === 0) {
        e.preventDefault();
        this.updateWireConnectHover(e.clientX, e.clientY);
        if (this.wireConnect.hoveredTargetFrameId) {
          this.commitWireConnect(this.wireConnect.sourceFrameId, this.wireConnect.hoveredTargetFrameId);
        } else {
          this.cancelWireConnect();
        }
      } else {
        this.cancelWireConnect();
      }
      return;
    }

    if (this.isGizmoDragging || (this.transformControls && this.transformControls.axis !== null)) {
      return;
    }

    if (e.pointerType === 'touch') {
      this.activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activeTouchPointers.size === 2 && this.wheelZoom !== 'none') {
        const pts = Array.from(this.activeTouchPointers.values());
        this.lastPinchDistance = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
        this.cancelCameraAnimation();
        this.exitAutoFramingMode();
        this.pointerMode = 'pinch';
        this.dragPointerId = null;
        this.canvasEl.setPointerCapture?.(e.pointerId);
        this.canvasEl.classList.add('is-dragging');
        return;
      }
    }

    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) {
      this.cancelCameraAnimation();
      this.pointerMode = 'pan';
    } else if (e.button === 0) {
      if (this.readOnly) {
        this.cancelCameraAnimation();
        this.pointerMode = 'orbit';
      } else {
        // If a floor item or mounted sub-rig is selected and user pointer-downs directly on its
        // mesh body (not on a TF frame square), prepare for free-drag!
        const draggableFloor = this.pickSelectedFloorItemForDrag(e.clientX, e.clientY);
        if (draggableFloor) {
          this.prepareFloorDrag(draggableFloor, e);
          this.pointerMode = 'pending-floor-drag';
        } else {
          const draggableSubRig = this.pickSelectedSubRigForDrag(e.clientX, e.clientY);
          if (draggableSubRig && this.explodedTarget === 0) {
            this.prepareMountDrag(draggableSubRig, e);
            this.pointerMode = 'pending-mount-drag';
          } else {
            this.cancelCameraAnimation();
            this.pointerMode = 'orbit';
          }
        }
      }
    } else {
      return;
    }

    this.dragPointerId = e.pointerId;
    this.downX = e.clientX;
    this.downY = e.clientY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.canvasEl.setPointerCapture?.(e.pointerId);
    this.canvasEl.classList.add('is-dragging');
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    // Wire-connect live preview (both click-to-connect and drag-wire modes)
    if (this.wireConnect) {
      this.updateWireConnectHover(e.clientX, e.clientY);
      return;
    }

    // Hover feedback when idle
    if (this.pointerMode === 'none') {
      if (this.paused) return;
      if (this.readOnly && e.target !== this.canvasEl) {
        return;
      }
      if (!this.isGizmoDragging && !this.catalogDrag && !this.tetherPreview) {
        if (
          e.target instanceof Node &&
          (this.framePillEl.contains(e.target) ||
            this.viewCube?.containsNode(e.target) ||
            this.standaloneHomeBtnEl?.contains(e.target))
        ) {
          return;
        }
        this.updateHoverState(e.clientX, e.clientY);
      }
      return;
    }

    if (this.pointerMode === 'pinch') {
      if (e.pointerType === 'touch' && this.activeTouchPointers.has(e.pointerId)) {
        this.activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.activeTouchPointers.size >= 2) {
          const pts = Array.from(this.activeTouchPointers.values());
          const dist = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
          if (this.lastPinchDistance !== null && this.lastPinchDistance > 1 && dist > 1) {
            const zoomFactor = dist / this.lastPinchDistance;
            if (Math.abs(zoomFactor - 1) > 1e-4) {
              this.cancelCameraAnimation();
              this.exitAutoFramingMode();
              this.cameraZoom = THREE.MathUtils.clamp(
                this.cameraZoom * zoomFactor,
                MIN_ZOOM,
                MAX_ZOOM,
              );
              this.applyCameraZoomAndProjection();
              this.updateCameraTransform();
              this.updateOutlineWidths();
              this.updateOverlayPositions();
              this.requestRender();
            }
          }
          this.lastPinchDistance = dist;
        }
      }
      return;
    }

    if (this.dragPointerId !== e.pointerId) return;

    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.pointerMode === 'pending-floor-drag') {
      const dist = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);
      if (dist >= 5 && this.floorDrag) {
        this.pointerMode = 'drag-floor';
        this.transformControls?.detach();
        this.container.classList.add('is-drag-target');
        this.updateFloorDrag(e.clientX, e.clientY, e.altKey, e.shiftKey);
      }
      return;
    }

    if (this.pointerMode === 'drag-floor') {
      this.updateFloorDrag(e.clientX, e.clientY, e.altKey, e.shiftKey);
      return;
    }

    if (this.pointerMode === 'pending-mount-drag') {
      const dist = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);
      if (dist >= 5 && this.mountDrag) {
        this.pointerMode = 'drag-mount';
        this.transformControls?.detach();
        this.container.classList.add('is-drag-target');
        this.updateMountDrag(e.clientX, e.clientY, e.altKey);
      }
      return;
    }

    if (this.pointerMode === 'drag-mount') {
      this.updateMountDrag(e.clientX, e.clientY, e.altKey);
      return;
    }

    if (this.pointerMode === 'orbit') {
      this.applyOrbitDelta(dx, dy);
    } else if (this.pointerMode === 'pan') {
      this.cancelCameraAnimation();
      if (dx !== 0 || dy !== 0) {
        this.exitAutoFramingMode();
      }
      const rect = this.canvasEl.getBoundingClientRect();
      const viewHeight = Math.max(1, rect.height);
      const frustumHeight = this.getVisibleFrustumHeight();
      const worldPerPixel = frustumHeight / viewHeight;

      const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);

      this.orbitTarget.addScaledVector(right, -dx * worldPerPixel);
      this.orbitTarget.addScaledVector(up, dy * worldPerPixel);
      this.updateCameraTransform();
      this.updateOverlayPositions();
      this.requestRender();
    }
  };

  private readonly handlePointerUp = (e: PointerEvent): void => {
    if (this.wireConnect && this.wireConnect.mode === 'drag' && this.dragPointerId === e.pointerId) {
      this.dragPointerId = null;
      this.pointerMode = 'none';
      this.updateWireConnectHover(e.clientX, e.clientY);
      const src = this.wireConnect.sourceFrameId;
      const dst = this.wireConnect.hoveredTargetFrameId;
      if (dst) {
        this.commitWireConnect(src, dst);
      } else {
        this.cancelWireConnect();
      }
      return;
    }

    if (e.pointerType === 'touch') {
      this.activeTouchPointers.delete(e.pointerId);
      if (this.pointerMode === 'pinch') {
        this.canvasEl.releasePointerCapture?.(e.pointerId);
        if (this.activeTouchPointers.size < 2) {
          this.pointerMode = 'none';
          this.lastPinchDistance = null;
          this.canvasEl.classList.remove('is-dragging');
        }
        return;
      }
    }

    if (this.pointerMode === 'none' || this.dragPointerId !== e.pointerId) return;

    const prevMode = this.pointerMode;
    const moveDist = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);

    this.pointerMode = 'none';
    this.dragPointerId = null;
    this.canvasEl.releasePointerCapture?.(e.pointerId);
    this.canvasEl.classList.remove('is-dragging');

    if (prevMode === 'drag-floor') {
      this.finishFloorDrag(e.altKey);
      return;
    }

    if (prevMode === 'pending-floor-drag') {
      this.floorDrag = null;
      if (moveDist < 5 && !this.isGizmoDragging) {
        this.handleCanvasClick(e.clientX, e.clientY);
      }
      return;
    }

    if (prevMode === 'drag-mount') {
      this.finishMountDrag(e.altKey);
      return;
    }

    if (prevMode === 'pending-mount-drag') {
      this.mountDrag = null;
      if (moveDist < 5 && !this.isGizmoDragging) {
        this.handleCanvasClick(e.clientX, e.clientY);
      }
      return;
    }

    if (prevMode === 'orbit' && moveDist < 4 && !this.isGizmoDragging) {
      this.handleCanvasClick(e.clientX, e.clientY);
    }
  };

  private readonly handleWheel = (e: WheelEvent): void => {
    if (this.wheelZoom === 'none') {
      return;
    }
    if (this.wheelZoom === 'modifier' && !e.ctrlKey && !e.metaKey) {
      return;
    }
    e.preventDefault();
    this.cancelCameraAnimation();
    if (e.deltaY !== 0) {
      this.exitAutoFramingMode();
    }
    const zoomFactor = Math.exp(-e.deltaY * 0.0014);
    this.cameraZoom = THREE.MathUtils.clamp(this.cameraZoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);
    this.applyCameraZoomAndProjection();
    this.updateCameraTransform();
    this.updateOutlineWidths();
    this.updateOverlayPositions();
    this.requestRender();
  };

  private updateHoverState(clientX: number, clientY: number): void {
    if (!this.spec && this.floorItemVisuals.length === 0) return;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    if (lx < 0 || ly < 0 || lx > rect.width || ly > rect.height) {
      this.clearHoverState();
      return;
    }

    const hitNode = this.pickTfFrameAtPoint(clientX, clientY, lx, ly, rect, 16);
    const nextFrameId = hitNode?.id ?? null;
    const hitEdge = nextFrameId ? null : this.pickMountEdgeAtStagePoint(lx, ly, rect, 8);
    const nextEdgeKey = hitEdge ? rigPathKey(hitEdge.mountPath) : null;
    const hitRigKey = this.pickRigKeyAtClientPoint(clientX, clientY, rect);

    // Frame-hover & mount-edge stickiness: hovering a TF frame square belonging to a rig
    // (or a revealed cross-rig dashed mount edge) keeps that rig hovered/ghosted so the user
    // can move smoothly onto and click TF plates or mount edges without flicker.
    const nextRigKey =
      hitNode !== null
        ? hitNode.rigKey
        : hitEdge !== null && this.hoveredRigKey !== null
          ? this.hoveredRigKey
          : hitRigKey;

    const rigChanged = nextRigKey !== this.hoveredRigKey;
    const overlayChanged =
      nextFrameId !== this.hoveredFrameId || nextEdgeKey !== this.hoveredMountEdgeKey;

    if (rigChanged || overlayChanged) {
      this.hoveredFrameId = nextFrameId;
      this.hoveredMountEdgeKey = nextEdgeKey;
      this.hoveredRigKey = nextRigKey;
      this.canvasEl.style.cursor = nextFrameId || nextEdgeKey ? 'pointer' : '';
      if (rigChanged) {
        this.syncSelectionVisuals(false);
        this.callbacks.onHoverRigChange?.(nextRigKey);
      }
      this.rebuildTfTreeVisuals();
      if (this.readOnly) {
        this.updateOverlayPositions();
      }
      this.requestRender();
    }
  }

  private pickRigKeyAtClientPoint(
    clientX: number,
    clientY: number,
    rect: DOMRect,
  ): string | null {
    const floorPickMeshes = this.floorItemVisuals.flatMap((fv) => fv.pickMeshes);
    const candidates =
      floorPickMeshes.length > 0
        ? [...this.allPickMeshes, ...floorPickMeshes]
        : this.allPickMeshes;
    if (candidates.length === 0) return null;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(candidates, false);
    if (hits.length === 0) return null;
    const hitMesh = hits[0]!.object as THREE.Mesh;
    const rigKey = hitMesh.userData.rigKey as string | undefined;
    if (typeof rigKey === 'string') return rigKey;
    const floorItemId = hitMesh.userData.floorItemId as string | undefined;
    if (floorItemId) return makeFloorRigKey(floorItemId);
    const mountPathStr = hitMesh.userData.mountPath as string | undefined;
    return mountPathStr ?? '';
  }

  private pickTfFrameAtPoint(
    clientX: number,
    clientY: number,
    localX: number,
    localY: number,
    rect: DOMRect,
    radiusPx = 16,
  ): TfFrameNode | null {
    // 1. 3D raycast against semi-transparent filled DoubleSide TF square quads
    if (this.tfSquarePickMeshes.length > 0 && this.tfGraph) {
      this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointerNdc, this.camera);
      const quadHits = this.raycaster.intersectObjects(this.tfSquarePickMeshes, false);
      if (quadHits.length > 0) {
        let bestNode: TfFrameNode | null = null;
        let bestScore = Infinity;
        for (const hit of quadHits) {
          const frameId = hit.object.userData.tfFrameId as TfFrameId | undefined;
          if (!frameId) continue;
          const node = this.tfGraph.nodeById.get(frameId);
          if (!node) continue;
          const stickyBonus =
            this.hoveredRigKey !== null && node.rigKey === this.hoveredRigKey ? -0.15 : 0;
          const kindBonus =
            node.kind === 'custom' ? -0.06 : node.prominence === 'primary' ? -0.03 : 0;
          const score = hit.distance + stickyBonus + kindBonus;
          if (score < bestScore) {
            bestScore = score;
            bestNode = node;
          }
        }
        if (bestNode) return bestNode;
      }
    }

    // 2. Fallback to screen-space proximity for edge-on TF squares
    return this.pickTfFrameAtStagePoint(localX, localY, rect, radiusPx);
  }

  private pickTfFrameAtStagePoint(
    localX: number,
    localY: number,
    rect: DOMRect,
    radiusPx = 16,
  ): TfFrameNode | null {
    let best: { node: TfFrameNode; score: number } | null = null;
    for (const node of this.renderedTfNodes) {
      const proj = this.projectToStage(node.worldPosition, rect);
      if (!proj) continue;
      const d = Math.hypot(proj.x - localX, proj.y - localY);
      if (d > radiusPx) continue;
      // Prefer custom frames & primary frames slightly over auxiliary when overlapping
      const bonus = node.kind === 'custom' ? -3 : node.prominence === 'primary' ? -1.5 : 0;
      const score = d + bonus;
      if (!best || score < best.score) {
        best = { node, score };
      }
    }
    return best?.node ?? null;
  }

  private pickMountEdgeAtStagePoint(
    localX: number,
    localY: number,
    rect: DOMRect,
    thresholdPx = 8,
  ): RenderedMountEdgeHit | null {
    let best: { hit: RenderedMountEdgeHit; dist: number } | null = null;
    for (const edge of this.renderedMountEdges) {
      const p0 = this.projectToStage(edge.startWorld, rect);
      const p1 = this.projectToStage(edge.endWorld, rect);
      if (!p0 || !p1) continue;
      const dist = pointToSegmentDistance2D(localX, localY, p0.x, p0.y, p1.x, p1.y);
      if (dist <= thresholdPx && (!best || dist < best.dist)) {
        best = { hit: edge, dist };
      }
    }
    return best?.hit ?? null;
  }

  private handleCanvasClick(clientX: number, clientY: number): void {
    if (this.readOnly && !this.callbacks.onSelect) return;
    if (!this.spec && this.floorItemVisuals.length === 0) return;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const localX = clientX - rect.left;
    const localY = clientY - rect.top;

    // 1. Check TF frame squares (3D filled quad raycast + screen-space fallback) first
    if (this.spec || this.floorItemVisuals.length > 0) {
      const hitNode = this.pickTfFrameAtPoint(clientX, clientY, localX, localY, rect, 16);
      if (hitNode) {
        if (hitNode.floorItemId) {
          const floorEntry = this.floorItemVisuals.find((fv) => fv.id === hitNode.floorItemId);
          if (floorEntry) {
            const isRootFrame =
              hitNode.rigPath.length === 0 &&
              hitNode.frameName === floorEntry.item.spec.root_link;
            this.callbacks.onSelect?.({
              kind: 'floor',
              id: floorEntry.id,
              name: floorEntry.name,
              ...(isRootFrame ? {} : { frameName: hitNode.frameName }),
              ...(hitNode.rigPath.length > 0 ? { rigPath: [...hitNode.rigPath] } : {}),
            });
            return;
          }
        }
        if (this.spec) {
          const rawSel: StudioSelection =
            hitNode.kind === 'custom'
              ? {
                  kind: 'frame',
                  name: hitNode.frameName,
                  ...(hitNode.rigPath.length > 0 ? { rigPath: [...hitNode.rigPath] } : {}),
                }
              : {
                  kind: 'link',
                  name: hitNode.frameName,
                  ...(hitNode.rigPath.length > 0 ? { rigPath: [...hitNode.rigPath] } : {}),
                };
          const sel = normalizeCrossRigSelection(this.spec, rawSel);
          this.callbacks.onSelect?.(sel);
          return;
        }
      }

      // 2. Check cross-rig mount dashed link edges
      if (this.spec) {
        const hitEdge = this.pickMountEdgeAtStagePoint(localX, localY, rect, 8);
        if (hitEdge) {
          this.callbacks.onSelect?.({
            kind: 'mount',
            name: hitEdge.mountName,
            mountPath: [...hitEdge.mountPath],
          });
          return;
        }
      }
    }

    // 3. Raycast 3D pick meshes (mounts, base links, and unattached floor items)
    const floorPickMeshes = this.floorItemVisuals.flatMap((fv) => fv.pickMeshes);
    const pickCandidates =
      floorPickMeshes.length > 0
        ? [...this.allPickMeshes, ...floorPickMeshes]
        : this.allPickMeshes;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(pickCandidates, false);
    if (hits.length > 0) {
      const hitMesh = hits[0]!.object as THREE.Mesh;
      const floorItemId = hitMesh.userData.floorItemId as string | undefined;
      if (floorItemId) {
        const floorEntry = this.floorItemVisuals.find((fv) => fv.id === floorItemId);
        if (floorEntry) {
          this.callbacks.onSelect?.({
            kind: 'floor',
            id: floorEntry.id,
            name: floorEntry.name,
          });
          return;
        }
      }
      const mountPathStr = hitMesh.userData.mountPath as string | undefined;
      if (mountPathStr) {
        const mountPath = mountPathStr.split('/').filter(Boolean);
        const mountName = mountPath[mountPath.length - 1] ?? (hitMesh.userData.mountName as string);
        this.callbacks.onSelect?.({ kind: 'mount', name: mountName, mountPath });
        return;
      }
      const linkName = hitMesh.userData.linkName as string | undefined;
      if (linkName) {
        this.callbacks.onSelect?.({ kind: 'link', name: linkName });
        return;
      }
    }

    // 4. Clicking empty canvas cancels any active wire-connect and clears selection back to idle
    if (this.wireConnect) {
      this.cancelWireConnect();
    }
    if (this.selection !== null) {
      this.callbacks.onSelect?.(null);
    }
  }

  // ==================== MOUNT & FLOOR FREE-DRAG + MAGNETIC TETHER ====================

  private getEditableSelectionTarget(): EditableStudioSelection | null {
    if (!this.selection) return null;
    if (this.selection.kind === 'floor') {
      const floorId = this.selection.id;
      return this.floorItems.some((item) => item.id === floorId) ? this.selection : null;
    }
    if (!this.spec) return null;
    if (this.selection.kind === 'frame') {
      return this.selection;
    }
    const resolvedMount = resolveActiveMountForSelection(this.spec, this.selection);
    if (resolvedMount) {
      return {
        kind: 'mount',
        name: resolvedMount.mount.name,
        mountPath: [...resolvedMount.mountPath],
      };
    }
    return null;
  }

  private pickSelectedSubRigForDrag(
    clientX: number,
    clientY: number,
  ): MountedSubRigVisual | null {
    if (!this.spec || !this.selection) return null;
    const resolvedMount = resolveActiveMountForSelection(this.spec, this.selection);
    if (!resolvedMount) return null;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // Don't hijack clicks meant for a TF frame square
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    if (this.pickTfFrameAtPoint(clientX, clientY, localX, localY, rect, 14)) return null;

    const selMountKey = rigPathKey(resolvedMount.mountPath);
    const subRig = this.subRigs.find((s) => rigPathKey(s.mountPath) === selMountKey);
    if (!subRig) return null;

    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(subRig.visual.pickMeshes, false);
    return hits.length > 0 ? subRig : null;
  }

  private prepareMountDrag(subRig: MountedSubRigVisual, e: PointerEvent): void {
    const camDir = new THREE.Vector3();
    this.camera.getWorldDirection(camDir);
    const originPos = subRig.wrapper.position.clone();
    const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, originPos);

    const hitPt = this.intersectClientPointWithPlane(e.clientX, e.clientY, dragPlane);
    const grabOffset = hitPt ? originPos.clone().sub(hitPt) : new THREE.Vector3();

    const descendants = this.subRigs.filter(
      (s) =>
        s !== subRig &&
        wouldCreateMountCycle(subRig.mountPath, s.mountPath),
    );
    const initialPositions = new Map<MountedSubRigVisual, THREE.Vector3>();
    initialPositions.set(subRig, originPos.clone());
    for (const desc of descendants) {
      initialPositions.set(desc, desc.wrapper.position.clone());
    }

    this.mountDrag = {
      subRig,
      descendants,
      dragPlane,
      grabOffset,
      initialPositions,
      currentRootWorldPos: originPos.clone(),
      currentQuaternion: subRig.wrapper.quaternion.clone(),
      altKey: e.altKey,
      tether: null,
    };
  }

  private updateMountDrag(clientX: number, clientY: number, altKey: boolean): void {
    if (!this.mountDrag || !this.tfGraph) return;
    const hitPt = this.intersectClientPointWithPlane(clientX, clientY, this.mountDrag.dragPlane);
    if (!hitPt) return;

    const nextPos = hitPt.add(this.mountDrag.grabOffset);
    const initPos = this.mountDrag.initialPositions.get(this.mountDrag.subRig)!;
    const delta = nextPos.clone().sub(initPos);

    this.mountDrag.currentRootWorldPos.copy(nextPos);
    this.mountDrag.altKey = altKey;
    this.mountDrag.subRig.wrapper.position.copy(nextPos);
    this.mountDrag.subRig.wrapper.updateMatrix();
    for (const desc of this.mountDrag.descendants) {
      const descInit = this.mountDrag.initialPositions.get(desc)!;
      desc.wrapper.position.copy(descInit).add(delta);
      desc.wrapper.updateMatrix();
    }

    // Rebuild TF graph so dragged sub-rig's TF frames follow live!
    this.rebuildTfGraphFromCurrentWrappers();

    this.mountDrag.tether = findMagneticTetherCandidate({
      draggedRootWorldPos: this.mountDrag.currentRootWorldPos,
      draggedRigLabel: this.mountDrag.subRig.mountName,
      draggedRootFrameName: this.mountDrag.subRig.spec.root_link,
      sourceMountPath: this.mountDrag.subRig.mountPath,
      candidateNodes: this.tfGraph.nodes,
      tetherRadiusMeters: Math.max(0.4, this.fitRadius * 1.0),
      flushSnapRadiusMeters: 0.012,
      altKey,
    });

    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  private finishMountDrag(altKey: boolean): void {
    const drag = this.mountDrag;
    this.mountDrag = null;
    this.container.classList.remove('is-drag-target');
    this.clearTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();

    if (!drag) return;

    // Recompute candidate with final altKey state
    const candidate =
      drag.tether && drag.altKey === altKey
        ? drag.tether
        : this.tfGraph
          ? findMagneticTetherCandidate({
              draggedRootWorldPos: drag.currentRootWorldPos,
              draggedRigLabel: drag.subRig.mountName,
              draggedRootFrameName: drag.subRig.spec.root_link,
              sourceMountPath: drag.subRig.mountPath,
              candidateNodes: this.tfGraph.nodes,
              tetherRadiusMeters: Math.max(0.4, this.fitRadius * 1.0),
              flushSnapRadiusMeters: 0.012,
              altKey,
            })
          : null;

    if (candidate) {
      const childWorldMatrix = new THREE.Matrix4().compose(
        drag.currentRootWorldPos,
        drag.currentQuaternion,
        new THREE.Vector3(1, 1, 1),
      );
      const transform = computeMountedTransformFromWorld(
        candidate.hostNode.worldMatrix,
        childWorldMatrix,
        candidate.snapMode,
        { bypassSnap: altKey },
      );
      this.callbacks.onReparentMount?.(
        [...drag.subRig.mountPath],
        [...candidate.hostNode.rigPath],
        candidate.hostNode.frameName,
        transform,
      );
    } else {
      // Restore original placement cleanly
      this.refreshTransformsOnly({ syncGizmo: true });
    }
  }

  private cancelMountDrag(): void {
    this.mountDrag = null;
    this.pointerMode = 'none';
    this.dragPointerId = null;
    this.container.classList.remove('is-drag-target');
    this.clearTetherVisuals();
    this.refreshTransformsOnly({ syncGizmo: true });
  }

  // ==================== FLOOR ITEM FREE-DRAG (MOVE ON FLOOR OR ATTACH TO RIG) ====================

  private pickSelectedFloorItemForDrag(
    clientX: number,
    clientY: number,
  ): FloorItemVisual | null {
    if (!this.selection || this.selection.kind !== 'floor') return null;
    const targetId = this.selection.id;
    const floorVisual = this.floorItemVisuals.find((fv) => fv.id === targetId);
    if (!floorVisual) return null;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(floorVisual.pickMeshes, false);
    return hits.length > 0 ? floorVisual : null;
  }

  private prepareFloorDrag(floorVisual: FloorItemVisual, e: PointerEvent): void {
    const floorHit = this.computeFloorPointForClientPoint(e.clientX, e.clientY);
    const originPos = floorVisual.wrapper.position.clone();
    const grabOffsetXZ = floorHit
      ? new THREE.Vector2(originPos.x - floorHit.x, originPos.z - floorHit.z)
      : new THREE.Vector2(0, 0);
    this.floorDrag = {
      floorVisual,
      grabOffsetXZ,
      initialPos: originPos.clone(),
      initialQuaternion: floorVisual.wrapper.quaternion.clone(),
      currentRootWorldPos: originPos.clone(),
      currentQuaternion: floorVisual.wrapper.quaternion.clone(),
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      altKey: e.altKey,
      tether: null,
    };
  }

  private updateFloorDrag(
    clientX: number,
    clientY: number,
    altKey: boolean,
    shiftKey: boolean,
  ): void {
    const drag = this.floorDrag;
    if (!drag) return;
    drag.lastClientX = clientX;
    drag.lastClientY = clientY;
    const floorHit = this.computeFloorPointForClientPoint(clientX, clientY);
    if (!floorHit) return;

    const floorX = floorHit.x + drag.grabOffsetXZ.x;
    const floorZ = floorHit.z + drag.grabOffsetXZ.y;
    const floorWorldPos = new THREE.Vector3(
      floorX,
      this.floorY - drag.floorVisual.localMinY,
      floorZ,
    );

    const tether = this.findOptionalCatalogOrFloorTether({
      clientX,
      clientY,
      childRigLabel: drag.floorVisual.name,
      childRootFrameName: drag.floorVisual.item.spec.root_link,
      altKey,
      forceFloor: shiftKey,
    });

    drag.altKey = altKey;
    drag.tether = tether;

    if (tether) {
      drag.currentRootWorldPos.copy(
        tether.snapMode === 'flush'
          ? tether.hostNode.worldPosition
          : (this.computeCursorWorldPointForDrag(clientX, clientY) ?? floorWorldPos),
      );
      drag.currentQuaternion.copy(tether.hostNode.worldQuaternion);
      if (this.floorDropReticle) this.floorDropReticle.visible = false;
    } else {
      drag.currentRootWorldPos.copy(floorWorldPos);
      drag.currentQuaternion.copy(drag.initialQuaternion);
      if (this.floorDropReticle) {
        this.floorDropReticle.position.set(floorX, this.floorY, floorZ);
        this.floorDropReticle.visible = true;
      }
    }

    drag.floorVisual.wrapper.position.copy(drag.currentRootWorldPos);
    drag.floorVisual.wrapper.quaternion.copy(drag.currentQuaternion);
    drag.floorVisual.wrapper.updateMatrix();
    drag.floorVisual.wrapper.updateMatrixWorld(true);

    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  private finishFloorDrag(altKey: boolean): void {
    const drag = this.floorDrag;
    this.floorDrag = null;
    this.container.classList.remove('is-drag-target');
    if (this.floorDropReticle) this.floorDropReticle.visible = false;
    this.clearTetherVisuals();
    if (!drag) {
      this.updateOverlayPositions();
      this.requestRender();
      return;
    }

    if (drag.tether) {
      this.updateOverlayPositions();
      this.requestRender();
      const childWorldMatrix = new THREE.Matrix4().compose(
        drag.currentRootWorldPos,
        drag.currentQuaternion,
        new THREE.Vector3(1, 1, 1),
      );
      const transform = computeMountedTransformFromWorld(
        drag.tether.hostNode.worldMatrix,
        childWorldMatrix,
        drag.tether.snapMode,
        { bypassSnap: altKey },
      );
      this.callbacks.onAttachFloorItemToFrame?.(
        drag.floorVisual.id,
        [...drag.tether.hostNode.rigPath],
        drag.tether.hostNode.frameName,
        transform,
      );
      return;
    }

    const worldMat = new THREE.Matrix4().compose(
      drag.currentRootWorldPos,
      drag.currentQuaternion,
      new THREE.Vector3(1, 1, 1),
    );
    const rosTf = threeMatrixToRosTransform(worldMat);
    const xyz: Vec3 = [round5(rosTf.xyz[0]), round5(rosTf.xyz[1]), round5(rosTf.xyz[2])];
    const rpy_deg: Vec3 = [
      round5(rosTf.rpy_deg[0]),
      round5(rosTf.rpy_deg[1]),
      round5(rosTf.rpy_deg[2]),
    ];
    drag.floorVisual.item.xyz = xyz;
    drag.floorVisual.item.rpy_deg = rpy_deg;
    const storedItem = this.floorItems.find((it) => it.id === drag.floorVisual.id);
    if (storedItem) {
      storedItem.xyz = xyz;
      storedItem.rpy_deg = rpy_deg;
    }
    this.applyFloorVisualTransform(drag.floorVisual);
    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.requestRender();
    this.callbacks.onMoveFloorItem?.(drag.floorVisual.id, { xyz, rpy_deg });
  }

  private cancelFloorDrag(): void {
    const drag = this.floorDrag;
    this.floorDrag = null;
    this.pointerMode = 'none';
    this.dragPointerId = null;
    this.container.classList.remove('is-drag-target');
    if (this.floorDropReticle) this.floorDropReticle.visible = false;
    this.clearTetherVisuals();
    if (drag) {
      drag.floorVisual.wrapper.position.copy(drag.initialPos);
      drag.floorVisual.wrapper.quaternion.copy(drag.initialQuaternion);
      drag.floorVisual.wrapper.updateMatrix();
      drag.floorVisual.wrapper.updateMatrixWorld(true);
    }
    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.requestRender();
  }

  // ==================== CATALOG DRAG-AND-DROP + LIVE 3D PREVIEW + MAGNETIC TETHER ====================

  public prewarmCatalogSpec(spec: RigSpec): void {
    const warmRecursive = (s: RigSpec) => {
      if (s.assets?.glb) {
        void prewarmGlbAsset(s.assets.glb, this.glbCache);
      }
      for (const mount of s.mounts) {
        warmRecursive(mount.rig);
      }
    };
    warmRecursive(spec);
  }

  public isClientPointInside(clientX: number, clientY: number): boolean {
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    );
  }

  public isCatalogDragActive(): boolean {
    return this.catalogDrag !== null || this.catalogDragPreviewCatalogId !== null;
  }

  public getCatalogDragPreviewGroup(): THREE.Group {
    return this.catalogDragPreviewGroup;
  }

  public updatePointerCatalogDrag(params: {
    catalogId: string;
    clientX: number;
    clientY: number;
    altKey: boolean;
    spec?: RigSpec | null;
  }): void {
    this.isDragOverActive = true;
    this.container.classList.add('is-drag-target');
    this.updateCatalogDragAtClientPoint(
      params.catalogId,
      params.clientX,
      params.clientY,
      params.altKey,
      params.spec ?? null,
    );
  }

  public notifyCatalogDragSpecReady(catalogId: string, spec: RigSpec): void {
    if (this.destroyed) return;
    const activeId = this.catalogDrag?.catalogId ?? this.callbacks.getActiveDragCatalogId?.() ?? null;
    if (activeId !== catalogId) return;
    if (this.catalogDrag && this.catalogDrag.catalogId === catalogId) {
      this.catalogDrag.childRigLabel = spec.name;
      this.catalogDrag.childRootFrameName = spec.root_link;
    }
    this.ensureCatalogDragPreviewMesh(catalogId, spec);
  }

  public suspendPointerCatalogDrag(): void {
    if (!this.catalogDrag && !this.isDragOverActive) return;
    this.clearCatalogDragState({ disposePreview: false });
  }

  public commitPointerCatalogDrag(params: {
    catalogId: string;
    clientX: number;
    clientY: number;
    altKey: boolean;
    spec?: RigSpec | null;
  }): void {
    this.commitCatalogDrop(
      params.catalogId,
      params.clientX,
      params.clientY,
      params.altKey,
      params.spec ?? null,
    );
  }

  public cancelCatalogDrag(): void {
    this.clearCatalogDragState({ disposePreview: true });
  }

  private readonly handleDragEnter = (e: DragEvent): void => {
    const hasCatalog =
      Boolean(this.callbacks.getActiveDragCatalogId?.()) ||
      Boolean(e.dataTransfer?.types.includes(STUDIO_CATALOG_MIME));
    if (!hasCatalog) return;
    e.preventDefault();
    this.dragDepth += 1;
    if (!this.isDragOverActive) {
      this.isDragOverActive = true;
      this.container.classList.add('is-drag-target');
      this.updateCatalogDrag(e);
    }
  };

  private readonly handleDragOver = (e: DragEvent): void => {
    const hasCatalog =
      Boolean(this.callbacks.getActiveDragCatalogId?.()) ||
      Boolean(e.dataTransfer?.types.includes(STUDIO_CATALOG_MIME));
    if (!hasCatalog) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    this.isDragOverActive = true;
    this.container.classList.add('is-drag-target');
    this.updateCatalogDrag(e);
  };

  private readonly handleDragLeave = (): void => {
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) {
      this.clearCatalogDragState({ disposePreview: true });
    }
  };

  private readonly handleDrop = (e: DragEvent): void => {
    e.preventDefault();
    const catalogId =
      e.dataTransfer?.getData(STUDIO_CATALOG_MIME) ||
      this.callbacks.getActiveDragCatalogId?.() ||
      this.catalogDrag?.catalogId ||
      null;

    this.commitCatalogDrop(
      catalogId,
      e.clientX,
      e.clientY,
      e.altKey,
      this.callbacks.getActiveDragCatalogSpec?.() ?? null,
    );
  };

  private commitCatalogDrop(
    catalogId: string | null,
    clientX: number,
    clientY: number,
    altKey: boolean,
    explicitSpec: RigSpec | null,
  ): void {
    if (catalogId && this.spec) {
      this.updateCatalogDragAtClientPoint(catalogId, clientX, clientY, altKey, explicitSpec);
    }
    const activeDrag = this.catalogDrag;
    const tether = activeDrag?.tether ?? null;
    const isFloorPlacement = Boolean(activeDrag?.floorPlacement);

    const activeSnap = this.activeSnapTarget;
    let targetParent: string | null = activeSnap?.frameName ?? null;
    let targetRigPath: string[] | undefined = activeSnap ? [...activeSnap.rigPath] : undefined;
    let dropTransform: { xyz: Vec3; rpy_deg: Vec3 } | undefined;
    let floorTransform: { xyz: Vec3; rpy_deg: Vec3 } | undefined;

    if (tether && activeDrag) {
      targetParent = tether.hostNode.frameName;
      targetRigPath = [...tether.hostNode.rigPath];
      const childWorldMat = new THREE.Matrix4().compose(
        activeDrag.childWorldPos,
        tether.hostNode.worldQuaternion.clone(),
        new THREE.Vector3(1, 1, 1),
      );
      dropTransform = computeMountedTransformFromWorld(
        tether.hostNode.worldMatrix,
        childWorldMat,
        tether.snapMode,
        { bypassSnap: altKey },
      );
    } else if (this.spec && isFloorPlacement && activeDrag) {
      const worldMat = new THREE.Matrix4().compose(
        activeDrag.childWorldPos,
        activeDrag.childQuaternion,
        new THREE.Vector3(1, 1, 1),
      );
      const tf = threeMatrixToRosTransform(worldMat);
      floorTransform = {
        xyz: [round5(tf.xyz[0]), round5(tf.xyz[1]), round5(tf.xyz[2])],
        rpy_deg: [round5(tf.rpy_deg[0]), round5(tf.rpy_deg[1]), round5(tf.rpy_deg[2])],
      };
    } else if (this.spec) {
      const rect = this.canvasEl.getBoundingClientRect();
      // Synthetic jsdom drop events on unmeasured elements (rect 0x0) without activeDrag
      // preserve backwards-compatible attach to default parent; interactive drops on open
      // floor without a target place unattached onto the floor.
      if (!activeDrag && (rect.width <= 0 || rect.height <= 0)) {
        if (!targetParent) {
          const defaultTarget = this.getDefaultAttachTarget();
          targetParent = defaultTarget.frameName;
          targetRigPath = [...defaultTarget.rigPath];
        }
      } else {
        const directTarget = activeSnap ?? this.pickDropTargetAtClientPoint(clientX, clientY);
        if (directTarget) {
          targetParent = directTarget.frameName;
          targetRigPath = [...directTarget.rigPath];
        } else {
          const floorPt =
            this.computeFloorPointForClientPoint(clientX, clientY) ??
            new THREE.Vector3(0.65, this.floorY, 0);
          const rosPos = threePosToRos([
            floorPt.x,
            this.floorY - this.catalogDragPreviewMinY,
            floorPt.z,
          ]);
          floorTransform = {
            xyz: [round5(rosPos[0]), round5(rosPos[1]), round5(rosPos[2])],
            rpy_deg: [0, 0, 0],
          };
        }
      }
    }

    this.clearCatalogDragState({ disposePreview: true });

    if (catalogId && !this.spec) {
      this.callbacks.onDropCatalogItem?.(catalogId, '', {});
      return;
    }

    if (catalogId && floorTransform) {
      if (this.callbacks.onDropCatalogItemOnFloor) {
        this.callbacks.onDropCatalogItemOnFloor(catalogId, floorTransform);
      } else if (this.spec) {
        const defaultTarget = this.getDefaultAttachTarget();
        this.callbacks.onDropCatalogItem?.(catalogId, defaultTarget.frameName, {
          targetRigPath: [...defaultTarget.rigPath],
        });
      }
      return;
    }

    if (catalogId && targetParent) {
      this.callbacks.onDropCatalogItem?.(catalogId, targetParent, {
        targetRigPath,
        ...(dropTransform ? { xyz: dropTransform.xyz, rpy_deg: dropTransform.rpy_deg } : {}),
      });
    }
  }

  private updateCatalogDrag(e: DragEvent): void {
    const catalogId =
      this.callbacks.getActiveDragCatalogId?.() ||
      e.dataTransfer?.getData(STUDIO_CATALOG_MIME) ||
      'sub_rig';
    const previewSpec = this.callbacks.getActiveDragCatalogSpec?.() ?? null;
    this.updateCatalogDragAtClientPoint(catalogId, e.clientX, e.clientY, e.altKey, previewSpec);
  }

  private findOptionalCatalogOrFloorTether(params: {
    clientX: number;
    clientY: number;
    childRigLabel: string;
    childRootFrameName: string;
    altKey: boolean;
    forceFloor: boolean;
  }): MagneticTetherCandidate | null {
    if (!this.spec || !this.tfGraph || params.forceFloor) return null;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const cursorWorldPos = this.computeCursorWorldPointForDrag(params.clientX, params.clientY);
    if (!cursorWorldPos) return null;

    // Require intentional proximity to the host rig (tighter 3D radius + either mesh hover or
    // screen-space proximity to a host TF node) so dragging into open floor cleanly detaches
    // and places onto the floor instead of magnetically hijacking across the whole canvas.
    const lx = params.clientX - rect.left;
    const ly = params.clientY - rect.top;
    let closestNodePx = Infinity;
    for (const node of this.tfGraph.nodes) {
      if (node.floorItemId) continue;
      const proj = this.projectToStage(node.worldPosition, rect);
      if (!proj) continue;
      const d = Math.hypot(proj.x - lx, proj.y - ly);
      if (d < closestNodePx) closestNodePx = d;
    }

    const hoveredRigKey = this.pickRigKeyAtClientPoint(params.clientX, params.clientY, rect);
    const hoveringHostMesh = hoveredRigKey !== null && !isFloorRigKey(hoveredRigKey);
    if (!hoveringHostMesh && closestNodePx > 96) {
      return null;
    }

    return findMagneticTetherCandidate({
      draggedRootWorldPos: cursorWorldPos,
      draggedRigLabel: params.childRigLabel,
      draggedRootFrameName: params.childRootFrameName,
      sourceMountPath: null,
      candidateNodes: this.tfGraph.nodes,
      tetherRadiusMeters: hoveringHostMesh
        ? Math.max(0.42, this.fitRadius * 1.05)
        : Math.min(0.32, Math.max(0.18, this.fitRadius * 0.52)),
      flushSnapRadiusMeters: 0.012,
      altKey: params.altKey,
    });
  }

  private updateCatalogDragAtClientPoint(
    catalogId: string,
    clientX: number,
    clientY: number,
    altKey: boolean,
    explicitSpec: RigSpec | null,
  ): void {
    const previewSpec = explicitSpec ?? this.callbacks.getActiveDragCatalogSpec?.() ?? null;
    const childRigLabel = previewSpec?.name ?? catalogId;
    const childRootFrameName = previewSpec?.root_link ?? 'root';

    this.ensureCatalogDragPreviewMesh(catalogId, previewSpec);

    const floorPt = this.computeFloorPointForClientPoint(clientX, clientY);
    const cursorWorldPos = this.computeCursorWorldPointForDrag(clientX, clientY) ?? floorPt;
    if (!cursorWorldPos) return;

    const tether = this.findOptionalCatalogOrFloorTether({
      clientX,
      clientY,
      childRigLabel,
      childRootFrameName,
      altKey,
      forceFloor: this.isShiftKeyDown,
    });

    const floorPlacement = !tether;
    let childWorldPos: THREE.Vector3;
    let childQuaternion: THREE.Quaternion;

    if (tether) {
      childWorldPos =
        tether.snapMode === 'flush'
          ? tether.hostNode.worldPosition.clone()
          : cursorWorldPos.clone();
      childQuaternion = tether.hostNode.worldQuaternion.clone();
    } else {
      const targetFloor = floorPt ?? new THREE.Vector3(cursorWorldPos.x, this.floorY, cursorWorldPos.z);
      const minY = this.computeCatalogPreviewMinY(previewSpec);
      childWorldPos = new THREE.Vector3(targetFloor.x, this.floorY - minY, targetFloor.z);
      childQuaternion = new THREE.Quaternion();
    }

    this.catalogDrag = {
      catalogId,
      childRigLabel,
      childRootFrameName,
      cursorWorldPos,
      childWorldPos,
      childQuaternion,
      altKey,
      tether,
      floorPlacement,
    };
    this.activeSnapTarget = tether
      ? {
          id: tether.hostNode.id,
          rigPath: [...tether.hostNode.rigPath],
          frameName: tether.hostNode.frameName,
        }
      : null;

    this.syncCatalogDragPreviewTransform();
    if (this.spec && tether) {
      this.renderSnapTargets(clientX, clientY, this.activeSnapTarget ?? undefined);
    } else if (this.spec) {
      this.snapOverlayEl.classList.remove('is-active');
      this.snapOverlayEl.innerHTML = '';
    }
    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  private computeCatalogPreviewMinY(spec: RigSpec | null): number {
    if (this.catalogDragPreviewVisuals.length > 0) {
      return this.catalogDragPreviewMinY;
    }
    const boundsMin = spec?.assets?.bounds?.min;
    if (boundsMin && Number.isFinite(boundsMin[1])) {
      return boundsMin[1];
    }
    return 0;
  }

  private computeFloorPointForClientPoint(clientX: number, clientY: number): THREE.Vector3 | null {
    const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.floorY);
    const hit = this.intersectClientPointWithPlane(clientX, clientY, floorPlane);
    if (hit && Number.isFinite(hit.x) && Number.isFinite(hit.z)) {
      const dist = Math.hypot(hit.x, hit.z);
      if (dist > MAX_FLOOR_DROP_RADIUS) {
        const scale = MAX_FLOOR_DROP_RADIUS / dist;
        hit.x *= scale;
        hit.z *= scale;
      }
      hit.y = this.floorY;
      return hit;
    }
    const fallback = this.computeCursorWorldPointForDrag(clientX, clientY);
    if (!fallback) return null;
    fallback.y = this.floorY;
    return fallback;
  }

  private ensureCatalogDragPreviewMesh(catalogId: string, spec: RigSpec | null): void {
    if (!spec) {
      if (this.catalogDragPreviewCatalogId && this.catalogDragPreviewCatalogId !== catalogId) {
        this.disposeCatalogDragPreviewMesh();
        this.requestRender();
      }
      return;
    }

    if (this.catalogDragPreviewCatalogId === catalogId) {
      return;
    }

    this.disposeCatalogDragPreviewMesh();
    this.catalogDragPreviewCatalogId = catalogId;
    const buildGen = ++this.catalogDragPreviewBuildGen;
    const palette = getThemePalette(this.theme);

    const buildRecursive = async (): Promise<{
      visuals: LineArtRigVisual[];
      rootObjects: THREE.Object3D[];
    }> => {
      const visuals: LineArtRigVisual[] = [];
      const rootObjects: THREE.Object3D[] = [];

      const rootVisual = await buildLineArtRigVisual(spec, `preview:${catalogId}`, true, palette, {
        glbCache: this.glbCache,
        uniformColor: true,
        renderStyle: this.renderStyle,
        fetchImpl: this.fetchImpl,
      });
      visuals.push(rootVisual);
      rootObjects.push(rootVisual.group);

      const addMountsRecursive = async (
        parentSpec: RigSpec,
        parentLinkTransforms: Map<string, THREE.Matrix4>,
        parentWorldMat: THREE.Matrix4,
        mountPath: string[],
      ): Promise<boolean> => {
        if (this.destroyed || buildGen !== this.catalogDragPreviewBuildGen) {
          return false;
        }
        const parentFrames = computeFrameTransformsThree(parentSpec, parentLinkTransforms);
        for (const mount of parentSpec.mounts) {
          const nextPath = [...mountPath, mount.name];
          const subVisual = await buildLineArtRigVisual(
            mount.rig,
            `preview:${catalogId}:${nextPath.join('/')}`,
            true,
            palette,
            {
              glbCache: this.glbCache,
              uniformColor: true,
              renderStyle: this.renderStyle,
              baseUrl: this.baseUrl,
              fetchImpl: this.fetchImpl,
            },
          );
          visuals.push(subVisual);
          if (this.destroyed || buildGen !== this.catalogDragPreviewBuildGen) {
            return false;
          }
          const parentFrameMat =
            parentFrames.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
          const mountLocalMat = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);
          const composedMat = parentWorldMat
            .clone()
            .multiply(parentFrameMat)
            .multiply(mountLocalMat);
          const pos = new THREE.Vector3();
          const quat = new THREE.Quaternion();
          const scale = new THREE.Vector3();
          composedMat.decompose(pos, quat, scale);

          const wrapper = new THREE.Group();
          wrapper.name = `preview_mount:${nextPath.join('/')}`;
          wrapper.position.copy(pos);
          wrapper.quaternion.copy(quat);
          wrapper.scale.copy(scale);
          wrapper.add(subVisual.group);
          rootObjects.push(wrapper);

          const ok = await addMountsRecursive(
            mount.rig,
            subVisual.linkTransforms,
            composedMat,
            nextPath,
          );
          if (!ok) return false;
        }
        return true;
      };

      if (spec.mounts.length > 0) {
        await addMountsRecursive(
          spec,
          rootVisual.linkTransforms,
          new THREE.Matrix4().identity(),
          [],
        );
      }

      return { visuals, rootObjects };
    };

    void buildRecursive()
      .then(({ visuals, rootObjects }) => {
        if (
          this.destroyed ||
          buildGen !== this.catalogDragPreviewBuildGen ||
          this.catalogDragPreviewCatalogId !== catalogId
        ) {
          for (const v of visuals) v.dispose();
          return;
        }
        const curPalette = getThemePalette(this.theme);
        const heightPx = Math.max(120, this.container.clientHeight || 540);
        const frustumHeight = this.getVisibleFrustumHeight();
        const worldWidth = (frustumHeight / heightPx) * 1.65;

        for (const v of visuals) {
          v.applyStyle(curPalette, 'highlighted', this.renderStyle);
          v.setOutlineWorldWidth(worldWidth);
        }
        const previewBox = new THREE.Box3();
        for (const obj of rootObjects) {
          obj.traverse((child) => {
            child.raycast = () => {};
          });
          this.catalogDragPreviewGroup.add(obj);
          obj.updateMatrixWorld(true);
          previewBox.expandByObject(obj);
        }
        this.catalogDragPreviewMinY =
          !previewBox.isEmpty() && Number.isFinite(previewBox.min.y) ? previewBox.min.y : 0;
        this.catalogDragPreviewVisuals = visuals;
        if (this.catalogDrag && this.catalogDrag.floorPlacement) {
          this.catalogDrag.childWorldPos.y = this.floorY - this.catalogDragPreviewMinY;
        }
        this.syncCatalogDragPreviewTransform();
        this.requestRender();
      })
      .catch(() => {
        // Ignore transient preview build failures; TF wireframe square stays visible
      });
  }

  private syncCatalogDragPreviewTransform(): void {
    const active = this.catalogDrag;
    if (!active) {
      this.catalogDragPreviewGroup.visible = false;
      if (this.floorDropReticle) this.floorDropReticle.visible = false;
      return;
    }
    if (this.floorDropReticle) {
      if (active.floorPlacement) {
        this.floorDropReticle.position.set(
          active.childWorldPos.x,
          this.floorY,
          active.childWorldPos.z,
        );
        this.floorDropReticle.visible = true;
      } else {
        this.floorDropReticle.visible = false;
      }
    }
    if (this.catalogDragPreviewVisuals.length === 0) {
      this.catalogDragPreviewGroup.visible = false;
      return;
    }
    this.catalogDragPreviewGroup.position.copy(active.childWorldPos);
    this.catalogDragPreviewGroup.quaternion.copy(active.childQuaternion);
    this.catalogDragPreviewGroup.visible = true;
    this.catalogDragPreviewGroup.updateMatrixWorld(true);
  }

  private disposeCatalogDragPreviewMesh(): void {
    this.catalogDragPreviewBuildGen += 1;
    this.catalogDragPreviewCatalogId = null;
    this.catalogDragPreviewMinY = 0;
    this.catalogDragPreviewGroup.visible = false;
    while (this.catalogDragPreviewGroup.children.length > 0) {
      this.catalogDragPreviewGroup.remove(this.catalogDragPreviewGroup.children[0]!);
    }
    for (const v of this.catalogDragPreviewVisuals) {
      v.dispose();
    }
    this.catalogDragPreviewVisuals = [];
  }

  private clearCatalogDragState(options?: { disposePreview?: boolean }): void {
    this.catalogDrag = null;
    this.catalogDragPreviewGroup.visible = false;
    if (this.floorDropReticle) this.floorDropReticle.visible = false;
    if (options?.disposePreview !== false) {
      this.disposeCatalogDragPreviewMesh();
    }
    this.clearSnapOverlay();
    this.clearTetherVisuals();
    this.rebuildTfTreeVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  private computeCursorWorldPointForDrag(clientX: number, clientY: number): THREE.Vector3 | null {
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // Prefer a camera-facing plane passing through the closest screen-space TF frame or orbitTarget
    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    let anchorWorld = this.orbitTarget.clone();
    if (this.tfGraph) {
      let bestScore = Infinity;
      for (const node of this.tfGraph.nodes) {
        if (node.floorItemId) continue;
        const proj = this.projectToStage(node.worldPosition, rect);
        if (!proj) continue;
        const d = Math.hypot(proj.x - lx, proj.y - ly);
        const score = d - (node.prominence === 'primary' ? 4 : 0);
        if (score < bestScore) {
          bestScore = score;
          anchorWorld = node.worldPosition.clone();
        }
      }
    }

    const camDir = new THREE.Vector3();
    this.camera.getWorldDirection(camDir);
    const dragPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, anchorWorld);
    return this.intersectClientPointWithPlane(clientX, clientY, dragPlane);
  }

  private intersectClientPointWithPlane(
    clientX: number,
    clientY: number,
    plane: THREE.Plane,
  ): THREE.Vector3 | null {
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hit = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(plane, hit) ? hit : null;
  }

  // ==================== PRECISION FRAME-TO-FRAME WIRE CONNECT ====================

  public startWireConnect(sourceFrameId: TfFrameId, mode: 'click' | 'drag' = 'click'): void {
    if (this.readOnly) return;
    if (!this.tfGraph || !this.tfGraph.nodeById.has(sourceFrameId)) return;
    const rect = this.canvasEl.getBoundingClientRect();
    const srcNode = this.tfGraph.nodeById.get(sourceFrameId)!;
    const proj = this.projectToStage(srcNode.worldPosition, rect) ?? { x: rect.width / 2, y: rect.height / 2 };

    this.wireConnect = {
      sourceFrameId,
      mode,
      pointerStageX: proj.x,
      pointerStageY: proj.y,
      hoveredTargetFrameId: null,
      hoveredTargetValid: false,
    };
    this.container.classList.add('is-wire-connecting');
    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  public cancelWireConnect(): void {
    if (!this.wireConnect) return;
    this.wireConnect = null;
    this.container.classList.remove('is-wire-connecting');
    this.wireSvgEl.innerHTML = '';
    this.clearTetherVisuals();
    this.rebuildTfTreeVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  public isWireConnectActive(): boolean {
    return this.wireConnect !== null;
  }

  private updateWireConnectHover(clientX: number, clientY: number): void {
    if (!this.wireConnect || !this.spec || !this.tfGraph) return;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    this.wireConnect.pointerStageX = lx;
    this.wireConnect.pointerStageY = ly;

    const hitNode = this.pickTfFrameAtPoint(clientX, clientY, lx, ly, rect, 22);
    const nextTargetId =
      hitNode && hitNode.id !== this.wireConnect.sourceFrameId ? hitNode.id : null;

    let valid = false;
    let reason: string | undefined;
    if (nextTargetId) {
      const res = resolveWireConnection(
        this.spec,
        this.tfGraph,
        this.wireConnect.sourceFrameId,
        nextTargetId,
      );
      valid = res.kind !== 'invalid';
      if (res.kind === 'invalid') {
        reason = res.reason;
      }
    }

    const targetChanged =
      nextTargetId !== this.wireConnect.hoveredTargetFrameId ||
      valid !== this.wireConnect.hoveredTargetValid;
    this.wireConnect.hoveredTargetFrameId = nextTargetId;
    this.wireConnect.hoveredTargetValid = valid;
    this.wireConnect.hoveredTargetReason = reason;

    if (targetChanged) {
      this.rebuildTfTreeVisuals();
      this.rebuildTetherVisuals();
      this.requestRender();
    }
    this.renderWireSvgOverlay(rect);
    this.updateTetherReadoutPosition(rect);
  }

  private commitWireConnect(sourceFrameId: TfFrameId, targetFrameId: TfFrameId): void {
    if (!this.spec || !this.tfGraph) {
      this.cancelWireConnect();
      return;
    }
    const resolution = resolveWireConnection(this.spec, this.tfGraph, sourceFrameId, targetFrameId);
    this.cancelWireConnect();

    if (resolution.kind === 'invalid') {
      this.callbacks.onConnectError?.(resolution.reason);
      return;
    }
    if (resolution.kind === 'reparent-frame') {
      this.callbacks.onReparentCustomFrame?.(
        resolution.rigPath,
        resolution.frameName,
        resolution.targetParentFrame,
      );
      return;
    }
    if (resolution.kind === 'attach-floor-item') {
      this.callbacks.onAttachFloorItemToFrame?.(
        resolution.floorItemId,
        resolution.targetRigPath,
        resolution.targetParentFrame,
        { xyz: resolution.xyz, rpy_deg: resolution.rpy_deg },
      );
      return;
    }
    this.callbacks.onReparentMount?.(
      resolution.sourceMountPath,
      resolution.targetRigPath,
      resolution.targetParentFrame,
      { xyz: resolution.xyz, rpy_deg: resolution.rpy_deg },
    );
  }

  private renderWireSvgOverlay(rect: DOMRect): void {
    this.wireSvgEl.innerHTML = '';
    if (!this.wireConnect || !this.tfGraph) return;

    const srcNode = this.tfGraph.nodeById.get(this.wireConnect.sourceFrameId);
    if (!srcNode) return;
    const p0 = this.projectToStage(srcNode.worldPosition, rect);
    if (!p0) return;

    let endX = this.wireConnect.pointerStageX;
    let endY = this.wireConnect.pointerStageY;
    if (this.wireConnect.hoveredTargetFrameId) {
      const dstNode = this.tfGraph.nodeById.get(this.wireConnect.hoveredTargetFrameId);
      const p1 = dstNode ? this.projectToStage(dstNode.worldPosition, rect) : null;
      if (p1) {
        endX = p1.x;
        endY = p1.y;
      }
    }

    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', p0.x.toFixed(1));
    line.setAttribute('y1', p0.y.toFixed(1));
    line.setAttribute('x2', endX.toFixed(1));
    line.setAttribute('y2', endY.toFixed(1));
    line.setAttribute(
      'class',
      `studio-wire-line${
        this.wireConnect.hoveredTargetFrameId
          ? this.wireConnect.hoveredTargetValid
            ? ' is-valid'
            : ' is-invalid'
          : ''
      }`,
    );
    this.wireSvgEl.appendChild(line);

    // Crisp 5x5 square endpoint anchors (strictly 0px)
    for (const [cx, cy] of [
      [p0.x, p0.y],
      [endX, endY],
    ]) {
      const sq = document.createElementNS(SVG_NS, 'rect');
      sq.setAttribute('x', (cx! - 3).toFixed(1));
      sq.setAttribute('y', (cy! - 3).toFixed(1));
      sq.setAttribute('width', '6');
      sq.setAttribute('height', '6');
      sq.setAttribute(
        'class',
        `studio-wire-anchor${
          this.wireConnect.hoveredTargetFrameId && !this.wireConnect.hoveredTargetValid
            ? ' is-invalid'
            : ''
        }`,
      );
      this.wireSvgEl.appendChild(sq);
    }
  }

  // ==================== PROGRAMMATIC TETHER PREVIEW (DEMO / TEST) ====================

  public setTetherPreview(options: TetherPreviewOptions | null): void {
    if (!options || !this.tfGraph) {
      this.tetherPreview = null;
      this.clearTetherVisuals();
      this.rebuildTfTreeVisuals();
      this.updateOverlayPositions();
      this.requestRender();
      return;
    }

    let hostNode: TfFrameNode | undefined;
    if (options.hostFrameId) {
      hostNode = this.tfGraph.nodeById.get(options.hostFrameId);
    } else if (options.hostFrameName) {
      hostNode = this.tfGraph.nodeById.get(
        makeTfFrameId(options.hostRigPath ?? [], options.hostFrameName),
      );
    }
    if (!hostNode) {
      hostNode =
        this.tfGraph.nodes.find((n) => n.kind === 'custom') ??
        this.tfGraph.nodes.find((n) => /front_camera|head|wrist|hand/i.test(n.frameName)) ??
        this.tfGraph.nodes[0];
    }
    if (!hostNode) return;

    let childWorldPos: THREE.Vector3;
    if (options.childWorldPos) {
      childWorldPos = options.childWorldPos.clone();
    } else {
      const offsetRos = options.offsetRos ?? [0.09, -0.04, 0.08];
      const offsetThree = new THREE.Vector3(offsetRos[0], offsetRos[2], -offsetRos[1]);
      childWorldPos = hostNode.worldPosition.clone().add(offsetThree);
    }

    const tether = findMagneticTetherCandidate({
      draggedRootWorldPos: childWorldPos,
      draggedRigLabel: options.childRigLabel,
      draggedRootFrameName: options.childRootFrameName,
      sourceMountPath: null,
      candidateNodes: [hostNode],
      tetherRadiusMeters: 2.0,
      flushSnapRadiusMeters: 0.012,
      altKey: Boolean(options.altKey),
    });

    this.tetherPreview = {
      catalogId: options.childRigLabel,
      childRigLabel: options.childRigLabel,
      childRootFrameName: options.childRootFrameName,
      cursorWorldPos: childWorldPos.clone(),
      childWorldPos,
      childQuaternion: hostNode.worldQuaternion.clone(),
      altKey: Boolean(options.altKey),
      tether,
      floorPlacement: false,
    };

    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.updateOverlayPositions();
    this.requestRender();
  }

  // ==================== SNAP OVERLAY HELPERS ====================

  private static readonly MOUNT_POINT_FRAME_PATTERN =
    /(^|[._-])(mount|bracket|flange|ee|end_effector|tcp|gripper|tool)($|[._-])/i;

  private getDefaultAttachTarget(): SnapTargetRef {
    if (!this.spec) {
      return { id: makeTfFrameId([], 'base'), rigPath: [], frameName: 'base' };
    }
    if (this.selection?.kind === 'link' || this.selection?.kind === 'frame') {
      const rigPath = [...(this.selection.rigPath ?? [])];
      return {
        id: makeTfFrameId(rigPath, this.selection.name),
        rigPath,
        frameName: this.selection.name,
      };
    }
    if (this.selection?.kind === 'mount') {
      const mountPath = getSelectionMountPath(this.selection);
      const mountedRig = getRigSpecAtPath(this.spec, mountPath);
      if (mountedRig) {
        return {
          id: makeTfFrameId(mountPath, mountedRig.root_link),
          rigPath: mountPath,
          frameName: mountedRig.root_link,
        };
      }
    }
    return {
      id: makeTfFrameId([], this.spec.root_link),
      rigPath: [],
      frameName: this.spec.root_link,
    };
  }

  private resolveForcedSnapTarget(
    forcedTarget?: SnapTargetRef | TfFrameId | string,
  ): SnapTargetRef | null {
    if (!forcedTarget) return null;
    if (typeof forcedTarget !== 'string') {
      return {
        id: forcedTarget.id,
        rigPath: [...forcedTarget.rigPath],
        frameName: forcedTarget.frameName,
      };
    }
    const trimmed = forcedTarget.trim();
    if (!trimmed) return null;
    if (trimmed.includes('::')) {
      const parsed = parseTfFrameId(trimmed);
      return {
        id: trimmed,
        rigPath: parsed.rigPath,
        frameName: parsed.frameName,
      };
    }
    if (this.tfGraph) {
      for (const node of this.tfGraph.nodes) {
        if (node.floorItemId) continue;
        if (formatQualifiedFrameLabel(node.rigPath, node.frameName) === trimmed) {
          return {
            id: node.id,
            rigPath: [...node.rigPath],
            frameName: node.frameName,
          };
        }
      }
    }
    return {
      id: makeTfFrameId([], trimmed),
      rigPath: [],
      frameName: trimmed,
    };
  }

  private pickDropTargetAtClientPoint(clientX: number, clientY: number): SnapTargetRef | null {
    if (!this.spec) return null;
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    const candidates = this.computeProjectedConnectionPoints(rect);
    let best: { candidate: ProjectedSnapTarget; score: number } | null = null;
    for (const c of candidates) {
      const dist = Math.hypot(c.x - lx, c.y - ly);
      if (dist <= 40) {
        const bonus = c.isCustomFrame ? 6 : c.isMountPoint ? 5 : c.prominence === 'primary' ? 3 : 0;
        const score = dist - bonus;
        if (!best || score < best.score) {
          best = { candidate: c, score };
        }
      }
    }
    if (best) {
      return {
        id: best.candidate.id,
        rigPath: [...best.candidate.rigPath],
        frameName: best.candidate.frameName,
      };
    }

    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.allPickMeshes, false);
    for (const hit of hits) {
      const mesh = hit.object as THREE.Mesh;
      const linkName = mesh.userData.linkName as string | undefined;
      if (!linkName) continue;
      const rigKey = (mesh.userData.rigKey as string | undefined) ?? '';
      if (isFloorRigKey(rigKey)) continue;
      const rigPath = rigKey.length > 0 ? rigKey.split('/') : [];
      const id = makeTfFrameId(rigPath, linkName);
      if (this.tfGraph?.nodeById.has(id)) {
        return { id, rigPath, frameName: linkName };
      }
      if (rigPath.length === 0 && this.frameTransforms.has(linkName)) {
        return { id, rigPath: [], frameName: linkName };
      }
    }

    return this.getDefaultAttachTarget();
  }

  private computeProjectedConnectionPoints(
    rect: DOMRect,
    pinnedTargetId?: TfFrameId | null,
  ): ProjectedSnapTarget[] {
    if (!this.spec) return [];

    interface RawSnapCandidate {
      id: TfFrameId;
      rigPath: string[];
      frameName: string;
      worldPosition: THREE.Vector3;
      isCustomFrame: boolean;
      isRoot: boolean;
      isSubRig: boolean;
      isMountPoint: boolean;
      prominence: TfFrameProminence;
      isPinned: boolean;
      priority: number;
    }

    const rawCandidates: RawSnapCandidate[] = [];

    if (this.tfGraph) {
      for (const node of this.tfGraph.nodes) {
        // Unattached floor items are not valid mounted-rig attachment targets
        if (node.floorItemId) continue;
        const isCustomFrame = node.kind === 'custom';
        const isRoot = node.kind === 'root';
        const isSubRig = node.rigPath.length > 0;
        const isMountPoint =
          !isRoot && StudioViewport.MOUNT_POINT_FRAME_PATTERN.test(node.frameName);
        const isPinned = Boolean(pinnedTargetId && node.id === pinnedTargetId);
        let priority: number;
        if (isPinned) priority = -1;
        else if (isCustomFrame) priority = 0;
        else if (isMountPoint) priority = 1;
        else if (node.prominence === 'primary' && !isRoot) priority = 2;
        else if (isRoot && !isSubRig) priority = 3;
        else if (isRoot && isSubRig) priority = 4;
        else if (node.prominence === 'primary') priority = 4;
        else priority = 5;

        rawCandidates.push({
          id: node.id,
          rigPath: [...node.rigPath],
          frameName: node.frameName,
          worldPosition: node.worldPosition,
          isCustomFrame,
          isRoot,
          isSubRig,
          isMountPoint,
          prominence: node.prominence,
          isPinned,
          priority,
        });
      }
    } else {
      const customFrameSet = new Set(this.spec.frames.map((f) => f.name));
      const allNames = getAllConnectionPoints(this.spec);
      for (const name of allNames) {
        const mat = this.frameTransforms.get(name);
        if (!mat) continue;
        const id = makeTfFrameId([], name);
        const isCustomFrame = customFrameSet.has(name);
        const isRoot = name === this.spec.root_link;
        const isMountPoint = !isRoot && StudioViewport.MOUNT_POINT_FRAME_PATTERN.test(name);
        const isPinned = Boolean(pinnedTargetId && id === pinnedTargetId);
        const isPrimary =
          isCustomFrame ||
          isRoot ||
          isMountPoint ||
          /camera|head|lidar|hand|tcp|gripper|imu|radar/i.test(name);
        const priority = isPinned
          ? -1
          : isCustomFrame
            ? 0
            : isMountPoint
              ? 1
              : isPrimary && !isRoot
                ? 2
                : isRoot
                  ? 3
                  : 5;
        rawCandidates.push({
          id,
          rigPath: [],
          frameName: name,
          worldPosition: new THREE.Vector3().setFromMatrixPosition(mat),
          isCustomFrame,
          isRoot,
          isSubRig: false,
          isMountPoint,
          prominence: isPrimary ? 'primary' : 'auxiliary',
          isPinned,
          priority,
        });
      }
    }

    rawCandidates.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.rigPath.length !== b.rigPath.length) return a.rigPath.length - b.rigPath.length;
      return a.id.localeCompare(b.id);
    });

    const projected: ProjectedSnapTarget[] = [];
    for (const c of rawCandidates) {
      const pt = this.projectToStage(c.worldPosition, rect);
      if (!pt) continue;
      const margin = c.isPinned ? 0 : 12;
      if (
        pt.x < margin ||
        pt.x > rect.width - margin ||
        pt.y < margin ||
        pt.y > rect.height - margin
      ) {
        continue;
      }
      if (!c.isPinned && !c.isCustomFrame) {
        const minSeparationPx = c.isMountPoint || c.prominence === 'primary' ? 10 : 18;
        if (
          projected.some(
            (existing) => Math.hypot(existing.x - pt.x, existing.y - pt.y) < minSeparationPx,
          )
        ) {
          continue;
        }
      }
      projected.push({
        id: c.id,
        rigPath: c.rigPath,
        frameName: c.frameName,
        label: formatQualifiedFrameLabel(c.rigPath, c.frameName),
        x: pt.x,
        y: pt.y,
        isCustomFrame: c.isCustomFrame,
        isRoot: c.isRoot,
        isSubRig: c.isSubRig,
        isMountPoint: c.isMountPoint,
        prominence: c.prominence,
      });
    }
    return projected;
  }

  private renderSnapTargets(
    clientX?: number,
    clientY?: number,
    forcedTarget?: SnapTargetRef | TfFrameId | string,
  ): void {
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    let snapped = this.resolveForcedSnapTarget(forcedTarget);
    if (!snapped && clientX !== undefined && clientY !== undefined) {
      snapped = this.pickDropTargetAtClientPoint(clientX, clientY);
    }
    this.activeSnapTarget = snapped;

    const points = this.computeProjectedConnectionPoints(rect, snapped?.id ?? null);

    this.snapOverlayEl.innerHTML = '';
    this.snapOverlayEl.classList.add('is-active');

    for (const pt of points) {
      const isSnapped = snapped !== null && pt.id === snapped.id;
      const isSubRigMount = pt.isSubRig && pt.prominence === 'primary' && !pt.isRoot;
      const node = createEl(
        'div',
        `studio-snap-node${pt.isCustomFrame ? ' is-frame' : ''}${isSubRigMount ? ' is-subrig-mount' : ''}${isSnapped ? ' is-snapped' : ''}`,
      );
      node.style.left = `${pt.x.toFixed(1)}px`;
      node.style.top = `${pt.y.toFixed(1)}px`;
      node.setAttribute('data-snap-node', pt.label);
      node.setAttribute('data-snap-frame-id', pt.id);
      node.setAttribute('data-snap-rig-path', pt.rigPath.join('/'));

      if (isSnapped || pt.isCustomFrame || isSubRigMount) {
        const label = createEl(
          'span',
          'studio-snap-label',
          isSnapped ? `SNAP · ${pt.label}` : pt.label,
        );
        node.appendChild(label);
      }
      this.snapOverlayEl.appendChild(node);
    }
  }

  public setSnapPreviewActive(
    active: boolean,
    highlightTarget?: SnapTargetRef | TfFrameId | string,
  ): void {
    if (!active) {
      this.clearSnapOverlay();
      this.requestRender();
      return;
    }
    this.isDragOverActive = true;
    this.container.classList.add('is-drag-target');
    this.renderSnapTargets(undefined, undefined, highlightTarget);
    this.requestRender();
  }

  private clearSnapOverlay(): void {
    this.dragDepth = 0;
    this.isDragOverActive = false;
    this.activeSnapTarget = null;
    this.container.classList.remove('is-drag-target');
    this.snapOverlayEl.classList.remove('is-active');
    this.snapOverlayEl.innerHTML = '';
  }

  // ==================== GIZMO HANDLING (DEPTH >= 0 FRAMES & MOUNTS) ====================

  private handleGizmoObjectChange(): void {
    if (this.gizmoSyncGuard || !this.getEditableSelectionTarget()) return;

    this.gizmoAnchor.updateMatrix();
    const rawWorldMat = this.gizmoAnchor.matrix.clone().multiply(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);
    this.gizmoRawWorldMat = rawWorldMat.clone();
    this.applyGizmoTransformFromRawWorldMat(rawWorldMat);
  }

  private applyGizmoTransformFromRawWorldMat(rawWorldMat: THREE.Matrix4): void {
    const editable = this.getEditableSelectionTarget();
    if (!editable) return;

    let parentWorldMat = new THREE.Matrix4().identity();
    let targetRecord: { xyz: Vec3; rpy_deg: Vec3 } | null = null;
    let parentFrameLabel = 'PARENT';
    let floorVisualForEdit: FloorItemVisual | null = null;

    if (editable.kind === 'floor') {
      const floorVisual = this.floorItemVisuals.find((fv) => fv.id === editable.id);
      const floorItem = this.floorItems.find((item) => item.id === editable.id);
      if (!floorVisual || !floorItem) return;
      parentFrameLabel = 'FLOOR';
      targetRecord = floorItem;
      floorVisualForEdit = floorVisual;
    } else if (editable.kind === 'frame') {
      if (!this.spec) return;
      const rigPath = editable.rigPath ?? [];
      const ownerSpec = getRigSpecAtPath(this.spec, rigPath);
      const frame = ownerSpec?.frames.find((f) => f.name === editable.name);
      if (!ownerSpec || !frame) return;

      parentFrameLabel = formatQualifiedFrameLabel(rigPath, frame.parent);
      const parentNode = this.tfGraph?.nodeById.get(makeTfFrameId(rigPath, frame.parent));
      if (parentNode) {
        parentWorldMat = parentNode.worldMatrix.clone();
      } else if (rigPath.length === 0) {
        parentWorldMat =
          this.frameTransforms.get(frame.parent)?.clone() ?? new THREE.Matrix4().identity();
      }
      targetRecord = frame;
    } else {
      if (!this.spec) return;
      const mountPath = getSelectionMountPath(editable);
      const mount = this.findMountByPath(mountPath);
      if (!mount) return;
      const ownerRigPath = mountPath.slice(0, -1);
      parentFrameLabel = formatQualifiedFrameLabel(ownerRigPath, mount.parent);
      const parentNode = this.tfGraph?.nodeById.get(makeTfFrameId(ownerRigPath, mount.parent));
      if (parentNode) {
        parentWorldMat = parentNode.worldMatrix.clone();
      } else if (ownerRigPath.length === 0) {
        parentWorldMat =
          this.frameTransforms.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
      }
      targetRecord = mount;
    }

    const localThreeMat = parentWorldMat.clone().invert().multiply(rawWorldMat);
    const rawTf = threeMatrixToRosTransform(localThreeMat);
    const rawXyz: Vec3 = [round5(rawTf.xyz[0]), round5(rawTf.xyz[1]), round5(rawTf.xyz[2])];
    const rawRpy: Vec3 = [
      round5(rawTf.rpy_deg[0]),
      round5(rawTf.rpy_deg[1]),
      round5(rawTf.rpy_deg[2]),
    ];

    let finalXyz: Vec3 = rawXyz;
    let finalRpy: Vec3 = rawRpy;
    let nextSnapFeedback: ActiveSnapFeedback | null = null;

    if (this.gizmoMode === 'translate') {
      const transSnap = snapTranslation({
        localXyz: rawXyz,
        bypassSnap: this.isAltKeyDown,
        stepSnapEnabled: this.snapEnabled,
        targetFrameName: parentFrameLabel,
      });
      finalXyz = transSnap.xyz;
      if (transSnap.snapped && transSnap.label) {
        nextSnapFeedback = {
          kind: 'translation',
          label: transSnap.label,
          worldPos: new THREE.Vector3(),
          snappedAxes: transSnap.snappedAxes,
          parentWorldMat: parentWorldMat.clone(),
          localXyz: finalXyz,
        };
      }
    } else {
      const parentWorldQuatRos = threeMatrixToRosWorldQuat(parentWorldMat);
      const activeAxis = gizmoAxisToRosAxis(this.transformControls?.axis ?? null);
      const rotSnap = snapRotation({
        localRpyDeg: rawRpy,
        parentWorldQuatRos,
        bypassSnap: this.isAltKeyDown,
        stepSnapEnabled: this.snapEnabled,
        coarseSnapEnabled: this.isShiftKeyDown,
        activeAxis,
        targetFrameName: parentFrameLabel,
      });
      finalRpy = rotSnap.rpyDeg;
      if (rotSnap.snapped && rotSnap.label) {
        nextSnapFeedback = {
          kind: 'rotation',
          label: rotSnap.label,
          worldPos: new THREE.Vector3(),
          snappedAxes: [],
          parentWorldMat: null,
          localXyz: null,
        };
      }
    }

    // Write the snapped local transform back onto the gizmo anchor so the 3D gizmo
    // and rig visibly lock onto the snapped angle or coplanar plane in real time.
    const snappedWorldMat = parentWorldMat
      .clone()
      .multiply(rosTransformToThreeMatrix(finalXyz, finalRpy));
    const snappedGizmoMat = snappedWorldMat.clone().multiply(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
    const gPos = new THREE.Vector3();
    const gQuat = new THREE.Quaternion();
    const gScale = new THREE.Vector3();
    snappedGizmoMat.decompose(gPos, gQuat, gScale);

    this.gizmoSyncGuard = true;
    this.gizmoAnchor.position.copy(gPos);
    this.gizmoAnchor.quaternion.copy(gQuat);
    this.gizmoAnchor.scale.set(1, 1, 1);
    this.gizmoAnchor.updateMatrix();
    this.gizmoAnchor.updateMatrixWorld(true);
    this.gizmoSyncGuard = false;

    if (nextSnapFeedback) {
      nextSnapFeedback.worldPos.copy(gPos);
    }
    this.activeSnapFeedback = nextSnapFeedback;
    this.rebuildSnapGuides();

    targetRecord.xyz = finalXyz;
    targetRecord.rpy_deg = finalRpy;
    this.gizmoLastTransform = { xyz: finalXyz, rpy_deg: finalRpy };
    if (floorVisualForEdit) {
      floorVisualForEdit.item.xyz = finalXyz;
      floorVisualForEdit.item.rpy_deg = finalRpy;
      this.applyFloorVisualTransform(floorVisualForEdit);
      this.rebuildTfGraphFromCurrentWrappers();
      this.rebuildTfTreeVisuals();
      this.syncSelectionVisuals(false);
      this.updateOverlayPositions();
      this.requestRender();
    } else {
      this.refreshTransformsOnly({ syncGizmo: false });
    }
    this.callbacks.onLiveTransformChange?.(editable, finalXyz, finalRpy);
  }

  private clearSnapGuides(): void {
    while (this.snapGuidesGroup.children.length > 0) {
      const child = this.snapGuidesGroup.children[0]!;
      this.snapGuidesGroup.remove(child);
      disposeObjectTree(child);
    }
    this.snapGuidesGroup.visible = false;
  }

  private rebuildSnapGuides(): void {
    this.clearSnapGuides();
    const fb = this.activeSnapFeedback;
    if (
      !fb ||
      fb.kind !== 'translation' ||
      fb.snappedAxes.length === 0 ||
      !fb.parentWorldMat ||
      !fb.localXyz
    ) {
      return;
    }

    const palette = getThemePalette(this.theme);
    const extent = Math.max(0.24, this.fitRadius * 0.9);
    const guides = buildCoplanarSnapGuides({
      snappedAxes: fb.snappedAxes,
      localXyz: fb.localXyz,
      extent,
      colorHex: palette.accent5Hex,
    });

    const pPos = new THREE.Vector3();
    const pQuat = new THREE.Quaternion();
    const pScale = new THREE.Vector3();
    fb.parentWorldMat.decompose(pPos, pQuat, pScale);
    guides.position.copy(pPos);
    guides.quaternion.copy(pQuat);
    this.snapGuidesGroup.add(guides);
    this.snapGuidesGroup.visible = true;
  }

  private clearActiveSnapFeedback(): void {
    this.activeSnapFeedback = null;
    this.clearSnapGuides();
    this.snapReadoutEl.style.display = 'none';
    this.snapReadoutEl.textContent = '';
    delete this.snapReadoutEl.dataset.snapKind;
  }

  // ==================== SCENE BUILD & REFRESH ====================

  private clearSceneContents(): void {
    this.transformControls?.detach();
    this.gizmoRawWorldMat = null;
    this.clearActiveSnapFeedback();
    if (this.rootVisual) {
      this.assemblyGroup.remove(this.rootVisual.group);
      this.rootVisual.dispose();
      this.rootVisual = null;
    }
    this.rootVisualKey = null;
    this.rootVisualInMemoryMaster = undefined;
    for (const sub of this.subRigs) {
      this.assemblyGroup.remove(sub.wrapper);
      sub.visual.dispose();
      this.guidesGroup.remove(sub.guideLine);
      sub.guideGeo.dispose();
      sub.guideMat.dispose();
    }
    this.subRigs = [];
    this.allPickMeshes = [];
    this.framingBox = null;
    this.collapsedFramingBox = null;
    this.explodedFramingBox = null;
    this.collapsedFramingProfile = null;
    this.explodedFramingProfile = null;
    this.collapsedFraming = null;
    this.explodedFraming = null;
    this.hoveredRigKey = null;
    this.hoveredFrameId = null;
    this.hoveredMountEdgeKey = null;
    this.clearTfTreeVisuals();
    this.clearTetherVisuals();
    this.disposeCatalogDragPreviewMesh();
    this.frameTransforms.clear();
    this.tfGraph = null;
    this.rosAxesGroup.visible = false;
    this.hoverRosAxesGroup.visible = false;
    this.hideFramePill();
  }

  private clearTfTreeVisuals(): void {
    while (this.tfTreeGroup.children.length > 0) {
      const child = this.tfTreeGroup.children[0]!;
      this.tfTreeGroup.remove(child);
      disposeObjectTree(child);
    }
    this.renderedTfNodes = [];
    this.tfSquarePickMeshes = [];
    this.renderedMountEdges = [];
  }

  private clearTetherVisuals(): void {
    while (this.tetherGroup.children.length > 0) {
      const child = this.tetherGroup.children[0]!;
      this.tetherGroup.remove(child);
      disposeObjectTree(child);
    }
    this.tetherReadoutEl.style.display = 'none';
    this.tetherReadoutEl.textContent = '';
  }

  private getSelectedFrameId(): TfFrameId | null {
    const sel = this.selection;
    if (!sel) return null;
    if (sel.kind === 'floor') {
      const floorVisual = this.floorItemVisuals.find((fv) => fv.id === sel.id);
      const floorItem = floorVisual?.item ?? this.floorItems.find((it) => it.id === sel.id);
      if (!floorItem) return null;
      const rigPath = sel.rigPath ?? [];
      const frameName =
        sel.frameName ??
        getRigSpecAtPath(floorItem.spec, rigPath)?.root_link ??
        floorItem.spec.root_link;
      return makeFloorTfFrameId(floorItem.id, rigPath, frameName);
    }
    if (!this.spec) return null;
    if (sel.kind === 'link' || sel.kind === 'frame') {
      return makeTfFrameId(sel.rigPath ?? [], sel.name);
    }
    const mountPath = getSelectionMountPath(sel);
    const mountedRig = getRigSpecAtPath(this.spec, mountPath);
    if (!mountedRig) return null;
    return makeTfFrameId(mountPath, mountedRig.root_link);
  }

  private rebuildTfGraphFromCurrentWrappers(): void {
    const hasRoot = Boolean(this.spec && this.rootVisual);
    if (!hasRoot && this.floorItemVisuals.length === 0) {
      this.tfGraph = null;
      return;
    }
    const runtimeMap = new Map<string, RigRuntimeTfData>();
    if (hasRoot && this.rootVisual) {
      runtimeMap.set('', {
        linkTransforms: this.rootVisual.linkTransforms,
        linkParents: this.rootVisual.linkParents,
        worldMatrix: new THREE.Matrix4().identity(),
      });
      for (const sub of this.subRigs) {
        sub.wrapper.updateMatrix();
        runtimeMap.set(rigPathKey(sub.mountPath), {
          linkTransforms: sub.visual.linkTransforms,
          linkParents: sub.visual.linkParents,
          worldMatrix: sub.wrapper.matrix.clone(),
        });
      }
    }

    const floorInputs: FloorItemTfInput[] = [];
    for (const fv of this.floorItemVisuals) {
      fv.wrapper.updateMatrix();
      const floorWorldMat = fv.wrapper.matrix.clone();
      const runtimeBySubPath = new Map<string, RigRuntimeTfData>();
      runtimeBySubPath.set('', {
        linkTransforms: fv.rootVisual.linkTransforms,
        linkParents: fv.rootVisual.linkParents,
        worldMatrix: floorWorldMat.clone(),
      });
      for (const sub of fv.subRigVisuals) {
        runtimeBySubPath.set(rigPathKey(sub.mountPath), {
          linkTransforms: sub.visual.linkTransforms,
          linkParents: sub.visual.linkParents,
          worldMatrix: floorWorldMat.clone().multiply(sub.localMatrix),
        });
      }
      floorInputs.push({
        id: fv.id,
        name: fv.name,
        spec: fv.item.spec,
        worldMatrix: floorWorldMat,
        runtimeBySubPath,
      });
    }

    this.tfGraph = buildTfTreeGraph(
      hasRoot ? this.spec : null,
      runtimeMap,
      floorInputs,
    );
  }

  private isConnectingGestureActive(): boolean {
    return Boolean(
      this.catalogDrag ||
        this.mountDrag ||
        this.floorDrag ||
        this.wireConnect ||
        this.tetherPreview,
    );
  }

  private rebuildTfTreeVisuals(): void {
    this.clearTfTreeVisuals();
    if (!this.tfGraph) {
      this.hoverRosAxesGroup.visible = false;
      return;
    }

    const palette = getThemePalette(this.theme);
    const selectedFrameId = this.getSelectedFrameId();
    const resolvedMount = this.spec
      ? resolveActiveMountForSelection(this.spec, this.selection)
      : null;
    const selectedMountKey = resolvedMount ? rigPathKey(resolvedMount.mountPath) : null;
    const activeRigKey = !this.selection
      ? null
      : this.selection.kind === 'floor'
        ? makeFloorRigKey(this.selection.id, this.selection.rigPath)
        : rigPathKey(getSelectionRigPath(this.selection));
    const connectingActive = this.isConnectingGestureActive();
    const connectingRigKeys = connectingActive ? this.tfGraph.rigKeys : undefined;

    const visibleRigKeys = computeVisibleTfRigKeys(
      this.tfMode,
      activeRigKey,
      this.tfGraph.rigKeys,
      connectingRigKeys,
      this.hoveredRigKey,
    );
    if (selectedMountKey !== null && this.tfMode !== 'off') {
      visibleRigKeys.add(selectedMountKey);
    }
    const hoverMounts =
      this.tfMode === 'off'
        ? computeHoverMountConnections(this.tfGraph, null)
        : computeHoverMountConnections(this.tfGraph, this.hoveredRigKey);

    const ancestorChain = computeAncestorChain(this.tfGraph, selectedFrameId);
    const selectedChainNodeIds = new Set<TfFrameId>(ancestorChain.nodeIds);
    const selectedChainEdgeIds = new Set<string>(ancestorChain.edgeIds);

    // When a host link TF (e.g. front_camera) controls a mounted child rig (e.g. lidar),
    // extend the highlighted kinematic chain through the active mount edge and child root TF
    // so the full `base -> front_camera -> mid360_base` chain lights up in unified accent1 orange.
    if (resolvedMount?.isHostLink) {
      const childRootId = makeTfFrameId(resolvedMount.mountPath, resolvedMount.mount.rig.root_link);
      if (this.tfGraph.nodeById.has(childRootId)) {
        selectedChainNodeIds.add(childRootId);
      }
      for (const mEdge of this.tfGraph.mountEdges) {
        if (mEdge.mountPath && rigPathKey(mEdge.mountPath) === selectedMountKey) {
          selectedChainEdgeIds.add(mEdge.id);
        }
      }
    }

    const activeTetherHostId =
      this.mountDrag?.tether?.hostNode.id ??
      this.floorDrag?.tether?.hostNode.id ??
      this.catalogDrag?.tether?.hostNode.id ??
      this.tetherPreview?.tether?.hostNode.id ??
      null;
    const wireSourceId = this.wireConnect?.sourceFrameId ?? null;
    const wireTargetId = this.wireConnect?.hoveredTargetFrameId ?? null;

    const baseHalf = THREE.MathUtils.clamp(this.fitRadius * 0.062, 0.02, 0.036);
    const dashBase = THREE.MathUtils.clamp(this.fitRadius * 0.026, 0.01, 0.02);

    const shownNodeIds = new Set<TfFrameId>();

    // 1. Render oriented 3D wireframe squares in each frame's ROS XY plane
    for (const node of this.tfGraph.nodes) {
      const isSelected = node.id === selectedFrameId;
      const isHovered = node.id === this.hoveredFrameId;
      const isAncestor = selectedChainNodeIds.has(node.id) && !isSelected;
      const isTetherTarget = node.id === activeTetherHostId;
      const isWireEndpoint = node.id === wireSourceId || node.id === wireTargetId;
      const isCounterpartMountEndpoint = hoverMounts.counterpartNodeIds.has(node.id);
      const inVisibleRig = visibleRigKeys.has(node.rigKey);
      const isUnattachedFloorRoot =
        Boolean(node.floorItemId) &&
        node.kind === 'root' &&
        node.rigPath.length === 0 &&
        this.tfMode !== 'off';

      if (
        !inVisibleRig &&
        !isUnattachedFloorRoot &&
        !isAncestor &&
        !isSelected &&
        !isHovered &&
        !isTetherTarget &&
        !isWireEndpoint &&
        !isCounterpartMountEndpoint
      ) {
        continue;
      }

      shownNodeIds.add(node.id);
      this.renderedTfNodes.push(node);

      // Strict flat natural sizing: primary/root/custom/normal frames are ALWAYS 1.0x baseHalf
      // across every state (idle, hovered, ancestor, selected, target); only auxiliary joints
      // are 0.48x baseHalf, and preserve that exact 0.48x size in every state too.
      const halfSize = node.prominence === 'auxiliary' ? baseHalf * 0.48 : baseHalf;

      let emphasis: FrameSquareEmphasis;
      let colorHex: number;
      let frontOpacity: number;
      let ghostOpacity: number;
      let fillOpacity: number;

      if (isTetherTarget || (node.id === wireTargetId && this.wireConnect?.hoveredTargetValid)) {
        emphasis = 'target';
        colorHex = palette.okHex;
        frontOpacity = 1.0;
        ghostOpacity = 0.74;
        fillOpacity = 0.58;
      } else if (node.id === wireTargetId && this.wireConnect && !this.wireConnect.hoveredTargetValid) {
        emphasis = 'target';
        colorHex = palette.dangerHex;
        frontOpacity = 1.0;
        ghostOpacity = 0.74;
        fillOpacity = 0.58;
      } else if (isSelected || node.id === wireSourceId) {
        emphasis = 'selected';
        colorHex = palette.accent1Hex;
        frontOpacity = 1.0;
        ghostOpacity = 0.82;
        fillOpacity = 0.72;
      } else if (isAncestor) {
        emphasis = 'ancestor';
        colorHex = palette.accent1Hex;
        frontOpacity = 0.96;
        ghostOpacity = 0.68;
        fillOpacity = 0.4;
      } else if (isHovered) {
        emphasis = 'hovered';
        colorHex = palette.tfHex;
        frontOpacity = 0.98;
        ghostOpacity = 0.66;
        fillOpacity = 0.46;
      } else if (isCounterpartMountEndpoint && !inVisibleRig) {
        emphasis = 'normal';
        colorHex = palette.tfHex;
        frontOpacity = 0.95;
        ghostOpacity = 0.62;
        fillOpacity = 0.36;
      } else if (node.kind === 'custom') {
        emphasis = 'custom';
        colorHex = palette.tfHex;
        frontOpacity = 0.94;
        ghostOpacity = 0.56;
        fillOpacity = 0.24;
      } else if (node.prominence === 'primary' || this.tfMode === 'all') {
        emphasis = node.prominence === 'auxiliary' ? 'auxiliary' : 'normal';
        colorHex = palette.tfHex;
        frontOpacity = node.prominence === 'auxiliary' ? 0.52 : 0.92;
        ghostOpacity =
          node.prominence === 'auxiliary' ? 0.24 : isUnattachedFloorRoot ? 0.72 : 0.52;
        fillOpacity =
          node.prominence === 'auxiliary' ? 0.12 : isUnattachedFloorRoot ? 0.34 : 0.24;
      } else {
        emphasis = 'auxiliary';
        colorHex = palette.tfHex;
        frontOpacity = 0.42;
        ghostOpacity = 0.18;
        fillOpacity = 0.12;
      }

      const sqGroup = buildOrientedFrameSquare({
        halfSize,
        colorHex,
        frontOpacity,
        ghostOpacity,
        fillOpacity,
        emphasis,
      });
      sqGroup.name = `tf_square:${node.id}`;
      sqGroup.position.copy(node.worldPosition);
      sqGroup.quaternion.copy(node.worldQuaternion);
      this.tfTreeGroup.add(sqGroup);
      const fillMesh = sqGroup.getObjectByName('tf_square_fill') as THREE.Mesh | undefined;
      if (fillMesh) {
        fillMesh.userData.tfFrameId = node.id;
        fillMesh.userData.rigKey = node.rigKey;
        this.tfSquarePickMeshes.push(fillMesh);
      }
    }
    this.tfTreeGroup.updateMatrixWorld(true);

    // 2. Render intra-rig parent -> child TF edges:
    //    - Unselected intra-rig edges: softer dashed accent4 violet
    //    - Selected kinematic chain intra-rig edges: crisp solid accent1 signal orange
    const ancestorSegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];
    const primarySegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];
    const auxiliarySegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];

    for (const edge of this.tfGraph.edges) {
      if (!shownNodeIds.has(edge.parentId) || !shownNodeIds.has(edge.childId)) continue;
      const pNode = this.tfGraph.nodeById.get(edge.parentId);
      const cNode = this.tfGraph.nodeById.get(edge.childId);
      if (!pNode || !cNode) continue;

      const seg = { start: pNode.worldPosition, end: cNode.worldPosition };
      if (selectedChainEdgeIds.has(edge.id)) {
        ancestorSegments.push(seg);
      } else if (edge.prominence === 'primary' || this.tfMode === 'all') {
        primarySegments.push(seg);
      } else {
        auxiliarySegments.push(seg);
      }
    }

    if (auxiliarySegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassDashedEdges(auxiliarySegments, {
          colorHex: palette.tfHex,
          frontOpacity: 0.34,
          ghostOpacity: 0.16,
          dashSize: dashBase * 0.85,
          gapSize: dashBase * 0.9,
          renderOrderBase: 8,
          name: 'tf_edges_auxiliary',
        }),
      );
    }
    if (primarySegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassDashedEdges(primarySegments, {
          colorHex: palette.tfHex,
          frontOpacity: 0.78,
          ghostOpacity: 0.42,
          dashSize: dashBase,
          gapSize: dashBase * 0.68,
          renderOrderBase: 10,
          name: 'tf_edges_primary',
        }),
      );
    }
    if (ancestorSegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassSolidEdges(ancestorSegments, {
          colorHex: palette.accent1Hex,
          frontOpacity: 1.0,
          ghostOpacity: 0.74,
          renderOrderBase: 14,
          name: 'tf_edges_selected_chain',
        }),
      );
    }

    // 3. Render cross-rig mount connections as crisp SOLID (non-dashed) 3D connector lines:
    //    - Selected chain mount edges: solid accent1 signal orange
    //    - Unselected / hovered mount edges: solid accent2 teal (distinct from dashed violet intra-rig)
    const mountSelectedSegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];
    const mountAccentSegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];
    const mountSecondarySegments: Array<{ start: THREE.Vector3; end: THREE.Vector3 }> = [];

    for (const mEdge of this.tfGraph.mountEdges) {
      const pNode = this.tfGraph.nodeById.get(mEdge.parentId);
      const cNode = this.tfGraph.nodeById.get(mEdge.childId);
      if (!pNode || !cNode || !mEdge.mountPath) continue;

      const mKey = rigPathKey(mEdge.mountPath);
      const isSelectedMount =
        (!mEdge.floorItemId && mKey === selectedMountKey) || selectedChainEdgeIds.has(mEdge.id);
      const isHoveredMount = !mEdge.floorItemId && mKey === this.hoveredMountEdgeKey;
      const isHoverRevealedMount = hoverMounts.mountEdgeIds.has(mEdge.id);
      const showMountEdge =
        isSelectedMount ||
        isHoveredMount ||
        isHoverRevealedMount ||
        this.explodeFactor > 0.015 ||
        this.tfMode === 'all' ||
        connectingActive ||
        visibleRigKeys.has(pNode.rigKey) ||
        visibleRigKeys.has(cNode.rigKey);

      if (!showMountEdge) continue;

      if (!mEdge.floorItemId) {
        this.renderedMountEdges.push({
          mountPath: [...mEdge.mountPath],
          mountName: mEdge.mountPath[mEdge.mountPath.length - 1]!,
          startWorld: pNode.worldPosition.clone(),
          endWorld: cNode.worldPosition.clone(),
        });
      }

      const seg = { start: pNode.worldPosition, end: cNode.worldPosition };
      if (isSelectedMount) {
        mountSelectedSegments.push(seg);
      } else if (isHoveredMount || isHoverRevealedMount) {
        mountAccentSegments.push(seg);
      } else {
        mountSecondarySegments.push(seg);
      }
    }

    if (mountSecondarySegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassSolidEdges(mountSecondarySegments, {
          colorHex: palette.accent2Hex,
          frontOpacity: 0.92,
          ghostOpacity: 0.56,
          renderOrderBase: 14,
          name: 'tf_mount_edges_secondary',
        }),
      );
    }
    if (mountAccentSegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassSolidEdges(mountAccentSegments, {
          colorHex: palette.accent2Hex,
          frontOpacity: 1.0,
          ghostOpacity: 0.76,
          renderOrderBase: 15,
          name: 'tf_mount_edges_accent',
        }),
      );
    }
    if (mountSelectedSegments.length > 0) {
      this.tfTreeGroup.add(
        buildTwoPassSolidEdges(mountSelectedSegments, {
          colorHex: palette.accent1Hex,
          frontOpacity: 1.0,
          ghostOpacity: 0.8,
          renderOrderBase: 16,
          name: 'tf_mount_edges_selected',
        }),
      );
    }

    // 4. Hover RGB XYZ triad (expands hovered TF frame into full RGB triad)
    if (this.hoveredFrameId && this.hoveredFrameId !== selectedFrameId) {
      const hoveredNode = this.tfGraph.nodeById.get(this.hoveredFrameId);
      if (hoveredNode) {
        this.hoverRosAxesGroup.visible = true;
        this.hoverRosAxesGroup.position.copy(hoveredNode.worldPosition);
        this.hoverRosAxesGroup.quaternion.copy(hoveredNode.worldQuaternion);
      } else {
        this.hoverRosAxesGroup.visible = false;
      }
    } else {
      this.hoverRosAxesGroup.visible = false;
    }
  }

  private rebuildTetherVisuals(): void {
    this.clearTetherVisuals();
    const palette = getThemePalette(this.theme);
    const dashBase = THREE.MathUtils.clamp(this.fitRadius * 0.026, 0.01, 0.02);
    const baseHalf = THREE.MathUtils.clamp(this.fitRadius * 0.062, 0.02, 0.036);

    const activeDrag = this.catalogDrag ?? this.tetherPreview;
    const activeMount = this.mountDrag;

    if (activeDrag) {
      // Draw ghost oriented TF square for the dragged catalog rig's root frame (exact natural size)
      const ghostSq = buildOrientedFrameSquare({
        halfSize: baseHalf,
        colorHex: activeDrag.tether?.snapMode === 'flush' ? palette.okHex : palette.tfHex,
        frontOpacity: 0.98,
        ghostOpacity: 0.5,
        fillOpacity: 0.58,
        emphasis: 'target',
      });
      ghostSq.position.copy(activeDrag.childWorldPos);
      ghostSq.quaternion.copy(activeDrag.childQuaternion);
      this.tetherGroup.add(ghostSq);

      // Draw ghost triad on dragged rig root so orientation is crystal clear
      const ghostTriad = buildRosTriadGroup(baseHalf * 2.4, {
        opacity: 0.88,
        name: 'drag_triad',
        axesHex: palette.axesHex,
      });
      ghostTriad.position.copy(activeDrag.childWorldPos);
      ghostTriad.quaternion.copy(activeDrag.childQuaternion);
      this.tetherGroup.add(ghostTriad);

      if (activeDrag.tether) {
        const tetherColor =
          activeDrag.tether.snapMode === 'flush' ? palette.okHex : palette.tfHex;
        this.tetherGroup.add(
          buildTwoPassDashedEdges(
            [{ start: activeDrag.tether.hostNode.worldPosition, end: activeDrag.childWorldPos }],
            {
              colorHex: tetherColor,
              frontOpacity: 1.0,
              ghostOpacity: 0.55,
              dashSize: dashBase * 1.1,
              gapSize: dashBase * 0.55,
              renderOrderBase: 18,
            },
          ),
        );
      }
    } else if (activeMount?.tether) {
      const tetherColor =
        activeMount.tether.snapMode === 'flush' ? palette.okHex : palette.tfHex;
      this.tetherGroup.add(
        buildTwoPassDashedEdges(
          [
            {
              start: activeMount.tether.hostNode.worldPosition,
              end: activeMount.currentRootWorldPos,
            },
          ],
          {
            colorHex: tetherColor,
            frontOpacity: 1.0,
            ghostOpacity: 0.55,
            dashSize: dashBase * 1.1,
            gapSize: dashBase * 0.55,
            renderOrderBase: 18,
          },
        ),
      );
    } else if (this.floorDrag?.tether) {
      const tetherColor =
        this.floorDrag.tether.snapMode === 'flush' ? palette.okHex : palette.tfHex;
      this.tetherGroup.add(
        buildTwoPassDashedEdges(
          [
            {
              start: this.floorDrag.tether.hostNode.worldPosition,
              end: this.floorDrag.currentRootWorldPos,
            },
          ],
          {
            colorHex: tetherColor,
            frontOpacity: 1.0,
            ghostOpacity: 0.55,
            dashSize: dashBase * 1.1,
            gapSize: dashBase * 0.55,
            renderOrderBase: 18,
          },
        ),
      );
    } else if (
      this.wireConnect &&
      this.wireConnect.hoveredTargetFrameId &&
      this.tfGraph
    ) {
      const src = this.tfGraph.nodeById.get(this.wireConnect.sourceFrameId);
      const dst = this.tfGraph.nodeById.get(this.wireConnect.hoveredTargetFrameId);
      if (src && dst) {
        const wireColor = this.wireConnect.hoveredTargetValid
          ? palette.okHex
          : palette.dangerHex;
        this.tetherGroup.add(
          buildTwoPassDashedEdges([{ start: src.worldPosition, end: dst.worldPosition }], {
            colorHex: wireColor,
            frontOpacity: 1.0,
            ghostOpacity: 0.55,
            dashSize: dashBase * 1.1,
            gapSize: dashBase * 0.55,
            renderOrderBase: 18,
          }),
        );
      }
    }
  }

  // ==================== INLINE `+` FLOATING PILL & TETHER READOUT ====================

  public focusInlineFrameNameInput(): void {
    if (!this.selection || this.selection.kind !== 'frame') return;
    this.pillEditingName = true;
    this.pillRenderedKey = null;
    this.updateOverlayPositions();
    if (this.pillNameInputEl) {
      this.pillNameInputEl.focus();
      this.pillNameInputEl.select();
    }
  }

  private hideFramePill(): void {
    this.framePillEl.style.display = 'none';
    this.pillRenderedKey = null;
    this.pillEditingName = false;
    this.pillNameInputEl = null;
  }

  private updateOverlayPositions(): void {
    const rect = this.canvasEl.getBoundingClientRect();
    if (this.readOnly) {
      if (rect.width > 0 && rect.height > 0) {
        this.updateReadOnlyHoverPill(rect);
      } else {
        this.hideFramePill();
      }
      return;
    }
    this.updateSnapReadoutOverlay(rect);
    if (rect.width <= 0 || rect.height <= 0) return;

    this.updateFramePillOverlay(rect);
    this.updateTetherReadoutPosition(rect);
    if (this.isDragOverActive && !this.catalogDrag) {
      this.renderSnapTargets(undefined, undefined, this.activeSnapTarget ?? undefined);
    }
    if (this.wireConnect) {
      this.renderWireSvgOverlay(rect);
    }
  }

  private updateReadOnlyHoverPill(rect: DOMRect): void {
    if (!this.spec) {
      this.hideFramePill();
      return;
    }

    let label: string | null = null;
    let worldPos: THREE.Vector3 | null = null;
    let isFrame = false;

    if (this.hoveredFrameId && this.tfGraph) {
      const node = this.tfGraph.nodeById.get(this.hoveredFrameId);
      if (node) {
        label = formatQualifiedFrameLabel(node.rigPath, node.frameName);
        worldPos = node.worldPosition;
        isFrame = true;
      }
    } else if (this.hoveredRigKey !== null) {
      if (this.hoveredRigKey === '') {
        label = this.spec.name;
        worldPos = this.rootCenter;
      } else {
        const sub = this.subRigs.find((s) => rigPathKey(s.mountPath) === this.hoveredRigKey);
        if (sub) {
          const mountLabel = sub.mountPath.join('/');
          label =
            sub.spec.name && sub.spec.name !== sub.mountName
              ? `${mountLabel} · ${sub.spec.name}`
              : mountLabel;
          worldPos = sub.wrapper.position;
        }
      }
    }

    if (!label || !worldPos) {
      this.hideFramePill();
      return;
    }

    const proj = this.projectToStage(worldPos, rect);
    if (!proj) {
      this.hideFramePill();
      return;
    }

    const renderKey = `ro|${isFrame ? 'tf' : 'rig'}|${label}`;
    if (this.pillRenderedKey !== renderKey) {
      this.pillRenderedKey = renderKey;
      this.pillNameInputEl = null;
      this.framePillEl.innerHTML = '';
      this.framePillEl.className = `studio-frame-pill is-readonly${isFrame ? ' is-tf-hover' : ''}`;
      this.framePillEl.setAttribute('data-hover-label', label);
      this.framePillEl.appendChild(createEl('span', 'studio-frame-pill-name', label));
    }

    this.framePillEl.style.display = 'inline-flex';
    const pillW = this.framePillEl.offsetWidth || 120;
    const pillH = this.framePillEl.offsetHeight || 22;
    const left = THREE.MathUtils.clamp(proj.x + 12, 8, Math.max(8, rect.width - pillW - 8));
    const top = THREE.MathUtils.clamp(proj.y - pillH - 10, 8, Math.max(8, rect.height - pillH - 40));
    this.framePillEl.style.left = `${left.toFixed(1)}px`;
    this.framePillEl.style.top = `${top.toFixed(1)}px`;
  }

  private updateSnapReadoutOverlay(rect: DOMRect): void {
    let badgeLabel: string | null = null;
    let badgeKind: ActiveSnapFeedback['kind'] | null = null;
    let badgeWorldPos: THREE.Vector3 | null = null;

    if (this.activeSnapFeedback) {
      badgeLabel = this.activeSnapFeedback.label;
      badgeKind = this.activeSnapFeedback.kind;
      badgeWorldPos = this.activeSnapFeedback.worldPos;
    } else {
      const activeDrag = this.catalogDrag ?? this.tetherPreview;
      const activeMount = this.mountDrag;
      if (activeMount?.tether && !activeMount.altKey) {
        const childMat = new THREE.Matrix4().compose(
          activeMount.currentRootWorldPos,
          activeMount.currentQuaternion,
          new THREE.Vector3(1, 1, 1),
        );
        const snapRes = snapDragConnectTransform({
          hostFrameWorldMatrix: activeMount.tether.hostNode.worldMatrix,
          childWorldMatrix: childMat,
          snapMode: activeMount.tether.snapMode,
          bypassSnap: false,
          targetFrameName: activeMount.tether.hostLabel,
        });
        if (snapRes.snapped && snapRes.label) {
          badgeLabel = snapRes.label;
          badgeKind = 'drag-connect';
          badgeWorldPos = activeMount.currentRootWorldPos;
        }
      } else if (activeDrag?.tether && !activeDrag.altKey) {
        const childMat = new THREE.Matrix4().compose(
          activeDrag.childWorldPos,
          activeDrag.childQuaternion,
          new THREE.Vector3(1, 1, 1),
        );
        const snapRes = snapDragConnectTransform({
          hostFrameWorldMatrix: activeDrag.tether.hostNode.worldMatrix,
          childWorldMatrix: childMat,
          snapMode: activeDrag.tether.snapMode,
          bypassSnap: false,
          targetFrameName: activeDrag.tether.hostLabel,
        });
        if (snapRes.snapped && snapRes.label) {
          badgeLabel = snapRes.label;
          badgeKind = 'drag-connect';
          badgeWorldPos = activeDrag.childWorldPos;
        }
      }
    }

    if (!badgeLabel || !badgeKind || !badgeWorldPos) {
      this.snapReadoutEl.style.display = 'none';
      this.snapReadoutEl.textContent = '';
      delete this.snapReadoutEl.dataset.snapKind;
      return;
    }

    const effRect: DOMRect =
      rect.width > 0 && rect.height > 0
        ? rect
        : ({
            left: 0,
            top: 0,
            right: this.container.clientWidth || 800,
            bottom: this.container.clientHeight || 540,
            width: this.container.clientWidth || 800,
            height: this.container.clientHeight || 540,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect);

    const proj = this.projectToStage(badgeWorldPos, effRect);
    if (!proj) {
      this.snapReadoutEl.style.display = 'none';
      return;
    }

    this.snapReadoutEl.textContent = badgeLabel;
    this.snapReadoutEl.dataset.snapKind = badgeKind;
    this.snapReadoutEl.style.display = 'inline-flex';

    const w = this.snapReadoutEl.offsetWidth || 132;
    const h = this.snapReadoutEl.offsetHeight || 22;
    const padX = 10;
    const padTop = 44;
    const padBottom = 38;
    const offsetY = badgeKind === 'drag-connect' ? 18 : -h - 16;

    const rawLeft = proj.x + 16;
    const left = rawLeft + w > effRect.width - padX ? proj.x - w - 16 : rawLeft;
    const rawTop = proj.y + offsetY;
    const top = rawTop < padTop ? proj.y + 18 : rawTop;

    const clampedX = THREE.MathUtils.clamp(left, padX, Math.max(padX, effRect.width - w - padX));
    const clampedY = THREE.MathUtils.clamp(
      top,
      padTop,
      Math.max(padTop, effRect.height - h - padBottom),
    );
    this.snapReadoutEl.style.left = `${clampedX.toFixed(1)}px`;
    this.snapReadoutEl.style.top = `${clampedY.toFixed(1)}px`;
  }

  private updateFramePillOverlay(rect: DOMRect): void {
    if (
      !this.tfGraph ||
      !this.selection ||
      (!this.spec && this.selection.kind !== 'floor') ||
      this.catalogDrag ||
      this.mountDrag ||
      this.floorDrag ||
      this.tetherPreview
    ) {
      this.hideFramePill();
      return;
    }

    const sel = this.selection;
    const isFloorSelection = sel.kind === 'floor';
    const selectedFloorId = sel.kind === 'floor' ? sel.id : null;
    const isMountSelection = sel.kind === 'mount';
    const mountPath = sel.kind === 'mount' ? getSelectionMountPath(sel) : null;
    const frameId = this.getSelectedFrameId();
    const node = frameId ? this.tfGraph.nodeById.get(frameId) : undefined;
    if (!node) {
      this.hideFramePill();
      return;
    }

    const proj = this.projectToStage(node.worldPosition, rect);
    if (!proj) {
      this.hideFramePill();
      return;
    }

    // Rebuild pill DOM only when selected frame identity, selection kind, or edit state changes
    const canWireConnect = !isFloorSelection || this.spec !== null;
    const renderKey = `${this.selection.kind}|${node.id}|${node.kind}|${canWireConnect ? 'w1' : 'w0'}|${this.pillEditingName ? 'edit' : 'view'}|${this.wireConnect?.sourceFrameId === node.id ? 'wire' : ''}`;
    if (this.pillRenderedKey !== renderKey) {
      this.pillRenderedKey = renderKey;
      this.pillNameInputEl = null;
      this.framePillEl.innerHTML = '';
      this.framePillEl.className = `studio-frame-pill${node.kind === 'custom' ? ' is-custom' : ''}${
        isMountSelection ? ' is-mount' : ''
      }${this.wireConnect?.sourceFrameId === node.id ? ' is-connecting' : ''}`;
      this.framePillEl.setAttribute('data-frame-id', node.id);

      // Left crisp 5x5 drag-wire connector handle
      if (canWireConnect) {
        const wireHandle = createEl('button', 'studio-pill-wire-handle');
        wireHandle.type = 'button';
        wireHandle.title = isMountSelection
          ? 'Drag to another rig frame to reconnect (or click Reconnect)'
          : isFloorSelection
            ? 'Drag to a host rig frame to attach (or click Connect)'
            : 'Drag to another rig frame to connect (or click Connect)';
        wireHandle.setAttribute(
          'aria-label',
          isMountSelection ? 'Drag wire to reconnect mount' : 'Drag wire to connect frame',
        );
        wireHandle.setAttribute('data-wire-handle', 'true');
        wireHandle.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          this.dragPointerId = e.pointerId;
          this.pointerMode = 'drag-wire';
          this.startWireConnect(node.id, 'drag');
        });
        this.framePillEl.appendChild(wireHandle);
      }

      // Frame name (inline editable input for custom frames when editing)
      if (this.pillEditingName && !isMountSelection && !isFloorSelection && node.kind === 'custom') {
        const input = createEl('input', 'studio-frame-pill-input');
        input.type = 'text';
        input.value = node.frameName;
        input.setAttribute('aria-label', 'Custom TF frame name');
        input.setAttribute('data-pill-name-input', 'true');

        let committed = false;
        const commitRename = () => {
          if (committed) return;
          committed = true;
          const nextName = input.value.trim();
          this.pillEditingName = false;
          this.pillRenderedKey = null;
          if (nextName && nextName !== node.frameName) {
            this.callbacks.onRenameCustomFrame?.([...node.rigPath], node.frameName, nextName);
          } else {
            this.updateOverlayPositions();
          }
        };

        input.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            commitRename();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            committed = true;
            this.pillEditingName = false;
            this.pillRenderedKey = null;
            this.updateOverlayPositions();
          }
        });
        input.addEventListener('blur', commitRename);
        this.pillNameInputEl = input;
        this.framePillEl.appendChild(input);
      } else {
        const nameEl = createEl(
          'span',
          'studio-frame-pill-name',
          formatQualifiedFrameLabel(node.rigPath, node.frameName),
        );
        if (!isMountSelection && !isFloorSelection && node.kind === 'custom') {
          nameEl.title = 'Double-click to rename TF frame';
          nameEl.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this.focusInlineFrameNameInput();
          });
        }
        this.framePillEl.appendChild(nameEl);
      }

      // Inline `+` button to create a child custom TF frame right in 3D (attached rigs only)
      if (!isFloorSelection) {
        const addBtn = createEl('button', 'studio-pill-btn is-add', '+');
        addBtn.type = 'button';
        addBtn.title = `Add child TF frame parented to "${node.frameName}"`;
        addBtn.setAttribute('aria-label', `Add child TF frame on ${node.frameName}`);
        addBtn.setAttribute('data-pill-add', 'true');
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onAddChildFrame?.([...node.rigPath], node.frameName);
        });
        this.framePillEl.appendChild(addBtn);
      }

      // Quick `Connect` / `Reconnect` button (click-to-connect or cancel)
      if (canWireConnect) {
        const isWireSource = this.wireConnect?.sourceFrameId === node.id;
        const connectBtn = createEl(
          'button',
          `studio-pill-btn is-connect${isWireSource ? ' is-active' : ''}`,
          isWireSource ? 'Esc' : isMountSelection ? 'Reconnect' : 'Connect',
        );
        connectBtn.type = 'button';
        connectBtn.title = isWireSource
          ? 'Cancel wire connection (Esc)'
          : isMountSelection
            ? 'Click another rig TF frame to reconnect mount'
            : isFloorSelection
              ? 'Click a host rig TF frame to attach floor item'
              : 'Click another rig TF frame to connect/reparent';
        connectBtn.setAttribute('data-pill-connect', 'true');
        connectBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.wireConnect?.sourceFrameId === node.id) {
            this.cancelWireConnect();
          } else {
            this.startWireConnect(node.id, 'click');
          }
        });
        this.framePillEl.appendChild(connectBtn);
      }

      // Delete button: detach mounted sub-rig, remove floor item, or delete custom TF frames
      if (isFloorSelection && selectedFloorId) {
        const floorName = this.selection.name;
        const delBtn = createEl('button', 'studio-pill-btn is-danger', '×');
        delBtn.type = 'button';
        delBtn.title = `Remove floor item "${floorName}"`;
        delBtn.setAttribute('aria-label', `Remove floor item ${floorName}`);
        delBtn.setAttribute('data-pill-delete', 'true');
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.cancelWireConnect();
          this.callbacks.onDeleteFloorItem?.(selectedFloorId);
        });
        this.framePillEl.appendChild(delBtn);
      } else if (isMountSelection && mountPath) {
        const mountName = mountPath[mountPath.length - 1] ?? this.selection.name;
        const delBtn = createEl('button', 'studio-pill-btn is-danger', '×');
        delBtn.type = 'button';
        delBtn.title = `Detach mounted rig "${mountName}"`;
        delBtn.setAttribute('aria-label', `Detach mount ${mountName}`);
        delBtn.setAttribute('data-pill-delete', 'true');
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.cancelWireConnect();
          this.callbacks.onDeleteMount?.([...mountPath]);
        });
        this.framePillEl.appendChild(delBtn);
      } else if (node.kind === 'custom') {
        const delBtn = createEl('button', 'studio-pill-btn is-danger', '×');
        delBtn.type = 'button';
        delBtn.title = `Delete custom TF frame "${node.frameName}"`;
        delBtn.setAttribute('aria-label', `Delete custom TF frame ${node.frameName}`);
        delBtn.setAttribute('data-pill-delete', 'true');
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.cancelWireConnect();
          this.callbacks.onDeleteCustomFrame?.([...node.rigPath], node.frameName);
        });
        this.framePillEl.appendChild(delBtn);
      }
    }

    this.framePillEl.style.display = 'inline-flex';
    const pillW = this.framePillEl.offsetWidth || 180;
    const pillH = this.framePillEl.offsetHeight || 24;
    const padX = 10;
    const padTop = 44;
    const padBottom = 38;

    const hasGizmo = Boolean(this.transformControls?.object);
    const offsetX = hasGizmo ? 22 : 18;
    const offsetY = hasGizmo ? 64 : 12;

    let left = proj.x + offsetX;
    let top = proj.y - pillH - offsetY;
    if (left + pillW > rect.width - padX) {
      left = proj.x - pillW - offsetX;
    }
    if (top < padTop) {
      top = proj.y + (hasGizmo ? 64 : 14);
    }

    const clampedX = THREE.MathUtils.clamp(left, padX, Math.max(padX, rect.width - pillW - padX));
    const clampedY = THREE.MathUtils.clamp(top, padTop, Math.max(padTop, rect.height - pillH - padBottom));
    this.framePillEl.style.left = `${clampedX.toFixed(1)}px`;
    this.framePillEl.style.top = `${clampedY.toFixed(1)}px`;
  }

  private updateTetherReadoutPosition(rect: DOMRect): void {
    const activeDrag = this.catalogDrag ?? this.tetherPreview;
    const activeMount = this.mountDrag;
    const activeFloorDrag = this.floorDrag;

    if (activeDrag?.tether) {
      const p0 = this.projectToStage(activeDrag.tether.hostNode.worldPosition, rect);
      const p1 = this.projectToStage(activeDrag.childWorldPos, rect);
      if (p0 && p1) {
        this.showTetherReadoutAt(
          rect,
          (p0.x + p1.x) * 0.5,
          Math.min(p0.y, p1.y) - 24,
          activeDrag.tether.readout,
          activeDrag.tether.snapMode === 'flush' ? 'is-flush' : 'is-offset',
        );
        return;
      }
    }

    if (activeDrag && activeDrag.floorPlacement && !activeDrag.tether) {
      const p = this.projectToStage(activeDrag.childWorldPos, rect);
      if (p) {
        const ros = threePosToRos(activeDrag.childWorldPos);
        this.showTetherReadoutAt(
          rect,
          p.x,
          p.y - 26,
          `FLOOR · ${ros[0].toFixed(2)}, ${ros[1].toFixed(2)} m (unattached)`,
          'is-offset',
        );
        return;
      }
    }

    if (activeFloorDrag) {
      if (activeFloorDrag.tether) {
        const p0 = this.projectToStage(activeFloorDrag.tether.hostNode.worldPosition, rect);
        const p1 = this.projectToStage(activeFloorDrag.currentRootWorldPos, rect);
        if (p0 && p1) {
          this.showTetherReadoutAt(
            rect,
            (p0.x + p1.x) * 0.5,
            Math.min(p0.y, p1.y) - 24,
            activeFloorDrag.tether.readout,
            activeFloorDrag.tether.snapMode === 'flush' ? 'is-flush' : 'is-offset',
          );
          return;
        }
      } else {
        const p = this.projectToStage(activeFloorDrag.currentRootWorldPos, rect);
        if (p) {
          const ros = threePosToRos(activeFloorDrag.currentRootWorldPos);
          this.showTetherReadoutAt(
            rect,
            p.x,
            p.y - 26,
            `FLOOR · ${ros[0].toFixed(2)}, ${ros[1].toFixed(2)} m`,
            'is-offset',
          );
          return;
        }
      }
    }

    if (activeMount?.tether) {
      const p0 = this.projectToStage(activeMount.tether.hostNode.worldPosition, rect);
      const p1 = this.projectToStage(activeMount.currentRootWorldPos, rect);
      if (p0 && p1) {
        this.showTetherReadoutAt(
          rect,
          (p0.x + p1.x) * 0.5,
          Math.min(p0.y, p1.y) - 24,
          activeMount.tether.readout,
          activeMount.tether.snapMode === 'flush' ? 'is-flush' : 'is-offset',
        );
        return;
      }
    }

    if (this.wireConnect && this.tfGraph) {
      const src = this.tfGraph.nodeById.get(this.wireConnect.sourceFrameId);
      const srcLabel = src ? formatQualifiedFrameLabel(src.rigPath, src.frameName) : 'frame';
      if (this.wireConnect.hoveredTargetFrameId) {
        const dst = this.tfGraph.nodeById.get(this.wireConnect.hoveredTargetFrameId);
        const dstLabel = dst ? formatQualifiedFrameLabel(dst.rigPath, dst.frameName) : 'target';
        const text = this.wireConnect.hoveredTargetValid
          ? `${srcLabel} ↔ ${dstLabel} · CONNECT`
          : `${srcLabel} ✕ ${dstLabel} · CYCLE BLOCKED`;
        this.showTetherReadoutAt(
          rect,
          this.wireConnect.pointerStageX,
          this.wireConnect.pointerStageY - 22,
          text,
          this.wireConnect.hoveredTargetValid ? 'is-flush' : 'is-invalid',
        );
        return;
      }
      this.showTetherReadoutAt(
        rect,
        this.wireConnect.pointerStageX,
        this.wireConnect.pointerStageY - 22,
        `WIRE FROM ${srcLabel} · CLICK TARGET FRAME (ESC CANCEL)`,
        'is-offset',
      );
      return;
    }

    this.tetherReadoutEl.style.display = 'none';
  }

  private showTetherReadoutAt(
    rect: DOMRect,
    centerX: number,
    topY: number,
    text: string,
    variantClass: 'is-flush' | 'is-offset' | 'is-invalid',
  ): void {
    this.tetherReadoutEl.textContent = text;
    this.tetherReadoutEl.className = `studio-tether-readout ${variantClass}`;
    this.tetherReadoutEl.style.display = 'inline-flex';
    const w = this.tetherReadoutEl.offsetWidth || 200;
    const h = this.tetherReadoutEl.offsetHeight || 22;
    const clampedX = THREE.MathUtils.clamp(centerX - w * 0.5, 10, Math.max(10, rect.width - w - 10));
    const clampedY = THREE.MathUtils.clamp(topY - h * 0.5, 44, Math.max(44, rect.height - h - 38));
    this.tetherReadoutEl.style.left = `${clampedX.toFixed(1)}px`;
    this.tetherReadoutEl.style.top = `${clampedY.toFixed(1)}px`;
  }

  // ==================== SPEC LOADING & TRANSFORM SYNC ====================

  public clearSpec(): void {
    ++this.loadGeneration;
    this.spec = null;
    if (this.selection && this.selection.kind !== 'floor') {
      this.selection = null;
    }
    this.tfGraph = null;
    this.wireConnect = null;
    this.mountDrag = null;
    this.catalogDrag = null;
    this.tetherPreview = null;
    this.clearSceneContents();
    this.floorY = 0;
    this.floorGrid?.setElevationY(0);
    this.wireSvgEl.innerHTML = '';
    this.hideFramePill();
    this.tetherReadoutEl.style.display = 'none';
    this.rosAxesGroup.visible = false;
    this.hoverRosAxesGroup.visible = false;
    if (this.floorItemVisuals.length > 0) {
      this.rebuildTfGraphFromCurrentWrappers();
      this.rebuildTfTreeVisuals();
    }
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.syncEmptyCanvasHint();
    this.requestRender();
  }

  public async setSpec(
    spec: RigSpec,
    options?: { selection?: StudioSelection | null; resetCamera?: boolean; baseUrl?: string },
  ): Promise<void> {
    const gen = ++this.loadGeneration;
    const nextSpec = structuredClone(spec);
    this.spec = nextSpec;
    this.syncEmptyCanvasHint();
    if (options?.selection !== undefined) {
      this.selection = options.selection;
    }

    const palette = getThemePalette(this.theme);
    const effectiveBaseUrl = options?.baseUrl ?? this.baseUrl;
    const rootId = `root:${nextSpec.name}`;
    const nextRootIdentity = resolveRigVisualIdentity(nextSpec, effectiveBaseUrl);

    const canReuseRoot =
      this.rootVisual !== null &&
      this.rootVisualKey === nextRootIdentity.visualKey &&
      this.rootVisualInMemoryMaster === nextRootIdentity.inMemoryMaster;

    interface DesiredMountNode {
      mount: RigMount;
      mountPath: string[];
      mountPathStr: string;
      topLevelMountName: string;
      parentIndex: number;
      visualKey: string;
      inMemoryMaster: THREE.Object3D | undefined;
    }

    const desiredNodes: DesiredMountNode[] = [];
    const collectDesiredMounts = (
      parentSpec: RigSpec,
      parentMountPath: string[],
      parentIndex: number,
    ): void => {
      for (const mount of parentSpec.mounts) {
        const mountPath = [...parentMountPath, mount.name];
        const mountPathStr = mountPath.join('/');
        const topLevelMountName = mountPath[0]!;
        const identity = resolveRigVisualIdentity(mount.rig, effectiveBaseUrl);
        const nodeIndex = desiredNodes.length;
        desiredNodes.push({
          mount,
          mountPath,
          mountPathStr,
          topLevelMountName,
          parentIndex,
          visualKey: identity.visualKey,
          inMemoryMaster: identity.inMemoryMaster,
        });
        collectDesiredMounts(mount.rig, mountPath, nodeIndex);
      }
    };
    collectDesiredMounts(nextSpec, [], -1);

    // Match existing mounted sub-rig visuals in two passes:
    // 1. Exact mount path + identical visual identity (keeps unchanged mounts & duplicate sensors bound 1:1)
    // 2. Remaining unused visuals with identical visual identity (reuses renamed / reparented mounts)
    const existingPool = [...this.subRigs];
    const usedExisting = new Set<MountedSubRigVisual>();
    const matchedExisting: Array<MountedSubRigVisual | null> = new Array(desiredNodes.length).fill(
      null,
    );

    const existingByPath = new Map<string, MountedSubRigVisual>();
    for (const sub of existingPool) {
      existingByPath.set(rigPathKey(sub.mountPath), sub);
    }

    for (let i = 0; i < desiredNodes.length; i++) {
      const node = desiredNodes[i]!;
      const candidate = existingByPath.get(node.mountPathStr);
      if (
        candidate &&
        !usedExisting.has(candidate) &&
        candidate.visualKey === node.visualKey &&
        candidate.inMemoryMaster === node.inMemoryMaster
      ) {
        matchedExisting[i] = candidate;
        usedExisting.add(candidate);
      }
    }

    for (let i = 0; i < desiredNodes.length; i++) {
      if (matchedExisting[i]) continue;
      const node = desiredNodes[i]!;
      let bestCandidate: MountedSubRigVisual | null = null;
      let bestScore = -1;
      for (const candidate of existingPool) {
        if (usedExisting.has(candidate)) continue;
        if (
          candidate.visualKey !== node.visualKey ||
          candidate.inMemoryMaster !== node.inMemoryMaster
        ) {
          continue;
        }
        const score =
          candidate.mountName === node.mount.name
            ? 2
            : candidate.spec.name === node.mount.rig.name
              ? 1
              : 0;
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = candidate;
          if (score === 2) break;
        }
      }
      if (bestCandidate) {
        matchedExisting[i] = bestCandidate;
        usedExisting.add(bestCandidate);
      }
    }

    // Build ONLY visuals that cannot be reused (zero async work on delete/rename/reparent)
    let newlyBuiltRoot: LineArtRigVisual | null = null;
    const newlyBuiltSubs = new Map<number, MountedSubRigVisual>();

    const disposePendingBuilds = (): void => {
      newlyBuiltRoot?.dispose();
      newlyBuiltRoot = null;
      for (const entry of newlyBuiltSubs.values()) {
        entry.visual.dispose();
        entry.guideGeo.dispose();
        entry.guideMat.dispose();
      }
      newlyBuiltSubs.clear();
    };

    if (!canReuseRoot) {
      const builtRoot = await buildLineArtRigVisual(nextSpec, rootId, false, palette, {
        glbCache: this.glbCache,
        uniformColor: true,
        renderStyle: this.renderStyle,
        baseUrl: effectiveBaseUrl,
        fetchImpl: this.fetchImpl,
      });
      if (this.destroyed || gen !== this.loadGeneration) {
        builtRoot.dispose();
        return;
      }
      newlyBuiltRoot = builtRoot;
    }

    for (let i = 0; i < desiredNodes.length; i++) {
      if (matchedExisting[i]) continue;
      const node = desiredNodes[i]!;
      const subId = `mount:${node.mountPathStr}:${node.mount.rig.name}`;
      const subVisual = await buildLineArtRigVisual(node.mount.rig, subId, true, palette, {
        glbCache: this.glbCache,
        uniformColor: true,
        renderStyle: this.renderStyle,
        baseUrl: effectiveBaseUrl,
        fetchImpl: this.fetchImpl,
      });
      if (this.destroyed || gen !== this.loadGeneration) {
        subVisual.dispose();
        disposePendingBuilds();
        return;
      }

      subVisual.group.updateMatrixWorld(true);
      const subLocalBox = new THREE.Box3().setFromObject(subVisual.group);
      const subAnchorLocal = subLocalBox.isEmpty()
        ? new THREE.Vector3()
        : subLocalBox.getCenter(new THREE.Vector3());

      const wrapper = new THREE.Group();
      wrapper.name = `mount:${node.mountPathStr}`;
      wrapper.add(subVisual.group);

      const guideGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(),
        new THREE.Vector3(),
      ]);
      const guideMat = new THREE.LineDashedMaterial({
        color: palette.guideHex,
        dashSize: 0.018,
        gapSize: 0.014,
        transparent: true,
        opacity: 0.85,
      });
      const guideLine = new THREE.Line(guideGeo, guideMat);
      guideLine.visible = false;

      newlyBuiltSubs.set(i, {
        mountName: node.mount.name,
        mountPath: node.mountPath,
        topLevelMountName: node.topLevelMountName,
        parentFrame: node.mount.parent,
        parentSubRig: null,
        spec: node.mount.rig,
        visualKey: node.visualKey,
        inMemoryMaster: node.inMemoryMaster,
        wrapper,
        visual: subVisual,
        anchorLocal: subAnchorLocal,
        baseWorldPosition: new THREE.Vector3(),
        worldMatrix: new THREE.Matrix4().identity(),
        guideLine,
        guideGeo,
        guideMat,
      });
    }

    if (this.destroyed || gen !== this.loadGeneration) {
      disposePendingBuilds();
      return;
    }

    // ==================== ATOMIC SYNCHRONOUS SCENE RECONCILIATION ====================
    this.gizmoRawWorldMat = null;
    this.clearActiveSnapFeedback();
    this.clearTetherVisuals();
    this.disposeCatalogDragPreviewMesh();
    this.pillEditingName = false;
    this.pillRenderedKey = null;

    if (newlyBuiltRoot) {
      if (this.rootVisual) {
        this.assemblyGroup.remove(this.rootVisual.group);
        this.rootVisual.dispose();
      }
      for (const pm of newlyBuiltRoot.pickMeshes) {
        pm.userData.rigKey = '';
      }
      this.rootVisual = newlyBuiltRoot;
      this.rootVisualKey = nextRootIdentity.visualKey;
      this.rootVisualInMemoryMaster = nextRootIdentity.inMemoryMaster;
      this.assemblyGroup.add(newlyBuiltRoot.group);

      newlyBuiltRoot.group.updateMatrixWorld(true);
      const rootBox = new THREE.Box3().setFromObject(newlyBuiltRoot.group);
      const rootSphere = new THREE.Sphere();
      rootBox.getBoundingSphere(rootSphere);
      this.rootCenter.copy(rootSphere.center);
      this.rootAnchorLocal.copy(
        rootBox.isEmpty() ? new THREE.Vector3() : rootBox.getCenter(new THREE.Vector3()),
      );
      this.rootRadius = Math.max(0.2, rootSphere.radius);
      this.floorY = !rootBox.isEmpty() && Number.isFinite(rootBox.min.y) ? rootBox.min.y : 0;
      this.floorGrid?.setElevationY(this.floorY);
    } else if (this.rootVisual) {
      this.rootVisual.group.name = `rig:${nextSpec.name}`;
      this.rootVisual.setRigId(rootId);
    }

    // Detach and dispose ONLY deleted/replaced mounted sub-rigs
    for (const oldSub of existingPool) {
      if (usedExisting.has(oldSub)) continue;
      this.assemblyGroup.remove(oldSub.wrapper);
      oldSub.visual.dispose();
      this.guidesGroup.remove(oldSub.guideLine);
      oldSub.guideGeo.dispose();
      oldSub.guideMat.dispose();
    }

    const nextSubRigs: MountedSubRigVisual[] = [];
    const activeRigKeys = new Set<string>(['']);
    for (let i = 0; i < desiredNodes.length; i++) {
      const node = desiredNodes[i]!;
      const parentSubRig = node.parentIndex >= 0 ? nextSubRigs[node.parentIndex]! : null;
      const subId = `mount:${node.mountPathStr}:${node.mount.rig.name}`;
      const reused = matchedExisting[i];
      let entry: MountedSubRigVisual;
      if (reused) {
        entry = reused;
        entry.mountName = node.mount.name;
        entry.mountPath = node.mountPath;
        entry.topLevelMountName = node.topLevelMountName;
        entry.parentFrame = node.mount.parent;
        entry.parentSubRig = parentSubRig;
        entry.spec = node.mount.rig;
        entry.visualKey = node.visualKey;
        entry.inMemoryMaster = node.inMemoryMaster;
        entry.wrapper.name = `mount:${node.mountPathStr}`;
        entry.visual.group.name = `rig:${node.mount.rig.name}`;
        entry.visual.setRigId(subId);
        entry.guideMat.color.setHex(palette.guideHex);
      } else {
        entry = newlyBuiltSubs.get(i)!;
        entry.parentSubRig = parentSubRig;
        this.assemblyGroup.add(entry.wrapper);
        this.guidesGroup.add(entry.guideLine);
      }

      for (const pm of entry.visual.pickMeshes) {
        pm.userData.mountName = node.topLevelMountName;
        pm.userData.mountPath = node.mountPathStr;
        pm.userData.rigKey = node.mountPathStr;
      }

      activeRigKeys.add(node.mountPathStr);
      nextSubRigs.push(entry);
    }

    this.subRigs = nextSubRigs;
    this.allPickMeshes = [
      ...(this.rootVisual?.pickMeshes ?? []),
      ...nextSubRigs.flatMap((s) => s.visual.pickMeshes),
    ];

    // Clear stale hover state if the hovered mount was removed or renamed away
    if (
      this.hoveredRigKey !== null &&
      !isFloorRigKey(this.hoveredRigKey) &&
      !activeRigKeys.has(this.hoveredRigKey)
    ) {
      this.hoveredRigKey = null;
      this.hoveredFrameId = null;
      this.hoveredMountEdgeKey = null;
    }

    this.refreshTransformsOnly({ syncGizmo: true });

    if (!this.hasFramedOnce || options?.resetCamera) {
      this.resetView();
      this.hasFramedOnce = true;
      // Rebuild TF visuals after framing so square/dash sizing uses updated fitRadius
      this.rebuildTfTreeVisuals();
      this.updateOverlayPositions();
    } else {
      this.computeSceneFraming();
      if (this.inAutoFramingPose) {
        this.syncHomeFramingForExplode();
      }
      this.updateOutlineWidths();
      this.updateOverlayPositions();
    }
    this.requestRender();
  }

  public updateTransformsFromSpec(
    spec: RigSpec,
    selection?: StudioSelection | null,
  ): void {
    this.spec = structuredClone(spec);
    if (selection !== undefined) {
      this.selection = selection;
    }
    this.refreshTransformsOnly({ syncGizmo: true });
  }

  public getFloorElevationY(): number {
    return this.floorY;
  }

  public getFloorItemLocalMinY(floorItemId: string): number {
    return this.floorItemVisuals.find((fv) => fv.id === floorItemId)?.localMinY ?? 0;
  }

  public getLinkParents(rigPath?: readonly string[]): Map<string, string> {
    if (!rigPath || rigPath.length === 0) {
      return new Map(this.rootVisual?.linkParents ?? []);
    }
    const key = rigPathKey(rigPath);
    const sub = this.subRigs.find((s) => rigPathKey(s.mountPath) === key);
    return new Map(sub?.visual.linkParents ?? []);
  }

  private clearFloorItemsVisuals(): void {
    for (const fv of this.floorItemVisuals) {
      this.floorGroup.remove(fv.wrapper);
      for (const v of fv.visuals) {
        v.dispose();
      }
    }
    this.floorItemVisuals = [];
  }

  private applyFloorVisualTransform(fv: FloorItemVisual): void {
    const mat = rosTransformToThreeMatrix(fv.item.xyz, fv.item.rpy_deg);
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    mat.decompose(pos, quat, scale);
    fv.wrapper.position.copy(pos);
    fv.wrapper.quaternion.copy(quat);
    fv.wrapper.scale.copy(scale);
    fv.wrapper.updateMatrix();
    fv.wrapper.updateMatrixWorld(true);
  }

  public async setFloorItems(
    items: readonly FloorItem[],
    options?: { selection?: StudioSelection | null },
  ): Promise<void> {
    if (this.readOnly) return;
    const gen = ++this.floorLoadGeneration;
    this.floorItems = structuredClone([...items]);
    if (options?.selection !== undefined) {
      this.selection = options.selection;
    }
    this.syncEmptyCanvasHint();
    this.clearFloorItemsVisuals();

    const palette = getThemePalette(this.theme);
    const builtVisuals: FloorItemVisual[] = [];

    for (const item of this.floorItems) {
      const visuals: LineArtRigVisual[] = [];
      const subRigVisuals: FloorItemVisual['subRigVisuals'] = [];
      const pickMeshes: THREE.Mesh[] = [];
      const wrapper = new THREE.Group();
      wrapper.name = `floor:${item.id}`;

      const rootVisual = await buildLineArtRigVisual(
        item.spec,
        `floor:${item.id}`,
        true,
        palette,
        {
          glbCache: this.glbCache,
          uniformColor: true,
          renderStyle: this.renderStyle,
          baseUrl: this.baseUrl,
          fetchImpl: this.fetchImpl,
        },
      );
      if (this.destroyed || gen !== this.floorLoadGeneration) {
        rootVisual.dispose();
        for (const bv of builtVisuals) {
          for (const v of bv.visuals) v.dispose();
        }
        return;
      }
      const floorRootRigKey = makeFloorRigKey(item.id);
      for (const pm of rootVisual.pickMeshes) {
        pm.userData.floorItemId = item.id;
        pm.userData.rigKey = floorRootRigKey;
      }
      visuals.push(rootVisual);
      pickMeshes.push(...rootVisual.pickMeshes);
      wrapper.add(rootVisual.group);

      const addNestedMounts = async (
        parentSpec: RigSpec,
        parentLinkTransforms: Map<string, THREE.Matrix4>,
        parentWorldMat: THREE.Matrix4,
        mountPath: string[],
      ): Promise<boolean> => {
        const parentFrames = computeFrameTransformsThree(parentSpec, parentLinkTransforms);
        for (const mount of parentSpec.mounts) {
          const nextPath = [...mountPath, mount.name];
          const subVisual = await buildLineArtRigVisual(
            mount.rig,
            `floor:${item.id}:${nextPath.join('/')}`,
            true,
            palette,
            {
              glbCache: this.glbCache,
              uniformColor: true,
              renderStyle: this.renderStyle,
              baseUrl: this.baseUrl,
              fetchImpl: this.fetchImpl,
            },
          );
          if (this.destroyed || gen !== this.floorLoadGeneration) {
            subVisual.dispose();
            return false;
          }
          const subRigKey = makeFloorRigKey(item.id, nextPath);
          for (const pm of subVisual.pickMeshes) {
            pm.userData.floorItemId = item.id;
            pm.userData.rigKey = subRigKey;
          }
          const parentFrameMat =
            parentFrames.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
          const mountLocalMat = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);
          const composedMat = parentWorldMat
            .clone()
            .multiply(parentFrameMat)
            .multiply(mountLocalMat);
          const pos = new THREE.Vector3();
          const quat = new THREE.Quaternion();
          const scale = new THREE.Vector3();
          composedMat.decompose(pos, quat, scale);
          const subWrap = new THREE.Group();
          subWrap.position.copy(pos);
          subWrap.quaternion.copy(quat);
          subWrap.scale.copy(scale);
          subWrap.add(subVisual.group);
          wrapper.add(subWrap);
          subRigVisuals.push({
            mountPath: nextPath,
            visual: subVisual,
            localMatrix: composedMat.clone(),
          });
          visuals.push(subVisual);
          pickMeshes.push(...subVisual.pickMeshes);

          const ok = await addNestedMounts(
            mount.rig,
            subVisual.linkTransforms,
            composedMat,
            nextPath,
          );
          if (!ok) return false;
        }
        return true;
      };

      if (item.spec.mounts.length > 0) {
        const ok = await addNestedMounts(
          item.spec,
          rootVisual.linkTransforms,
          new THREE.Matrix4().identity(),
          [],
        );
        if (!ok) {
          for (const v of visuals) v.dispose();
          for (const bv of builtVisuals) {
            for (const v of bv.visuals) v.dispose();
          }
          return;
        }
      }

      wrapper.updateMatrixWorld(true);
      const localBox = new THREE.Box3().setFromObject(wrapper);
      const localMinY =
        !localBox.isEmpty() && Number.isFinite(localBox.min.y) ? localBox.min.y : 0;

      const fv: FloorItemVisual = {
        id: item.id,
        name: item.name,
        item,
        wrapper,
        rootVisual,
        subRigVisuals,
        visuals,
        pickMeshes,
        localMinY,
      };
      this.applyFloorVisualTransform(fv);
      builtVisuals.push(fv);
    }

    if (this.destroyed || gen !== this.floorLoadGeneration) {
      for (const bv of builtVisuals) {
        for (const v of bv.visuals) v.dispose();
      }
      return;
    }

    this.floorItemVisuals = builtVisuals;
    for (const fv of builtVisuals) {
      this.floorGroup.add(fv.wrapper);
    }
    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(true);
    this.updateOutlineWidths();
    this.updateOverlayPositions();
    this.requestRender();
  }

  public updateFloorItemsTransforms(
    items: readonly FloorItem[],
    selection?: StudioSelection | null,
  ): void {
    this.floorItems = structuredClone([...items]);
    if (selection !== undefined) {
      this.selection = selection;
    }
    for (const fv of this.floorItemVisuals) {
      const updated = this.floorItems.find((it) => it.id === fv.id);
      if (updated) {
        fv.item = updated;
        fv.name = updated.name;
        this.applyFloorVisualTransform(fv);
      }
    }
    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.requestRender();
  }

  private findMountByPath(mountPath: readonly string[]): RigMount | null {
    if (!this.spec || mountPath.length === 0) return null;
    let currentMounts = this.spec.mounts;
    let found: RigMount | null = null;
    for (const seg of mountPath) {
      found = currentMounts.find((m) => m.name === seg) ?? null;
      if (!found) return null;
      currentMounts = found.rig.mounts;
    }
    return found;
  }

  private computeCumulativeExplodeOffsets(
    factor: number,
  ): Map<MountedSubRigVisual, { parentOffset: THREE.Vector3; totalOffset: THREE.Vector3 }> {
    const offsets = new Map<
      MountedSubRigVisual,
      { parentOffset: THREE.Vector3; totalOffset: THREE.Vector3 }
    >();
    for (const sub of this.subRigs) {
      const parentOffset = sub.parentSubRig
        ? (offsets.get(sub.parentSubRig)?.totalOffset.clone() ?? new THREE.Vector3())
        : new THREE.Vector3();
      const ownOffset = computeExplodeOffset(
        sub.baseWorldPosition,
        this.rootCenter,
        this.rootRadius,
        factor,
      );
      const totalOffset = parentOffset.clone().add(ownOffset);
      offsets.set(sub, { parentOffset, totalOffset });
    }
    return offsets;
  }

  private refreshTransformsOnly(options: { syncGizmo: boolean }): void {
    if (!this.spec || !this.rootVisual) return;

    this.frameTransforms = computeFrameTransformsThree(this.spec, this.rootVisual.linkTransforms);
    const rigFrameTransforms = new Map<MountedSubRigVisual | null, Map<string, THREE.Matrix4>>();
    rigFrameTransforms.set(null, this.frameTransforms);

    for (const sub of this.subRigs) {
      const mount = this.findMountByPath(sub.mountPath);
      if (!mount) continue;
      sub.parentFrame = mount.parent;
      sub.spec = mount.rig;
      const parentWorldMat = sub.parentSubRig
        ? sub.parentSubRig.worldMatrix
        : new THREE.Matrix4().identity();
      const parentFrames = rigFrameTransforms.get(sub.parentSubRig) ?? this.frameTransforms;
      const parentLocalFrameMat =
        parentFrames.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
      const mountLocalMat = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);
      const composedMat = parentWorldMat
        .clone()
        .multiply(parentLocalFrameMat)
        .multiply(mountLocalMat);

      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      composedMat.decompose(pos, quat, scale);

      sub.worldMatrix.copy(composedMat);
      sub.baseWorldPosition.copy(pos);
      sub.wrapper.position.copy(pos);
      sub.wrapper.quaternion.copy(quat);
      sub.wrapper.scale.copy(scale);
      sub.wrapper.updateMatrix();

      rigFrameTransforms.set(
        sub,
        computeFrameTransformsThree(mount.rig, sub.visual.linkTransforms),
      );
    }

    this.applyExplodePositions();
    this.rebuildTfGraphFromCurrentWrappers();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(options.syncGizmo);
    this.updateOverlayPositions();
    this.requestRender();
  }

  public computeCurrentAssemblyBounds(): THREE.Box3 {
    this.assemblyGroup.updateMatrixWorld(true);
    this.floorGroup.updateMatrixWorld(true);
    const roots: THREE.Object3D[] = [];
    if (this.assemblyGroup.children.length > 0) {
      roots.push(this.assemblyGroup);
    }
    if (this.floorGroup.children.length > 0) {
      roots.push(this.floorGroup);
    }
    if (roots.length === 0) {
      return new THREE.Box3();
    }
    const meshBox = computeVisibleMeshesBounds(roots);
    if (!meshBox.isEmpty()) {
      return meshBox;
    }
    const fallbackBox = new THREE.Box3();
    for (const root of roots) {
      fallbackBox.expandByObject(root);
    }
    return fallbackBox;
  }

  private getFramingAspect(
    width: number,
    height: number,
    aspect: number,
    horizontalInsetPx: number,
  ): number {
    if (horizontalInsetPx <= 0 || width <= 760 || height <= 0) {
      return aspect;
    }
    const inset = Math.min(horizontalInsetPx, width * 0.30);
    const clearWidth = Math.max(200, width - 2 * inset);
    return Math.max(0.25, clearWidth / height);
  }

  private computeHomeFramingBoxes(): { collapsedBox: THREE.Box3; explodedBox: THREE.Box3 } {
    this.assemblyGroup.updateMatrixWorld(true);
    this.floorGroup.updateMatrixWorld(true);

    const staticBox = new THREE.Box3();
    if (this.rootVisual) {
      staticBox.expandByObject(this.rootVisual.group);
    }
    if (this.floorGroup.children.length > 0) {
      staticBox.expandByObject(this.floorGroup);
    }

    const collapsedBox = staticBox.clone();
    const explodedBox = staticBox.clone();

    if (this.subRigs.length > 0) {
      const currentOffsets = this.computeCumulativeExplodeOffsets(this.explodeFactor);
      const fullOffsets = this.computeCumulativeExplodeOffsets(1.0);
      for (const sub of this.subRigs) {
        const subBox = new THREE.Box3().setFromObject(sub.wrapper);
        if (subBox.isEmpty()) continue;
        const curr = currentOffsets.get(sub)!.totalOffset;
        const full = fullOffsets.get(sub)!.totalOffset;

        const collapsedSub = subBox.clone().translate(curr.clone().negate());
        collapsedBox.union(collapsedSub);

        const explodedSub = subBox.clone().translate(full.clone().sub(curr));
        explodedBox.union(explodedSub);
      }
    }

    return { collapsedBox, explodedBox };
  }

  private computeHomeFramingProfiles(): {
    collapsedProfile: ProjectedViewProfile;
    explodedProfile: ProjectedViewProfile;
  } {
    this.assemblyGroup.updateMatrixWorld(true);
    this.floorGroup.updateMatrixWorld(true);

    const staticRoots: THREE.Object3D[] = [];
    if (this.rootVisual) {
      staticRoots.push(this.rootVisual.group);
    }
    if (this.floorGroup.children.length > 0) {
      staticRoots.push(this.floorGroup);
    }
    const staticSources = collectVisibleRigMeshSources(staticRoots);

    const collapsedSubSources: FramingMeshSource[] = [];
    const explodedSubSources: FramingMeshSource[] = [];

    if (this.subRigs.length > 0) {
      const currentOffsets = this.computeCumulativeExplodeOffsets(this.explodeFactor);
      const fullOffsets = this.computeCumulativeExplodeOffsets(1.0);
      for (const sub of this.subRigs) {
        const curr = currentOffsets.get(sub)!.totalOffset;
        const full = fullOffsets.get(sub)!.totalOffset;

        const collapsedDelta = curr.clone().negate();
        const explodedDelta = full.clone().sub(curr);

        collapsedSubSources.push(
          ...collectVisibleRigMeshSources([sub.wrapper], collapsedDelta),
        );
        explodedSubSources.push(
          ...collectVisibleRigMeshSources([sub.wrapper], explodedDelta),
        );
      }
    }

    return buildCollapsedAndExplodedProfiles(
      staticSources,
      collapsedSubSources,
      explodedSubSources,
      this.framedAzimuth,
      this.framedElevation,
    );
  }

  private syncInterpolatedHomeBaseFraming(): void {
    if (
      !this.collapsedFraming ||
      !this.explodedFraming ||
      !this.collapsedFramingBox ||
      !this.explodedFramingBox
    ) {
      return;
    }
    const t = THREE.MathUtils.clamp(this.explodeFactor, 0, 1);
    const collapsedTarget =
      this.cameraProjection === 'persp'
        ? this.collapsedFraming.perspCenter
        : this.collapsedFraming.center;
    const explodedTarget =
      this.cameraProjection === 'persp'
        ? this.explodedFraming.perspCenter
        : this.explodedFraming.center;
    this.baseOrbitTarget.lerpVectors(collapsedTarget, explodedTarget, t);
    this.baseOrthoHalfH = THREE.MathUtils.lerp(
      this.collapsedFraming.orthoHalfH,
      this.explodedFraming.orthoHalfH,
      t,
    );
    this.basePerspDistance = THREE.MathUtils.lerp(
      this.collapsedFraming.perspDistance,
      this.explodedFraming.perspDistance,
      t,
    );
    this.baseOrbitRadius = THREE.MathUtils.lerp(
      this.collapsedFraming.orthoDistance,
      this.explodedFraming.orthoDistance,
      t,
    );
    this.framingBoundsRadius = THREE.MathUtils.lerp(
      this.collapsedFraming.boundingSphereRadius,
      this.explodedFraming.boundingSphereRadius,
      t,
    );
    this.framingProjHalfD = THREE.MathUtils.lerp(
      this.collapsedFraming.projHalfD,
      this.explodedFraming.projHalfD,
      t,
    );
    this.fitRadius = Math.max(0.05, this.collapsedFraming.boundingSphereRadius);
    this.framingBox = new THREE.Box3(
      new THREE.Vector3().lerpVectors(
        this.collapsedFramingBox.min,
        this.explodedFramingBox.min,
        t,
      ),
      new THREE.Vector3().lerpVectors(
        this.collapsedFramingBox.max,
        this.explodedFramingBox.max,
        t,
      ),
    );
  }

  private recomputeHomeFramings(width: number, height: number, aspect: number): boolean {
    const collapsedInset = this.framingInsetOnExplodeOnly ? 0 : this.framingHorizontalInsetPx;
    const explodedInset = this.framingHorizontalInsetPx;
    const collapsedAspect = this.getFramingAspect(width, height, aspect, collapsedInset);
    const explodedAspect = this.getFramingAspect(width, height, aspect, explodedInset);

    if (
      this.collapsedFramingProfile &&
      this.collapsedFramingProfile.vertexCount > 0 &&
      this.explodedFramingProfile &&
      this.explodedFramingProfile.vertexCount > 0
    ) {
      this.collapsedFraming = computeProjectedProfileFraming({
        profile: this.collapsedFramingProfile,
        aspect: collapsedAspect,
        fovDeg: PERSP_FOV_DEG,
        targetFill: HOME_TARGET_FILL_RATIO,
      });
      this.explodedFraming = computeProjectedProfileFraming({
        profile: this.explodedFramingProfile,
        aspect: explodedAspect,
        fovDeg: PERSP_FOV_DEG,
        targetFill: HOME_TARGET_FILL_RATIO,
      });
      this.syncInterpolatedHomeBaseFraming();
      return true;
    }

    if (
      !this.collapsedFramingBox ||
      this.collapsedFramingBox.isEmpty() ||
      !this.explodedFramingBox ||
      this.explodedFramingBox.isEmpty()
    ) {
      return false;
    }

    this.collapsedFraming = computeProjectedBoxFraming({
      box: this.collapsedFramingBox,
      aspect: collapsedAspect,
      azimuth: this.framedAzimuth,
      elevation: this.framedElevation,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });
    this.explodedFraming = computeProjectedBoxFraming({
      box: this.explodedFramingBox,
      aspect: explodedAspect,
      azimuth: this.framedAzimuth,
      elevation: this.framedElevation,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });
    this.syncInterpolatedHomeBaseFraming();
    return true;
  }

  private syncHomeFramingForExplode(): void {
    if (!this.collapsedFraming || !this.explodedFraming) {
      return;
    }
    this.syncInterpolatedHomeBaseFraming();
    if (!this.inAutoFramingPose) {
      return;
    }
    if (this.cameraAnim) {
      this.cameraAnim.targetTarget.copy(this.baseOrbitTarget);
      this.cameraAnim.targetOrthoHalfH = this.baseOrthoHalfH;
      this.cameraAnim.targetPerspDistance = this.basePerspDistance;
      this.cameraAnim.targetRadius = this.baseOrbitRadius;
      return;
    }
    this.orbitTarget.copy(this.baseOrbitTarget);
    this.activeOrthoHalfH = this.baseOrthoHalfH;
    this.activePerspDistance = this.basePerspDistance;
    this.orbitRadius = this.baseOrbitRadius;
    this.cameraZoom = 1.0;
    this.applyCameraZoomAndProjection();
    this.updateCameraTransform();
    this.updateOutlineWidths();
  }

  private computeSceneFraming(): void {
    const { collapsedProfile, explodedProfile } = this.computeHomeFramingProfiles();
    if (collapsedProfile.vertexCount > 0 && !collapsedProfile.worldBox.isEmpty()) {
      this.collapsedFramingProfile = collapsedProfile;
      this.explodedFramingProfile =
        explodedProfile.vertexCount > 0 ? explodedProfile : collapsedProfile;
      this.collapsedFramingBox = collapsedProfile.worldBox.clone();
      this.explodedFramingBox = this.explodedFramingProfile.worldBox.clone();
    } else {
      this.collapsedFramingProfile = null;
      this.explodedFramingProfile = null;
      const { collapsedBox, explodedBox } = this.computeHomeFramingBoxes();
      if (collapsedBox.isEmpty()) {
        return;
      }
      this.collapsedFramingBox = collapsedBox;
      this.explodedFramingBox = explodedBox;
    }
    const { width, height, aspect } = this.getViewportSize();
    this.recomputeHomeFramings(width, height, aspect);
  }

  private applyExplodePositions(): void {
    const offsets = this.computeCumulativeExplodeOffsets(this.explodeFactor);
    for (const sub of this.subRigs) {
      const { parentOffset, totalOffset } = offsets.get(sub)!;
      sub.wrapper.position.copy(sub.baseWorldPosition).add(totalOffset);
      sub.wrapper.updateMatrix();

      const showGuide = this.explodeFactor > 0.015;
      sub.guideLine.visible = showGuide;
      if (showGuide) {
        const guideStart = sub.baseWorldPosition.clone().add(parentOffset);
        const posAttr = sub.guideGeo.getAttribute('position') as THREE.BufferAttribute;
        posAttr.setXYZ(0, guideStart.x, guideStart.y, guideStart.z);
        posAttr.setXYZ(1, sub.wrapper.position.x, sub.wrapper.position.y, sub.wrapper.position.z);
        posAttr.needsUpdate = true;
        sub.guideGeo.computeBoundingSphere();
        sub.guideLine.computeLineDistances();
      }
    }
  }

  private getSelectionWorldMatrix(selection: StudioSelection | null): THREE.Matrix4 | null {
    if (!selection) return null;
    if (selection.kind === 'floor') {
      const fv = this.floorItemVisuals.find((entry) => entry.id === selection.id);
      if (fv) {
        fv.wrapper.updateMatrix();
        return fv.wrapper.matrix.clone();
      }
      const floorItem = this.floorItems.find((entry) => entry.id === selection.id);
      return floorItem ? rosTransformToThreeMatrix(floorItem.xyz, floorItem.rpy_deg) : null;
    }
    if (!this.spec) return null;
    if (selection.kind === 'link' || selection.kind === 'frame') {
      const rigPath = selection.rigPath ?? [];
      const tfNode = this.tfGraph?.nodeById.get(makeTfFrameId(rigPath, selection.name));
      if (tfNode) {
        return tfNode.worldMatrix.clone();
      }
      if (rigPath.length === 0) {
        return this.frameTransforms.get(selection.name)?.clone() ?? null;
      }
      return null;
    }
    if (selection.kind === 'mount') {
      const mountPath = getSelectionMountPath(selection);
      const mountKey = rigPathKey(mountPath);
      const sub = this.subRigs.find((s) => rigPathKey(s.mountPath) === mountKey);
      if (sub) {
        sub.wrapper.updateMatrix();
        return sub.wrapper.matrix.clone();
      }
      const mount = this.findMountByPath(mountPath);
      if (!mount) return null;
      const parentMat =
        this.frameTransforms.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
      return parentMat.multiply(rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg));
    }
    return null;
  }

  private syncSelectionVisuals(syncGizmo: boolean): void {
    const palette = getThemePalette(this.theme);

    const selectedRigKey = this.selection ? rigPathKey(getSelectionRigPath(this.selection)) : null;
    const resolvedMount = resolveActiveMountForSelection(this.spec, this.selection);
    const selectedMountKey = resolvedMount ? rigPathKey(resolvedMount.mountPath) : null;
    const allowHoverGhost = this.tfMode !== 'off';

    const focusDimActive = this.readOnly && !allowHoverGhost && this.hoverFocusDim && this.hoveredRigKey !== null;

    const rootState: RigHighlightState =
      allowHoverGhost && this.hoveredRigKey === ''
        ? 'ghosted'
        : focusDimActive
          ? this.hoveredRigKey === ''
            ? 'highlighted'
            : 'dimmed'
          : 'normal';
    this.rootVisual?.applyStyle(palette, rootState, this.renderStyle);
    for (const sub of this.subRigs) {
      const subKey = rigPathKey(sub.mountPath);
      let subState: RigHighlightState;
      if (allowHoverGhost && this.hoveredRigKey === subKey) {
        subState = 'ghosted';
      } else if (focusDimActive) {
        subState = this.hoveredRigKey === subKey ? 'highlighted' : 'dimmed';
      } else if (this.readOnly && !allowHoverGhost && this.hoveredRigKey === subKey) {
        subState = 'highlighted';
      } else {
        const isHighlighted =
          (selectedMountKey !== null &&
            (subKey === selectedMountKey || subKey.startsWith(`${selectedMountKey}/`))) ||
          (selectedRigKey !== null && selectedRigKey.length > 0 && subKey === selectedRigKey);
        subState = isHighlighted ? 'highlighted' : 'normal';
      }
      sub.visual.applyStyle(palette, subState, this.renderStyle);
    }
    for (const fv of this.floorItemVisuals) {
      const floorKey = makeFloorRigKey(fv.id);
      const isSelectedFloor =
        this.selection?.kind === 'floor' && this.selection.id === fv.id;
      const isHoveredFloor =
        allowHoverGhost &&
        this.hoveredRigKey !== null &&
        (this.hoveredRigKey === floorKey || this.hoveredRigKey.startsWith(`${floorKey}/`));
      const floorState: RigHighlightState = isHoveredFloor
        ? 'ghosted'
        : isSelectedFloor
          ? 'highlighted'
          : 'normal';
      for (const v of fv.visuals) {
        v.applyStyle(palette, floorState, this.renderStyle);
      }
    }
    for (const previewVisual of this.catalogDragPreviewVisuals) {
      previewVisual.applyStyle(palette, 'highlighted', this.renderStyle);
    }

    const editableTarget = this.getEditableSelectionTarget();
    const gizmoMatSource = editableTarget
      ? this.getSelectionWorldMatrix(editableTarget)
      : this.getSelectionWorldMatrix(this.selection);

    if (gizmoMatSource) {
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      gizmoMatSource.decompose(pos, quat, scale);

      const isEditable = editableTarget !== null && this.explodedTarget === 0;

      // Expand selected frame into crisp RGB XYZ triad (or ROS-aligned TransformControls RGB axes when editable)
      this.rosAxesGroup.visible = !isEditable;
      this.rosAxesGroup.position.copy(pos);
      this.rosAxesGroup.quaternion.copy(quat);

      if (syncGizmo && this.transformControls) {
        if (isEditable) {
          this.gizmoSyncGuard = true;
          const gizmoMat = gizmoMatSource.clone().multiply(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
          const gPos = new THREE.Vector3();
          const gQuat = new THREE.Quaternion();
          const gScale = new THREE.Vector3();
          gizmoMat.decompose(gPos, gQuat, gScale);
          this.gizmoAnchor.position.copy(gPos);
          this.gizmoAnchor.quaternion.copy(gQuat);
          this.gizmoAnchor.scale.set(1, 1, 1);
          this.gizmoAnchor.updateMatrixWorld(true);
          this.transformControls.attach(this.gizmoAnchor);
          this.gizmoSyncGuard = false;
        } else {
          this.transformControls.detach();
        }
      }
    } else {
      this.rosAxesGroup.visible = false;
      if (syncGizmo) {
        this.transformControls?.detach();
      }
    }
  }

  // ==================== PUBLIC CONTROLS ====================

  public setSelection(selection: StudioSelection | null): void {
    this.selection = selection;
    this.gizmoRawWorldMat = null;
    this.clearActiveSnapFeedback();
    this.pillEditingName = false;
    this.pillRenderedKey = null;
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.requestRender();
  }

  public getHoveredRigKey(): string | null {
    return this.hoveredRigKey;
  }

  public setHoveredRigKey(rigKey: string | null, options?: { notify?: boolean }): void {
    if (this.hoveredRigKey === rigKey) return;
    this.hoveredRigKey = rigKey;
    if (rigKey === null) {
      this.hoveredFrameId = null;
      this.hoveredMountEdgeKey = null;
    }
    this.syncSelectionVisuals(false);
    this.rebuildTfTreeVisuals();
    if (this.readOnly) {
      this.updateOverlayPositions();
    }
    if (options?.notify !== false) {
      this.callbacks.onHoverRigChange?.(rigKey);
    }
    this.requestRender();
  }

  public setTfMode(mode: TfVisibilityMode): void {
    if (this.tfMode === mode) return;
    this.tfMode = mode;
    if (mode === 'off') {
      this.hoveredFrameId = null;
      this.hoveredMountEdgeKey = null;
    }
    this.syncTfModeButtons();
    this.rebuildTfTreeVisuals();
    this.syncSelectionVisuals(false);
    this.updateOverlayPositions();
    this.requestRender();
    this.callbacks.onTfModeChange?.(mode);
  }

  public getTfMode(): TfVisibilityMode {
    return this.tfMode;
  }

  public getTfGraph(): TfTreeGraph | null {
    return this.tfGraph;
  }

  public setGizmoMode(mode: GizmoMode): void {
    if (this.gizmoMode !== mode) {
      this.gizmoRawWorldMat = null;
      this.clearActiveSnapFeedback();
    }
    this.gizmoMode = mode;
    this.transformControls?.setMode(mode);
    this.requestRender();
  }

  public getGizmoMode(): GizmoMode {
    return this.gizmoMode;
  }

  public setSnapEnabled(enabled: boolean): void {
    this.snapEnabled = enabled;
    this.applySnapSettings();
  }

  public isSnapEnabled(): boolean {
    return this.snapEnabled;
  }

  public setExploded(exploded: boolean, options?: { immediate?: boolean }): void {
    this.explodedTarget = exploded ? 1 : 0;
    if (options?.immediate) {
      this.explodeFactor = this.explodedTarget;
      this.applyExplodePositions();
      this.syncHomeFramingForExplode();
      this.rebuildTfGraphFromCurrentWrappers();
      this.rebuildTfTreeVisuals();
    }
    this.syncSelectionVisuals(true);
    this.updateOverlayPositions();
    this.requestRender();
  }

  public isExploded(): boolean {
    return this.explodedTarget > 0.5;
  }

  public getExplodeFactor(): number {
    return this.explodeFactor;
  }

  public getProjectedRigAnchors(): Map<string, ProjectedRigAnchor> {
    const anchors = new Map<string, ProjectedRigAnchor>();
    const { width, height } = this.getViewportSize();
    if (width <= 0 || height <= 0) {
      return anchors;
    }

    this.assemblyGroup.updateMatrixWorld(true);
    const cam = this.camera;
    const worldPoint = new THREE.Vector3();

    const projectEntry = (rigKey: string, obj: THREE.Object3D, localAnchor: THREE.Vector3) => {
      worldPoint.copy(localAnchor).applyMatrix4(obj.matrixWorld);
      worldPoint.project(cam);
      const x = (worldPoint.x * 0.5 + 0.5) * width;
      const y = (-worldPoint.y * 0.5 + 0.5) * height;
      const visible =
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        worldPoint.z >= -1 &&
        worldPoint.z <= 1;
      anchors.set(rigKey, { rigKey, x, y, visible });
    };

    if (this.rootVisual) {
      projectEntry('', this.rootVisual.group, this.rootAnchorLocal);
    }
    for (const sub of this.subRigs) {
      projectEntry(rigPathKey(sub.mountPath), sub.wrapper, sub.anchorLocal);
    }

    return anchors;
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    const palette = getThemePalette(theme);
    this.scene.background = this.transparentBackground ? null : new THREE.Color(palette.bg0Hex);
    this.lightingRig?.updatePalette(palette);
    this.floorGrid?.setPalette(palette);
    if (!this.readOnly) {
      this.rebuildFloorDropReticle(palette);
    }
    applyStudioRendererToneMapping(this.renderer, this.scene, palette);
    if (this.transparentBackground) {
      this.renderer?.setClearColor(0, 0);
    } else {
      this.renderer?.setClearColor(palette.bg0Hex, 1);
    }
    this.rebuildRosTriads(palette.axesHex);
    for (const sub of this.subRigs) {
      sub.guideMat.color.setHex(palette.guideHex);
    }
    this.rebuildTfTreeVisuals();
    this.rebuildTetherVisuals();
    this.rebuildSnapGuides();
    this.syncSelectionVisuals(false);
    this.contourPass?.updateAppearance(palette, this.renderStyle);
    this.viewCube?.setTheme(theme);
    this.requestRender();
  }

  public getRenderStyle(): RigRenderStyle {
    return this.renderStyle;
  }

  public setRenderStyle(style: RigRenderStyle): void {
    if (this.renderStyle === style) {
      this.syncStyleButtons();
      return;
    }
    this.renderStyle = style;
    this.syncStyleButtons();
    this.syncSelectionVisuals(false);
    this.contourPass?.updateAppearance(getThemePalette(this.theme), this.renderStyle);
    this.requestRender();
    this.callbacks.onRenderStyleChange?.(style);
  }

  public getFloorGridStyle(): FloorGridStyle {
    return this.floorGridStyle;
  }

  public setFloorGridStyle(style: FloorGridStyle): void {
    const next = normalizeFloorGridStyle(style, DEFAULT_FLOOR_GRID_STYLE);
    if (this.floorGridStyle === next) {
      this.syncGridButtons();
      return;
    }
    this.floorGridStyle = next;
    this.floorGrid?.setStyle(next);
    this.syncGridButtons();
    this.requestRender();
    this.callbacks.onFloorGridStyleChange?.(next);
  }

  public getCameraProjection(): CameraProjectionMode {
    return this.cameraProjection;
  }

  public setCameraProjection(mode: CameraProjectionMode): void {
    if (this.cameraProjection === mode) {
      this.syncCameraButtons();
      return;
    }
    this.cameraProjection = mode;
    this.syncCameraButtons();
    if (this.transformControls) {
      this.transformControls.camera = this.camera;
    }
    this.resizeViewport();
    this.updateCameraTransform();
    this.updateOverlayPositions();
    this.requestRender();
    this.callbacks.onCameraProjectionChange?.(mode);
  }

  public resetView(): void {
    this.snapToHome({ immediate: true });
  }

  public getCameraAngles(): { azimuth: number; elevation: number; orbitRadius: number } {
    return {
      azimuth: this.azimuth,
      elevation: this.elevation,
      orbitRadius: this.orbitRadius,
    };
  }

  public getCameraZoom(): number {
    return this.cameraZoom;
  }

  public getWheelZoom(): WheelZoomMode {
    return this.wheelZoom;
  }

  public setWheelZoom(mode: WheelZoomMode): void {
    this.wheelZoom = mode;
  }

  public isReadOnly(): boolean {
    return this.readOnly;
  }

  public isTransparentBackground(): boolean {
    return this.transparentBackground;
  }

  public getFramingState(): {
    target: THREE.Vector3;
    bounds: THREE.Box3 | null;
    orthoHalfH: number;
    perspDistance: number;
    orbitRadius: number;
  } {
    return {
      target: this.orbitTarget.clone(),
      bounds: this.framingBox ? this.framingBox.clone() : null,
      orthoHalfH: this.activeOrthoHalfH,
      perspDistance: this.activePerspDistance,
      orbitRadius: this.orbitRadius,
    };
  }

  public getProjectedAssemblyCoverage(): ProjectedScreenCoverage | null {
    const roots: THREE.Object3D[] = [];
    if (this.assemblyGroup.children.length > 0) {
      roots.push(this.assemblyGroup);
    }
    if (this.floorGroup.children.length > 0) {
      roots.push(this.floorGroup);
    }
    if (roots.length === 0) return null;
    this.applyCameraZoomAndProjection();
    this.updateCameraTransform();
    const fallbackBox = this.computeCurrentAssemblyBounds();
    return measureProjectedMeshesCoverage(
      roots,
      this.camera,
      fallbackBox.isEmpty() ? undefined : fallbackBox,
    );
  }

  public getSpec(): RigSpec | null {
    return this.spec;
  }

  public getMountedSubRigCount(): number {
    return this.subRigs.length;
  }

  public pause(): void {
    this.paused = true;
    this.cancelScheduledFrame();
  }

  public resume(): void {
    if (this.destroyed) return;
    this.paused = false;
    this.requestRender();
  }

  public setPaused(paused: boolean): void {
    if (paused) {
      this.pause();
    } else {
      this.resume();
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public setWorkspaceHidden(hidden: boolean): void {
    if (this.workspaceHidden === hidden) return;
    this.workspaceHidden = hidden;
    if (hidden) {
      this.paused = true;
      this.cancelScheduledFrame();
      return;
    }
    this.paused = false;
    if (this.destroyed) return;
    this.resizeViewport();
    this.updateOverlayPositions();
    this.lastFrameTime = performance.now();
    this.requestRender();
  }

  public isWorkspaceHidden(): boolean {
    return this.workspaceHidden;
  }

  public isInHomeMode(): boolean {
    return this.inHomeMode;
  }

  public isInAutoFramingPose(): boolean {
    return this.inAutoFramingPose;
  }

  private exitAutoFramingMode(): void {
    this.inAutoFramingPose = false;
    this.inHomeMode = false;
  }

  public snapToView(
    viewId: ViewCubeTargetId,
    options?: { immediate?: boolean },
  ): boolean {
    const resolved = resolveViewCubeAngles(viewId, this.azimuth);
    if (!resolved) return false;
    this.framedAzimuth = resolved.azimuth;
    this.framedElevation = resolved.elevation;
    this.computeSceneFraming();
    this.inAutoFramingPose = true;
    this.inHomeMode = false;
    this.startCameraAnimation(
      {
        azimuth: resolved.azimuth,
        elevation: resolved.elevation,
        target: this.baseOrbitTarget.clone(),
        radius: this.baseOrbitRadius,
        zoom: 1.0,
        orthoHalfH: this.baseOrthoHalfH,
        perspDistance: this.basePerspDistance,
      },
      options?.immediate ?? false,
    );
    return true;
  }

  public setCameraView(
    view: CameraViewInput,
    options?: { immediate?: boolean; updateHome?: boolean },
  ): boolean {
    const resolved = parseCameraView(view);
    if (!resolved) return false;
    if (options?.updateHome) {
      this.homeAzimuth = resolved.azimuth;
      this.homeElevation = resolved.elevation;
    }
    this.framedAzimuth = resolved.azimuth;
    this.framedElevation = resolved.elevation;
    this.computeSceneFraming();
    this.inAutoFramingPose = true;
    this.inHomeMode = Boolean(options?.updateHome);
    this.startCameraAnimation(
      {
        azimuth: resolved.azimuth,
        elevation: resolved.elevation,
        target: this.baseOrbitTarget.clone(),
        radius: this.baseOrbitRadius,
        zoom: 1.0,
        orthoHalfH: this.baseOrthoHalfH,
        perspDistance: this.basePerspDistance,
      },
      options?.immediate ?? false,
    );
    return true;
  }

  public getHomeCameraAngles(): CameraViewAngles {
    return {
      azimuth: this.homeAzimuth,
      elevation: this.homeElevation,
    };
  }

  public snapToHome(options?: { immediate?: boolean }): void {
    this.framedAzimuth = this.homeAzimuth;
    this.framedElevation = this.homeElevation;
    this.computeSceneFraming();
    this.inAutoFramingPose = true;
    this.inHomeMode = true;
    this.startCameraAnimation(
      {
        azimuth: this.homeAzimuth,
        elevation: this.homeElevation,
        target: this.baseOrbitTarget.clone(),
        radius: this.baseOrbitRadius,
        zoom: 1.0,
        orthoHalfH: this.baseOrthoHalfH,
        perspDistance: this.basePerspDistance,
      },
      options?.immediate ?? false,
    );
  }

  private cancelCameraAnimation(): void {
    this.cameraAnim = null;
  }

  private applyOrbitDelta(dx: number, dy: number): void {
    this.cancelCameraAnimation();
    if (dx !== 0 || dy !== 0) {
      this.exitAutoFramingMode();
    }
    this.azimuth -= dx * 0.0085;
    this.elevation = THREE.MathUtils.clamp(
      this.elevation + dy * 0.0085,
      MIN_ELEVATION,
      MAX_ELEVATION,
    );
    this.updateCameraTransform();
    this.updateOverlayPositions();
    this.requestRender();
  }

  private startCameraAnimation(
    goal: {
      azimuth: number;
      elevation: number;
      target: THREE.Vector3;
      radius: number;
      zoom: number;
      orthoHalfH: number;
      perspDistance: number;
    },
    immediate: boolean,
  ): void {
    const targetAz = normalizeAngle(goal.azimuth);
    const targetEl = THREE.MathUtils.clamp(goal.elevation, MIN_ELEVATION, MAX_ELEVATION);
    if (immediate) {
      this.cameraAnim = null;
      this.azimuth = targetAz;
      this.elevation = targetEl;
      this.orbitTarget.copy(goal.target);
      this.orbitRadius = goal.radius;
      this.cameraZoom = goal.zoom;
      this.activeOrthoHalfH = goal.orthoHalfH;
      this.activePerspDistance = goal.perspDistance;
      this.resizeViewport();
      this.updateCameraTransform();
      this.updateOverlayPositions();
      this.requestRender();
      return;
    }

    const startAz = normalizeAngle(this.azimuth);
    const deltaAz = shortestAngleDelta(startAz, targetAz);
    this.cameraAnim = {
      startTime: performance.now(),
      durationMs: CAMERA_SNAP_DURATION_MS,
      startAzimuth: startAz,
      deltaAzimuth: deltaAz,
      startElevation: this.elevation,
      targetElevation: targetEl,
      startTarget: this.orbitTarget.clone(),
      targetTarget: goal.target.clone(),
      startRadius: this.orbitRadius,
      targetRadius: goal.radius,
      startZoom: this.cameraZoom,
      targetZoom: goal.zoom,
      startOrthoHalfH: this.activeOrthoHalfH,
      targetOrthoHalfH: goal.orthoHalfH,
      startPerspDistance: this.activePerspDistance,
      targetPerspDistance: goal.perspDistance,
    };
    this.requestRender();
  }

  private stepCameraAnimation(now: number): boolean {
    const anim = this.cameraAnim;
    if (!anim) return false;
    const rawT = THREE.MathUtils.clamp((now - anim.startTime) / anim.durationMs, 0, 1);
    // Ease-out cubic for crisp CAD camera landing
    const eased = 1 - Math.pow(1 - rawT, 3);

    this.azimuth =
      rawT >= 1
        ? normalizeAngle(anim.startAzimuth + anim.deltaAzimuth)
        : anim.startAzimuth + anim.deltaAzimuth * eased;
    this.elevation = THREE.MathUtils.lerp(anim.startElevation, anim.targetElevation, eased);
    this.orbitTarget.lerpVectors(anim.startTarget, anim.targetTarget, eased);
    this.orbitRadius = THREE.MathUtils.lerp(anim.startRadius, anim.targetRadius, eased);

    const nextZoom = THREE.MathUtils.lerp(anim.startZoom, anim.targetZoom, eased);
    const nextOrthoHalfH = THREE.MathUtils.lerp(anim.startOrthoHalfH, anim.targetOrthoHalfH, eased);
    const nextPerspDist = THREE.MathUtils.lerp(
      anim.startPerspDistance,
      anim.targetPerspDistance,
      eased,
    );
    const projectionChanged =
      Math.abs(nextZoom - this.cameraZoom) > 1e-5 ||
      Math.abs(nextOrthoHalfH - this.activeOrthoHalfH) > 1e-5 ||
      Math.abs(nextPerspDist - this.activePerspDistance) > 1e-5;
    this.cameraZoom = nextZoom;
    this.activeOrthoHalfH = nextOrthoHalfH;
    this.activePerspDistance = nextPerspDist;
    if (projectionChanged || rawT >= 1) {
      this.applyCameraZoomAndProjection();
      this.updateOutlineWidths();
    }

    if (rawT >= 1) {
      this.cameraAnim = null;
    }

    this.updateCameraTransform();
    this.updateOverlayPositions();
    return true;
  }

  public getLinkTransform(name: string, rigPath?: readonly string[]): THREE.Matrix4 | undefined {
    if (rigPath && rigPath.length > 0) {
      const node = this.tfGraph?.nodeById.get(makeTfFrameId(rigPath, name));
      return node?.localMatrix.clone();
    }
    return this.frameTransforms.get(name)?.clone();
  }

  private projectToStage(
    worldPos: THREE.Vector3,
    rect: DOMRect,
  ): { x: number; y: number } | null {
    const v = worldPos.clone().project(this.camera);
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
    if (this.cameraProjection === 'persp' && v.z > 1) return null;
    return {
      x: (v.x * 0.5 + 0.5) * rect.width,
      y: (-v.y * 0.5 + 0.5) * rect.height,
    };
  }

  private getViewportSize(): { width: number; height: number; aspect: number } {
    const rect = this.container.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || this.container.clientWidth || 800));
    const height = Math.max(1, Math.round(rect.height || this.container.clientHeight || 540));
    return { width, height, aspect: width / height };
  }

  private getBaseHalfHeight(): number {
    return Math.max(MIN_FRAMING_HALF_EXTENT, this.activeOrthoHalfH);
  }

  private getVisibleFrustumHeight(): number {
    if (this.cameraProjection === 'persp') {
      return 2 * this.getEffectiveCameraDistance() * PERSP_HALF_FOV_TAN;
    }
    return (this.getBaseHalfHeight() * 2) / Math.max(0.1, this.cameraZoom);
  }

  private getEffectiveCameraDistance(): number {
    if (this.cameraProjection === 'persp') {
      return Math.max(
        MIN_FRAMING_HALF_EXTENT,
        this.activePerspDistance / Math.max(0.1, this.cameraZoom),
      );
    }
    return this.orbitRadius;
  }

  private applyCameraZoomAndProjection(): void {
    const { aspect } = this.getViewportSize();
    const halfH = this.getBaseHalfHeight();
    const halfW = halfH * aspect;

    const orthoNear = Math.max(1e-4, Math.min(0.01, this.orbitRadius * 0.005));
    const orthoFar = Math.max(40, this.orbitRadius * 4 + this.framingBoundsRadius * 4);
    this.orthoCamera.left = -halfW;
    this.orthoCamera.right = halfW;
    this.orthoCamera.top = halfH;
    this.orthoCamera.bottom = -halfH;
    this.orthoCamera.near = orthoNear;
    this.orthoCamera.far = orthoFar;
    this.orthoCamera.zoom = this.cameraZoom;
    this.orthoCamera.updateProjectionMatrix();

    const perspDist = this.getEffectiveCameraDistance();
    const minDepthClearance = Math.max(1e-4, perspDist - this.framingProjHalfD);
    this.perspCamera.fov = PERSP_FOV_DEG;
    this.perspCamera.aspect = aspect;
    this.perspCamera.near = Math.max(
      1e-4,
      Math.min(0.1, perspDist * 0.01, minDepthClearance * 0.25),
    );
    this.perspCamera.far = Math.max(60, perspDist * 14 + this.framingBoundsRadius * 6);
    this.perspCamera.zoom = 1.0;
    this.perspCamera.updateProjectionMatrix();
  }

  private resizeViewport(): void {
    const { width, height, aspect } = this.getViewportSize();

    if (this.renderer) {
      this.renderer.setSize(width, height, false);
    }

    if (this.recomputeHomeFramings(width, height, aspect) && this.inAutoFramingPose) {
      if (this.cameraAnim) {
        this.cameraAnim.targetTarget.copy(this.baseOrbitTarget);
        this.cameraAnim.targetOrthoHalfH = this.baseOrthoHalfH;
        this.cameraAnim.targetPerspDistance = this.basePerspDistance;
        this.cameraAnim.targetRadius = this.baseOrbitRadius;
      } else {
        this.orbitTarget.copy(this.baseOrbitTarget);
        this.activeOrthoHalfH = this.baseOrthoHalfH;
        this.activePerspDistance = this.basePerspDistance;
        this.orbitRadius = this.baseOrbitRadius;
        this.cameraZoom = 1.0;
      }
    }

    this.applyCameraZoomAndProjection();
    this.updateCameraTransform();
    this.updateOutlineWidths(height);
  }

  private updateOutlineWidths(stageHeight?: number): void {
    const heightPx = Math.max(120, stageHeight ?? (this.container.clientHeight || 540));
    const frustumHeight = this.getVisibleFrustumHeight();
    const worldWidth = (frustumHeight / heightPx) * 1.65;

    this.rootVisual?.setOutlineWorldWidth(worldWidth);
    for (const sub of this.subRigs) {
      sub.visual.setOutlineWorldWidth(worldWidth);
    }
    for (const fv of this.floorItemVisuals) {
      for (const v of fv.visuals) {
        v.setOutlineWorldWidth(worldWidth);
      }
    }
    for (const previewVisual of this.catalogDragPreviewVisuals) {
      previewVisual.setOutlineWorldWidth(worldWidth);
    }
  }

  private updateCameraTransform(): void {
    const dist = this.getEffectiveCameraDistance();
    const cosEl = Math.cos(this.elevation);
    const x = this.orbitTarget.x + dist * cosEl * Math.cos(this.azimuth);
    const y = this.orbitTarget.y + dist * Math.sin(this.elevation);
    const z = this.orbitTarget.z + dist * cosEl * Math.sin(this.azimuth);

    this.orthoCamera.position.set(
      this.orbitTarget.x + this.orbitRadius * cosEl * Math.cos(this.azimuth),
      this.orbitTarget.y + this.orbitRadius * Math.sin(this.elevation),
      this.orbitTarget.z + this.orbitRadius * cosEl * Math.sin(this.azimuth),
    );
    this.orthoCamera.lookAt(this.orbitTarget);
    this.orthoCamera.updateMatrixWorld();

    this.perspCamera.position.set(x, y, z);
    this.perspCamera.lookAt(this.orbitTarget);
    this.perspCamera.updateMatrixWorld();

    this.viewCube?.setOrientation(this.azimuth, this.elevation);
  }

  private isDocumentHidden(): boolean {
    return this.workspaceHidden || (typeof document !== 'undefined' && Boolean(document.hidden));
  }

  private cancelScheduledFrame(): void {
    this.rafGeneration += 1;
    if (this.rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
  }

  private readonly handleWindowResize = (): void => {
    if (this.destroyed || this.workspaceHidden) return;
    this.resizeViewport();
    this.updateOverlayPositions();
    this.requestRender();
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.destroyed) return;
    if (this.isDocumentHidden()) {
      if (this.rafId !== null || this.hasActiveAnimation()) {
        this.needsRender = true;
      }
      this.cancelScheduledFrame();
      return;
    }
    this.lastFrameTime = performance.now();
    this.requestRender();
  };

  private hasActiveAnimation(): boolean {
    return (
      this.cameraAnim !== null || Math.abs(this.explodeFactor - this.explodedTarget) > 1e-4
    );
  }

  public requestRender(): void {
    if (this.destroyed) return;
    this.needsRender = true;
    if (this.isDocumentHidden()) return;
    if (this.paused && !this.hasActiveAnimation()) return;
    this.ensureAnimationLoop();
  }

  private ensureAnimationLoop(): void {
    if (this.destroyed || this.rafId !== null) return;
    if (this.isDocumentHidden()) return;
    if (this.paused && !this.hasActiveAnimation()) return;
    if (typeof requestAnimationFrame === 'undefined') return;

    const scheduleNext = () => {
      const gen = ++this.rafGeneration;
      this.rafId = requestAnimationFrame((now: number) => {
        if (gen !== this.rafGeneration) return;
        this.rafId = null;
        if (this.destroyed) return;
        if (this.isDocumentHidden()) {
          if (this.hasActiveAnimation()) {
            this.needsRender = true;
          }
          return;
        }
        if (this.paused && !this.hasActiveAnimation()) {
          return;
        }

        const dt = Math.min(0.1, Math.max(0.001, (now - this.lastFrameTime) / 1000));
        this.lastFrameTime = now;

        let steppedAnimation = false;
        if (Math.abs(this.explodeFactor - this.explodedTarget) > 1e-4) {
          this.explodeFactor = stepExplodeFactor(this.explodeFactor, this.explodedTarget, dt, 12);
          this.applyExplodePositions();
          this.syncHomeFramingForExplode();
          this.rebuildTfGraphFromCurrentWrappers();
          this.rebuildTfTreeVisuals();
          this.updateOverlayPositions();
          steppedAnimation = true;
        }

        if (this.stepCameraAnimation(now)) {
          steppedAnimation = true;
        }

        if (this.isDragOverActive && !this.catalogDrag) {
          this.renderSnapTargets(undefined, undefined, this.activeSnapTarget ?? undefined);
        }

        if (this.needsRender || steppedAnimation) {
          this.renderOnce();
        }

        const keepRunning =
          !this.destroyed &&
          !this.isDocumentHidden() &&
          (this.hasActiveAnimation() || (!this.paused && this.needsRender));
        if (keepRunning && this.rafId === null) {
          scheduleNext();
        }
      });
    };

    this.lastFrameTime = performance.now();
    scheduleNext();
  }

  private renderWebglFrame(width: number, height: number, dpr: number): void {
    if (!this.renderer) return;
    if (this.contourPass) {
      this.contourPass.renderFrame({
        renderer: this.renderer,
        scene: this.scene,
        camera: this.camera,
        renderStyle: this.renderStyle,
        palette: getThemePalette(this.theme),
        width,
        height,
        dpr,
      });
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  /**
   * Captures the current 3D view as a clean high-resolution PNG data URL.
   *
   * Preserves exact camera pose, projection (Ortho/Persp), zoom, pan, render style,
   * exploded state, floor grid, TF visibility (when enabled), and dark/light theme
   * background while hiding interactive WebGL chrome (transform gizmo, selection/hover
   * axes & highlight tints, drag/mount ghosts, snap guides, and floor drop reticle).
   * DOM chrome (ViewCube, HUD bars, pills, hints) is never drawn onto the WebGL canvas.
   */
  public capturePngDataUrl(options?: StudioViewportCaptureOptions): string | null {
    if (this.destroyed || !this.renderer || !this.canvasEl) return null;
    const { width, height } = this.getViewportSize();
    if (width <= 0 || height <= 0) return null;

    const palette = getThemePalette(this.theme);
    const prevPixelRatio =
      typeof this.renderer.getPixelRatio === 'function'
        ? this.renderer.getPixelRatio()
        : Math.min(window.devicePixelRatio || 1, 2);
    const prevSize = new THREE.Vector2(width, height);
    if (typeof this.renderer.getSize === 'function') {
      this.renderer.getSize(prevSize);
      if (prevSize.x <= 0 || prevSize.y <= 0) {
        prevSize.set(width, height);
      }
    }

    const maxCaptureDimPx = 4096;
    const requestedPixelRatio =
      typeof options?.pixelRatio === 'number' &&
      Number.isFinite(options.pixelRatio) &&
      options.pixelRatio > 0
        ? options.pixelRatio
        : 2;
    const maxSafePixelRatio = Math.max(
      1,
      Math.min(3, maxCaptureDimPx / Math.max(1, width, height)),
    );
    const capturePixelRatio = Math.min(
      Math.max(prevPixelRatio, requestedPixelRatio),
      maxSafePixelRatio,
    );
    const needsResize =
      Math.abs(capturePixelRatio - prevPixelRatio) > 1e-3 ||
      Math.abs(prevSize.x - width) > 0.5 ||
      Math.abs(prevSize.y - height) > 0.5;

    const prevBackground = this.scene.background;
    const prevClearColor = new THREE.Color();
    const hasClearColorApi =
      typeof this.renderer.getClearColor === 'function' &&
      typeof this.renderer.getClearAlpha === 'function' &&
      typeof this.renderer.setClearColor === 'function';
    const prevClearAlpha = hasClearColorApi ? this.renderer.getClearAlpha() : 1;
    if (hasClearColorApi) {
      this.renderer.getClearColor(prevClearColor);
    }

    const transformHelper = this.transformControls?.getHelper() ?? null;
    const prevTransformHelperVisible = transformHelper ? transformHelper.visible : false;
    const prevRosAxesVisible = this.rosAxesGroup.visible;
    const prevHoverRosAxesVisible = this.hoverRosAxesGroup.visible;
    const prevTetherVisible = this.tetherGroup.visible;
    const prevCatalogPreviewVisible = this.catalogDragPreviewGroup.visible;
    const prevSnapGuidesVisible = this.snapGuidesGroup.visible;
    const prevFloorReticleVisible = this.floorDropReticle ? this.floorDropReticle.visible : false;
    const hideTfTreeForCapture = this.tfMode !== 'all';
    const prevTfTreeVisible = this.tfTreeGroup.visible;

    try {
      if (transformHelper) transformHelper.visible = false;
      this.rosAxesGroup.visible = false;
      this.hoverRosAxesGroup.visible = false;
      this.tetherGroup.visible = false;
      this.catalogDragPreviewGroup.visible = false;
      this.snapGuidesGroup.visible = false;
      if (this.floorDropReticle) this.floorDropReticle.visible = false;
      if (hideTfTreeForCapture) this.tfTreeGroup.visible = false;

      // Clear temporary selection/hover highlight tints so captured rigs render cleanly
      this.rootVisual?.applyStyle(palette, 'normal', this.renderStyle);
      for (const sub of this.subRigs) {
        sub.visual.applyStyle(palette, 'normal', this.renderStyle);
      }
      for (const fv of this.floorItemVisuals) {
        for (const v of fv.visuals) {
          v.applyStyle(palette, 'normal', this.renderStyle);
        }
      }

      // Guarantee clean opaque theme canvas background (bg0) in the captured PNG
      this.scene.background = new THREE.Color(palette.bg0Hex);
      if (hasClearColorApi) {
        this.renderer.setClearColor(palette.bg0Hex, 1);
      }

      if (needsResize) {
        if (typeof this.renderer.setPixelRatio === 'function') {
          this.renderer.setPixelRatio(capturePixelRatio);
        }
        if (typeof this.renderer.setSize === 'function') {
          this.renderer.setSize(width, height, false);
        }
      }

      // Synchronous fresh render immediately prior to reading the drawing buffer
      this.renderWebglFrame(width, height, capturePixelRatio);

      const dataUrl = this.canvasEl.toDataURL('image/png');
      return dataUrl && dataUrl.startsWith('data:image/png') ? dataUrl : null;
    } finally {
      this.scene.background = prevBackground;
      if (hasClearColorApi) {
        this.renderer.setClearColor(prevClearColor, prevClearAlpha);
      }

      this.syncSelectionVisuals(false);
      if (transformHelper) transformHelper.visible = prevTransformHelperVisible;
      this.rosAxesGroup.visible = prevRosAxesVisible;
      this.hoverRosAxesGroup.visible = prevHoverRosAxesVisible;
      this.tetherGroup.visible = prevTetherVisible;
      this.catalogDragPreviewGroup.visible = prevCatalogPreviewVisible;
      this.snapGuidesGroup.visible = prevSnapGuidesVisible;
      if (this.floorDropReticle) this.floorDropReticle.visible = prevFloorReticleVisible;
      if (hideTfTreeForCapture) this.tfTreeGroup.visible = prevTfTreeVisible;

      if (needsResize) {
        if (typeof this.renderer.setPixelRatio === 'function') {
          this.renderer.setPixelRatio(prevPixelRatio);
        }
        if (typeof this.renderer.setSize === 'function') {
          this.renderer.setSize(prevSize.x, prevSize.y, false);
        }
      }

      try {
        this.renderWebglFrame(prevSize.x, prevSize.y, prevPixelRatio);
      } catch {
        // Preserve any original capture error while still restoring interactive state
      }
    }
  }

  public renderOnce(): void {
    if (this.destroyed) return;
    this.needsRender = false;
    if (this.rafId !== null && !this.hasActiveAnimation()) {
      this.cancelScheduledFrame();
    }
    if (this.renderer) {
      const { width, height } = this.getViewportSize();
      const dpr =
        typeof this.renderer.getPixelRatio === 'function'
          ? this.renderer.getPixelRatio()
          : Math.min(window.devicePixelRatio || 1, 2);
      this.renderWebglFrame(width, height, dpr);
    }
    if (this.callbacks.onRenderFrame) {
      this.callbacks.onRenderFrame({
        explodeFactor: this.explodeFactor,
        anchors: this.getProjectedRigAnchors(),
      });
    }
  }

  public dispose(): void {
    this.destroy();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.needsRender = false;
    this.cameraAnim = null;
    this.cancelScheduledFrame();
    this.unbindEvents();
    this.viewCube?.dispose();
    this.viewCube = null;
    this.standaloneHomeBtnEl?.remove();
    this.standaloneHomeBtnEl = null;
    this.disposeCatalogDragPreviewMesh();
    this.clearFloorItemsVisuals();
    this.clearSceneContents();
    this.floorGrid?.dispose();
    this.floorGrid = null;
    if (this.floorDropReticle) {
      this.scene.remove(this.floorDropReticle);
      disposeObjectTree(this.floorDropReticle);
      this.floorDropReticle = null;
    }
    this.lightingRig?.dispose();
    this.lightingRig = null;
    this.scene.environment = null;
    this.studioEnv?.dispose();
    this.studioEnv = null;
    disposeObjectTree(this.rosAxesGroup);
    disposeObjectTree(this.hoverRosAxesGroup);
    if (this.transformControls) {
      this.scene.remove(this.transformControls.getHelper());
      this.transformControls.dispose();
      this.transformControls = null;
    }
    this.contourPass?.dispose();
    this.contourPass = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.container.innerHTML = '';
  }
}

function gizmoAxisToRosAxis(axis: string | null | undefined): RosAxis | null {
  if (axis === 'X') return 'x';
  if (axis === 'Y') return 'y';
  if (axis === 'Z') return 'z';
  return null;
}

function round5(n: number): number {
  const r = Math.round(n * 1e5) / 1e5;
  return Math.abs(r) < 1e-9 ? 0 : r;
}

function pointToSegmentDistance2D(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = THREE.MathUtils.clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
