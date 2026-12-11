import { createEl } from '../shared/dom';
import { getThemePalette, type ThemePalette } from '../shared/theme';
import type { ThemeMode } from '../spec/types';

export type ViewCubeFaceId = 'front' | 'back' | 'right' | 'left' | 'top' | 'bottom';

export type ViewCubeEdgeId =
  | 'front-top'
  | 'front-bottom'
  | 'back-top'
  | 'back-bottom'
  | 'right-top'
  | 'right-bottom'
  | 'left-top'
  | 'left-bottom'
  | 'front-right'
  | 'front-left'
  | 'back-right'
  | 'back-left';

export type ViewCubeCornerId =
  | 'front-right-top'
  | 'front-left-top'
  | 'front-right-bottom'
  | 'front-left-bottom'
  | 'back-right-top'
  | 'back-left-top'
  | 'back-right-bottom'
  | 'back-left-bottom';

export type ViewCubeTargetId = ViewCubeFaceId | ViewCubeEdgeId | ViewCubeCornerId;
export type ViewCubeRegionKind = 'face' | 'edge' | 'corner';

export interface Vec3Tuple {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ViewCubeTarget {
  readonly id: ViewCubeTargetId;
  readonly kind: ViewCubeRegionKind;
  readonly label: string;
  readonly faceLabel?: string;
  /** Outward unit direction vector in Three.js world space (+X FRONT, +Y TOP, +Z RIGHT). */
  readonly direction: Vec3Tuple;
  /** Raw integer grid sign coordinates in {-1, 0, +1}^3. */
  readonly sign: readonly [number, number, number];
}

export interface ViewCubeAngles {
  readonly azimuth: number;
  readonly elevation: number;
}

export interface ViewCubeCallbacks {
  onSelectView?: (viewId: ViewCubeTargetId) => void;
  onHome?: () => void;
  onDragStart?: () => void;
  onDragOrbit?: (deltaX: number, deltaY: number) => void;
  onDragEnd?: () => void;
}

export interface ViewCubeOptions {
  theme?: ThemeMode;
  azimuth?: number;
  elevation?: number;
  showHome?: boolean;
  callbacks?: ViewCubeCallbacks;
}

export const VIEW_CUBE_POLE_EPSILON = 0.002;
export const VIEW_CUBE_MAX_ELEVATION = Math.PI / 2 - VIEW_CUBE_POLE_EPSILON;
export const VIEW_CUBE_DRAG_THRESHOLD_PX = 4;

const SVG_NS = 'http://www.w3.org/2000/svg';
const VIEWBOX_SIZE = 116;
const CUBE_CENTER_X = 62;
const CUBE_CENTER_Y = 58;
const CUBE_SCALE = 28;
const FACE_HALF = 0.72; // Inner face half-width; bevel occupies [0.72, 1.0]
const TRIAD_ORIGIN_X = 17;
const TRIAD_ORIGIN_Y = 98;
const TRIAD_ARM_LEN = 11.5;
const TRIAD_LABEL_LEN = 15.5;
const BACKFACE_EPSILON = 0.005;

interface FaceBasis {
  readonly u: Vec3Tuple;
  readonly v: Vec3Tuple;
  readonly fontSize: number;
}

interface RegionGeometry {
  readonly target: ViewCubeTarget;
  readonly vertices: readonly Vec3Tuple[];
  readonly center: Vec3Tuple;
  readonly basis?: FaceBasis;
}

function vec3(x: number, y: number, z: number): Vec3Tuple {
  return { x, y, z };
}

function normalizeVec3(x: number, y: number, z: number): Vec3Tuple {
  const len = Math.hypot(x, y, z) || 1;
  return { x: x / len, y: y / len, z: z / len };
}

function dotVec3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function crossVec3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeAngle(angle: number): number {
  let wrapped = (angle + Math.PI) % (Math.PI * 2);
  if (wrapped < 0) wrapped += Math.PI * 2;
  const result = wrapped - Math.PI;
  return Math.abs(result) < 1e-12 ? 0 : result;
}

/**
 * Compute the signed shortest angular delta from `from` to `to` in `(-π, π]`.
 * Example: `-170°` -> `+170°` returns `-20°` (not `+340°`).
 */
export function shortestAngleDelta(from: number, to: number): number {
  let delta = normalizeAngle(to - from);
  if (delta <= -Math.PI) {
    delta += Math.PI * 2;
  }
  return Math.abs(delta) < 1e-12 ? 0 : delta;
}

/**
 * Snap an arbitrary azimuth to the nearest cardinal multiple of `π/2` (`0, ±π/2, π`).
 * On exact `±π/4` ties (such as the default isometric azimuth `π/4`), prefers `0` so
 * TOP/BOTTOM views land cleanly horizontal and upright.
 */
export function snapAzimuthToCardinal(azimuth: number): number {
  const norm = normalizeAngle(azimuth);
  const quarter = Math.PI / 2;
  if (Math.abs(norm) <= Math.PI / 4 + 1e-6) {
    return 0;
  }
  const snapped = Math.round(norm / quarter) * quarter;
  const wrapped = normalizeAngle(snapped);
  // Prefer +π over -π for deterministic canonical BACK alignment
  return Math.abs(wrapped + Math.PI) < 1e-6 ? Math.PI : wrapped;
}

function buildTarget(
  id: ViewCubeTargetId,
  kind: ViewCubeRegionKind,
  label: string,
  sx: number,
  sy: number,
  sz: number,
  faceLabel?: string,
): ViewCubeTarget {
  return {
    id,
    kind,
    label,
    faceLabel,
    direction: normalizeVec3(sx, sy, sz),
    sign: [sx, sy, sz],
  };
}

/**
 * All 26 canonical Fusion 360 ViewCube targets aligned to Rig Studio's ROS Z-up -> Three.js Y-up space:
 * - `+X` = FRONT  (ROS `+X FWD`)
 * - `-X` = BACK   (ROS `-X`)
 * - `+Y` = TOP    (ROS `+Z UP`)
 * - `-Y` = BOTTOM (ROS `-Z`)
 * - `-Z` = LEFT   (ROS `+Y LEFT`)
 * - `+Z` = RIGHT  (ROS `-Y`)
 */
export const VIEW_CUBE_TARGETS: readonly ViewCubeTarget[] = [
  // 6 Faces
  buildTarget('front', 'face', 'Front', 1, 0, 0, 'FRONT'),
  buildTarget('back', 'face', 'Back', -1, 0, 0, 'BACK'),
  buildTarget('right', 'face', 'Right', 0, 0, 1, 'RIGHT'),
  buildTarget('left', 'face', 'Left', 0, 0, -1, 'LEFT'),
  buildTarget('top', 'face', 'Top', 0, 1, 0, 'TOP'),
  buildTarget('bottom', 'face', 'Bottom', 0, -1, 0, 'BOTTOM'),

  // 12 Edges
  buildTarget('front-top', 'edge', 'Front-Top', 1, 1, 0),
  buildTarget('front-bottom', 'edge', 'Front-Bottom', 1, -1, 0),
  buildTarget('back-top', 'edge', 'Back-Top', -1, 1, 0),
  buildTarget('back-bottom', 'edge', 'Back-Bottom', -1, -1, 0),
  buildTarget('right-top', 'edge', 'Right-Top', 0, 1, 1),
  buildTarget('right-bottom', 'edge', 'Right-Bottom', 0, -1, 1),
  buildTarget('left-top', 'edge', 'Left-Top', 0, 1, -1),
  buildTarget('left-bottom', 'edge', 'Left-Bottom', 0, -1, -1),
  buildTarget('front-right', 'edge', 'Front-Right', 1, 0, 1),
  buildTarget('front-left', 'edge', 'Front-Left', 1, 0, -1),
  buildTarget('back-right', 'edge', 'Back-Right', -1, 0, 1),
  buildTarget('back-left', 'edge', 'Back-Left', -1, 0, -1),

  // 8 Corners
  buildTarget('front-right-top', 'corner', 'Front-Right-Top', 1, 1, 1),
  buildTarget('front-left-top', 'corner', 'Front-Left-Top', 1, 1, -1),
  buildTarget('front-right-bottom', 'corner', 'Front-Right-Bottom', 1, -1, 1),
  buildTarget('front-left-bottom', 'corner', 'Front-Left-Bottom', 1, -1, -1),
  buildTarget('back-right-top', 'corner', 'Back-Right-Top', -1, 1, 1),
  buildTarget('back-left-top', 'corner', 'Back-Left-Top', -1, 1, -1),
  buildTarget('back-right-bottom', 'corner', 'Back-Right-Bottom', -1, -1, 1),
  buildTarget('back-left-bottom', 'corner', 'Back-Left-Bottom', -1, -1, -1),
];

const TARGET_BY_ID = new Map<ViewCubeTargetId, ViewCubeTarget>(
  VIEW_CUBE_TARGETS.map((target) => [target.id, target]),
);

const FACE_BASIS_MAP: Record<ViewCubeFaceId, FaceBasis> = {
  // u = text right, v = text up; u x v === outward normal (guarantees upright, non-mirrored text)
  front: { u: vec3(0, 0, -1), v: vec3(0, 1, 0), fontSize: 9.2 },
  back: { u: vec3(0, 0, 1), v: vec3(0, 1, 0), fontSize: 9.2 },
  right: { u: vec3(1, 0, 0), v: vec3(0, 1, 0), fontSize: 9.2 },
  left: { u: vec3(-1, 0, 0), v: vec3(0, 1, 0), fontSize: 9.2 },
  top: { u: vec3(0, 0, -1), v: vec3(-1, 0, 0), fontSize: 9.5 },
  bottom: { u: vec3(0, 0, -1), v: vec3(1, 0, 0), fontSize: 8.2 },
};

export function getViewCubeTarget(viewId: string): ViewCubeTarget | null {
  const normalized = viewId.trim().toLowerCase() as ViewCubeTargetId;
  return TARGET_BY_ID.get(normalized) ?? null;
}

/**
 * Convert a ViewCube target ID into Rig Studio `(azimuth, elevation)` angles.
 * Matches `StudioViewport.updateCameraTransform`:
 * `x = cos(el) * cos(az), y = sin(el), z = cos(el) * sin(az)`.
 */
export function resolveViewCubeAngles(
  viewId: ViewCubeTargetId,
  currentAzimuth = 0,
): ViewCubeAngles | null {
  const target = getViewCubeTarget(viewId);
  if (!target) return null;
  const { x, y, z } = target.direction;

  if (Math.abs(y) > 1 - 1e-6) {
    return {
      azimuth: snapAzimuthToCardinal(currentAzimuth),
      elevation: y > 0 ? VIEW_CUBE_MAX_ELEVATION : -VIEW_CUBE_MAX_ELEVATION,
    };
  }

  const elevation = clamp(Math.asin(clamp(y, -1, 1)), -VIEW_CUBE_MAX_ELEVATION, VIEW_CUBE_MAX_ELEVATION);
  let azimuth = Math.atan2(z, x);
  if (Math.abs(azimuth + Math.PI) < 1e-6) {
    azimuth = Math.PI;
  }
  return { azimuth, elevation };
}

/**
 * Convert `(azimuth, elevation)` to the camera's outward unit direction vector
 * (pointing from orbitTarget toward camera position).
 */
export function anglesToCameraDirection(azimuth: number, elevation: number): Vec3Tuple {
  const cosEl = Math.cos(elevation);
  return {
    x: cosEl * Math.cos(azimuth),
    y: Math.sin(elevation),
    z: cosEl * Math.sin(azimuth),
  };
}

/**
 * Build the exact camera orthonormal basis `(right, up, viewDir)` matching Three.js
 * `camera.lookAt(orbitTarget)` with world up `(0, 1, 0)`.
 */
export function computeCameraBasis(
  azimuth: number,
  elevation: number,
): { right: Vec3Tuple; up: Vec3Tuple; viewDir: Vec3Tuple } {
  const clampedEl = clamp(elevation, -VIEW_CUBE_MAX_ELEVATION, VIEW_CUBE_MAX_ELEVATION);
  const viewDir = anglesToCameraDirection(azimuth, clampedEl);
  // Three.js lookAt: right = normalize(worldUp x viewDir) = normalize((viewDir.z, 0, -viewDir.x))
  const rx = viewDir.z;
  const rz = -viewDir.x;
  const rLen = Math.hypot(rx, rz);
  const right =
    rLen > 1e-9
      ? vec3(rx / rLen, 0, rz / rLen)
      : vec3(Math.sin(azimuth), 0, -Math.cos(azimuth));
  const up = crossVec3(viewDir, right);
  return { right, up, viewDir };
}

function orderVerticesCCW(vertices: Vec3Tuple[], normal: Vec3Tuple): Vec3Tuple[] {
  const center = vec3(
    vertices.reduce((acc, p) => acc + p.x, 0) / vertices.length,
    vertices.reduce((acc, p) => acc + p.y, 0) / vertices.length,
    vertices.reduce((acc, p) => acc + p.z, 0) / vertices.length,
  );
  // Pick a stable tangent vector orthogonal to normal
  const ref = Math.abs(normal.y) < 0.9 ? vec3(0, 1, 0) : vec3(1, 0, 0);
  const t1 = normalizeVec3(
    crossVec3(ref, normal).x,
    crossVec3(ref, normal).y,
    crossVec3(ref, normal).z,
  );
  const t2 = crossVec3(normal, t1);

  return [...vertices].sort((a, b) => {
    const da = vec3(a.x - center.x, a.y - center.y, a.z - center.z);
    const db = vec3(b.x - center.x, b.y - center.y, b.z - center.z);
    const angA = Math.atan2(dotVec3(da, t2), dotVec3(da, t1));
    const angB = Math.atan2(dotVec3(db, t2), dotVec3(db, t1));
    return angA - angB;
  });
}

function buildRegionGeometry(target: ViewCubeTarget): RegionGeometry {
  const [sx, sy, sz] = target.sign;
  const b = FACE_HALF;
  let rawVerts: Vec3Tuple[];

  if (target.kind === 'face') {
    if (sx !== 0) {
      rawVerts = [
        vec3(sx, -b, -b),
        vec3(sx, -b, b),
        vec3(sx, b, b),
        vec3(sx, b, -b),
      ];
    } else if (sy !== 0) {
      rawVerts = [
        vec3(-b, sy, -b),
        vec3(-b, sy, b),
        vec3(b, sy, b),
        vec3(b, sy, -b),
      ];
    } else {
      rawVerts = [
        vec3(-b, -b, sz),
        vec3(-b, b, sz),
        vec3(b, b, sz),
        vec3(b, -b, sz),
      ];
    }
  } else if (target.kind === 'edge') {
    if (sx === 0) {
      rawVerts = [
        vec3(-b, sy, sz * b),
        vec3(b, sy, sz * b),
        vec3(b, sy * b, sz),
        vec3(-b, sy * b, sz),
      ];
    } else if (sy === 0) {
      rawVerts = [
        vec3(sx, -b, sz * b),
        vec3(sx, b, sz * b),
        vec3(sx * b, b, sz),
        vec3(sx * b, -b, sz),
      ];
    } else {
      rawVerts = [
        vec3(sx, sy * b, -b),
        vec3(sx, sy * b, b),
        vec3(sx * b, sy, b),
        vec3(sx * b, sy, -b),
      ];
    }
  } else {
    // Corner triangle connecting the 3 adjacent beveled squares
    rawVerts = [
      vec3(sx, sy * b, sz * b),
      vec3(sx * b, sy, sz * b),
      vec3(sx * b, sy * b, sz),
    ];
  }

  const vertices = orderVerticesCCW(rawVerts, target.direction);
  const center = vec3(
    vertices.reduce((acc, p) => acc + p.x, 0) / vertices.length,
    vertices.reduce((acc, p) => acc + p.y, 0) / vertices.length,
    vertices.reduce((acc, p) => acc + p.z, 0) / vertices.length,
  );

  return {
    target,
    vertices,
    center,
    basis: target.kind === 'face' ? FACE_BASIS_MAP[target.id as ViewCubeFaceId] : undefined,
  };
}

const REGION_GEOMETRIES: readonly RegionGeometry[] = VIEW_CUBE_TARGETS.map(buildRegionGeometry);

// Camera-space key light direction (slightly top-left-front, matching Fusion 360 cube shading)
const KEY_LIGHT_CAM = normalizeVec3(-0.34, 0.56, 0.75);

interface RosAxisDef {
  readonly key: 'x' | 'y' | 'z';
  readonly label: 'X' | 'Y' | 'Z';
  readonly dir: Vec3Tuple;
}

const ROS_AXIS_DEFS: readonly RosAxisDef[] = [
  { key: 'x', label: 'X', dir: vec3(1, 0, 0) }, // ROS +X FWD
  { key: 'y', label: 'Y', dir: vec3(0, 0, -1) }, // ROS +Y LEFT
  { key: 'z', label: 'Z', dir: vec3(0, 1, 0) }, // ROS +Z UP
];

function lerpHexToRgb(hexA: number, hexB: number, t: number): string {
  const f = clamp(t, 0, 1);
  const rA = (hexA >> 16) & 255;
  const gA = (hexA >> 8) & 255;
  const bA = hexA & 255;
  const rB = (hexB >> 16) & 255;
  const gB = (hexB >> 8) & 255;
  const bB = hexB & 255;
  const r = Math.round(rA + (rB - rA) * f);
  const g = Math.round(gA + (gB - gA) * f);
  const b = Math.round(bA + (bB - bA) * f);
  return `rgb(${r}, ${g}, ${b})`;
}

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

interface RegionDomNode {
  readonly region: RegionGeometry;
  readonly polygonEl: SVGPolygonElement;
  readonly labelEl: SVGTextElement | null;
}

interface TriadDomNode {
  readonly axis: RosAxisDef;
  readonly groupEl: SVGGElement;
  readonly lineEl: SVGLineElement;
  readonly tipEl: SVGCircleElement;
  readonly labelEl: SVGTextElement;
}

export class ViewCube {
  public readonly element: HTMLDivElement;

