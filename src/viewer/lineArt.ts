import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  extractGlbLinkParents,
  extractGlbLinkTransforms,
  ROS_TO_GLTF_WRAPPER_NAME,
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosPosToThree,
  rosSizeToThreeSize,
  rosTransformToThreeMatrix,
} from '../spec/coords';
import type {
  JointSpec,
  PrimitiveBodySpec,
  PrimitiveShapeSpec,
  RigSpec,
  Vec3,
} from '../spec/types';
import type { ThemePalette } from '../shared/theme';

export type RigHighlightState = 'normal' | 'highlighted' | 'dimmed' | 'ghosted';

export type RigRenderStyle = 'muted' | 'clay' | 'rim' | 'silk' | 'ink';

export const RIG_RENDER_STYLES: readonly RigRenderStyle[] = [
  'muted',
  'clay',
  'rim',
  'silk',
  'ink',
];

export const DEFAULT_RIG_RENDER_STYLE: RigRenderStyle = 'muted';

export function parseRigRenderStyle(raw: string | null | undefined): RigRenderStyle | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'muted' ||
    normalized === 'clay' ||
    normalized === 'rim' ||
    normalized === 'silk' ||
    normalized === 'ink'
  ) {
    return normalized;
  }
  return undefined;
}

export interface StudioLightingRig {
  group: THREE.Group;
  hemiLight: THREE.HemisphereLight;
  keyLight: THREE.DirectionalLight;
  rimLight: THREE.DirectionalLight;
  updatePalette: (palette: ThemePalette) => void;
  dispose: () => void;
}

function mixPaletteColor(hexA: number, hexB: number, t: number): THREE.Color {
  return new THREE.Color(hexA).lerp(new THREE.Color(hexB), t);
}

/**
 * Creates a calm 3-point CAD studio lighting rig (soft hemisphere + gentle directional key +
 * subtle back-left rim light) derived strictly from ThemePalette tokens (zero hardcoded hexes).
 */
export function createStudioLightingRig(palette: ThemePalette): StudioLightingRig {
  const group = new THREE.Group();
  group.name = 'studio:lighting_rig';

  const hemiLight = new THREE.HemisphereLight(palette.text1Hex, palette.bg2Hex, 1.0);
  hemiLight.position.set(0, 6, 0);
  group.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(palette.text1Hex, 1.0);
  keyLight.position.set(3.2, 5.0, 3.8);
  group.add(keyLight);

  const rimLight = new THREE.DirectionalLight(palette.text2Hex, 0.5);
  rimLight.position.set(-3.4, 2.6, -3.2);
  group.add(rimLight);

  const updatePalette = (nextPalette: ThemePalette) => {
    const isLight = nextPalette.theme === 'light';
    // Neutral studio white derived from canonical tokens:
    // dark.text1 (#ecebe6 warm off-white) / light.bg0 (#ffffff pure white)
    const neutralLight = isLight ? nextPalette.bg0Hex : nextPalette.text1Hex;
    const skyColor = isLight
      ? mixPaletteColor(nextPalette.bg0Hex, nextPalette.bg1Hex, 0.2)
      : mixPaletteColor(nextPalette.text1Hex, nextPalette.text2Hex, 0.15);
    const groundColor = isLight
      ? mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.6)
      : mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg3Hex, 0.55);
    const rimColor = isLight
      ? mixPaletteColor(nextPalette.bg0Hex, nextPalette.border2Hex, 0.25)
      : mixPaletteColor(nextPalette.text1Hex, nextPalette.text2Hex, 0.35);

    hemiLight.color.copy(skyColor);
    hemiLight.groundColor.copy(groundColor);
    hemiLight.intensity = isLight ? 1.15 : 1.05;

    keyLight.color.setHex(neutralLight);
    keyLight.intensity = isLight ? 1.05 : 1.25;

    rimLight.color.copy(rimColor);
    rimLight.intensity = isLight ? 0.45 : 0.65;
  };

  updatePalette(palette);

  const dispose = () => {
    hemiLight.dispose();
    keyLight.dispose();
    rimLight.dispose();
  };

  return { group, hemiLight, keyLight, rimLight, updatePalette, dispose };
}

