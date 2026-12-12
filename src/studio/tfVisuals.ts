import * as THREE from 'three';
import { rosPosToThree } from '../spec/coords';
import type { Vec3 } from '../spec/types';
import { getThemePalette } from '../shared/theme';
import type { RosAxis } from './snapMath';

export type FrameSquareEmphasis =
  | 'auxiliary'
  | 'normal'
  | 'custom'
  | 'hovered'
  | 'ancestor'
  | 'selected'
  | 'target';

export interface OrientedFrameSquareOptions {
  halfSize: number;
  colorHex: number;
  frontOpacity: number;
  ghostOpacity: number;
  /** Optional fill opacity for the semi-transparent DoubleSide quad inside the square border. */
  fillOpacity?: number;
  emphasis: FrameSquareEmphasis;
}

export function defaultFillOpacityForEmphasis(emphasis: FrameSquareEmphasis): number {
  switch (emphasis) {
    case 'auxiliary':
      return 0.12;
    case 'selected':
      return 0.72;
    case 'target':
      return 0.58;
    case 'hovered':
      return 0.46;
    case 'ancestor':
      return 0.4;
    case 'custom':
    case 'normal':
    default:
      return 0.24;
  }
}

/**
 * Builds an oriented 3D semi-transparent filled square panel (`DoubleSide` quad) with a single
 * crisp wireframe border lying in the frame's ROS XY plane (Three.js XZ plane), paired with a `+Z`
 * normal stem (Three.js +Y) and `+X` forward tick (Three.js +X) using two-pass depth-ghosted
 * rendering so internal TF plates read clearly inside ghosted rigs.
 * Strictly sharp 0px natural-size geometry (zero circles/spheres, zero double outer squares).
 */
export function buildOrientedFrameSquare(options: OrientedFrameSquareOptions): THREE.Group {
  const { halfSize: h, colorHex, frontOpacity, ghostOpacity, emphasis } = options;
  const resolvedFillOpacity = options.fillOpacity ?? defaultFillOpacityForEmphasis(emphasis);
  const group = new THREE.Group();
  group.userData.halfSize = h;
  group.userData.colorHex = colorHex;
  group.userData.fillOpacity = resolvedFillOpacity;
  group.userData.emphasis = emphasis;

  // Semi-transparent filled DoubleSide quad in ROS XY plane (Three.js XZ plane, y = 0)
  const fillGeo = new THREE.PlaneGeometry(h * 2, h * 2);
  fillGeo.rotateX(-Math.PI / 2);
  const fillMat = new THREE.MeshBasicMaterial({
    color: colorHex,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: resolvedFillOpacity,
    depthTest: false,
    depthWrite: false,
  });
  const fillQuad = new THREE.Mesh(fillGeo, fillMat);
  fillQuad.name = 'tf_square_fill';
  fillQuad.userData.isTfSquareFill = true;
  fillQuad.renderOrder = emphasis === 'selected' || emphasis === 'target' ? 13 : 9;
  group.add(fillQuad);

  const pts: number[] = [];
  const pushSeg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
    pts.push(ax, ay, az, bx, by, bz);
  };

  // Single crisp wireframe square in ROS XY plane (Three.js y = 0) — exact natural size, no double ring
  pushSeg(-h, 0, -h, h, 0, -h);
  pushSeg(h, 0, -h, h, 0, h);
  pushSeg(h, 0, h, -h, 0, h);
  pushSeg(-h, 0, h, -h, 0, -h);

  // +X forward tick (ROS +X -> Three +X) so yaw/roll/pitch are readable at a glance
  const tickLen = emphasis === 'auxiliary' ? h * 0.48 : h * 0.7;
  pushSeg(h, 0, 0, h + tickLen, 0, 0);
  if (emphasis !== 'auxiliary') {
    pushSeg(h * 0.32, 0, 0, h, 0, 0);
  }

  // +Z normal stem (ROS +Z -> Three +Y)
  const stemLen = emphasis === 'auxiliary' ? h * 0.72 : h * 1.15;
  pushSeg(0, 0, 0, 0, stemLen, 0);
  if (emphasis !== 'auxiliary') {
    // Crisp 0px top tick pointing +X at tip of +Z stem
    pushSeg(0, stemLen, 0, h * 0.28, stemLen, 0);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

  // Ghost pass (behind geometry)
  const ghostMat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: ghostOpacity,
    depthTest: false,
    depthWrite: false,
  });
  const ghostLines = new THREE.LineSegments(geo, ghostMat);
  ghostLines.name = 'tf_square_border_ghost';
  ghostLines.renderOrder = emphasis === 'selected' || emphasis === 'target' ? 14 : 10;
  group.add(ghostLines);

  // Front pass (crisp in front of geometry)
  const frontMat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: frontOpacity,
    depthTest: true,
    depthWrite: false,
  });
  const frontLines = new THREE.LineSegments(geo, frontMat);
  frontLines.name = 'tf_square_border_front';
  frontLines.renderOrder = emphasis === 'selected' || emphasis === 'target' ? 16 : 12;
  group.add(frontLines);

  // Sharp 0px square center anchor cube for primary/emphasized frames
  if (emphasis !== 'auxiliary') {
    const core =
      emphasis === 'selected' || emphasis === 'target'
        ? Math.max(0.0045, h * 0.24)
        : Math.max(0.0032, h * 0.2);
    const coreGeo = new THREE.BoxGeometry(core, core, core);
    const coreMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: Math.min(1, frontOpacity + 0.08),
      depthTest: false,
      depthWrite: false,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    coreMesh.name = 'tf_square_core';
    coreMesh.renderOrder = 17;
    group.add(coreMesh);
  }

  return group;
}