  private readonly svgEl: SVGSVGElement;
  private readonly triadGroupEl: SVGGElement;
  private readonly facesGroupEl: SVGGElement;
  private readonly labelsGroupEl: SVGGElement;
  private readonly hoverOutlineEl: SVGPolygonElement;
  private readonly homeButtonEl: HTMLButtonElement | null;

  private readonly regionNodes = new Map<ViewCubeTargetId, RegionDomNode>();
  private readonly triadNodes: TriadDomNode[] = [];
  private readonly callbacks: ViewCubeCallbacks;

  private theme: ThemeMode;
  private palette: ThemePalette;
  private azimuth: number;
  private elevation: number;
  private hoveredViewId: ViewCubeTargetId | null = null;
  private destroyed = false;

  // Pointer drag-to-orbit vs click state
  private activePointerId: number | null = null;
  private downViewId: ViewCubeTargetId | null = null;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private hasDragged = false;
  private suppressNextClick = false;
  private suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ViewCubeOptions = {}) {
    this.callbacks = options.callbacks ?? {};
    this.theme = options.theme ?? 'dark';
    this.palette = getThemePalette(this.theme);
    this.azimuth = options.azimuth ?? Math.PI * 0.25;
    this.elevation = options.elevation ?? 0.48;

    this.element = createEl('div', 'studio-view-cube');
    this.element.setAttribute('data-view-cube', 'true');
    this.element.setAttribute('data-theme', this.theme);
    this.element.setAttribute('role', 'region');
    this.element.setAttribute('aria-label', '3D ViewCube Camera Navigation');

    // Compact Home reset button tucked at top-left of the ViewCube (omitted from DOM when disabled)
    if (options.showHome !== false) {
      this.homeButtonEl = createEl('button', 'studio-view-cube-home');
      this.homeButtonEl.type = 'button';
      this.homeButtonEl.setAttribute('data-view-cube-home', 'true');
      this.homeButtonEl.setAttribute('aria-label', 'Reset camera to Home view');
      this.homeButtonEl.title = 'Home view (Front-Right-Top)';
      this.homeButtonEl.innerHTML =
        '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
        '<path d="M2.2 7.6L8 2.6l5.8 5M4 6.5V13h3v-3.4h2V13h3V6.5" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="square" stroke-linejoin="miter"/>' +
        '</svg>';
      this.homeButtonEl.addEventListener('pointerdown', this.handleHomePointerDown);
      this.homeButtonEl.addEventListener('click', this.handleHomeClick);
    } else {
      this.homeButtonEl = null;
    }

    // Main vector SVG stage
    this.svgEl = document.createElementNS(SVG_NS, 'svg');
    this.svgEl.setAttribute('class', 'studio-view-cube-svg');
    this.svgEl.setAttribute('viewBox', `0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`);
    this.svgEl.setAttribute('width', String(VIEWBOX_SIZE));
    this.svgEl.setAttribute('height', String(VIEWBOX_SIZE));
    this.svgEl.setAttribute('aria-hidden', 'false');

    // Subtle ROS XYZ compass triad anchored at bottom-left of widget
    this.triadGroupEl = document.createElementNS(SVG_NS, 'g');
    this.triadGroupEl.setAttribute('class', 'studio-view-cube-triad');
    this.triadGroupEl.setAttribute('pointer-events', 'none');

    const triadOriginDot = document.createElementNS(SVG_NS, 'circle');
    triadOriginDot.setAttribute('cx', String(TRIAD_ORIGIN_X));
    triadOriginDot.setAttribute('cy', String(TRIAD_ORIGIN_Y));
    triadOriginDot.setAttribute('r', '1.6');
    triadOriginDot.setAttribute('class', 'studio-view-cube-triad-origin');
    this.triadGroupEl.appendChild(triadOriginDot);

    for (const axis of ROS_AXIS_DEFS) {
      const groupEl = document.createElementNS(SVG_NS, 'g');
      groupEl.setAttribute('data-view-cube-axis', axis.key);

      const lineEl = document.createElementNS(SVG_NS, 'line');
      lineEl.setAttribute('x1', String(TRIAD_ORIGIN_X));
      lineEl.setAttribute('y1', String(TRIAD_ORIGIN_Y));
      lineEl.setAttribute('stroke-width', '1.45');
      lineEl.setAttribute('stroke-linecap', 'round');

      const tipEl = document.createElementNS(SVG_NS, 'circle');
      tipEl.setAttribute('r', '1.35');

      const labelEl = document.createElementNS(SVG_NS, 'text');
      labelEl.setAttribute('class', 'studio-view-cube-triad-label');
      labelEl.setAttribute('text-anchor', 'middle');
      labelEl.setAttribute('dominant-baseline', 'central');
      labelEl.textContent = axis.label;

      groupEl.append(lineEl, tipEl, labelEl);
      this.triadGroupEl.appendChild(groupEl);
      this.triadNodes.push({ axis, groupEl, lineEl, tipEl, labelEl });
    }

    // 26 clickable rhombicuboctahedron polygons
    this.facesGroupEl = document.createElementNS(SVG_NS, 'g');
    this.facesGroupEl.setAttribute('class', 'studio-view-cube-faces');

    // Face text labels (pointer-events: none so hover/click hits the face polygon directly)
    this.labelsGroupEl = document.createElementNS(SVG_NS, 'g');
    this.labelsGroupEl.setAttribute('class', 'studio-view-cube-labels');
    this.labelsGroupEl.setAttribute('pointer-events', 'none');

    // Crisp top-layer accent border for currently hovered polygon (avoids neighbor stroke overlap)
    this.hoverOutlineEl = document.createElementNS(SVG_NS, 'polygon');
    this.hoverOutlineEl.setAttribute('class', 'studio-view-cube-hover-outline');
    this.hoverOutlineEl.setAttribute('fill', 'none');
    this.hoverOutlineEl.setAttribute('pointer-events', 'none');
    this.hoverOutlineEl.style.display = 'none';

    for (const region of REGION_GEOMETRIES) {
      const { target } = region;
      const polygonEl = document.createElementNS(SVG_NS, 'polygon');
      polygonEl.setAttribute('class', `studio-view-cube-region is-${target.kind}`);
      polygonEl.setAttribute('data-view-id', target.id);
      polygonEl.setAttribute('data-view-kind', target.kind);
      polygonEl.setAttribute('role', 'button');
      polygonEl.setAttribute('aria-label', `Snap camera to ${target.label} view`);

      const titleEl = document.createElementNS(SVG_NS, 'title');
      titleEl.textContent = `${target.label} view`;
      polygonEl.appendChild(titleEl);

      polygonEl.addEventListener('pointerenter', () => this.handleRegionEnter(target.id));
      polygonEl.addEventListener('pointerdown', (e) => this.handleRegionPointerDown(target.id, e));
      polygonEl.addEventListener('click', (e) => this.handleRegionClick(target.id, e));

      this.facesGroupEl.appendChild(polygonEl);

      let labelEl: SVGTextElement | null = null;
      if (target.kind === 'face' && target.faceLabel && region.basis) {
        labelEl = document.createElementNS(SVG_NS, 'text');
        labelEl.setAttribute('class', 'studio-view-cube-face-label');
        labelEl.setAttribute('data-view-label', target.id);
        labelEl.setAttribute('x', '0');
        labelEl.setAttribute('y', '0');
        labelEl.setAttribute('text-anchor', 'middle');
        labelEl.setAttribute('dominant-baseline', 'central');
        labelEl.setAttribute('font-size', String(region.basis.fontSize));
        labelEl.textContent = target.faceLabel;
        this.labelsGroupEl.appendChild(labelEl);
      }

      this.regionNodes.set(target.id, { region, polygonEl, labelEl });
    }

    this.facesGroupEl.addEventListener('pointerleave', this.handleFacesPointerLeave);
    this.svgEl.append(
      this.triadGroupEl,
      this.facesGroupEl,
      this.hoverOutlineEl,
      this.labelsGroupEl,
    );
    if (this.homeButtonEl) {
      this.element.append(this.homeButtonEl, this.svgEl);
    } else {
      this.element.append(this.svgEl);
    }

    this.render();
  }

