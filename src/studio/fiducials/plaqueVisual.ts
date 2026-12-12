import * as THREE from 'three';
import { ROS_Z_UP_TO_GLTF_Y_UP_MATRIX } from '../../spec/coords';
import type { FiducialSpec } from '../../spec/types';
import {
  computeFiducialPlaqueDimensions,
  generateFiducialGrid,
  normalizeFiducialSpec,
  type FiducialPlaqueDimensions,
} from './index';

/** Small separation (m) behind z = 0 so the front face never z-fights with the backing box. */
const BACKING_FACE_CLEARANCE_M = 0.0002;

export interface FiducialPlaqueBuildResult {
  /** Normalized fiducial spec used to build the plaque. */
  spec: FiducialSpec;
  /** Physical plaque dimensions in meters. */
  dimensions: FiducialPlaqueDimensions;
  /** Nearest-neighbor monochrome DataTexture (caller owns disposal). */
  texture: THREE.DataTexture;
  /** Front textured tag face geometry in Three.js Y-up conjugated ROS basis (`z_ros = 0`). */
  faceGeometry: THREE.BufferGeometry;
  /** Unlit crisp front face material preserving high-contrast bits across all styles/themes. */
  faceMaterial: THREE.MeshBasicMaterial;
  /** Front textured tag face mesh. */
  faceMesh: THREE.Mesh;
  /** Dark backing box geometry in Three.js Y-up conjugated ROS basis (`z_ros in [-thickness, -eps]`). */
  backingGeometry: THREE.BufferGeometry;
  /** Subtle perimeter outline for highlight/wireframe visibility. */
  perimeterGeometry: THREE.BufferGeometry;
  perimeterMaterial: THREE.LineBasicMaterial;
  perimeterLines: THREE.LineSegments;
}

/**
 * Builds a crisp nearest-neighbor `THREE.DataTexture` from a `FiducialSpec`.
 *
 * UV orientation invariant (matching canonical tag frame):
 * - `flipY = false`: texel row 0 maps to UV `v = 0` (bottom, `-Y_tag`), and texel row
 *   `height - 1` maps to UV `v = 1` (top, `+Y_tag`).
 * - We flip grid rows explicitly (`texRow = height - 1 - gridRow`) when writing the RGBA
 *   buffer so `gridRow = 0` (top of upright tag) always lands at `+Y_tag` and `gridCol = 0`
 *   (left of upright tag) always lands at `-X_tag`.
 */
export function createFiducialDataTexture(rawSpec: FiducialSpec): THREE.DataTexture {
  const spec = normalizeFiducialSpec(rawSpec);
  const grid = generateFiducialGrid(spec, { includeQuietZone: true });
  const { width, height, cells } = grid;
  const rgba = new Uint8Array(width * height * 4);

  for (let gridRow = 0; gridRow < height; gridRow++) {
    const texRow = height - 1 - gridRow;
    for (let gridCol = 0; gridCol < width; gridCol++) {
      const value = cells[gridRow * width + gridCol] ?? 0;
      const offset = (texRow * width + gridCol) * 4;
      rgba[offset] = value;
      rgba[offset + 1] = value;
      rgba[offset + 2] = value;
      rgba[offset + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Builds the 3D plaque geometries, nearest-neighbor texture, and front face mesh
 * for a declarative `FiducialSpec`, already transformed into Studio's Three.js Y-up
 * conjugated ROS basis (`ROS_Z_UP_TO_GLTF_Y_UP_MATRIX`):
 * - Origin `(0, 0, 0)` at center of front tag face (`z_ros = 0`).
 * - `+X_tag` (right across upright tag) -> Three `+X`.
 * - `+Y_tag` (up across upright tag) -> Three `-Z`.
 * - `+Z_tag` (outward normal from front face) -> Three `+Y`.
 * - Thin dark backing extends into `-Z_tag` (`z_ros in [-thickness, -0.0002]`).
 */
export function buildFiducialPlaqueParts(rawSpec: FiducialSpec): FiducialPlaqueBuildResult {
  const spec = normalizeFiducialSpec(rawSpec);
  const dimensions = computeFiducialPlaqueDimensions(spec);
  const { totalSizeM, backingThicknessM } = dimensions;

  const texture = createFiducialDataTexture(spec);

  // Front face plane in tag ROS coordinates: XY plane at z = 0, normal +Z
  const faceGeometry = new THREE.PlaneGeometry(totalSizeM, totalSizeM);
  faceGeometry.applyMatrix4(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
  faceGeometry.computeBoundingBox();
  faceGeometry.computeBoundingSphere();

  const faceMaterial = new THREE.MeshBasicMaterial({
    map: texture,
    toneMapped: false,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  faceMaterial.color.setRGB(1, 1, 1);

  const faceMesh = new THREE.Mesh(faceGeometry, faceMaterial);
  faceMesh.name = `fiducial:face:${spec.family}:${spec.tag_id}`;
  faceMesh.userData.isFiducialFace = true;
  faceMesh.userData.fiducialFamily = spec.family;
  faceMesh.userData.fiducialTagId = spec.tag_id;
  faceMesh.userData.fiducialSizeM = spec.size_m;

  // Backing box in tag ROS coordinates: z in [-backingThicknessM, -BACKING_FACE_CLEARANCE_M]
  const effectiveBackingDepth = Math.max(0.001, backingThicknessM - BACKING_FACE_CLEARANCE_M);
  const backingCenterZ = -(BACKING_FACE_CLEARANCE_M + effectiveBackingDepth * 0.5);
  const backingGeometry = new THREE.BoxGeometry(totalSizeM, totalSizeM, effectiveBackingDepth);
  backingGeometry.translate(0, 0, backingCenterZ);
  backingGeometry.applyMatrix4(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
  backingGeometry.computeBoundingBox();
  backingGeometry.computeBoundingSphere();

  // Crisp perimeter outline around the plaque front face for selection highlight & wireframe clarity
  const half = totalSizeM * 0.5;
  const epsZ = 0.0001;
  const perimeterPos = new Float32Array([
    -half, half, epsZ, half, half, epsZ,
    half, half, epsZ, half, -half, epsZ,
    half, -half, epsZ, -half, -half, epsZ,
    -half, -half, epsZ, -half, half, epsZ,
  ]);
  const perimeterGeometry = new THREE.BufferGeometry();
  perimeterGeometry.setAttribute('position', new THREE.BufferAttribute(perimeterPos, 3));
  perimeterGeometry.applyMatrix4(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
  const perimeterMaterial = new THREE.LineBasicMaterial({
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
  });
  const perimeterLines = new THREE.LineSegments(perimeterGeometry, perimeterMaterial);
  perimeterLines.name = `fiducial:perimeter:${spec.family}:${spec.tag_id}`;

  return {
    spec,
    dimensions,
    texture,
    faceGeometry,
    faceMaterial,
    faceMesh,
    backingGeometry,
    perimeterGeometry,
    perimeterMaterial,
    perimeterLines,
  };
}
