import * as THREE from 'three';
import type { RigSpec, Vec3 } from './types';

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

export function rosRpyDegToThreeQuat(rpyDeg: Readonly<Vec3>): THREE.Quaternion {
  const qRos = rosRpyDegToRosQuat(rpyDeg);
  // Conjugation q_three = q_C * q_ros * q_C^-1 maps axis u -> C * u = (x, z, -y)
  return new THREE.Quaternion(qRos.x, qRos.z, -qRos.y, qRos.w).normalize();
}

export function threeQuatToRosRpyDeg(qThree: THREE.Quaternion): Vec3 {
  const qNorm = qThree.clone().normalize();
  // Inverse conjugation maps axis (x, y, z) -> (x, -z, y)
  const qRos = new THREE.Quaternion(qNorm.x, -qNorm.z, qNorm.y, qNorm.w).normalize();
  const euler = new THREE.Euler().setFromQuaternion(qRos, 'ZYX');
  return [
    normalizeZero(euler.x * RAD2DEG),
    normalizeZero(euler.y * RAD2DEG),
    normalizeZero(euler.z * RAD2DEG),
  ];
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

/**
 * Converts a link node's `matrixWorld` extracted from a `gltf_y_up` GLB (whose root
 * `ros_z_up_to_gltf_y_up` applies `R = rotX(-90 deg)` so `M_world = R * T_L_ros`) into
 * the Three.js Y-up conjugated basis `R * T_L_ros * R^-1`, matching `rosTransformToThreeMatrix`.
 */
export function conjugateGltfRosLinkMatrix(matrixWorld: THREE.Matrix4): THREE.Matrix4 {
  return matrixWorld.clone().multiply(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);
}

/**
 * Extracts named link transforms from a loaded GLB scene graph.
 * When the GLB contains a `ros_z_up_to_gltf_y_up` root wrapper or declares
 * `coordinate_system === "gltf_y_up"`, each named link's `matrixWorld` (`R * T_L_ros`)
 * is right-multiplied by `R^-1` (`rotX(+90 deg)`) so child frames and `gltf_y_up` sub-rigs
 * compose cleanly without double-rotation.
 */
export function extractGlbLinkTransforms(
  glbRoot: THREE.Object3D,
  coordinateSystem?: 'gltf_y_up' | 'ros_z_up',
): Map<string, THREE.Matrix4> {
  glbRoot.updateMatrixWorld(true);

  let hasRosWrapper = false;
  glbRoot.traverse((child) => {
    if (child.name === 'ros_z_up_to_gltf_y_up') {
      hasRosWrapper = true;
    }
  });

  const shouldConjugate = hasRosWrapper || coordinateSystem === 'gltf_y_up';
  const linkTransforms = new Map<string, THREE.Matrix4>();

  glbRoot.traverse((child) => {
    const nodeName = child.name.trim();
    if (!nodeName || nodeName === 'ros_z_up_to_gltf_y_up' || child === glbRoot) {
      return;
    }
    if (linkTransforms.has(nodeName)) {
      return;
    }
    const mat = shouldConjugate
      ? conjugateGltfRosLinkMatrix(child.matrixWorld)
      : child.matrixWorld.clone();
    linkTransforms.set(nodeName, mat);
  });

  return linkTransforms;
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