  public containsNode(node: Node | null): boolean {
    return node !== null && this.element.contains(node);
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public setTheme(theme: ThemeMode): void {
    if (this.destroyed) return;
    this.theme = theme;
    this.palette = getThemePalette(theme);
    this.element.setAttribute('data-theme', theme);
    this.render();
  }

  public setOrientation(azimuth: number, elevation: number): void {
    if (this.destroyed) return;
    this.azimuth = azimuth;
    this.elevation = elevation;
    this.render();
  }

  public getHoveredView(): ViewCubeTargetId | null {
    return this.hoveredViewId;
  }

  public setHoveredView(viewId: ViewCubeTargetId | null): void {
    if (this.destroyed || this.hoveredViewId === viewId) return;
    this.hoveredViewId = viewId;
    if (viewId) {
      this.element.setAttribute('data-hovered-view', viewId);
    } else {
      this.element.removeAttribute('data-hovered-view');
    }
    this.render();
  }

  public dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.endPointerDrag();
    if (this.suppressClickTimer !== null) {
      clearTimeout(this.suppressClickTimer);
      this.suppressClickTimer = null;
    }
    if (this.homeButtonEl) {
      this.homeButtonEl.removeEventListener('pointerdown', this.handleHomePointerDown);
      this.homeButtonEl.removeEventListener('click', this.handleHomeClick);
    }
    this.facesGroupEl.removeEventListener('pointerleave', this.handleFacesPointerLeave);
    this.element.remove();
  }