export interface DashedEdgeBatchOptions {
  colorHex: number;
  frontOpacity: number;
  ghostOpacity: number;
  dashSize: number;
  gapSize: number;
  renderOrderBase?: number;
  name?: string;
}

export interface SolidEdgeBatchOptions {
  colorHex: number;
  frontOpacity: number;
  ghostOpacity: number;
  renderOrderBase?: number;
  name?: string;
}

/**
 * Builds batched two-pass depth-ghosted dashed 3D line segments (`parent -> child` TF edges).
 */
export function buildTwoPassDashedEdges(
  segments: ReadonlyArray<{ start: THREE.Vector3; end: THREE.Vector3 }>,
  options: DashedEdgeBatchOptions,
): THREE.Group {
  const group = new THREE.Group();
  if (options.name) group.name = options.name;
  group.userData.edgeStyle = 'dashed';
  group.userData.colorHex = options.colorHex;
  if (segments.length === 0) return group;

  const pts: number[] = [];
  for (const seg of segments) {
    if (seg.start.distanceToSquared(seg.end) < 1e-10) continue;
    pts.push(seg.start.x, seg.start.y, seg.start.z, seg.end.x, seg.end.y, seg.end.z);
  }
  if (pts.length === 0) return group;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

  const baseOrder = options.renderOrderBase ?? 9;

  const ghostMat = new THREE.LineDashedMaterial({
    color: options.colorHex,
    dashSize: options.dashSize,
    gapSize: options.gapSize,
    transparent: true,
    opacity: options.ghostOpacity,
    depthTest: false,
    depthWrite: false,
  });
  const ghostSegs = new THREE.LineSegments(geo, ghostMat);
  ghostSegs.computeLineDistances();
  ghostSegs.renderOrder = baseOrder;
  group.add(ghostSegs);

  const frontMat = new THREE.LineDashedMaterial({
    color: options.colorHex,
    dashSize: options.dashSize,
    gapSize: options.gapSize,
    transparent: true,
    opacity: options.frontOpacity,
    depthTest: true,
    depthWrite: false,
  });
  const frontSegs = new THREE.LineSegments(geo, frontMat);
  frontSegs.computeLineDistances();
  frontSegs.renderOrder = baseOrder + 2;
  group.add(frontSegs);

  return group;
}

/**
 * Builds batched two-pass depth-ghosted SOLID (non-dashed, high-contrast) 3D connector lines
 * for cross-rig mount connections and highlighted kinematic selection chains.
 */
