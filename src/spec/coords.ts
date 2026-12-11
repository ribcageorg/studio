import * as THREE from 'three';
import type { AssetCoordinateSystem, RigSpec, Vec3 } from './types';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Coordinate convention:
 * - ROS Z-up: +X forward, +Y left, +Z up; extrinsic XYZ roll/pitch/yaw in degrees
 *   (equivalent to intrinsic ZYX: R_ros = Rz(yaw) * Ry(pitch) * Rx(roll)).
 * - Three.js Y-up: +X forward, +Y up, +Z right (-Y_ros).
 *   Basis change C = Rx(-90 deg) maps [x, y, z]_ros -> [x, z, -y]_three (det(C) = +1).
 *   Inverse C^-1 = Rx(+90 deg) maps [x, y, z]_three -> [x, -z, y]_ros.
 */

export const ROS_Z_UP_TO_GLTF_Y_UP_MATRIX = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
export const GLTF_Y_UP_TO_ROS_Z_UP_MATRIX = new THREE.Matrix4().makeRotationX(Math.PI / 2);

export function rosPosToThree(xyz: Readonly<Vec3>): THREE.Vector3 {
  return new THREE.Vector3(xyz[0], xyz[2], -xyz[1]);
}

export function threePosToRos(pos: THREE.Vector3 | Readonly<Vec3>): Vec3 {
  if (Array.isArray(pos)) {
    return [pos[0], -pos[2], pos[1]];
  }
  const v = pos as THREE.Vector3;
  return [v.x, -v.z, v.y];
}

export function rosSizeToThreeSize(size: Readonly<Vec3>): Vec3 {
  return [size[0], size[2], size[1]];
}

export function rosRpyDegToRosQuat(rpyDeg: Readonly<Vec3>): THREE.Quaternion {
  const euler = new THREE.Euler(
    rpyDeg[0] * DEG2RAD,
    rpyDeg[1] * DEG2RAD,
    rpyDeg[2] * DEG2RAD,
    'ZYX',
  );
  return new THREE.Quaternion().setFromEuler(euler);
}

export function rosQuatToThreeQuat(qRos: THREE.Quaternion): THREE.Quaternion {
  const qNorm = qRos.clone().normalize();
  // Conjugation q_three = q_C * q_ros * q_C^-1 maps axis u -> C * u = (x, z, -y)
  return new THREE.Quaternion(qNorm.x, qNorm.z, -qNorm.y, qNorm.w).normalize();
}

export function threeQuatToRosQuat(qThree: THREE.Quaternion): THREE.Quaternion {
  const qNorm = qThree.clone().normalize();
  // Inverse conjugation maps axis (x, y, z) -> (x, -z, y)
  return new THREE.Quaternion(qNorm.x, -qNorm.z, qNorm.y, qNorm.w).normalize();
}

export function rosQuatToRosRpyDeg(qRos: THREE.Quaternion): Vec3 {
  const qNorm = qRos.clone().normalize();
  const euler = new THREE.Euler().setFromQuaternion(qNorm, 'ZYX');
  return [
    normalizeZero(euler.x * RAD2DEG),
    normalizeZero(euler.y * RAD2DEG),
    normalizeZero(euler.z * RAD2DEG),
  ];
}

export function rosRpyDegToThreeQuat(rpyDeg: Readonly<Vec3>): THREE.Quaternion {
  return rosQuatToThreeQuat(rosRpyDegToRosQuat(rpyDeg));
}

export function threeQuatToRosRpyDeg(qThree: THREE.Quaternion): Vec3 {
  return rosQuatToRosRpyDeg(threeQuatToRosQuat(qThree));
}

export function threeMatrixToRosWorldQuat(matrix: THREE.Matrix4): THREE.Quaternion {
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  matrix.decompose(pos, quat, scale);
  return threeQuatToRosQuat(quat);
}

export function rosTransformToThreeMatrix(
  xyz: Readonly<Vec3>,
  rpyDeg: Readonly<Vec3>,
): THREE.Matrix4 {
  const pos = rosPosToThree(xyz);
  const quat = rosRpyDegToThreeQuat(rpyDeg);
  return new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
}

export function threeMatrixToRosTransform(matrix: THREE.Matrix4): {
  xyz: Vec3;
  rpy_deg: Vec3;
} {
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  matrix.decompose(pos, quat, scale);
  return {
    xyz: threePosToRos(pos),
    rpy_deg: threeQuatToRosRpyDeg(quat),
  };
}

export const ROS_TO_GLTF_WRAPPER_NAME = 'ros_z_up_to_gltf_y_up';