  private readonly handleHomePointerDown = (e: PointerEvent): void => {
    e.stopPropagation();
  };

  private readonly handleHomeClick = (e: MouseEvent): void => {
    e.stopPropagation();
    if (this.destroyed) return;
    this.callbacks.onHome?.();
  };

  private handleRegionEnter(viewId: ViewCubeTargetId): void {
    if (this.destroyed || this.hasDragged) return;
    this.setHoveredView(viewId);
  }

  private readonly handleFacesPointerLeave = (): void => {
    if (this.destroyed || this.hasDragged) return;
    this.setHoveredView(null);
  };

  private handleRegionPointerDown(viewId: ViewCubeTargetId, e: PointerEvent): void {
    if (this.destroyed || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();

    this.clearSuppressClick();
    this.activePointerId = e.pointerId;
    this.downViewId = viewId;
    this.downX = e.clientX;
    this.downY = e.clientY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.hasDragged = false;
    this.setHoveredView(viewId);

    window.addEventListener('pointermove', this.handleWindowPointerMove);
    window.addEventListener('pointerup', this.handleWindowPointerUp);
    window.addEventListener('pointercancel', this.handleWindowPointerUp);
  }

  private readonly handleWindowPointerMove = (e: PointerEvent): void => {
    if (this.destroyed || this.activePointerId === null || e.pointerId !== this.activePointerId) {
      return;
    }
    const totalDist = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);
    if (!this.hasDragged) {
      if (totalDist < VIEW_CUBE_DRAG_THRESHOLD_PX) {
        return;
      }
      this.hasDragged = true;
      this.element.classList.add('is-dragging');
      this.setHoveredView(null);
      this.callbacks.onDragStart?.();
      this.callbacks.onDragOrbit?.(e.clientX - this.downX, e.clientY - this.downY);
    } else {
      this.callbacks.onDragOrbit?.(e.clientX - this.lastX, e.clientY - this.lastY);
    }
    this.lastX = e.clientX;
    this.lastY = e.clientY;
  };