export interface LineArtRigVisual {
  group: THREE.Group;
  pickMeshes: THREE.Mesh[];
  linkTransforms: Map<string, THREE.Matrix4>;
  linkParents: Map<string, string>;
  applyStyle: (
    palette: ThemePalette,
    state: RigHighlightState,
    renderStyle?: RigRenderStyle,
  ) => void;
  setRenderStyle: (renderStyle: RigRenderStyle) => void;
  getRenderStyle: () => RigRenderStyle;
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

const FRESNEL_RIM_VERTEX_SHADER = `
  attribute vec3 aSmoothNormal;
  varying vec3 vViewNormal;
  varying vec3 vSmoothViewNormal;
  varying vec3 vViewDir;
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewNormal = normalize(normalMatrix * normal);
    vSmoothViewNormal = normalize(normalMatrix * aSmoothNormal);
    // Orthographic (projectionMatrix[3][3] == 1.0) & perspective-safe view vector toward camera
    bool isOrtho = projectionMatrix[3][3] > 0.5;
    vViewDir = normalize(isOrtho ? vec3(0.0, 0.0, 1.0) : -mvPosition.xyz);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FRESNEL_RIM_FRAGMENT_SHADER = `
  uniform vec3 uBodyColor;
  uniform vec3 uShadeColor;
  uniform vec3 uRimColor;
  uniform float uRimPower;
  uniform float uRimStrength;
  uniform float uBodyOpacity;
  uniform float uRimOpacity;
  uniform float uOpacity;
  varying vec3 vViewNormal;
  varying vec3 vSmoothViewNormal;
  varying vec3 vViewDir;
  void main() {
    vec3 nFlat = normalize(vViewNormal);
    vec3 nSmooth = normalize(vSmoothViewNormal);
    vec3 nShade = normalize(mix(nFlat, nSmooth, 0.55));
    vec3 v = normalize(vViewDir);
    if (!gl_FrontFacing) {
      nShade = -nShade;
      nSmooth = -nSmooth;
    }

    vec3 keyDir = normalize(vec3(0.45, 0.72, 0.52));
    float ndl = dot(nShade, keyDir) * 0.5 + 0.5;
    float hemi = nShade.y * 0.5 + 0.5;
    vec3 baseCol = mix(uShadeColor, uBodyColor, clamp(ndl * 0.65 + hemi * 0.35, 0.0, 1.0));

    float ndv = clamp(abs(dot(nSmooth, v)), 0.0, 1.0);
    float fresnel = pow(1.0 - ndv, uRimPower) * uRimStrength;
    vec3 finalCol = mix(baseCol, uRimColor, clamp(fresnel, 0.0, 1.0));

    float alpha = mix(uBodyOpacity, uRimOpacity, clamp(fresnel, 0.0, 1.0));
    gl_FragColor = vec4(finalCol, clamp(alpha * uOpacity, 0.0, 1.0));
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

function evaluateJointLocalTransformThree(
  joint: JointSpec,
  q: number,
): THREE.Matrix4 {
  const originMat = rosTransformToThreeMatrix(joint.xyz, joint.rpy_deg);
  if (joint.joint_type === 'fixed' || q === 0 || !Number.isFinite(q)) {
    return originMat;
  }

  const rawAxis: Vec3 = joint.axis ?? [1, 0, 0];
  if (joint.joint_type === 'revolute' || joint.joint_type === 'continuous') {
    const axisThree = rosPosToThree(rawAxis);
    if (axisThree.lengthSq() > 1e-12) {
      axisThree.normalize();
      const rotQuat = new THREE.Quaternion().setFromAxisAngle(axisThree, q);
      const motionMat = new THREE.Matrix4().makeRotationFromQuaternion(rotQuat);
      originMat.multiply(motionMat);
    }
    return originMat;
  }

  if (joint.joint_type === 'prismatic') {
    const axisThree = rosPosToThree(rawAxis);
    const transMat = new THREE.Matrix4().makeTranslation(
      axisThree.x * q,
      axisThree.y * q,
      axisThree.z * q,
    );
    originMat.multiply(transMat);
    return originMat;
  }

  return originMat;
}

/**
 * Evaluates forward kinematics for `spec.base.joints` (with optional `spec.pose` joint values)
 * starting from `spec.root_link`, populating Three.js Y-up conjugated transforms for every
 * kinematic link in `spec.base.joints` and `spec.base.links`.
 */
export function computePrimitiveLinkTransforms(spec: RigSpec): Map<string, THREE.Matrix4> {
  const linkTransforms = new Map<string, THREE.Matrix4>();
  linkTransforms.set(spec.root_link, new THREE.Matrix4().identity());

  if (spec.base.kind !== 'primitives') {
    return linkTransforms;
  }

  const pose = spec.pose ?? {};
  const pending: JointSpec[] = [...(spec.base.joints ?? [])];
  let madeProgress = true;

  while (pending.length > 0 && madeProgress) {
    madeProgress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const joint = pending[i]!;
      const parentMat = linkTransforms.get(joint.parent);
      if (parentMat) {
        const q = pose[joint.name] ?? 0;
        const localMat = evaluateJointLocalTransformThree(joint, q);
        linkTransforms.set(joint.child, parentMat.clone().multiply(localMat));
        pending.splice(i, 1);
        madeProgress = true;
      }
    }
  }

  // Fallback for disconnected joints whose parent is not reachable from root_link
  for (const joint of pending) {
    const parentMat = linkTransforms.get(joint.parent) ?? new THREE.Matrix4().identity();
    const q = pose[joint.name] ?? 0;
    const localMat = evaluateJointLocalTransformThree(joint, q);
    linkTransforms.set(joint.child, parentMat.clone().multiply(localMat));
  }

  if (spec.base.links) {
    for (const linkName of spec.base.links) {
      const trimmed = linkName.trim();
      if (trimmed && !linkTransforms.has(trimmed)) {
        linkTransforms.set(trimmed, new THREE.Matrix4().identity());
      }
    }
  }

  return linkTransforms;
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
  shadedMat: THREE.MeshStandardMaterial;
  inkFillMat: THREE.MeshBasicMaterial;
  rimMat: THREE.ShaderMaterial;
  hullMat: THREE.ShaderMaterial;
  softEdgeMat: THREE.LineBasicMaterial;
  silkEdgeMat: THREE.LineBasicMaterial;
  inkEdgeMat: THREE.LineBasicMaterial;
}

interface LineArtMeshCollections {
  fillMeshes: THREE.Mesh[];
  hullMeshes: THREE.Mesh[];
  softEdgeLines: THREE.LineSegments[];
  silkEdgeLines: THREE.LineSegments[];
  inkEdgeLines: THREE.LineSegments[];
}

function createLineArtMaterials(palette: ThemePalette): LineArtMaterialSet {
  const strokeHex = palette.rigHex;

  const shadedMat = new THREE.MeshStandardMaterial({
    color: mixPaletteColor(palette.bg2Hex, palette.bg3Hex, 0.55),
    roughness: 0.85,
    metalness: 0.04,
    flatShading: false,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const inkFillMat = new THREE.MeshBasicMaterial({
    color: palette.bg0Hex,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const rimMat = new THREE.ShaderMaterial({
    vertexShader: FRESNEL_RIM_VERTEX_SHADER,
    fragmentShader: FRESNEL_RIM_FRAGMENT_SHADER,
    transparent: false,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    uniforms: {
      uBodyColor: { value: mixPaletteColor(palette.bg2Hex, palette.bg3Hex, 0.45) },
      uShadeColor: { value: new THREE.Color(palette.bg1Hex) },
      uRimColor: { value: mixPaletteColor(palette.text2Hex, palette.text1Hex, 0.45) },
      uRimPower: { value: 2.6 },
      uRimStrength: { value: 0.72 },
      uBodyOpacity: { value: 1.0 },
      uRimOpacity: { value: 1.0 },
      uOpacity: { value: 1.0 },
    },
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

  const softEdgeMat = new THREE.LineBasicMaterial({
    color: palette.text3Hex,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
  });

  const silkEdgeMat = new THREE.LineBasicMaterial({
    color: palette.border3Hex,
    transparent: true,
    opacity: 0.2,
    depthWrite: false,
  });

  const inkEdgeMat = new THREE.LineBasicMaterial({
    color: strokeHex,
    transparent: false,
    opacity: 1.0,
    depthWrite: true,
  });

  return { shadedMat, inkFillMat, rimMat, hullMat, softEdgeMat, silkEdgeMat, inkEdgeMat };
}

function addLineArtMeshParts(
  parent: THREE.Object3D,
  geometry: THREE.BufferGeometry,
  mats: LineArtMaterialSet,
  collections: LineArtMeshCollections,
  rigId: string,
  pickMeshes: THREE.Mesh[],
  disposables: Array<{ dispose(): void }>,
  edgeThresholdDeg = 20,
  linkName?: string,
): void {
  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }
  attachSmoothNormals(geometry);
  disposables.push(geometry);

  const fillMesh = new THREE.Mesh(geometry, mats.shadedMat);
  fillMesh.userData.rigId = rigId;
  fillMesh.userData.partRole = 'fill';
  if (linkName) {
    fillMesh.userData.linkName = linkName;
    fillMesh.name = linkName;
  }
  parent.add(fillMesh);
  pickMeshes.push(fillMesh);
  collections.fillMeshes.push(fillMesh);

  const hullMesh = new THREE.Mesh(geometry, mats.hullMat);
  hullMesh.userData.partRole = 'hull';
  hullMesh.renderOrder = -1;
  parent.add(hullMesh);
  collections.hullMeshes.push(hullMesh);

  // Soft muted creases (~34 deg)
  const softEdgesGeo = new THREE.EdgesGeometry(geometry, 34);
  if (softEdgesGeo.attributes.position && softEdgesGeo.attributes.position.count > 0) {
    disposables.push(softEdgesGeo);
    const softLines = new THREE.LineSegments(softEdgesGeo, mats.softEdgeMat);
    softLines.userData.partRole = 'edges_soft';
    softLines.renderOrder = 2;
    parent.add(softLines);
    collections.softEdgeLines.push(softLines);
  } else {
    softEdgesGeo.dispose();
  }

  // Ultra-quiet silk hairline creases (~38 deg)
  const silkEdgesGeo = new THREE.EdgesGeometry(geometry, 38);
  if (silkEdgesGeo.attributes.position && silkEdgesGeo.attributes.position.count > 0) {
    disposables.push(silkEdgesGeo);
    const silkLines = new THREE.LineSegments(silkEdgesGeo, mats.silkEdgeMat);
    silkLines.userData.partRole = 'edges_silk';
    silkLines.renderOrder = 2;
    parent.add(silkLines);
    collections.silkEdgeLines.push(silkLines);
  } else {
    silkEdgesGeo.dispose();
  }

  // Legacy crisp ink creases (20-22 deg)
  const inkEdgesGeo = new THREE.EdgesGeometry(geometry, edgeThresholdDeg);
  if (inkEdgesGeo.attributes.position && inkEdgesGeo.attributes.position.count > 0) {
    disposables.push(inkEdgesGeo);
    const inkLines = new THREE.LineSegments(inkEdgesGeo, mats.inkEdgeMat);
    inkLines.userData.partRole = 'edges_ink';
    inkLines.renderOrder = 2;
    parent.add(inkLines);
    collections.inkEdgeLines.push(inkLines);
  } else {
    inkEdgesGeo.dispose();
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
  /** When true, sub-rigs render in neutral `palette.inkHex` instead of teal sub-rig accenting. */
  uniformColor?: boolean;
  /** Initial 3D rendering style (defaults to `'muted'`). */
  renderStyle?: RigRenderStyle;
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
  const linkParents = new Map<string, string>();
  const disposables: Array<{ dispose(): void }> = [];
  // Per #362 §5 & #363: all 3D rigs (root + mounted sub-rigs, across Studio and RigViewer)
  // render in canonical neutral `text1` (`palette.rigHex`).
  void isSubRig;
  const mats = createLineArtMaterials(palette);
  disposables.push(
    mats.shadedMat,
    mats.inkFillMat,
    mats.rimMat,
    mats.hullMat,
    mats.softEdgeMat,
    mats.silkEdgeMat,
    mats.inkEdgeMat,
  );
  const collections: LineArtMeshCollections = {
    fillMeshes: [],
    hullMeshes: [],
    softEdgeLines: [],
    silkEdgeLines: [],
    inkEdgeLines: [],
  };

  const knownLinkList = [
    ...(spec.links ?? []),
    ...(spec.assets?.link_nodes ?? []),
  ];
  const knownLinks = knownLinkList.length > 0 ? new Set(knownLinkList) : undefined;
  let builtFromGlb = false;

  if (spec.assets?.glb) {
    try {
      const glbRoot = await loadGlbGeometries(spec.assets.glb, options?.glbCache);
      const coordinateSystem = spec.assets.coordinate_system;
      const isRosZUp = coordinateSystem === 'ros_z_up';
      glbRoot.updateMatrixWorld(true);
      const glbLinkTransforms = extractGlbLinkTransforms(glbRoot, coordinateSystem);
      const glbLinkParents = extractGlbLinkParents(glbRoot, knownLinks);
      glbRoot.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const srcMesh = child as THREE.Mesh;
          if (!srcMesh.geometry) return;
          const bakedGeo = srcMesh.geometry.clone();
          bakedGeo.applyMatrix4(srcMesh.matrixWorld);
          if (isRosZUp) {
            bakedGeo.applyMatrix4(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
          }
          const linkName = resolveGlbLinkName(srcMesh, glbRoot, knownLinks);
          addLineArtMeshParts(
            group,
            bakedGeo,
            mats,
            collections,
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
        for (const [childName, parentName] of glbLinkParents) {
          linkParents.set(childName, parentName);
        }
      }
    } catch {
      builtFromGlb = false;
    }
  }

  if (!builtFromGlb && spec.base.kind === 'primitives') {
    const primitiveLinkTransforms = computePrimitiveLinkTransforms(spec);
    for (const [linkName, mat] of primitiveLinkTransforms) {
      linkTransforms.set(linkName, mat);
    }
    if (spec.base.joints) {
      for (const joint of spec.base.joints) {
        if (joint.child && joint.parent && joint.child !== joint.parent) {
          linkParents.set(joint.child, joint.parent);
        }
      }
    }

    if (spec.base.bodies.length > 0) {
      for (const body of spec.base.bodies) {
        if (body.visual === false) continue;
        const shape = resolveBodyShape(body);
        if (!shape) continue;

        const geo = createPrimitiveShapeGeometry(shape);
        const bodyGroup = new THREE.Group();
        const bodyName = body.name?.trim() || shape.name?.trim() || undefined;
        const owningLink = body.link?.trim() || undefined;
        const linkTag = bodyName || owningLink || undefined;
        if (bodyName) bodyGroup.name = bodyName;

        const linkMat =
          (owningLink ? linkTransforms.get(owningLink) : undefined)?.clone() ??
          new THREE.Matrix4().identity();
        const bodyLocalMat = rosTransformToThreeMatrix(
          body.xyz ?? [0, 0, 0],
          body.rpy_deg ?? [0, 0, 0],
        );
        if (shape.xyz || shape.rpy_deg) {
          bodyLocalMat.multiply(
            rosTransformToThreeMatrix(shape.xyz ?? [0, 0, 0], shape.rpy_deg ?? [0, 0, 0]),
          );
        }
        const mat = linkMat.multiply(bodyLocalMat);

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
          collections,
          rigId,
          pickMeshes,
          disposables,
          20,
          linkTag,
        );
        group.add(bodyGroup);
      }
    } else {
      // Fallback CAD bounding block when primitives base has no bodies
      const fallbackGeo = new THREE.BoxGeometry(0.32, 0.16, 0.22);
      addLineArtMeshParts(
        group,
        fallbackGeo,
        mats,
        collections,
        rigId,
        pickMeshes,
        disposables,
        20,
      );
    }
  } else if (!builtFromGlb) {
    // Fallback CAD bounding block when neither GLB nor primitives are supplied
    const fallbackGeo = new THREE.BoxGeometry(0.32, 0.16, 0.22);
    addLineArtMeshParts(
      group,
      fallbackGeo,
      mats,
      collections,
      rigId,
      pickMeshes,
      disposables,
      20,
    );
  }

  let currentOutlineWidth = 0.0035;
  let currentState: RigHighlightState = 'normal';
  let currentPalette: ThemePalette = palette;
  let currentRenderStyle: RigRenderStyle = options?.renderStyle ?? DEFAULT_RIG_RENDER_STYLE;

  const setGroupVisibility = (objs: THREE.Object3D[], visible: boolean) => {
    for (const obj of objs) {
      obj.visible = visible;
    }
  };

  const setFillMaterial = (mat: THREE.Material) => {
    for (const mesh of collections.fillMeshes) {
      if (mesh.material !== mat) {
        mesh.material = mat;
      }
    }
  };

  const applyStyle = (
    nextPalette: ThemePalette,
    state: RigHighlightState,
    renderStyle?: RigRenderStyle,
  ) => {
    currentPalette = nextPalette;
    currentState = state;
    if (renderStyle) {
      currentRenderStyle = renderStyle;
    }

    const style = currentRenderStyle;
    const isGhosted = state === 'ghosted';
    const isHighlighted = state === 'highlighted';
    const isDimmed = state === 'dimmed';
    const isLight = nextPalette.theme === 'light';
    const strokeHex = isDimmed ? nextPalette.dimInkHex : nextPalette.rigHex;

    // 1. Update legacy Ink BackSide hull (only visible in non-ghosted 'ink' style)
    (mats.hullMat.uniforms.uColor!.value as THREE.Color).setHex(strokeHex);
    mats.hullMat.uniforms.uOutlineWidth!.value = isHighlighted
      ? currentOutlineWidth * 1.32
      : currentOutlineWidth;
    const showHull = style === 'ink' && !isGhosted;
    setGroupVisibility(collections.hullMeshes, showHull);
    if (mats.hullMat.transparent !== !showHull) {
      mats.hullMat.transparent = !showHull;
      mats.hullMat.needsUpdate = true;
    }
    mats.hullMat.depthWrite = showHull;
    mats.hullMat.uniforms.uOpacity!.value = showHull ? 1.0 : 0.0;

    // 2. Update fill + edge/rim materials per active render style
    if (style === 'ink') {
      setFillMaterial(mats.inkFillMat);
      mats.inkFillMat.color.setHex(nextPalette.bg0Hex);
      if (mats.inkFillMat.transparent !== isGhosted) {
        mats.inkFillMat.transparent = isGhosted;
        mats.inkFillMat.needsUpdate = true;
      }
      mats.inkFillMat.opacity = isGhosted ? 0.06 : 1.0;
      mats.inkFillMat.depthWrite = !isGhosted;

      mats.inkEdgeMat.color.setHex(strokeHex);
      if (mats.inkEdgeMat.transparent !== isGhosted) {
        mats.inkEdgeMat.transparent = isGhosted;
        mats.inkEdgeMat.needsUpdate = true;
      }
      mats.inkEdgeMat.opacity = isGhosted ? 0.12 : 1.0;
      mats.inkEdgeMat.depthWrite = !isGhosted;

      setGroupVisibility(collections.inkEdgeLines, true);
      setGroupVisibility(collections.softEdgeLines, false);
      setGroupVisibility(collections.silkEdgeLines, false);
    } else if (style === 'rim') {
      setFillMaterial(mats.rimMat);
      const bodyCol = isLight
        ? mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg2Hex, 0.55)
        : mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg2Hex, 0.58);
      const shadeCol = isLight
        ? mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.6)
        : new THREE.Color(nextPalette.bg0Hex);
      const rimCol = isLight
        ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, isHighlighted ? 0.5 : 0.25)
        : mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, isHighlighted ? 0.65 : 0.35);

      if (isHighlighted) {
        bodyCol.lerp(new THREE.Color(isLight ? nextPalette.bg0Hex : nextPalette.bg3Hex), 0.35);
      } else if (isDimmed) {
        bodyCol.lerp(new THREE.Color(nextPalette.bg0Hex), 0.35);
      }

      (mats.rimMat.uniforms.uBodyColor!.value as THREE.Color).copy(bodyCol);
      (mats.rimMat.uniforms.uShadeColor!.value as THREE.Color).copy(shadeCol);
      (mats.rimMat.uniforms.uRimColor!.value as THREE.Color).copy(rimCol);
      mats.rimMat.uniforms.uRimPower!.value = isGhosted ? 2.1 : 2.6;
      mats.rimMat.uniforms.uRimStrength!.value = isHighlighted ? 0.92 : isDimmed ? 0.38 : 0.72;
      mats.rimMat.uniforms.uBodyOpacity!.value = isGhosted ? 0.05 : 1.0;
      mats.rimMat.uniforms.uRimOpacity!.value = isGhosted ? 0.13 : 1.0;
      mats.rimMat.uniforms.uOpacity!.value = 1.0;

      if (mats.rimMat.transparent !== isGhosted) {
        mats.rimMat.transparent = isGhosted;
        mats.rimMat.needsUpdate = true;
      }
      mats.rimMat.depthWrite = !isGhosted;

      setGroupVisibility(collections.inkEdgeLines, false);
      setGroupVisibility(collections.softEdgeLines, false);
      setGroupVisibility(collections.silkEdgeLines, false);
    } else if (style === 'clay') {
      setFillMaterial(mats.shadedMat);
      const clayCol = isLight
        ? mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg3Hex, 0.58)
        : mixPaletteColor(nextPalette.bg3Hex, nextPalette.border3Hex, 0.36);
      if (isHighlighted) {
        clayCol.lerp(new THREE.Color(isLight ? nextPalette.bg0Hex : nextPalette.text2Hex), 0.14);
      } else if (isDimmed) {
        clayCol.lerp(new THREE.Color(nextPalette.bg1Hex), 0.42);
      }
      mats.shadedMat.color.copy(clayCol);
      mats.shadedMat.roughness = 0.78;
      mats.shadedMat.metalness = 0.04;
      if (mats.shadedMat.transparent !== isGhosted) {
        mats.shadedMat.transparent = isGhosted;
        mats.shadedMat.needsUpdate = true;
      }
      mats.shadedMat.opacity = isGhosted ? 0.06 : 1.0;
      mats.shadedMat.depthWrite = !isGhosted;

      // Pure matte studio clay: zero outlines & zero crease lines (keep soft creases hidden)
      mats.softEdgeMat.color.setHex(nextPalette.text3Hex);
      mats.softEdgeMat.opacity = isGhosted ? 0.11 : 0.0;
      mats.softEdgeMat.depthWrite = false;

      setGroupVisibility(collections.inkEdgeLines, false);
      setGroupVisibility(collections.softEdgeLines, isGhosted);
      setGroupVisibility(collections.silkEdgeLines, false);
    } else if (style === 'silk') {
      setFillMaterial(mats.shadedMat);
      const silkCol = isLight
        ? mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg2Hex, 0.65)
        : mixPaletteColor(nextPalette.bg1Hex, nextPalette.bg2Hex, 0.78);
      if (isHighlighted) {
        silkCol.lerp(new THREE.Color(isLight ? nextPalette.bg0Hex : nextPalette.bg3Hex), 0.4);
      } else if (isDimmed) {
        silkCol.lerp(new THREE.Color(nextPalette.bg0Hex), 0.35);
      }
      mats.shadedMat.color.copy(silkCol);
      mats.shadedMat.roughness = 0.88;
      mats.shadedMat.metalness = 0.02;
      if (mats.shadedMat.transparent !== isGhosted) {
        mats.shadedMat.transparent = isGhosted;
        mats.shadedMat.needsUpdate = true;
      }
      mats.shadedMat.opacity = isGhosted ? 0.05 : 1.0;
      mats.shadedMat.depthWrite = !isGhosted;

      mats.silkEdgeMat.color.setHex(isLight ? nextPalette.text3Hex : nextPalette.border3Hex);
      mats.silkEdgeMat.transparent = true;
      mats.silkEdgeMat.depthWrite = false;
      mats.silkEdgeMat.opacity = isGhosted
        ? 0.11
        : isHighlighted
          ? 0.28
          : isDimmed
            ? 0.12
            : 0.2;

      setGroupVisibility(collections.inkEdgeLines, false);
      setGroupVisibility(collections.softEdgeLines, false);
      setGroupVisibility(collections.silkEdgeLines, true);
    } else {
      // 'muted' (default): opaque calm matte neutral surface + low-contrast ~34 deg creases, zero BackSide hull
      setFillMaterial(mats.shadedMat);
      const mutedCol = isLight
        ? mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.45)
        : mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.62);
      if (isHighlighted) {
        mutedCol.lerp(new THREE.Color(isLight ? nextPalette.bg1Hex : nextPalette.border3Hex), 0.32);
      } else if (isDimmed) {
        mutedCol.lerp(new THREE.Color(nextPalette.bg1Hex), 0.45);
      }
      mats.shadedMat.color.copy(mutedCol);
      mats.shadedMat.roughness = 0.84;
      mats.shadedMat.metalness = 0.04;
      if (mats.shadedMat.transparent !== isGhosted) {
        mats.shadedMat.transparent = isGhosted;
        mats.shadedMat.needsUpdate = true;
      }
      mats.shadedMat.opacity = isGhosted ? 0.06 : 1.0;
      mats.shadedMat.depthWrite = !isGhosted;

      mats.softEdgeMat.color.setHex(nextPalette.text3Hex);
      mats.softEdgeMat.transparent = true;
      mats.softEdgeMat.depthWrite = false;
      mats.softEdgeMat.opacity = isGhosted
        ? 0.12
        : isHighlighted
          ? 0.42
          : isDimmed
            ? 0.18
            : 0.3;

      setGroupVisibility(collections.inkEdgeLines, false);
      setGroupVisibility(collections.softEdgeLines, true);
      setGroupVisibility(collections.silkEdgeLines, false);
    }
  };

  const setRenderStyle = (nextStyle: RigRenderStyle) => {
    currentRenderStyle = nextStyle;
    applyStyle(currentPalette, currentState, nextStyle);
  };

  const getRenderStyle = (): RigRenderStyle => currentRenderStyle;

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

  // Initialize materials and mesh visibilities cleanly for the initial render style
  applyStyle(palette, 'normal', currentRenderStyle);

  return {
    group,
    pickMeshes,
    linkTransforms,
    linkParents,
    applyStyle,
    setRenderStyle,
    getRenderStyle,
    setOutlineWorldWidth,
    dispose,
  };
}
