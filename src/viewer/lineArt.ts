import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { rosSizeToThreeSize, rosTransformToThreeMatrix } from '../spec/coords';
import type { PrimitiveBodySpec, PrimitiveShapeSpec, RigSpec, Vec3 } from '../spec/types';
import type { ThemePalette } from '../shared/theme';

export type RigHighlightState = 'normal' | 'highlighted' | 'dimmed';

export interface LineArtRigVisual {
  group: THREE.Group;
  pickMeshes: THREE.Mesh[];
  linkTransforms: Map<string, THREE.Matrix4>;
  applyStyle: (palette: ThemePalette, state: RigHighlightState) => void;
  setOutlineWorldWidth: (worldWidth: number) => void;
  dispose: () => void;
}

const OUTLINE_VERTEX_SHADER = `
  attribute vec3 aSmoothNormal;
  uniform float uOutlineWidth;
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vec3 viewNormal = normalize(normalMatrix * aSmoothNormal);
    mvPosition.xy += viewNormal.xy * uOutlineWidth;
    mvPosition.z -= uOutlineWidth * 0.22;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const OUTLINE_FRAGMENT_SHADER = `
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    gl_FragColor = vec4(uColor, uOpacity);
  }
`;

/**
 * Computes angle-weighted smooth vertex normals averaged across vertices sharing
 * the same 3D position so BackSide silhouette extrusion remains watertight at
 * sharp box and cylinder corners.
 */
export function attachSmoothNormals(geometry: THREE.BufferGeometry): void {
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) return;

  const index = geometry.getIndex();
  const accum = new Map<string, THREE.Vector3>();
  const keys = new Array<string>(posAttr.count);

  for (let i = 0; i < posAttr.count; i++) {
    const k = `${Math.round(posAttr.getX(i) * 1e4)},${Math.round(posAttr.getY(i) * 1e4)},${Math.round(posAttr.getZ(i) * 1e4)}`;
    keys[i] = k;
    if (!accum.has(k)) {
      accum.set(k, new THREE.Vector3());
    }
  }

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const eAB = new THREE.Vector3();
  const eAC = new THREE.Vector3();
  const eBA = new THREE.Vector3();
  const eBC = new THREE.Vector3();
  const eCA = new THREE.Vector3();
  const eCB = new THREE.Vector3();
  const faceNormal = new THREE.Vector3();

  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);
  for (let t = 0; t < triCount; t++) {
    const iA = index ? index.getX(t * 3) : t * 3;
    const iB = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const iC = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    vA.fromBufferAttribute(posAttr, iA);
    vB.fromBufferAttribute(posAttr, iB);
    vC.fromBufferAttribute(posAttr, iC);

    eAB.subVectors(vB, vA);
    eAC.subVectors(vC, vA);
    faceNormal.crossVectors(eAB, eAC);
    if (faceNormal.lengthSq() < 1e-14) continue;
    faceNormal.normalize();

    eAB.normalize();
    eAC.normalize();
    const angleA = Math.acos(THREE.MathUtils.clamp(eAB.dot(eAC), -1, 1));

    eBA.subVectors(vA, vB).normalize();
    eBC.subVectors(vC, vB).normalize();
    const angleB = Math.acos(THREE.MathUtils.clamp(eBA.dot(eBC), -1, 1));

    eCA.subVectors(vA, vC).normalize();
    eCB.subVectors(vB, vC).normalize();
    const angleC = Math.acos(THREE.MathUtils.clamp(eCA.dot(eCB), -1, 1));

    accum.get(keys[iA]!)!.addScaledVector(faceNormal, angleA);
    accum.get(keys[iB]!)!.addScaledVector(faceNormal, angleB);
    accum.get(keys[iC]!)!.addScaledVector(faceNormal, angleC);
  }

  const smoothArray = new Float32Array(posAttr.count * 3);
  const existingNormal = geometry.getAttribute('normal');
  for (let i = 0; i < posAttr.count; i++) {
    const sum = accum.get(keys[i]!)!;
    if (sum.lengthSq() > 1e-12) {
      const n = sum.clone().normalize();
      smoothArray[i * 3] = n.x;
      smoothArray[i * 3 + 1] = n.y;
      smoothArray[i * 3 + 2] = n.z;
    } else if (existingNormal) {
      smoothArray[i * 3] = existingNormal.getX(i);
      smoothArray[i * 3 + 1] = existingNormal.getY(i);
      smoothArray[i * 3 + 2] = existingNormal.getZ(i);
    } else {
      smoothArray[i * 3 + 1] = 1;
    }
  }

  geometry.setAttribute('aSmoothNormal', new THREE.BufferAttribute(smoothArray, 3));
}

interface LegacyFlatPrimitiveBody {
  kind: 'box' | 'cylinder' | 'sphere' | 'capsule';
  size?: Vec3;
  radius?: number;
  height?: number;
  length?: number;
  xyz?: Vec3;
  rpy_deg?: Vec3;
  name?: string;
  link?: string;
  visual?: boolean;
}

const ROS_TO_GLTF_WRAPPER_NAME = 'ros_z_up_to_gltf_y_up';
const GLTF_TO_ROS_ROT_X = new THREE.Matrix4().makeRotationX(Math.PI / 2);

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
 * Extracts a named GLB link's world transform in Three.js Y-up conjugated basis (`C * T_ros * C^-1`).
 *
 * - Legacy wrapped exports place links under `ros_z_up_to_gltf_y_up` (`Rx(-90 deg)` = `C`),
 *   so `node.matrixWorld = C * T_ros`; right-multiplying by `C^-1 = Rx(+90 deg)` yields the
 *   pure Three.js Y-up basis expected by `computeFrameTransformsThree` and sub-rig mounts.
 * - Pure glTF 2.0 Y-up conjugated exports have no such wrapper ancestor, so `node.matrixWorld`
 *   is already `C * T_ros * C^-1` and is used directly with zero extra rotation.
 */
function extractGlbLinkTransform(node: THREE.Object3D): THREE.Matrix4 {
  const mat = node.matrixWorld.clone();
  if (hasAncestorNamed(node, ROS_TO_GLTF_WRAPPER_NAME)) {
    mat.multiply(GLTF_TO_ROS_ROT_X);
  }
  return mat;
}

function resolveBodyShape(
  body: PrimitiveBodySpec | LegacyFlatPrimitiveBody,
): PrimitiveShapeSpec | null {
  if ('shape' in body && body.shape) {
    return body.shape;
  }
  const flat = body as LegacyFlatPrimitiveBody;
  switch (flat.kind) {
    case 'box':
      return flat.size ? { kind: 'box', size: flat.size } : null;
    case 'cylinder': {
      const height = flat.height ?? flat.length;
      return flat.radius !== undefined && height !== undefined
        ? { kind: 'cylinder', radius: flat.radius, height }
        : null;
    }
    case 'sphere':
      return flat.radius !== undefined ? { kind: 'sphere', radius: flat.radius } : null;
    case 'capsule': {
      const height = flat.height ?? flat.length;
      return flat.radius !== undefined && height !== undefined
        ? { kind: 'capsule', radius: flat.radius, height }
        : null;
    }
    default:
      return null;
  }
}

function createPrimitiveShapeGeometry(shape: PrimitiveShapeSpec): THREE.BufferGeometry {
  switch (shape.kind) {
    case 'box': {
      const [sx, sy, sz] = rosSizeToThreeSize(shape.size);
      return new THREE.BoxGeometry(sx, sy, sz);
    }
    case 'cylinder':
      // ROS +Z axis maps to Three.js +Y axis, which matches CylinderGeometry default
      return new THREE.CylinderGeometry(shape.radius, shape.radius, shape.height, 28, 1);
    case 'sphere':
      return new THREE.SphereGeometry(shape.radius, 22, 16);
    case 'capsule': {
      const straightLength = Math.max(0.001, shape.height - 2 * shape.radius);
      return new THREE.CapsuleGeometry(shape.radius, straightLength, 8, 20);
    }
  }
}

interface LineArtMaterialSet {
  fillMat: THREE.MeshBasicMaterial;
  hullMat: THREE.ShaderMaterial;
  edgeMat: THREE.LineBasicMaterial;
}

function createLineArtMaterials(
  palette: ThemePalette,
  isSubRig: boolean,
): LineArtMaterialSet {
  const strokeHex = isSubRig ? palette.tealHex : palette.inkHex;

  const fillMat = new THREE.MeshBasicMaterial({
    color: palette.bgHex,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const hullMat = new THREE.ShaderMaterial({
    vertexShader: OUTLINE_VERTEX_SHADER,
    fragmentShader: OUTLINE_FRAGMENT_SHADER,
    side: THREE.BackSide,
    transparent: false,
    depthWrite: true,
    uniforms: {
      uOutlineWidth: { value: 0.0035 },
      uColor: { value: new THREE.Color(strokeHex) },
      uOpacity: { value: 1.0 },
    },
  });

  const edgeMat = new THREE.LineBasicMaterial({
    color: strokeHex,
    transparent: false,
    opacity: 1.0,
  });

  return { fillMat, hullMat, edgeMat };
}

function addLineArtMeshParts(
  parent: THREE.Object3D,
  geometry: THREE.BufferGeometry,
  mats: LineArtMaterialSet,
  rigId: string,
  pickMeshes: THREE.Mesh[],
  disposables: Array<{ dispose(): void }>,
  edgeThresholdDeg = 20,
  linkName?: string,
): void {
  attachSmoothNormals(geometry);
  disposables.push(geometry);

  const fillMesh = new THREE.Mesh(geometry, mats.fillMat);
  fillMesh.userData.rigId = rigId;
  if (linkName) {
    fillMesh.userData.linkName = linkName;
    fillMesh.name = linkName;
  }
  parent.add(fillMesh);
  pickMeshes.push(fillMesh);

  const hullMesh = new THREE.Mesh(geometry, mats.hullMat);
  hullMesh.renderOrder = -1;
  parent.add(hullMesh);

  const edgesGeo = new THREE.EdgesGeometry(geometry, edgeThresholdDeg);
  if (edgesGeo.attributes.position && edgesGeo.attributes.position.count > 0) {
    disposables.push(edgesGeo);
    const edgesLines = new THREE.LineSegments(edgesGeo, mats.edgeMat);
    edgesLines.renderOrder = 2;
    parent.add(edgesLines);
  } else {
    edgesGeo.dispose();
  }
}

function resolveGlbLinkName(
  node: THREE.Object3D,
  glbRoot: THREE.Object3D,
  knownLinks?: ReadonlySet<string>,
): string | undefined {
  if (knownLinks && knownLinks.size > 0) {
    let cur: THREE.Object3D | null = node;
    while (cur) {
      const name = cur.name.trim();
      if (name && knownLinks.has(name)) {
        return name;
      }
      if (cur === glbRoot) break;
      cur = cur.parent;
    }
  }

  let cur: THREE.Object3D | null = node;
  while (cur) {
    const name = cur.name.trim();
    if (name && name !== ROS_TO_GLTF_WRAPPER_NAME && cur !== glbRoot) {
      return name;
    }
    if (cur === glbRoot) break;
    cur = cur.parent;
  }

  const rootName = glbRoot.name.trim();
  return rootName.length > 0 ? rootName : undefined;
}

export interface BuildLineArtOptions {
  glbCache?: Map<string, Promise<THREE.Object3D>>;
}

function loadGlbGeometries(
  url: string,
  glbCache?: Map<string, Promise<THREE.Object3D>>,
): Promise<THREE.Object3D> {
  if (glbCache) {
    const cached = glbCache.get(url);
    if (cached) {
      return cached.then((scene) => scene.clone(true));
    }
  }
  const promise = new Promise<THREE.Object3D>((resolve, reject) => {
    const loader = new GLTFLoader();
    loader.load(
      url,
      (gltf) => resolve(gltf.scene),
      undefined,
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
  if (glbCache) {
    glbCache.set(url, promise);
    promise.catch(() => {
      glbCache.delete(url);
    });
    return promise.then((scene) => scene.clone(true));
  }
  return promise;
}

export async function buildLineArtRigVisual(
  spec: RigSpec,
  rigId: string,
  isSubRig: boolean,
  palette: ThemePalette,
  options?: BuildLineArtOptions,
): Promise<LineArtRigVisual> {
  const group = new THREE.Group();
  group.name = `rig:${spec.name}`;
  const pickMeshes: THREE.Mesh[] = [];
  const linkTransforms = new Map<string, THREE.Matrix4>();
  const disposables: Array<{ dispose(): void }> = [];
  const mats = createLineArtMaterials(palette, isSubRig);
  disposables.push(mats.fillMat, mats.hullMat, mats.edgeMat);

  const knownLinkList = [
    ...(spec.links ?? []),
    ...(spec.assets?.link_nodes ?? []),
  ];
  const knownLinks = knownLinkList.length > 0 ? new Set(knownLinkList) : undefined;
  let builtFromGlb = false;

  if (spec.assets?.glb) {
    try {
      const glbRoot = await loadGlbGeometries(spec.assets.glb, options?.glbCache);
      glbRoot.updateMatrixWorld(true);
      const glbLinkTransforms = new Map<string, THREE.Matrix4>();
      glbRoot.traverse((child) => {
        const nodeName = child.name.trim();
        if (
          nodeName.length > 0 &&
          nodeName !== ROS_TO_GLTF_WRAPPER_NAME &&
          !glbLinkTransforms.has(nodeName)
        ) {
          glbLinkTransforms.set(nodeName, extractGlbLinkTransform(child));
        }
        if ((child as THREE.Mesh).isMesh) {
          const srcMesh = child as THREE.Mesh;
          if (!srcMesh.geometry) return;
          const bakedGeo = srcMesh.geometry.clone();
          bakedGeo.applyMatrix4(srcMesh.matrixWorld);
          const linkName = resolveGlbLinkName(srcMesh, glbRoot, knownLinks);
          addLineArtMeshParts(
            group,
            bakedGeo,
            mats,
            rigId,
            pickMeshes,
            disposables,
            22,
            linkName,
          );
          builtFromGlb = true;
        }
      });
      if (builtFromGlb) {
        for (const [linkName, mat] of glbLinkTransforms) {
          linkTransforms.set(linkName, mat);
        }
      }
    } catch {
      builtFromGlb = false;
    }
  }

  if (!builtFromGlb && spec.base.kind === 'primitives' && spec.base.bodies.length > 0) {
    for (const body of spec.base.bodies) {
      if (body.visual === false) continue;
      const shape = resolveBodyShape(body);
      if (!shape) continue;

      const geo = createPrimitiveShapeGeometry(shape);
      const bodyGroup = new THREE.Group();
      const bodyName = body.name?.trim() || shape.name?.trim() || undefined;
      const linkTag = bodyName || body.link?.trim() || undefined;
      if (bodyName) bodyGroup.name = bodyName;

      const mat = rosTransformToThreeMatrix(body.xyz ?? [0, 0, 0], body.rpy_deg ?? [0, 0, 0]);
      if (shape.xyz || shape.rpy_deg) {
        mat.multiply(rosTransformToThreeMatrix(shape.xyz ?? [0, 0, 0], shape.rpy_deg ?? [0, 0, 0]));
      }
      bodyGroup.matrixAutoUpdate = false;
      bodyGroup.matrix.copy(mat);
      bodyGroup.matrixWorldNeedsUpdate = true;

      if (bodyName && !linkTransforms.has(bodyName)) {
        linkTransforms.set(bodyName, mat.clone());
      }

      addLineArtMeshParts(
        bodyGroup,
        geo,
        mats,
        rigId,
        pickMeshes,
        disposables,
        20,
        linkTag,
      );
      group.add(bodyGroup);
    }
  } else if (!builtFromGlb) {
    // Fallback CAD bounding block when neither GLB nor primitives are supplied
    const fallbackGeo = new THREE.BoxGeometry(0.32, 0.16, 0.22);
    addLineArtMeshParts(group, fallbackGeo, mats, rigId, pickMeshes, disposables, 20);
  }

  let currentOutlineWidth = 0.0035;
  let currentState: RigHighlightState = 'normal';

  const applyStyle = (nextPalette: ThemePalette, state: RigHighlightState) => {
    currentState = state;
    mats.fillMat.color.setHex(nextPalette.bgHex);

    let strokeHex: number;
    if (state === 'dimmed') {
      strokeHex = isSubRig ? nextPalette.dimTealHex : nextPalette.dimInkHex;
    } else {
      strokeHex = isSubRig ? nextPalette.tealHex : nextPalette.inkHex;
    }

    (mats.hullMat.uniforms.uColor!.value as THREE.Color).setHex(strokeHex);
    mats.edgeMat.color.setHex(strokeHex);
    mats.hullMat.uniforms.uOutlineWidth!.value =
      state === 'highlighted' ? currentOutlineWidth * 1.32 : currentOutlineWidth;
  };

  const setOutlineWorldWidth = (worldWidth: number) => {
    currentOutlineWidth = worldWidth;
    mats.hullMat.uniforms.uOutlineWidth!.value =
      currentState === 'highlighted' ? worldWidth * 1.32 : worldWidth;
  };

  const dispose = () => {
    for (const item of disposables) {
      item.dispose();
    }
  };

  return {
    group,
    pickMeshes,
    linkTransforms,
    applyStyle,
    setOutlineWorldWidth,
    dispose,
  };
}