  private readonly handleWindowPointerUp = (e: PointerEvent): void => {
    if (this.activePointerId === null || e.pointerId !== this.activePointerId) {
      return;
    }
    const wasDragged = this.hasDragged;
    const selectedViewId = this.downViewId;
    this.endPointerDrag();

    // Suppress the trailing browser `click` event so we never double-fire or fire after a drag
    this.suppressNextClick = true;
    this.suppressClickTimer = setTimeout(() => {
      this.suppressNextClick = false;
      this.suppressClickTimer = null;
    }, 0);

    if (this.destroyed) return;
    if (wasDragged) {
      this.callbacks.onDragEnd?.();
      return;
    }
    if (e.type === 'pointerup' && selectedViewId) {
      this.callbacks.onSelectView?.(selectedViewId);
    }
  };

  private handleRegionClick(viewId: ViewCubeTargetId, e: MouseEvent): void {
    e.stopPropagation();
    if (this.destroyed) return;
    if (this.suppressNextClick) {
      this.clearSuppressClick();
      return;
    }
    this.callbacks.onSelectView?.(viewId);
  }

  private clearSuppressClick(): void {
    this.suppressNextClick = false;
    if (this.suppressClickTimer !== null) {
      clearTimeout(this.suppressClickTimer);
      this.suppressClickTimer = null;
    }
  }

