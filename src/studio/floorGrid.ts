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

export const FLOOR_RADIUS = 6.0;
export const FLOOR_FADE_INNER_RADIUS = 1.4;
export const FLOOR_MINOR_STEP = 0.25;
export const FLOOR_MAJOR_EVERY = 2; // 0.5 m major intervals
export const FLOOR_MAJOR_STEP = FLOOR_MINOR_STEP * FLOOR_MAJOR_EVERY;
const GRID_STEPS = Math.round(FLOOR_RADIUS / FLOOR_MINOR_STEP);

export const FLOOR_CROSS_MINOR_ARM = 0.024;
export const FLOOR_CROSS_MAJOR_ARM = 0.045;
export const FLOOR_CROSS_ORIGIN_ARM = 0.068;

// KiCad / Nostromo-style 5x5 two-tier sharp square dot matrix
export const FLOOR_DOT_MINOR_STEP = 0.1;
export const FLOOR_DOT_MAJOR_EVERY = 5;
export const FLOOR_DOT_MAJOR_STEP = FLOOR_DOT_MINOR_STEP * FLOOR_DOT_MAJOR_EVERY; // 0.5 m
export const FLOOR_DOT_MAJOR_RADIUS = FLOOR_RADIUS;
export const FLOOR_DOT_MAJOR_FADE_INNER = FLOOR_FADE_INNER_RADIUS;
export const FLOOR_DOT_MINOR_RADIUS = 3.2;
export const FLOOR_DOT_MINOR_FADE_INNER = 1.2;
export const FLOOR_DOT_MAJOR_SIZE = 4.8;
export const FLOOR_DOT_MINOR_SIZE = 1.8;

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

function buildCrossGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const minorBase = new THREE.Color(palette.text3Hex);
  const majorBase = new THREE.Color(palette.text2Hex);
  const axisXBase = new THREE.Color(palette.axesHex.x);
  const axisYBase = new THREE.Color(palette.axesHex.y);

  const minorStrength = isLight ? 0.62 : 0.62;
  const majorStrength = isLight ? 0.9 : 0.9;
  const axisAlpha = isLight ? 0.85 : 0.84;

  const positions: number[] = [];
  const colors: number[] = [];

  const pushSeg = (
    x1: number,
    z1: number,
    x2: number,
    z2: number,
    col: THREE.Color,
    alpha: number,
  ) => {
    positions.push(x1, 0, z1, x2, 0, z2);
    colors.push(col.r, col.g, col.b, alpha, col.r, col.g, col.b, alpha);
  };

  for (let ix = -GRID_STEPS; ix <= GRID_STEPS; ix++) {
    const x = ix * FLOOR_MINOR_STEP;
    for (let iz = -GRID_STEPS; iz <= GRID_STEPS; iz++) {
      const z = iz * FLOOR_MINOR_STEP;
      const fade = radialFade(x, z, FLOOR_RADIUS, FLOOR_FADE_INNER_RADIUS);
      if (fade < 0.015) continue;

      const isOrigin = ix === 0 && iz === 0;
      const isMajor = ix % FLOOR_MAJOR_EVERY === 0 && iz % FLOOR_MAJOR_EVERY === 0;

      if (isOrigin) {
        const arm = FLOOR_CROSS_ORIGIN_ARM;
        // +X forward (ROS X) & +Y left (Three -Z) subtle tinted origin cross
        pushSeg(0, 0, arm, 0, axisXBase, axisAlpha);
        pushSeg(-arm, 0, 0, 0, majorBase, majorStrength);

        pushSeg(0, 0, 0, -arm, axisYBase, axisAlpha);
        pushSeg(0, 0, 0, arm, majorBase, majorStrength);
        continue;
      }

      const arm = isMajor ? FLOOR_CROSS_MAJOR_ARM : FLOOR_CROSS_MINOR_ARM;
      const alpha = (isMajor ? majorStrength : minorStrength) * fade;
      const col = isMajor ? majorBase : minorBase;

      pushSeg(x - arm, z, x + arm, z, col, alpha);
      pushSeg(x, z - arm, x, z + arm, col, alpha);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  return geo;
}

function buildLinesGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const minorBase = new THREE.Color(palette.text3Hex);
  const majorBase = new THREE.Color(palette.text2Hex);
  const axisXBase = new THREE.Color(palette.axesHex.x);
  const axisYBase = new THREE.Color(palette.axesHex.y);

  const minorStrength = isLight ? 0.42 : 0.42;
  const majorStrength = isLight ? 0.68 : 0.68;
  const axisStrength = isLight ? 0.75 : 0.72;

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

function buildDotMajorGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const majorBase = new THREE.Color(palette.text2Hex)
    .lerp(new THREE.Color(palette.text1Hex), isLight ? 0.25 : 0.35)
    .lerp(new THREE.Color(palette.accent2Hex), isLight ? 0.08 : 0.12);
  const majorStrength = isLight ? 0.88 : 0.9;

  const majorSteps = Math.round(FLOOR_DOT_MAJOR_RADIUS / FLOOR_DOT_MAJOR_STEP);
  const positions: number[] = [];
  const colors: number[] = [];

  for (let ix = -majorSteps; ix <= majorSteps; ix++) {
    const x = Math.round(ix * FLOOR_DOT_MAJOR_STEP * 10000) / 10000;
    for (let iz = -majorSteps; iz <= majorSteps; iz++) {
      const z = Math.round(iz * FLOOR_DOT_MAJOR_STEP * 10000) / 10000;
      const fade = radialFade(x, z, FLOOR_DOT_MAJOR_RADIUS, FLOOR_DOT_MAJOR_FADE_INNER);
      if (fade < 0.015) continue;
      positions.push(x, 0, z);
      colors.push(majorBase.r, majorBase.g, majorBase.b, majorStrength * fade);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  return geo;
}

function buildDotMinorGeometry(palette: ThemePalette): THREE.BufferGeometry {
  const isLight = palette.theme === 'light';
  const minorBase = isLight
    ? new THREE.Color(palette.text3Hex)
    : new THREE.Color(palette.text3Hex).lerp(new THREE.Color(palette.text2Hex), 0.25);
  const minorStrength = isLight ? 0.36 : 0.38;

  const minorSteps = Math.round(FLOOR_DOT_MINOR_RADIUS / FLOOR_DOT_MINOR_STEP);
  const positions: number[] = [];
  const colors: number[] = [];

  for (let ix = -minorSteps; ix <= minorSteps; ix++) {
    const x = Math.round(ix * FLOOR_DOT_MINOR_STEP * 10000) / 10000;
    const isMajorX = ix % FLOOR_DOT_MAJOR_EVERY === 0;
    for (let iz = -minorSteps; iz <= minorSteps; iz++) {
      if (isMajorX && iz % FLOOR_DOT_MAJOR_EVERY === 0) continue;
      const z = Math.round(iz * FLOOR_DOT_MINOR_STEP * 10000) / 10000;
      const fade = radialFade(x, z, FLOOR_DOT_MINOR_RADIUS, FLOOR_DOT_MINOR_FADE_INNER);
      if (fade < 0.015) continue;
      positions.push(x, 0, z);
      colors.push(minorBase.r, minorBase.g, minorBase.b, minorStrength * fade);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  return geo;
}

/**
 * Creates a lightweight, theme-aware CAD studio floor with switchable styles:
 * - `'cross'`: crisp `+ +` crosshairs at 0.25 m minor / 0.5 m major intersections
 * - `'grid'`: plateau-faded CAD floor grid with 0.25 m minor / 0.5 m major lines
 * - `'dots'`: KiCad/Nostromo-style 5x5 two-tier sharp square dot matrix (0.5 m major + 0.1 m minor)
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

    if (currentStyle === 'cross' || currentStyle === 'grid') {
      const geo =
        currentStyle === 'cross'
          ? buildCrossGeometry(currentPalette)
          : buildLinesGeometry(currentPalette);
      const mat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 1,
        depthWrite: false,
      });
      const lines = new THREE.LineSegments(geo, mat);
      lines.name = `studio:floor_${currentStyle}`;
      lines.renderOrder = -10;
      lines.raycast = () => {};
      group.add(lines);
      activeObj = lines;
      activeGeos = [geo];
      activeMats = [mat];
    } else if (currentStyle === 'dots') {
      const dotsGroup = new THREE.Group();
      dotsGroup.name = 'studio:floor_dots';

      const minorGeo = buildDotMinorGeometry(currentPalette);
      const minorMat = new THREE.PointsMaterial({
        vertexColors: true,
        size: FLOOR_DOT_MINOR_SIZE,
        sizeAttenuation: false,
        transparent: true,
        opacity: 1,
        depthWrite: false,
      });
      const minorPoints = new THREE.Points(minorGeo, minorMat);
      minorPoints.name = 'studio:floor_dots_minor';
      minorPoints.renderOrder = -11;
      minorPoints.raycast = () => {};

      const majorGeo = buildDotMajorGeometry(currentPalette);
      const majorMat = new THREE.PointsMaterial({
        vertexColors: true,
        size: FLOOR_DOT_MAJOR_SIZE,
        sizeAttenuation: false,
        transparent: true,
        opacity: 1,
        depthWrite: false,
      });
      const majorPoints = new THREE.Points(majorGeo, majorMat);
      majorPoints.name = 'studio:floor_dots_major';
      majorPoints.renderOrder = -10;
      majorPoints.raycast = () => {};

      dotsGroup.add(minorPoints, majorPoints);
      group.add(dotsGroup);
      activeObj = dotsGroup;
      activeGeos = [minorGeo, majorGeo];
      activeMats = [minorMat, majorMat];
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