export function buildTwoPassSolidEdges(
  segments: ReadonlyArray<{ start: THREE.Vector3; end: THREE.Vector3 }>,
  options: SolidEdgeBatchOptions,
): THREE.Group {
  const group = new THREE.Group();
  if (options.name) group.name = options.name;
  group.userData.edgeStyle = 'solid';
  group.userData.colorHex = options.colorHex;
  if (segments.length === 0) return group;

  const pts: number[] = [];
  for (const seg of segments) {
    if (seg.start.distanceToSquared(seg.end) < 1e-10) continue;
    pts.push(seg.start.x, seg.start.y, seg.start.z, seg.end.x, seg.end.y, seg.end.z);
  }
  if (pts.length === 0) return group;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

  const baseOrder = options.renderOrderBase ?? 14;

  const ghostMat = new THREE.LineBasicMaterial({
    color: options.colorHex,
    transparent: true,
    opacity: options.ghostOpacity,
    depthTest: false,
    depthWrite: false,
  });
  const ghostSegs = new THREE.LineSegments(geo, ghostMat);
  ghostSegs.renderOrder = baseOrder;
  group.add(ghostSegs);

  const frontMat = new THREE.LineBasicMaterial({
    color: options.colorHex,
    transparent: true,
    opacity: options.frontOpacity,
    depthTest: true,
    depthWrite: false,
  });
  const frontSegs = new THREE.LineSegments(geo, frontMat);
  frontSegs.renderOrder = baseOrder + 2;
  group.add(frontSegs);

  return group;
}

/**
 * Builds crisp 0px 3D ROS REP-103 coordinate axes triad (+X forward red, +Y left green, +Z up blue)
 * in Three.js Y-up conjugated basis: +X_ros -> (+1,0,0), +Y_ros -> (0,0,-1), +Z_ros -> (0,+1,0).
 */
export function buildRosTriadGroup(
  axisLength = 0.13,
  options?: {
    opacity?: number;
    tipSize?: number;
    name?: string;
    axesHex?: { x: number; y: number; z: number };
  },
): THREE.Group {
  const group = new THREE.Group();
  group.name = options?.name ?? 'studio:ros_axes';
  const opacity = options?.opacity ?? 0.95;
  const tipSize = options?.tipSize ?? Math.max(0.006, axisLength * 0.068);
  const axesHex = options?.axesHex ?? getThemePalette('dark').axesHex;

  const axes: Array<{ dir: THREE.Vector3; color: number; name: string }> = [
    { dir: new THREE.Vector3(1, 0, 0), color: axesHex.x, name: 'ros_x' }, // +X forward (Red)
    { dir: new THREE.Vector3(0, 0, -1), color: axesHex.y, name: 'ros_y' }, // +Y left (Green)
    { dir: new THREE.Vector3(0, 1, 0), color: axesHex.z, name: 'ros_z' }, // +Z up (Blue)
  ];

  for (const ax of axes) {
    const end = ax.dir.clone().multiplyScalar(axisLength);
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), end]);
    const mat = new THREE.LineBasicMaterial({
      color: ax.color,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity,
    });
    const line = new THREE.Line(geo, mat);
    line.name = ax.name;
    line.renderOrder = 22;
    group.add(line);

    const tipGeo = new THREE.BoxGeometry(tipSize, tipSize, tipSize);
    const tipMat = new THREE.MeshBasicMaterial({
      color: ax.color,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity,
    });
    const tip = new THREE.Mesh(tipGeo, tipMat);
    tip.position.copy(end);
    tip.renderOrder = 23;
    group.add(tip);
  }

  return group;
}

export interface CoplanarSnapGuideOptions {
  /** Local ROS axes magnetically locked to `0.000 m`. */
  snappedAxes: readonly RosAxis[];
  /** Current snapped child position in the parent TF frame's ROS coordinates (meters). */
  localXyz: Readonly<Vec3>;
  /** Half-length of each alignment guide line in meters. */
  extent: number;
  /** Semantic accent color hex (`palette.accent5Hex` emerald from `tokens.json`). */
  colorHex: number;
  frontOpacity?: number;
  ghostOpacity?: number;
}