  private endPointerDrag(): void {
    this.activePointerId = null;
    this.downViewId = null;
    this.hasDragged = false;
    this.element.classList.remove('is-dragging');
    window.removeEventListener('pointermove', this.handleWindowPointerMove);
    window.removeEventListener('pointerup', this.handleWindowPointerUp);
    window.removeEventListener('pointercancel', this.handleWindowPointerUp);
  }

  private computeRegionFill(kind: ViewCubeRegionKind, lit: number, hovered: boolean): string {
    const p = this.palette;
    if (hovered) {
      return this.theme === 'dark'
        ? lerpHexToRgb(p.primaryTintHex, p.primaryHex, kind === 'face' ? 0.44 : 0.62)
        : lerpHexToRgb(p.primaryTintHex, p.primaryHex, kind === 'face' ? 0.24 : 0.42);
    }

    if (this.theme === 'dark') {
      if (kind === 'face') {
        // Distinct 3D luminance across TOP / FRONT / RIGHT planes
        return lit >= 0.55
          ? lerpHexToRgb(p.bg3Hex, p.border2Hex, (lit - 0.55) / 0.45 * 0.72)
          : lerpHexToRgb(p.bg1Hex, p.bg3Hex, lit / 0.55);
      }
      if (kind === 'edge') {
        return lerpHexToRgb(p.bg1Hex, p.bg2Hex, 0.25 + lit * 0.75);
      }
      return lerpHexToRgb(p.bg1Hex, p.bg3Hex, 0.2 + lit * 0.65);
    }

    // Light theme: crisp CAD alabaster faces with subtle depth shading
    if (kind === 'face') {
      return lit >= 0.5
        ? lerpHexToRgb(p.bg2Hex, p.bg0Hex, (lit - 0.5) / 0.5)
        : lerpHexToRgb(p.bg3Hex, p.bg2Hex, lit / 0.5);
    }
    if (kind === 'edge') {
      return lerpHexToRgb(p.border1Hex, p.bg1Hex, 0.2 + lit * 0.65);
    }
    return lerpHexToRgb(p.border1Hex, p.bg2Hex, 0.25 + lit * 0.65);
  }