function hasAncestorNamed(node: THREE.Object3D, name: string): boolean {
  let cur = node.parent;
  while (cur) {
    if (cur.name.trim() === name) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Converts a link node's `matrixWorld` extracted from a `gltf_y_up` GLB (whose root
 * `ros_z_up_to_gltf_y_up` applies `R = rotX(-90 deg)` so `M_world = R * T_L_ros`) into
 * the Three.js Y-up conjugated basis `R * T_L_ros * R^-1`, matching `rosTransformToThreeMatrix`.
 */
export function conjugateGltfRosLinkMatrix(matrixWorld: THREE.Matrix4): THREE.Matrix4 {
  return matrixWorld.clone().multiply(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);
}

/**
 * Converts a single GLB node's `matrixWorld` into the Three.js Y-up conjugated link basis
 * (`C * T_ros * C^-1`, matching `rosTransformToThreeMatrix`):
 * - `coordinateSystem === "ros_z_up"`: left- and right-conjugates `Rx(-90 deg) * M * Rx(+90 deg)`.
 * - `coordinateSystem === "gltf_y_up"` (or omitted):
 *   - Descendants of `ros_z_up_to_gltf_y_up` (`Rx(-90 deg)`) are right-multiplied by `Rx(+90 deg)`.
 *   - Pure glTF Y-up conjugated nodes (no wrapper ancestor) are returned as-is.
 */
export function extractGlbNodeLinkTransform(
  node: THREE.Object3D,
  coordinateSystem?: AssetCoordinateSystem,
): THREE.Matrix4 {
  if (coordinateSystem === 'ros_z_up') {
    return ROS_Z_UP_TO_GLTF_Y_UP_MATRIX.clone()
      .multiply(node.matrixWorld)
      .multiply(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);
  }
  if (hasAncestorNamed(node, ROS_TO_GLTF_WRAPPER_NAME)) {
    return conjugateGltfRosLinkMatrix(node.matrixWorld);
  }
  return node.matrixWorld.clone();
}

/**
 * Extracts named link transforms from a loaded GLB scene graph into the Three.js Y-up
 * conjugated basis (`C * T_ros * C^-1`), unified with `buildLineArtRigVisual`.
 */
export function extractGlbLinkTransforms(
  glbRoot: THREE.Object3D,
  coordinateSystem?: AssetCoordinateSystem,
): Map<string, THREE.Matrix4> {
  glbRoot.updateMatrixWorld(true);

  const linkTransforms = new Map<string, THREE.Matrix4>();

  glbRoot.traverse((child) => {
    const nodeName = typeof child.name === 'string' ? child.name.trim() : '';
    if (!nodeName || nodeName === ROS_TO_GLTF_WRAPPER_NAME || child === glbRoot) {
      return;
    }
    if (linkTransforms.has(nodeName)) {
      return;
    }
    linkTransforms.set(nodeName, extractGlbNodeLinkTransform(child, coordinateSystem));
  });

  return linkTransforms;
}

/**
 * Extracts parent -> child link topology from a loaded GLB scene graph.
 * Returns a map from child link name to its nearest named ancestor link name
 * (ignoring the `ros_z_up_to_gltf_y_up` wrapper and unnamed/visual wrapper nodes).
 */
export function extractGlbLinkParents(
  glbRoot: THREE.Object3D,
  knownLinks?: ReadonlySet<string>,
): Map<string, string> {
  const linkParents = new Map<string, string>();
  const isValidLinkName = (name: string): boolean => {
    if (!name || name === ROS_TO_GLTF_WRAPPER_NAME) return false;
    if (knownLinks && knownLinks.size > 0) return knownLinks.has(name);
    if (/\/(visual|collision)_\d+$/i.test(name)) return false;
    return true;
  };

  glbRoot.traverse((child) => {
    if (child === glbRoot) return;
    const nodeName = typeof child.name === 'string' ? child.name.trim() : '';
    if (!isValidLinkName(nodeName) || linkParents.has(nodeName)) {
      return;
    }
    let cur = child.parent;
    while (cur && cur !== glbRoot) {
      const parentName = typeof cur.name === 'string' ? cur.name.trim() : '';
      if (parentName && parentName !== nodeName && isValidLinkName(parentName)) {
        linkParents.set(nodeName, parentName);
        break;
      }
      cur = cur.parent;
    }
  });

  return linkParents;
}

/**
 * Resolves the root_link (identity), any optional base link transforms (e.g. from a loaded GLB
 * scene graph), and all declared TF frames in `spec.frames` into Three.js local-to-rig matrices.
 */
export function computeFrameTransformsThree(
  spec: RigSpec,
  baseLinkTransforms?: ReadonlyMap<string, THREE.Matrix4>,
): Map<string, THREE.Matrix4> {
  const transforms = new Map<string, THREE.Matrix4>();
  if (baseLinkTransforms) {
    for (const [linkName, mat] of baseLinkTransforms) {
      transforms.set(linkName, mat.clone());
    }
  }
  if (!transforms.has(spec.root_link)) {
    transforms.set(spec.root_link, new THREE.Matrix4().identity());
  }

  const pending = [...spec.frames];
  let madeProgress = true;
  while (pending.length > 0 && madeProgress) {
    madeProgress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const frame = pending[i]!;
      const parentMat = transforms.get(frame.parent);
      if (parentMat) {
        const localMat = rosTransformToThreeMatrix(frame.xyz, frame.rpy_deg);
        transforms.set(frame.name, parentMat.clone().multiply(localMat));
        pending.splice(i, 1);
        madeProgress = true;
      }
    }
  }

  // Fallback for frames referencing an undeclared intermediate link (e.g. from URDF/GLB):
  // treat parent as root_link so downstream mounts remain renderable.
  for (const frame of pending) {
    const localMat = rosTransformToThreeMatrix(frame.xyz, frame.rpy_deg);
    transforms.set(frame.name, localMat);
  }

  return transforms;
}

function normalizeZero(n: number): number {
  return Math.abs(n) < 1e-12 ? 0 : n;
}