/**
 * Builds crisp faint 3D coplanar / axis-zero alignment guide lines in the parent TF frame's
 * Three.js conjugated coordinate space (`rosPosToThree`), highlighting locked parent planes
 * (e.g. `Y = 0` XZ centerline, `Z = 0` XY flush plane, `X = 0` YZ plane).
 */
export function buildCoplanarSnapGuides(options: CoplanarSnapGuideOptions): THREE.Group {
  const group = new THREE.Group();
  group.name = 'snap_coplanar_guides';
  group.userData.snappedAxes = [...options.snappedAxes];
  if (options.snappedAxes.length === 0) return group;

  const [lx, ly, lz] = options.localXyz;
  const maxOffset = Math.max(Math.abs(lx), Math.abs(ly), Math.abs(lz));
  const ext = Math.max(options.extent, maxOffset * 1.35 + 0.08);
  const pts: number[] = [];

  const pushRosSeg = (a: Vec3, b: Vec3) => {
    const va = rosPosToThree(a);
    const vb = rosPosToThree(b);
    pts.push(va.x, va.y, va.z, vb.x, vb.y, vb.z);
  };

  for (const axis of options.snappedAxes) {
    if (axis === 'x') {
      // X = 0 (parent YZ plane): cross-lines through snapped point + parent origin centerline
      pushRosSeg([0, ly - ext, lz], [0, ly + ext, lz]);
      pushRosSeg([0, ly, lz - ext], [0, ly, lz + ext]);
      if (Math.abs(ly) > 1e-4 || Math.abs(lz) > 1e-4) {
        pushRosSeg([0, 0, 0], [0, ly, lz]);
      }
    } else if (axis === 'y') {
      // Y = 0 (parent XZ centerline plane): cross-lines through snapped point + origin link
      pushRosSeg([lx - ext, 0, lz], [lx + ext, 0, lz]);
      pushRosSeg([lx, 0, lz - ext], [lx, 0, lz + ext]);
      if (Math.abs(lx) > 1e-4 || Math.abs(lz) > 1e-4) {
        pushRosSeg([0, 0, 0], [lx, 0, lz]);
      }
    } else if (axis === 'z') {
      // Z = 0 (parent XY flush plane): cross-lines through snapped point + origin link
      pushRosSeg([lx - ext, ly, 0], [lx + ext, ly, 0]);
      pushRosSeg([lx, ly - ext, 0], [lx, ly + ext, 0]);
      if (Math.abs(lx) > 1e-4 || Math.abs(ly) > 1e-4) {
        pushRosSeg([0, 0, 0], [lx, ly, 0]);
      }
    }
  }

  if (pts.length === 0) return group;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

  const ghostMat = new THREE.LineBasicMaterial({
    color: options.colorHex,
    transparent: true,
    opacity: options.ghostOpacity ?? 0.28,
    depthTest: false,
    depthWrite: false,
  });
  const ghostLines = new THREE.LineSegments(geo, ghostMat);
  ghostLines.name = 'snap_coplanar_guides_ghost';
  ghostLines.renderOrder = 19;
  group.add(ghostLines);

  const frontMat = new THREE.LineBasicMaterial({
    color: options.colorHex,
    transparent: true,
    opacity: options.frontOpacity ?? 0.72,
    depthTest: true,
    depthWrite: false,
  });
  const frontLines = new THREE.LineSegments(geo, frontMat);
  frontLines.name = 'snap_coplanar_guides_front';
  frontLines.renderOrder = 20;
  group.add(frontLines);

  return group;
}

export function disposeObjectTree(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh | THREE.Line;
    if (mesh.geometry && !mesh.geometry.userData?.sharedGeometry) {
      geometries.add(mesh.geometry);
    }
    if (mesh.material) {
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m) => materials.add(m));
      } else {
        materials.add(mesh.material);
      }
    }
  });
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => m.dispose());
}