  private render(): void {
    const { right, up, viewDir } = computeCameraBasis(this.azimuth, this.elevation);
    const p = this.palette;
    const strokeDefault = p.border3;
    const strokeBevel = p.border2;

    let hoveredPoints: string | null = null;

    for (const node of this.regionNodes.values()) {
      const { region, polygonEl, labelEl } = node;
      const { target } = region;
      const facing = dotVec3(target.direction, viewDir);
      const isHovered = this.hoveredViewId === target.id;

      if (isHovered) {
        polygonEl.setAttribute('data-view-hovered', 'true');
      } else {
        polygonEl.removeAttribute('data-view-hovered');
      }

      if (facing <= BACKFACE_EPSILON) {
        polygonEl.style.display = 'none';
        if (labelEl) {
          labelEl.style.display = 'none';
        }
        continue;
      }

      const pointsAttr = region.vertices
        .map((v) => {
          const sx = CUBE_CENTER_X + dotVec3(v, right) * CUBE_SCALE;
          const sy = CUBE_CENTER_Y - dotVec3(v, up) * CUBE_SCALE;
          return `${fmt(sx)},${fmt(sy)}`;
        })
        .join(' ');

      const normalCam = vec3(
        dotVec3(target.direction, right),
        dotVec3(target.direction, up),
        facing,
      );
      const lit = clamp(dotVec3(normalCam, KEY_LIGHT_CAM) * 0.5 + 0.5, 0, 1);

      polygonEl.style.display = '';
      polygonEl.setAttribute('points', pointsAttr);
      polygonEl.setAttribute('fill', this.computeRegionFill(target.kind, lit, isHovered));
      polygonEl.setAttribute(
        'stroke',
        isHovered ? p.primary : target.kind === 'face' ? strokeDefault : strokeBevel,
      );
      polygonEl.setAttribute('stroke-width', isHovered ? '1.25' : '0.95');
      polygonEl.setAttribute('stroke-linejoin', 'round');

      if (isHovered) {
        hoveredPoints = pointsAttr;
      }

      if (labelEl && region.basis) {
        if (facing < 0.14) {
          labelEl.style.display = 'none';
        } else {
          const cx = CUBE_CENTER_X + dotVec3(region.center, right) * CUBE_SCALE;
          const cy = CUBE_CENTER_Y - dotVec3(region.center, up) * CUBE_SCALE;
          const { u, v } = region.basis;
          const a = dotVec3(u, right);
          const b = -dotVec3(u, up);
          const c = -dotVec3(v, right);
          const d = dotVec3(v, up);
          const labelOpacity = clamp((facing - 0.14) / 0.24, 0, 1);

          labelEl.style.display = '';
          labelEl.setAttribute(
            'transform',
            `matrix(${fmt(a)} ${fmt(b)} ${fmt(c)} ${fmt(d)} ${fmt(cx)} ${fmt(cy)})`,
          );
          labelEl.setAttribute('fill', p.text1);
          labelEl.setAttribute('opacity', fmt(isHovered ? Math.max(0.95, labelOpacity) : labelOpacity * 0.92));
        }
      }
    }

    if (hoveredPoints) {
      this.hoverOutlineEl.style.display = '';
      this.hoverOutlineEl.setAttribute('points', hoveredPoints);
      this.hoverOutlineEl.setAttribute('stroke', p.primary);
      this.hoverOutlineEl.setAttribute('stroke-width', '1.5');
      this.hoverOutlineEl.setAttribute('stroke-linejoin', 'round');
    } else {
      this.hoverOutlineEl.style.display = 'none';
    }

    // Update subtle ROS XYZ axis triad (sorted back-to-front by camera depth)
    const triadOrder = this.triadNodes
      .map((entry) => ({
        entry,
        depth: dotVec3(entry.axis.dir, viewDir),
        sx: dotVec3(entry.axis.dir, right),
        sy: dotVec3(entry.axis.dir, up),
      }))
      .sort((a, b) => a.depth - b.depth);

    for (const item of triadOrder) {
      const { entry, depth, sx, sy } = item;
      const color = p.axes[entry.axis.key];
      const x2 = TRIAD_ORIGIN_X + sx * TRIAD_ARM_LEN;
      const y2 = TRIAD_ORIGIN_Y - sy * TRIAD_ARM_LEN;
      const lx = TRIAD_ORIGIN_X + sx * TRIAD_LABEL_LEN;
      const ly = TRIAD_ORIGIN_Y - sy * TRIAD_LABEL_LEN;
      const opacity = depth < -0.15 ? 0.45 : 0.92;

      entry.lineEl.setAttribute('x2', fmt(x2));
      entry.lineEl.setAttribute('y2', fmt(y2));
      entry.lineEl.setAttribute('stroke', color);
      entry.lineEl.setAttribute('opacity', fmt(opacity));

      entry.tipEl.setAttribute('cx', fmt(x2));
      entry.tipEl.setAttribute('cy', fmt(y2));
      entry.tipEl.setAttribute('fill', color);
      entry.tipEl.setAttribute('opacity', fmt(opacity));

      const projectedLen = Math.hypot(sx, sy);
      if (projectedLen < 0.24) {
        entry.labelEl.style.display = 'none';
      } else {
        entry.labelEl.style.display = '';
        entry.labelEl.setAttribute('x', fmt(lx));
        entry.labelEl.setAttribute('y', fmt(ly));
        entry.labelEl.setAttribute('fill', color);
        entry.labelEl.setAttribute('opacity', fmt(opacity));
      }

      this.triadGroupEl.appendChild(entry.groupEl);
    }
  }
}
