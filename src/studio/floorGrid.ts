import * as THREE from 'three';
import type { ThemePalette } from '../shared/theme';

export type FloorGridStyle = 'grid' | 'off';

export const FLOOR_GRID_STYLES: readonly FloorGridStyle[] = ['grid', 'off'];

export const DEFAULT_FLOOR_GRID_STYLE: FloorGridStyle = 'grid';

export function parseFloorGridStyle(raw: string | null | undefined): FloorGridStyle | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'grid':
    case 'lines':
    case 'full':
    case 'cross':
    case 'crosses':
    case 'plus':
    case '+':
    case 'dots':
    case 'dot':
    case 'points':
    case 'on':
    case 'true':
    case '1':
      return 'grid';
    case 'off':
    case 'none':
    case 'hidden':
    case 'false':
    case '0':
      return 'off';
    default:
      return undefined;
  }
}

export function normalizeFloorGridStyle(
  style: unknown,
  fallback: FloorGridStyle = DEFAULT_FLOOR_GRID_STYLE,
): FloorGridStyle {
  if (typeof style !== 'string') return fallback;
  return parseFloorGridStyle(style) ?? fallback;
}

export interface StudioFloorGrid {
  group: THREE.Group;
  setStyle: (style: FloorGridStyle) => void;
  getStyle: () => FloorGridStyle;
  setPalette: (palette: ThemePalette) => void;
  setElevationY: (y: number) => void;
  getElevationY: () => number;
  dispose: () => void;
}

export const FLOOR_RADIUS = 6.0;
export const FLOOR_FADE_INNER_RADIUS = 1.4;
export const FLOOR_MINOR_STEP = 0.25;
export const FLOOR_MAJOR_EVERY = 2; // 0.5 m major intervals
export const FLOOR_MAJOR_STEP = FLOOR_MINOR_STEP * FLOOR_MAJOR_EVERY;
const GRID_STEPS = Math.round(FLOOR_RADIUS / FLOOR_MINOR_STEP);

/**
 * Plateaued radial fade: stays at full 1.0 opacity across the core workspace
 * (r <= innerRadius) around the robot, then smoothly feathers (C1 smoothstep)
 * to 0.0 at outerRadius so transparent borderless embeds blend with zero cutoff.
 */
export function radialFade(
  x: number,
  z: number,
  outerRadius: number,
  innerRadius = FLOOR_FADE_INNER_RADIUS,
): number {
  const r = Math.hypot(x, z);
  if (r >= outerRadius) return 0;
  if (r <= innerRadius) return 1;
  const span = Math.max(outerRadius - innerRadius, 1e-6);
  const u = 1 - (r - innerRadius) / span;
  return u * u * (3 - 2 * u);
}

function buildLinesGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const coolTint = new THREE.Color(palette.accent4Hex).lerp(
    new THREE.Color(palette.axesHex.z),
    0.45,
  );
  const minorBase = new THREE.Color(palette.text3Hex).lerp(coolTint, isLight ? 0.34 : 0.36);
  const majorBase = new THREE.Color(palette.text2Hex).lerp(coolTint, isLight ? 0.38 : 0.42);
  const axisXBase = new THREE.Color(palette.axesHex.x);
  const axisYBase = new THREE.Color(palette.axesHex.y);

  const minorStrength = isLight ? 0.2 : 0.22;
  const majorStrength = isLight ? 0.36 : 0.38;
  const axisStrength = isLight ? 0.56 : 0.54;

  const positions: number[] = [];
  const colors: number[] = [];

  const pushGradSeg = (
    x1: number,
    z1: number,
    x2: number,
    z2: number,
    base: THREE.Color,
    strength: number,
  ) => {
    const f1 = radialFade(x1, z1, FLOOR_RADIUS, FLOOR_FADE_INNER_RADIUS);
    const f2 = radialFade(x2, z2, FLOOR_RADIUS, FLOOR_FADE_INNER_RADIUS);
    if (f1 < 0.01 && f2 < 0.01) return;
    positions.push(x1, 0, z1, x2, 0, z2);
    colors.push(base.r, base.g, base.b, strength * f1, base.r, base.g, base.b, strength * f2);
  };

  // Lines parallel to X (constant z)
  for (let iz = -GRID_STEPS; iz <= GRID_STEPS; iz++) {
    const z = iz * FLOOR_MINOR_STEP;
    const isMajor = iz % FLOOR_MAJOR_EVERY === 0;
    const isAxis = iz === 0;
    for (let ix = -GRID_STEPS; ix < GRID_STEPS; ix++) {
      const x1 = ix * FLOOR_MINOR_STEP;
      const x2 = (ix + 1) * FLOOR_MINOR_STEP;
      const useAxisTint = isAxis && x1 >= 0;
      const base = useAxisTint ? axisXBase : isMajor ? majorBase : minorBase;
      const strength = useAxisTint ? axisStrength : isMajor ? majorStrength : minorStrength;
      pushGradSeg(x1, z, x2, z, base, strength);
    }
  }

  // Lines parallel to Z (constant x)
  for (let ix = -GRID_STEPS; ix <= GRID_STEPS; ix++) {
    const x = ix * FLOOR_MINOR_STEP;
    const isMajor = ix % FLOOR_MAJOR_EVERY === 0;
    const isAxis = ix === 0;
    for (let iz = -GRID_STEPS; iz < GRID_STEPS; iz++) {
      const z1 = iz * FLOOR_MINOR_STEP;
      const z2 = (iz + 1) * FLOOR_MINOR_STEP;
      const useAxisTint = isAxis && z2 <= 0; // ROS +Y maps to Three -Z
      const base = useAxisTint ? axisYBase : isMajor ? majorBase : minorBase;
      const strength = useAxisTint ? axisStrength : isMajor ? majorStrength : minorStrength;
      pushGradSeg(x, z1, x, z2, base, strength);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  return geo;
}

/**
 * Creates a lightweight, theme-aware CAD studio floor with toggleable grid lines:
 * - `'grid'`: soft cool-tinted plateau-faded CAD floor grid (0.25 m minor / 0.5 m major lines)
 * - `'off'`: hidden (raycast floor placement remains active)
 */
export function createStudioFloorGrid(
  palette: ThemePalette,
  initialStyle: FloorGridStyle = DEFAULT_FLOOR_GRID_STYLE,
): StudioFloorGrid {
  const group = new THREE.Group();
  group.name = 'studio:floor_grid';

  let currentStyle: FloorGridStyle = normalizeFloorGridStyle(
    initialStyle,
    DEFAULT_FLOOR_GRID_STYLE,
  );
  let currentPalette: ThemePalette = palette;
  let elevationY = 0;

  let activeObj: THREE.Object3D | null = null;
  let activeGeos: THREE.BufferGeometry[] = [];
  let activeMats: THREE.Material[] = [];

  const disposeActive = () => {
    if (activeObj) {
      group.remove(activeObj);
      activeObj = null;
    }
    for (const geo of activeGeos) {
      geo.dispose();
    }
    activeGeos = [];
    for (const mat of activeMats) {
      mat.dispose();
    }
    activeMats = [];
  };

  const rebuild = () => {
    disposeActive();
    group.position.y = elevationY;

    if (currentStyle === 'off') {
      group.visible = false;
      return;
    }
    group.visible = true;

    const geo = buildLinesGeometry(currentPalette);
    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
    });
    const lines = new THREE.LineSegments(geo, mat);
    lines.name = 'studio:floor_grid';
    lines.renderOrder = -10;
    lines.raycast = () => {};
    group.add(lines);
    activeObj = lines;
    activeGeos = [geo];
    activeMats = [mat];
  };

  rebuild();

  return {
    group,
    setStyle: (style: FloorGridStyle) => {
      const next = normalizeFloorGridStyle(style, DEFAULT_FLOOR_GRID_STYLE);
      if (next === currentStyle) return;
      currentStyle = next;
      rebuild();
    },
    getStyle: () => currentStyle,
    setPalette: (nextPalette: ThemePalette) => {
      currentPalette = nextPalette;
      rebuild();
    },
    setElevationY: (y: number) => {
      const cleanY = Number.isFinite(y) ? y : 0;
      elevationY = cleanY;
      group.position.y = cleanY;
    },
    getElevationY: () => elevationY,
    dispose: () => {
      disposeActive();
    },
  };
}

/**
 * Builds a subtle floor drop-target reticle (thin ring + center `+`) displayed on the
 * floor plane directly beneath an unattached robot/component being dragged onto the floor.
 */
export function buildFloorDropReticle(palette: ThemePalette, radius = 0.16): THREE.Group {
  const group = new THREE.Group();
  group.name = 'studio:floor_drop_reticle';

  const ringPts: THREE.Vector3[] = [];
  const segs = 36;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    ringPts.push(new THREE.Vector3(Math.cos(a) * radius, 0.002, Math.sin(a) * radius));
  }
  const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
  const ringMat = new THREE.LineBasicMaterial({
    color: palette.primaryHex,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  });
  const ring = new THREE.Line(ringGeo, ringMat);
  ring.renderOrder = 3;
  ring.raycast = () => {};

  const arm = Math.min(0.05, radius * 0.35);
  const crossGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-arm, 0.002, 0),
    new THREE.Vector3(arm, 0.002, 0),
    new THREE.Vector3(0, 0.002, -arm),
    new THREE.Vector3(0, 0.002, arm),
  ]);
  const crossMat = new THREE.LineBasicMaterial({
    color: palette.primaryHex,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
  });
  const cross = new THREE.LineSegments(crossGeo, crossMat);
  cross.renderOrder = 3;
  cross.raycast = () => {};

  group.add(ring, cross);
  return group;
}
