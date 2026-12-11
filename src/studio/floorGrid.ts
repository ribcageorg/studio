import * as THREE from 'three';
import type { ThemePalette } from '../shared/theme';

export type FloorGridStyle = 'cross' | 'grid' | 'dots' | 'off';

export const FLOOR_GRID_STYLES: readonly FloorGridStyle[] = [
  'cross',
  'grid',
  'dots',
  'off',
];

export const DEFAULT_FLOOR_GRID_STYLE: FloorGridStyle = 'cross';

export function parseFloorGridStyle(raw: string | null | undefined): FloorGridStyle | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'cross':
    case 'crosses':
    case 'plus':
    case '+':
      return 'cross';
    case 'grid':
    case 'lines':
    case 'full':
      return 'grid';
    case 'dots':
    case 'dot':
    case 'points':
      return 'dots';
    case 'off':
    case 'none':
    case 'hidden':
      return 'off';
    default:
      return undefined;
  }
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

const FLOOR_RADIUS = 6.0;
const MINOR_STEP = 0.25;
const MAJOR_EVERY = 4; // 1.0 m major intervals
const GRID_STEPS = Math.round(FLOOR_RADIUS / MINOR_STEP);

function radialFade(x: number, z: number, radius: number): number {
  const r = Math.hypot(x, z);
  if (r >= radius) return 0;
  const u = 1 - r / radius;
  return u * u;
}

function buildCrossGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const bg = new THREE.Color(palette.bg0Hex);
  const minorBase = new THREE.Color(palette.border2Hex);
  const majorBase = new THREE.Color(palette.border3Hex);
  const axisXBase = new THREE.Color(palette.axesHex.x);
  const axisYBase = new THREE.Color(palette.axesHex.y);

  const minorStrength = isLight ? 0.55 : 0.48;
  const majorStrength = isLight ? 0.85 : 0.78;

  const positions: number[] = [];
  const colors: number[] = [];
  const tmp = new THREE.Color();

  const pushSeg = (x1: number, z1: number, x2: number, z2: number, col: THREE.Color) => {
    positions.push(x1, 0, z1, x2, 0, z2);
    colors.push(col.r, col.g, col.b, col.r, col.g, col.b);
  };

  for (let ix = -GRID_STEPS; ix <= GRID_STEPS; ix++) {
    const x = ix * MINOR_STEP;
    for (let iz = -GRID_STEPS; iz <= GRID_STEPS; iz++) {
      const z = iz * MINOR_STEP;
      const fade = radialFade(x, z, FLOOR_RADIUS);
      if (fade < 0.015) continue;

      const isOrigin = ix === 0 && iz === 0;
      const isMajor = ix % MAJOR_EVERY === 0 && iz % MAJOR_EVERY === 0;

      if (isOrigin) {
        const arm = 0.065;
        // +X forward (ROS X) & +Y left (Three -Z) subtle tinted origin cross
        tmp.copy(bg).lerp(axisXBase, isLight ? 0.6 : 0.55);
        pushSeg(0, 0, arm, 0, tmp);
        tmp.copy(bg).lerp(majorBase, majorStrength);
        pushSeg(-arm, 0, 0, 0, tmp);

        tmp.copy(bg).lerp(axisYBase, isLight ? 0.6 : 0.55);
        pushSeg(0, 0, 0, -arm, tmp);
        tmp.copy(bg).lerp(majorBase, majorStrength);
        pushSeg(0, 0, 0, arm, tmp);
        continue;
      }

      const arm = isMajor ? 0.036 : 0.015;
      const strength = (isMajor ? majorStrength : minorStrength) * fade;
      tmp.copy(bg).lerp(isMajor ? majorBase : minorBase, strength);

      pushSeg(x - arm, z, x + arm, z, tmp);
      pushSeg(x, z - arm, x, z + arm, tmp);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo;
}

function buildLinesGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const bg = new THREE.Color(palette.bg0Hex);
  const minorBase = new THREE.Color(palette.border1Hex);
  const majorBase = new THREE.Color(palette.border2Hex);
  const axisXBase = new THREE.Color(palette.axesHex.x);
  const axisYBase = new THREE.Color(palette.axesHex.y);

  const minorStrength = isLight ? 0.55 : 0.45;
  const majorStrength = isLight ? 0.85 : 0.72;

  const positions: number[] = [];
  const colors: number[] = [];
  const c1 = new THREE.Color();
  const c2 = new THREE.Color();

  const pushGradSeg = (
    x1: number,
    z1: number,
    x2: number,
    z2: number,
    base: THREE.Color,
    strength: number,
  ) => {
    const f1 = radialFade(x1, z1, FLOOR_RADIUS);
    const f2 = radialFade(x2, z2, FLOOR_RADIUS);
    if (f1 < 0.01 && f2 < 0.01) return;
    c1.copy(bg).lerp(base, strength * f1);
    c2.copy(bg).lerp(base, strength * f2);
    positions.push(x1, 0, z1, x2, 0, z2);
    colors.push(c1.r, c1.g, c1.b, c2.r, c2.g, c2.b);
  };

  // Lines parallel to X (constant z)
  for (let iz = -GRID_STEPS; iz <= GRID_STEPS; iz++) {
    const z = iz * MINOR_STEP;
    const isMajor = iz % MAJOR_EVERY === 0;
    const isAxis = iz === 0;
    for (let ix = -GRID_STEPS; ix < GRID_STEPS; ix++) {
      const x1 = ix * MINOR_STEP;
      const x2 = (ix + 1) * MINOR_STEP;
      const useAxisTint = isAxis && x1 >= 0;
      const base = useAxisTint ? axisXBase : isMajor ? majorBase : minorBase;
      const strength = useAxisTint
        ? isLight
          ? 0.45
          : 0.42
        : isMajor
          ? majorStrength
          : minorStrength;
      pushGradSeg(x1, z, x2, z, base, strength);
    }
  }

  // Lines parallel to Z (constant x)
  for (let ix = -GRID_STEPS; ix <= GRID_STEPS; ix++) {
    const x = ix * MINOR_STEP;
    const isMajor = ix % MAJOR_EVERY === 0;
    const isAxis = ix === 0;
    for (let iz = -GRID_STEPS; iz < GRID_STEPS; iz++) {
      const z1 = iz * MINOR_STEP;
      const z2 = (iz + 1) * MINOR_STEP;
      const useAxisTint = isAxis && z2 <= 0; // ROS +Y maps to Three -Z
      const base = useAxisTint ? axisYBase : isMajor ? majorBase : minorBase;
      const strength = useAxisTint
        ? isLight
          ? 0.45
          : 0.42
        : isMajor
          ? majorStrength
          : minorStrength;
      pushGradSeg(x, z1, x, z2, base, strength);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo;
}

function buildDotsGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const bg = new THREE.Color(palette.bg0Hex);
  const minorBase = new THREE.Color(palette.border2Hex);
  const majorBase = new THREE.Color(palette.text3Hex);

  const positions: number[] = [];
  const colors: number[] = [];
  const tmp = new THREE.Color();

  for (let ix = -GRID_STEPS; ix <= GRID_STEPS; ix++) {
    const x = ix * MINOR_STEP;
    for (let iz = -GRID_STEPS; iz <= GRID_STEPS; iz++) {
      const z = iz * MINOR_STEP;
      const fade = radialFade(x, z, FLOOR_RADIUS);
      if (fade < 0.015) continue;
      const isMajor = ix % MAJOR_EVERY === 0 && iz % MAJOR_EVERY === 0;
      const strength = (isMajor ? (isLight ? 0.85 : 0.78) : isLight ? 0.5 : 0.42) * fade;
      tmp.copy(bg).lerp(isMajor ? majorBase : minorBase, strength);
      positions.push(x, 0, z);
      colors.push(tmp.r, tmp.g, tmp.b);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo;
}

/**
 * Creates a lightweight, theme-aware CAD studio floor with switchable styles:
 * - `'cross'`: ultra-light `+ +` crosshairs at grid intersections (zero line clutter)
 * - `'grid'`: soft radially-faded CAD floor grid with major/minor lines
 * - `'dots'`: minimalist micro-dots at grid intersections
 * - `'off'`: hidden (raycast floor placement remains active)
 */
export function createStudioFloorGrid(
  palette: ThemePalette,
  initialStyle: FloorGridStyle = DEFAULT_FLOOR_GRID_STYLE,
): StudioFloorGrid {
  const group = new THREE.Group();
  group.name = 'studio:floor_grid';

  let currentStyle: FloorGridStyle = initialStyle;
  let currentPalette: ThemePalette = palette;
  let elevationY = 0;

  let activeObj: THREE.Object3D | null = null;
  let activeGeo: THREE.BufferGeometry | null = null;
  let activeMat: THREE.Material | null = null;

  const disposeActive = () => {
    if (activeObj) {
      group.remove(activeObj);
      activeObj = null;
    }
    if (activeGeo) {
      activeGeo.dispose();
      activeGeo = null;
    }
    if (activeMat) {
      activeMat.dispose();
      activeMat = null;
    }
  };

  const rebuild = () => {
    disposeActive();
    group.position.y = elevationY;

    if (currentStyle === 'off') {
      group.visible = false;
      return;
    }
    group.visible = true;

    if (currentStyle === 'cross' || currentStyle === 'grid') {
      const geo =
        currentStyle === 'cross'
          ? buildCrossGeometry(currentPalette)
          : buildLinesGeometry(currentPalette);
      const mat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: currentPalette.theme === 'light' ? 0.9 : 0.85,
        depthWrite: false,
      });
      const lines = new THREE.LineSegments(geo, mat);
      lines.name = `studio:floor_${currentStyle}`;
      lines.renderOrder = -10;
      lines.raycast = () => {};
      group.add(lines);
      activeObj = lines;
      activeGeo = geo;
      activeMat = mat;
    } else if (currentStyle === 'dots') {
      const geo = buildDotsGeometry(currentPalette);
      const mat = new THREE.PointsMaterial({
        vertexColors: true,
        size: 2.5,
        sizeAttenuation: false,
        transparent: true,
        opacity: currentPalette.theme === 'light' ? 0.88 : 0.82,
        depthWrite: false,
      });
      const points = new THREE.Points(geo, mat);
      points.name = 'studio:floor_dots';
      points.renderOrder = -10;
      points.raycast = () => {};
      group.add(points);
      activeObj = points;
      activeGeo = geo;
      activeMat = mat;
    }
  };

  rebuild();

  return {
    group,
    setStyle: (style: FloorGridStyle) => {
      if (style === currentStyle) return;
      currentStyle = style;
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
