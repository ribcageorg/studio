import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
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
import {
  getInMemoryRigModel,
  isEphemeralInMemoryGlbUri,
} from '../spec/inMemoryRigRegistry';
import {
  loadRemoteUrdfForSpec,
  resolveRegisteredInMemoryGlbUri,
  specNeedsRemoteUrdfHydration,
} from '../spec/remoteUrdfHydration';
import type {
  AssetCoordinateSystem,
  JointSpec,
  PrimitiveBodySpec,
  PrimitiveShapeSpec,
  Rgba,
  RigSpec,
  Vec3,
} from '../spec/types';
import type { ThemePalette } from '../shared/theme';
import { getFiducialSpec } from '../studio/fiducials';
import { buildFiducialPlaqueParts } from '../studio/fiducials/plaqueVisual';
import {
  assignRigContourMetadata,
  computeContourNormals,
  setRigContourState,
} from './contourPass';

export type RigHighlightState = 'normal' | 'highlighted' | 'dimmed' | 'ghosted';

export type RigRenderStyle = 'shaded' | 'cad' | 'muted' | 'wireframe';

export const RIG_RENDER_STYLES: readonly RigRenderStyle[] = [
  'shaded',
  'cad',
  'muted',
  'wireframe',
];

export const DEFAULT_RIG_RENDER_STYLE: RigRenderStyle = 'shaded';

export function parseRigRenderStyle(raw: string | null | undefined): RigRenderStyle | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'shaded':
    case 'normal':
    case 'solid':
    case 'pbr':
    case 'original':
      return 'shaded';
    case 'cad':
    case 'edges':
    case 'shaded-edges':
      return 'cad';
    case 'muted':
    case 'lessmuted':
    case 'less-muted':
    case 'less_muted':
    case 'crisp':
    case 'clay':
    case 'silk':
    case 'ink':
    case 'rim':
      return 'muted';
    case 'wireframe':
    case 'wire':
      return 'wireframe';
    default:
      return undefined;
  }
}

export interface StudioEnvironmentHandle {
  envMap: THREE.Texture;
  dispose: () => void;
}

/**
 * Generates a neutral studio IBL environment map via Three.js `RoomEnvironment` +
 * `PMREMGenerator` for balanced PBR reflections across metals, glass, and dark anodized joints.
 * Safely returns `null` when WebGL is unavailable or mocked in headless unit tests.
 */
export function createStudioEnvironmentMap(
  renderer: THREE.WebGLRenderer | null | undefined,
): StudioEnvironmentHandle | null {
  if (!renderer) return null;
  try {
    if (typeof renderer.getContext !== 'function' || !renderer.getContext()) {
      return null;
    }
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    const roomEnv = new RoomEnvironment();
    const renderTarget = pmrem.fromScene(roomEnv, 0.04);
    roomEnv.dispose();
    pmrem.dispose();
    return {
      envMap: renderTarget.texture,
      dispose: () => {
        renderTarget.dispose();
      },
    };
  } catch {
    return null;
  }
}

/**
 * Applies recommended studio tone mapping and environment intensity to a renderer + scene
 * for balanced Dark and Light theme legibility (no blown-out whites in Light mode, no crushed
 * shadows in Dark mode).
 */
export function applyStudioRendererToneMapping(
  renderer: THREE.WebGLRenderer | null | undefined,
  scene: THREE.Scene,
  palette: ThemePalette,
): void {
  const isLight = palette.theme === 'light';
  scene.environmentIntensity = isLight ? 0.36 : 0.44;
  if (!renderer) return;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = isLight ? 0.84 : 0.86;
}

export interface StudioLightingRig {
  group: THREE.Group;
  hemiLight: THREE.HemisphereLight;
  keyLight: THREE.DirectionalLight;
  fillLight: THREE.DirectionalLight;
  rimLight: THREE.DirectionalLight;
  updatePalette: (palette: ThemePalette) => void;
  dispose: () => void;
}

function mixPaletteColor(hexA: number, hexB: number, t: number): THREE.Color {
  return new THREE.Color(hexA).lerp(new THREE.Color(hexB), t);
}

/**
 * Creates a balanced 3-point CAD studio lighting rig (soft hemisphere + key + side fill +
 * back-left rim light) derived strictly from ThemePalette tokens (zero hardcoded hexes).
 */
export function createStudioLightingRig(palette: ThemePalette): StudioLightingRig {
  const group = new THREE.Group();
  group.name = 'studio:lighting_rig';

  const hemiLight = new THREE.HemisphereLight(palette.text1Hex, palette.bg2Hex, 1.0);
  hemiLight.position.set(0, 6, 0);
  group.add(hemiLight);

  // Main high front-right key light (aligned well with default 45-deg isometric orbit)
  const keyLight = new THREE.DirectionalLight(palette.text1Hex, 1.2);
  keyLight.position.set(3.6, 5.4, 3.8);
  group.add(keyLight);

  // Soft opposite-side fill light so shadow sides stay sculpted & readable in Dark mode
  const fillLight = new THREE.DirectionalLight(palette.text2Hex, 0.55);
  fillLight.position.set(-4.2, 2.2, 2.8);
  group.add(fillLight);

  // Back-left rim light to separate dark joints/legs cleanly from the Dark viewport background
  const rimLight = new THREE.DirectionalLight(palette.text1Hex, 0.85);
  rimLight.position.set(-3.2, 3.4, -4.0);
  group.add(rimLight);

  const updatePalette = (nextPalette: ThemePalette) => {
    const isLight = nextPalette.theme === 'light';
    // Neutral studio white derived from canonical tokens:
    // dark.text1 (#ecebe6 warm off-white) / light.bg0 (#ffffff pure white)
    const neutralLight = isLight ? nextPalette.bg0Hex : nextPalette.text1Hex;
    const skyColor = isLight
      ? mixPaletteColor(nextPalette.bg0Hex, nextPalette.bg1Hex, 0.25)
      : mixPaletteColor(nextPalette.text1Hex, nextPalette.text2Hex, 0.2);
    const groundColor = isLight
      ? mixPaletteColor(nextPalette.bg3Hex, nextPalette.border2Hex, 0.45)
      : mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.7);
    const fillColor = isLight
      ? mixPaletteColor(nextPalette.bg0Hex, nextPalette.bg2Hex, 0.3)
      : mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, 0.35);
    const rimColor = isLight
      ? mixPaletteColor(nextPalette.bg0Hex, nextPalette.border2Hex, 0.25)
      : mixPaletteColor(nextPalette.text1Hex, nextPalette.text2Hex, 0.15);

    hemiLight.color.copy(skyColor);
    hemiLight.groundColor.copy(groundColor);
    hemiLight.intensity = isLight ? 0.48 : 0.50;

    keyLight.color.setHex(neutralLight);
    keyLight.intensity = isLight ? 0.82 : 0.88;

    fillLight.color.copy(fillColor);
    fillLight.intensity = isLight ? 0.28 : 0.32;

    rimLight.color.copy(rimColor);
    rimLight.intensity = isLight ? 0.32 : 0.52;
  };

  updatePalette(palette);

  const dispose = () => {
    hemiLight.dispose();
    keyLight.dispose();
    fillLight.dispose();
    rimLight.dispose();
  };

  return { group, hemiLight, keyLight, fillLight, rimLight, updatePalette, dispose };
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
  setRigId: (rigId: string) => void;
  dispose: () => void;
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
  rgba?: Rgba | null;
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

/**
 * Clean neutral silver-grey fallback for primitives/meshes without an authored material color.
 * Uses linear/sRGB floats (zero hardcoded hexes).
 */
function createDefaultNeutralColor(): THREE.Color {
  return new THREE.Color().setRGB(0.68, 0.7, 0.74, THREE.SRGBColorSpace);
}

interface PbrMaterialRecord {
  material: THREE.MeshStandardMaterial;
  baseColor: THREE.Color;
  baseRoughness: number;
  baseMetalness: number;
  baseOpacity: number;
  baseTransparent: boolean;
  baseDepthWrite: boolean;
  baseEmissive: THREE.Color;
  baseEmissiveIntensity: number;
  hasColorMap: boolean;
}

interface FillMeshBinding {
  mesh: THREE.Mesh;
  pbrMaterial: THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[];
  pbrRecords: PbrMaterialRecord[];
}

interface RigSharedMaterials {
  mutedMat: THREE.MeshStandardMaterial;
  wireFillMat: THREE.MeshStandardMaterial;
  wireLineMat: THREE.MeshBasicMaterial;
  edgeMat: THREE.LineBasicMaterial;
}

interface RigMeshCollections {
  fillBindings: FillMeshBinding[];
  wireMeshes: THREE.Mesh[];
  edgeLines: THREE.LineSegments[];
}

/**
 * Linear luminance (Rec. 709) of a Three.js working-space color.
 */
function linearLuminance(c: THREE.Color): number {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

/**
 * Smooth dark-material legibility floor so near-black URDF/GLB materials (e.g., Go2's
 * `[0.009, 0.009, 0.009]` joints and `[0, 0, 0]` feet) remain clearly sculpted against
 * dark viewport backgrounds while retaining their dark charcoal identity and hue ratio.
 */
function applyDarkLegibilityFloor(
  baseColor: THREE.Color,
  isLight: boolean,
  hasColorMap: boolean,
  target: THREE.Color,
): { wasDark: boolean } {
  target.copy(baseColor);
  if (hasColorMap) {
    return { wasDark: false };
  }
  const lum = linearLuminance(target);
  const floor = isLight ? 0.03 : 0.058;
  const knee = floor * 2.6;
  if (lum >= knee) {
    return { wasDark: false };
  }

  // Smooth monotonic lift from [0..knee] -> [floor..knee] so dark shades keep relative contrast
  const t = lum / knee;
  const targetLum = floor + (knee - floor) * t;
  if (lum <= 1e-5) {
    target.setRGB(targetLum, targetLum, targetLum);
  } else {
    const scale = targetLum / lum;
    const maxComp = Math.max(target.r, target.g, target.b);
    if (maxComp * scale <= 1.0) {
      target.multiplyScalar(scale);
    } else {
      const delta = targetLum - lum;
      target.setRGB(
        Math.min(1, target.r + delta),
        Math.min(1, target.g + delta),
        Math.min(1, target.b + delta),
      );
    }
  }
  return { wasDark: true };
}

function convertToOwnedStandardMaterial(
  srcMat: THREE.Material | undefined,
  fallbackRgba?: Rgba | null,
): PbrMaterialRecord {
  let mat: THREE.MeshStandardMaterial;

  if (srcMat instanceof THREE.MeshStandardMaterial) {
    mat = srcMat.clone();
  } else if (srcMat) {
    mat = new THREE.MeshStandardMaterial();
    const anySrc = srcMat as THREE.Material & {
      color?: THREE.Color;
      map?: THREE.Texture | null;
      normalMap?: THREE.Texture | null;
      roughnessMap?: THREE.Texture | null;
      metalnessMap?: THREE.Texture | null;
      emissive?: THREE.Color;
      emissiveIntensity?: number;
      emissiveMap?: THREE.Texture | null;
      aoMap?: THREE.Texture | null;
      alphaMap?: THREE.Texture | null;
      roughness?: number;
      metalness?: number;
      shininess?: number;
      flatShading?: boolean;
    };
    if (anySrc.color instanceof THREE.Color) {
      mat.color.copy(anySrc.color);
    } else {
      mat.color.copy(createDefaultNeutralColor());
    }
    if (anySrc.map) mat.map = anySrc.map;
    if (anySrc.normalMap) mat.normalMap = anySrc.normalMap;
    if (anySrc.roughnessMap) mat.roughnessMap = anySrc.roughnessMap;
    if (anySrc.metalnessMap) mat.metalnessMap = anySrc.metalnessMap;
    if (anySrc.aoMap) mat.aoMap = anySrc.aoMap;
    if (anySrc.alphaMap) mat.alphaMap = anySrc.alphaMap;
    if (anySrc.emissive instanceof THREE.Color) {
      mat.emissive.copy(anySrc.emissive);
      mat.emissiveIntensity =
        typeof anySrc.emissiveIntensity === 'number' ? anySrc.emissiveIntensity : 1.0;
    }
    if (anySrc.emissiveMap) mat.emissiveMap = anySrc.emissiveMap;

    if (typeof anySrc.roughness === 'number' && Number.isFinite(anySrc.roughness)) {
      mat.roughness = THREE.MathUtils.clamp(anySrc.roughness, 0.04, 1.0);
    } else if (typeof anySrc.shininess === 'number' && Number.isFinite(anySrc.shininess)) {
      mat.roughness = THREE.MathUtils.clamp(1 - Math.sqrt(Math.max(0, anySrc.shininess) / 100) * 0.65, 0.24, 0.86);
    } else {
      mat.roughness = 0.56;
    }
    if (typeof anySrc.metalness === 'number' && Number.isFinite(anySrc.metalness)) {
      mat.metalness = THREE.MathUtils.clamp(anySrc.metalness, 0, 1);
    } else {
      mat.metalness = 0.06;
    }
    mat.vertexColors = Boolean(srcMat.vertexColors);
    mat.opacity = typeof srcMat.opacity === 'number' && Number.isFinite(srcMat.opacity)
      ? THREE.MathUtils.clamp(srcMat.opacity, 0, 1)
      : 1.0;
    mat.transparent = Boolean(srcMat.transparent) || mat.opacity < 0.999;
    mat.depthWrite = srcMat.depthWrite !== undefined ? Boolean(srcMat.depthWrite) : !mat.transparent;
    mat.side = srcMat.side ?? THREE.FrontSide;
    mat.alphaTest = srcMat.alphaTest ?? 0;
    if (typeof anySrc.flatShading === 'boolean') {
      mat.flatShading = anySrc.flatShading;
    }
  } else {
    mat = new THREE.MeshStandardMaterial({
      roughness: 0.54,
      metalness: 0.08,
    });
    if (fallbackRgba) {
      mat.color.setRGB(
        THREE.MathUtils.clamp(fallbackRgba[0], 0, 1),
        THREE.MathUtils.clamp(fallbackRgba[1], 0, 1),
        THREE.MathUtils.clamp(fallbackRgba[2], 0, 1),
        THREE.SRGBColorSpace,
      );
      const alpha = THREE.MathUtils.clamp(fallbackRgba[3], 0, 1);
      mat.opacity = alpha;
      mat.transparent = alpha < 0.999;
      mat.depthWrite = !mat.transparent;
    } else {
      mat.color.copy(createDefaultNeutralColor());
    }
  }

  // Offset filled triangles slightly so CAD/Muted crease lines and wireframe overlays never z-fight
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = 1.5;
  mat.polygonOffsetUnits = 1.5;

  return {
    material: mat,
    baseColor: mat.color.clone(),
    baseRoughness: mat.roughness,
    baseMetalness: mat.metalness,
    baseOpacity: mat.opacity,
    baseTransparent: mat.transparent,
    baseDepthWrite: mat.depthWrite,
    baseEmissive: mat.emissive.clone(),
    baseEmissiveIntensity: mat.emissiveIntensity,
    hasColorMap: Boolean(mat.map),
  };
}

function buildOwnedPbrBinding(
  srcMaterial: THREE.Material | THREE.Material[] | undefined,
  fallbackRgba?: Rgba | null,
): { pbrMaterial: THREE.MeshStandardMaterial | THREE.MeshStandardMaterial[]; pbrRecords: PbrMaterialRecord[] } {
  if (Array.isArray(srcMaterial) && srcMaterial.length > 0) {
    const records = srcMaterial.map((m) => convertToOwnedStandardMaterial(m, fallbackRgba));
    return {
      pbrMaterial: records.map((r) => r.material),
      pbrRecords: records,
    };
  }
  const single = Array.isArray(srcMaterial) ? srcMaterial[0] : srcMaterial;
  const record = convertToOwnedStandardMaterial(single, fallbackRgba);
  return {
    pbrMaterial: record.material,
    pbrRecords: [record],
  };
}

function createSharedMaterials(palette: ThemePalette): RigSharedMaterials {
  const mutedMat = new THREE.MeshStandardMaterial({
    color: mixPaletteColor(palette.bg2Hex, palette.bg3Hex, 0.45),
    roughness: 0.82,
    metalness: 0.04,
    flatShading: false,
    polygonOffset: true,
    polygonOffsetFactor: 1.5,
    polygonOffsetUnits: 1.5,
  });

  const wireFillMat = new THREE.MeshStandardMaterial({
    color: mixPaletteColor(palette.text2Hex, palette.text1Hex, 0.25),
    roughness: 0.85,
    metalness: 0.02,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const wireLineMat = new THREE.MeshBasicMaterial({
    color: palette.text2Hex,
    wireframe: true,
    transparent: true,
    opacity: 0.36,
    depthWrite: false,
  });

  const edgeMat = new THREE.LineBasicMaterial({
    color: palette.text2Hex,
    transparent: true,
    opacity: 0.36,
    depthWrite: false,
  });

  return { mutedMat, wireFillMat, wireLineMat, edgeMat };
}

function addRigMeshParts(
  parent: THREE.Object3D,
  geometry: THREE.BufferGeometry,
  sharedMats: RigSharedMaterials,
  collections: RigMeshCollections,
  rigId: string,
  pickMeshes: THREE.Mesh[],
  disposables: Array<{ dispose(): void }>,
  options: {
    srcMaterial?: THREE.Material | THREE.Material[];
    fallbackRgba?: Rgba | null;
    linkName?: string;
    creaseAngleDeg?: number;
    precomputedEdgesGeo?: THREE.BufferGeometry | null;
    sharedGeometry?: boolean;
  },
): void {
  const isShared = Boolean(options.sharedGeometry || geometry.userData?.sharedGeometry);
  if (!isShared) {
    if (!geometry.getAttribute('normal')) {
      geometry.computeVertexNormals();
    }
    computeContourNormals(geometry);
    disposables.push(geometry);
  }

  const { pbrMaterial, pbrRecords } = buildOwnedPbrBinding(
    options.srcMaterial,
    options.fallbackRgba,
  );
  for (const rec of pbrRecords) {
    disposables.push(rec.material);
  }

  const fillMesh = new THREE.Mesh(geometry, pbrMaterial);
  fillMesh.userData.rigId = rigId;
  fillMesh.userData.partRole = 'fill';
  if (options.linkName) {
    fillMesh.userData.linkName = options.linkName;
    fillMesh.name = options.linkName;
  }
  assignRigContourMetadata(fillMesh, rigId, options.linkName);
  parent.add(fillMesh);
  pickMeshes.push(fillMesh);
  collections.fillBindings.push({
    mesh: fillMesh,
    pbrMaterial,
    pbrRecords,
  });

  // Structural wireframe overlay mesh (only visible in 'wireframe' render style)
  const wireMesh = new THREE.Mesh(geometry, sharedMats.wireLineMat);
  wireMesh.userData.partRole = 'wireframe';
  wireMesh.renderOrder = 1;
  wireMesh.visible = false;
  parent.add(wireMesh);
  collections.wireMeshes.push(wireMesh);

  // Clean CAD / Muted / Wireframe feature creases (~33 deg)
  let edgesGeo: THREE.BufferGeometry | null;
  let edgesShared = false;
  if (options.precomputedEdgesGeo !== undefined) {
    edgesGeo = options.precomputedEdgesGeo;
    edgesShared = Boolean(edgesGeo?.userData?.sharedGeometry || isShared);
  } else {
    const creaseAngle = options.creaseAngleDeg ?? 33;
    const computed = new THREE.EdgesGeometry(geometry, creaseAngle);
    if (computed.attributes.position && computed.attributes.position.count > 0) {
      edgesGeo = computed;
    } else {
      computed.dispose();
      edgesGeo = null;
    }
  }

  if (edgesGeo && edgesGeo.attributes.position && edgesGeo.attributes.position.count > 0) {
    if (!edgesShared) {
      disposables.push(edgesGeo);
    }
    const edgeLines = new THREE.LineSegments(edgesGeo, sharedMats.edgeMat);
    edgeLines.userData.partRole = 'edges_soft';
    edgeLines.renderOrder = 2;
    edgeLines.visible = false;
    parent.add(edgeLines);
    collections.edgeLines.push(edgeLines);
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
      const name = typeof cur.name === 'string' ? cur.name.trim() : '';
      if (name && knownLinks.has(name)) {
        return name;
      }
      if (cur === glbRoot) break;
      cur = cur.parent;
    }
  }

  let cur: THREE.Object3D | null = node;
  while (cur) {
    const name = typeof cur.name === 'string' ? cur.name.trim() : '';
    if (name && name !== ROS_TO_GLTF_WRAPPER_NAME && cur !== glbRoot) {
      return name;
    }
    if (cur === glbRoot) break;
    cur = cur.parent;
  }

  const rootName = typeof glbRoot.name === 'string' ? glbRoot.name.trim() : '';
  return rootName.length > 0 ? rootName : undefined;
}

export interface BuildLineArtOptions {
  glbCache?: Map<string, Promise<THREE.Object3D>>;
  /** Retained for backwards compatibility with Studio callers. */
  uniformColor?: boolean;
  /** Initial 3D rendering style (defaults to `'shaded'`). */
  renderStyle?: RigRenderStyle;
  /** Optional base URL for resolving relative baked URDF paths during re-hydration. */
  baseUrl?: string;
  /** Optional fetch implementation for on-demand remote URDF re-hydration. */
  fetchImpl?: typeof fetch;
  /** Whether to re-hydrate missing/unregistered remote URDFs on demand (default `true`). */
  rehydrateRemoteUrdf?: boolean;
}

const DEFAULT_CREASE_ANGLE_DEG = 33;
const MAX_PREPARED_GLB_CACHE_ENTRIES = 64;

interface PreparedGlbMeshPart {
  bakedGeometry: THREE.BufferGeometry;
  edgesGeometry: THREE.BufferGeometry | null;
  srcMaterial: THREE.Material | THREE.Material[] | undefined;
  linkName?: string;
}

interface PreparedGlbTemplate {
  sourceScene: THREE.Object3D;
  parts: PreparedGlbMeshPart[];
  linkTransforms: Map<string, THREE.Matrix4>;
  linkParents: Map<string, string>;
  refCount: number;
  evicted: boolean;
}

const preparedGlbCache = new Map<string, PreparedGlbTemplate>();

function disposePreparedGlbTemplateGeometries(template: PreparedGlbTemplate): void {
  for (const part of template.parts) {
    part.bakedGeometry.dispose();
    part.edgesGeometry?.dispose();
  }
}

function evictPreparedGlbTemplate(template: PreparedGlbTemplate): void {
  template.evicted = true;
  if (template.refCount <= 0) {
    disposePreparedGlbTemplateGeometries(template);
  }
}

function retainPreparedGlbTemplate(template: PreparedGlbTemplate): () => void {
  template.refCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    template.refCount = Math.max(0, template.refCount - 1);
    if (template.evicted && template.refCount <= 0) {
      disposePreparedGlbTemplateGeometries(template);
    }
  };
}

function touchPreparedGlbCache(key: string, template: PreparedGlbTemplate): void {
  const existing = preparedGlbCache.get(key);
  if (existing && existing !== template) {
    evictPreparedGlbTemplate(existing);
  }
  preparedGlbCache.delete(key);
  preparedGlbCache.set(key, template);
  while (preparedGlbCache.size > MAX_PREPARED_GLB_CACHE_ENTRIES) {
    const oldestKey = preparedGlbCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = preparedGlbCache.get(oldestKey);
    preparedGlbCache.delete(oldestKey);
    if (oldest) {
      evictPreparedGlbTemplate(oldest);
    }
  }
}

export function clearLineArtGeometryCache(): void {
  for (const template of preparedGlbCache.values()) {
    evictPreparedGlbTemplate(template);
  }
  preparedGlbCache.clear();
}

export function getLineArtGeometryCacheSize(): number {
  return preparedGlbCache.size;
}

function makePreparedGlbCacheKey(
  glbUrl: string,
  coordinateSystem: string | undefined,
  creaseAngleDeg: number,
  knownLinks?: ReadonlySet<string>,
): string {
  const linksKey =
    knownLinks && knownLinks.size > 0 ? Array.from(knownLinks).sort().join(',') : '';
  return `${glbUrl}\0${coordinateSystem ?? 'gltf_y_up'}\0${creaseAngleDeg}\0${linksKey}`;
}

function buildPreparedGlbTemplate(
  sourceScene: THREE.Object3D,
  coordinateSystem: AssetCoordinateSystem | undefined,
  creaseAngleDeg: number,
  knownLinks?: ReadonlySet<string>,
): PreparedGlbTemplate {
  const isRosZUp = coordinateSystem === 'ros_z_up';
  sourceScene.updateMatrixWorld(true);
  const linkTransforms = extractGlbLinkTransforms(sourceScene, coordinateSystem);
  const linkParents = extractGlbLinkParents(sourceScene, knownLinks);
  const parts: PreparedGlbMeshPart[] = [];

  sourceScene.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const srcMesh = child as THREE.Mesh;
      if (!srcMesh.geometry) return;
      const bakedGeometry = srcMesh.geometry.clone();
      bakedGeometry.applyMatrix4(srcMesh.matrixWorld);
      if (isRosZUp) {
        bakedGeometry.applyMatrix4(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
      }
      if (!bakedGeometry.getAttribute('normal')) {
        bakedGeometry.computeVertexNormals();
      }
      computeContourNormals(bakedGeometry);
      bakedGeometry.computeBoundingBox();
      bakedGeometry.computeBoundingSphere();
      bakedGeometry.userData = { ...bakedGeometry.userData, sharedGeometry: true };

      const rawEdges = new THREE.EdgesGeometry(bakedGeometry, creaseAngleDeg);
      let edgesGeometry: THREE.BufferGeometry | null = null;
      if (rawEdges.attributes.position && rawEdges.attributes.position.count > 0) {
        rawEdges.userData = { ...rawEdges.userData, sharedGeometry: true };
        edgesGeometry = rawEdges;
      } else {
        rawEdges.dispose();
      }

      const linkName = resolveGlbLinkName(srcMesh, sourceScene, knownLinks);
      parts.push({
        bakedGeometry,
        edgesGeometry,
        srcMaterial: srcMesh.material,
        linkName,
      });
    }
  });

  return {
    sourceScene,
    parts,
    linkTransforms,
    linkParents,
    refCount: 0,
    evicted: false,
  };
}

function loadGlbMasterScene(
  url: string,
  glbCache?: Map<string, Promise<THREE.Object3D>>,
): Promise<THREE.Object3D> {
  if (glbCache) {
    const cached = glbCache.get(url);
    if (cached) {
      return cached;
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
  }
  return promise;
}

async function resolvePreparedGlbTemplate(
  glbUrl: string,
  coordinateSystem: AssetCoordinateSystem | undefined,
  creaseAngleDeg: number,
  knownLinks: ReadonlySet<string> | undefined,
  glbCache?: Map<string, Promise<THREE.Object3D>>,
): Promise<PreparedGlbTemplate> {
  if (isEphemeralInMemoryGlbUri(glbUrl)) {
    const registeredUri = resolveRegisteredInMemoryGlbUri(glbUrl);
    const master = registeredUri ? getInMemoryRigModel(registeredUri) : undefined;
    if (!master || !registeredUri) {
      throw new Error(`In-memory URDF rig model not registered for "${glbUrl}"`);
    }
    const cacheKey = makePreparedGlbCacheKey(
      registeredUri,
      coordinateSystem,
      creaseAngleDeg,
      knownLinks,
    );
    const cached = preparedGlbCache.get(cacheKey);
    if (cached && cached.sourceScene === master) {
      touchPreparedGlbCache(cacheKey, cached);
      return cached;
    }
    const built = buildPreparedGlbTemplate(master, coordinateSystem, creaseAngleDeg, knownLinks);
    if (built.parts.length > 0) {
      touchPreparedGlbCache(cacheKey, built);
    }
    return built;
  }

  const cacheKey = makePreparedGlbCacheKey(glbUrl, coordinateSystem, creaseAngleDeg, knownLinks);

  if (glbCache?.has(glbUrl)) {
    const masterScene = await glbCache.get(glbUrl)!;
    const cached = preparedGlbCache.get(cacheKey);
    if (cached && cached.sourceScene === masterScene) {
      touchPreparedGlbCache(cacheKey, cached);
      return cached;
    }
    const built = buildPreparedGlbTemplate(
      masterScene,
      coordinateSystem,
      creaseAngleDeg,
      knownLinks,
    );
    if (built.parts.length > 0) {
      touchPreparedGlbCache(cacheKey, built);
    }
    return built;
  }

  const cached = preparedGlbCache.get(cacheKey);
  if (cached) {
    touchPreparedGlbCache(cacheKey, cached);
    if (glbCache && !glbCache.has(glbUrl)) {
      glbCache.set(glbUrl, Promise.resolve(cached.sourceScene));
    }
    return cached;
  }

  const masterScene = await loadGlbMasterScene(glbUrl, glbCache);
  const rechecked = preparedGlbCache.get(cacheKey);
  if (rechecked && rechecked.sourceScene === masterScene) {
    touchPreparedGlbCache(cacheKey, rechecked);
    return rechecked;
  }
  const built = buildPreparedGlbTemplate(masterScene, coordinateSystem, creaseAngleDeg, knownLinks);
  if (built.parts.length > 0) {
    touchPreparedGlbCache(cacheKey, built);
  }
  return built;
}

export function prewarmGlbAsset(
  url: string,
  glbCache: Map<string, Promise<THREE.Object3D>>,
): Promise<void> {
  if (isEphemeralInMemoryGlbUri(url)) {
    return Promise.resolve();
  }
  const cached = glbCache.get(url);
  if (cached) {
    return cached.then(
      () => undefined,
      () => undefined,
    );
  }
  return loadGlbMasterScene(url, glbCache).then(
    () => undefined,
    () => undefined,
  );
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
  void isSubRig;

  const sharedMats = createSharedMaterials(palette);
  disposables.push(
    sharedMats.mutedMat,
    sharedMats.wireFillMat,
    sharedMats.wireLineMat,
    sharedMats.edgeMat,
  );

  const collections: RigMeshCollections = {
    fillBindings: [],
    wireMeshes: [],
    edgeLines: [],
  };

  const mountPrefixes = spec.mounts.map((m) => `${spec.name}.${m.name}.`);
  const ownSpecLinks = (spec.links ?? []).filter(
    (lnk) => !mountPrefixes.some((prefix) => lnk.startsWith(prefix)),
  );
  const knownLinkList = [
    ...ownSpecLinks,
    ...(spec.assets?.link_nodes ?? []),
  ];
  let glbUrl = spec.assets?.glb;
  let coordinateSystem = spec.assets?.coordinate_system;
  let knownLinks = knownLinkList.length > 0 ? new Set(knownLinkList) : undefined;
  let builtFromGlb = false;
  let builtFromFiducial = false;
  let fiducialFaceMesh: THREE.Mesh | null = null;
  let fiducialFaceMat: THREE.MeshBasicMaterial | null = null;
  let fiducialPerimeterMat: THREE.LineBasicMaterial | null = null;
  let fiducialPerimeterLines: THREE.LineSegments | null = null;

  const fiducialSpec = getFiducialSpec(spec);
  if (fiducialSpec) {
    const plaque = buildFiducialPlaqueParts(fiducialSpec);
    linkTransforms.set(spec.root_link, new THREE.Matrix4().identity());
    addRigMeshParts(
      group,
      plaque.backingGeometry,
      sharedMats,
      collections,
      rigId,
      pickMeshes,
      disposables,
      {
        fallbackRgba: [0.12, 0.13, 0.16, 1],
        linkName: spec.root_link,
        creaseAngleDeg: 33,
      },
    );
    plaque.faceMesh.userData.rigId = rigId;
    plaque.faceMesh.userData.linkName = spec.root_link;
    pickMeshes.push(plaque.faceMesh);
    group.add(plaque.faceMesh);
    group.add(plaque.perimeterLines);
    disposables.push(
      plaque.texture,
      plaque.faceGeometry,
      plaque.faceMaterial,
      plaque.perimeterGeometry,
      plaque.perimeterMaterial,
    );
    fiducialFaceMesh = plaque.faceMesh;
    fiducialFaceMat = plaque.faceMaterial;
    fiducialPerimeterMat = plaque.perimeterMaterial;
    fiducialPerimeterLines = plaque.perimeterLines;
    builtFromFiducial = true;
  }

  if (!builtFromFiducial && options?.rehydrateRemoteUrdf !== false && specNeedsRemoteUrdfHydration(spec)) {
    try {
      const hydrated = await loadRemoteUrdfForSpec(spec, {
        baseUrl: options?.baseUrl,
        fetchImpl: options?.fetchImpl,
      });
      if (hydrated?.assets?.glb) {
        glbUrl = hydrated.assets.glb;
        coordinateSystem = hydrated.assets.coordinate_system ?? 'gltf_y_up';
        const mergedLinks = [
          ...knownLinkList,
          ...(hydrated.links ?? []),
          ...(hydrated.assets.link_nodes ?? []),
        ];
        if (mergedLinks.length > 0) {
          knownLinks = new Set(mergedLinks);
        }
      }
    } catch {
      // Non-fatal fallback: let standard GLB/primitive/CAD-block fallback handle it cleanly.
    }
  }

  let releaseTemplate: (() => void) | null = null;
  if (!builtFromFiducial && glbUrl) {
    try {
      const template = await resolvePreparedGlbTemplate(
        glbUrl,
        coordinateSystem,
        DEFAULT_CREASE_ANGLE_DEG,
        knownLinks,
        options?.glbCache,
      );
      if (template.parts.length > 0) {
        releaseTemplate = retainPreparedGlbTemplate(template);
        for (const part of template.parts) {
          addRigMeshParts(
            group,
            part.bakedGeometry,
            sharedMats,
            collections,
            rigId,
            pickMeshes,
            disposables,
            {
              srcMaterial: part.srcMaterial,
              linkName: part.linkName,
              creaseAngleDeg: DEFAULT_CREASE_ANGLE_DEG,
              precomputedEdgesGeo: part.edgesGeometry,
              sharedGeometry: true,
            },
          );
        }
        builtFromGlb = true;
        for (const [linkName, mat] of template.linkTransforms) {
          linkTransforms.set(linkName, mat.clone());
        }
        for (const [childName, parentName] of template.linkParents) {
          linkParents.set(childName, parentName);
        }
      }
    } catch {
      builtFromGlb = false;
    }
  }

  if (!builtFromFiducial && !builtFromGlb && spec.base.kind === 'primitives') {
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

        const resolvedRgba = body.rgba ?? shape.rgba ?? null;
        addRigMeshParts(
          bodyGroup,
          geo,
          sharedMats,
          collections,
          rigId,
          pickMeshes,
          disposables,
          {
            fallbackRgba: resolvedRgba,
            linkName: linkTag,
            creaseAngleDeg: 33,
          },
        );
        group.add(bodyGroup);
      }
    } else {
      // Fallback CAD bounding block when primitives base has no bodies
      const fallbackGeo = new THREE.BoxGeometry(0.32, 0.16, 0.22);
      addRigMeshParts(
        group,
        fallbackGeo,
        sharedMats,
        collections,
        rigId,
        pickMeshes,
        disposables,
        { creaseAngleDeg: 33 },
      );
    }
  } else if (!builtFromFiducial && !builtFromGlb) {
    // Fallback CAD bounding block when neither GLB nor primitives are supplied
    const fallbackGeo = new THREE.BoxGeometry(0.32, 0.16, 0.22);
    addRigMeshParts(
      group,
      fallbackGeo,
      sharedMats,
      collections,
      rigId,
      pickMeshes,
      disposables,
      { creaseAngleDeg: 33 },
    );
  }

  let currentState: RigHighlightState = 'normal';
  let currentPalette: ThemePalette = palette;
  let currentRenderStyle: RigRenderStyle = options?.renderStyle ?? DEFAULT_RIG_RENDER_STYLE;

  const tmpColor = new THREE.Color();
  const tmpHighlightTarget = new THREE.Color();
  const tmpDimTarget = new THREE.Color();
  const tmpEmissive = new THREE.Color();

  const setGroupVisibility = (objs: THREE.Object3D[], visible: boolean) => {
    for (const obj of objs) {
      obj.visible = visible;
    }
  };

  const applyPbrMaterials = (
    nextPalette: ThemePalette,
    state: RigHighlightState,
    opts?: { cadCalm?: boolean },
  ) => {
    const isLight = nextPalette.theme === 'light';
    const isGhosted = state === 'ghosted';
    const isHighlighted = state === 'highlighted';
    const isDimmed = state === 'dimmed';
    const cadCalm = Boolean(opts?.cadCalm);

    tmpHighlightTarget.setHex(isLight ? nextPalette.bg0Hex : nextPalette.text1Hex);
    tmpDimTarget.copy(
      isLight
        ? mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.45)
        : mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.65),
    );
    tmpEmissive.copy(
      mixPaletteColor(
        isLight ? nextPalette.bg0Hex : nextPalette.text1Hex,
        nextPalette.primaryHex,
        0.16,
      ),
    );

    for (const binding of collections.fillBindings) {
      if (binding.mesh.material !== binding.pbrMaterial) {
        binding.mesh.material = binding.pbrMaterial;
      }

      for (const rec of binding.pbrRecords) {
        const mat = rec.material;
        const { wasDark } = applyDarkLegibilityFloor(
          rec.baseColor,
          isLight,
          rec.hasColorMap,
          tmpColor,
        );

        // In CAD mode, gently tame very bright/white albedos and specular sheen so
        // highlights stay sculpted (~100% balanced brightness, never blown-out 150% glare)
        // and subtle dark crease edges remain crisp across light robot shells.
        if (cadCalm && !wasDark) {
          const lum = linearLuminance(tmpColor);
          if (lum > 0.22) {
            const t = THREE.MathUtils.clamp((lum - 0.22) / 0.78, 0, 1);
            const calmScale = THREE.MathUtils.lerp(0.95, 0.76, t);
            tmpColor.multiplyScalar(calmScale);
          }
        }

        let roughness = wasDark ? Math.min(rec.baseRoughness, 0.56) : rec.baseRoughness;
        if (cadCalm) {
          roughness = Math.max(roughness, 0.52);
        }
        let envIntensity = wasDark
          ? isLight
            ? 0.72
            : 1.05
          : isLight
            ? 0.46
            : 0.58;
        if (cadCalm) {
          envIntensity *= 0.72;
        }

        if (isHighlighted) {
          tmpColor.lerp(tmpHighlightTarget, cadCalm ? 0.1 : 0.14);
          roughness = Math.max(0.24, roughness - 0.08);
        } else if (isDimmed) {
          tmpColor.lerp(tmpDimTarget, 0.42);
          roughness = Math.min(0.92, roughness + 0.12);
          envIntensity *= 0.65;
        }

        mat.color.copy(tmpColor);
        mat.roughness = roughness;
        mat.metalness = cadCalm ? Math.min(rec.baseMetalness, 0.35) : rec.baseMetalness;
        mat.envMapIntensity = envIntensity;

        if (isHighlighted) {
          mat.emissive.copy(rec.baseEmissive).lerp(tmpEmissive, 0.3);
          mat.emissiveIntensity = Math.max(rec.baseEmissiveIntensity, isLight ? 0.09 : 0.14);
        } else {
          mat.emissive.copy(rec.baseEmissive);
          mat.emissiveIntensity = isDimmed
            ? rec.baseEmissiveIntensity * 0.5
            : rec.baseEmissiveIntensity;
        }

        const nextTransparent = isGhosted ? true : rec.baseTransparent;
        if (mat.transparent !== nextTransparent) {
          mat.transparent = nextTransparent;
          mat.needsUpdate = true;
        }
        mat.opacity = isGhosted ? Math.min(rec.baseOpacity, 0.06) : rec.baseOpacity;
        mat.depthWrite = isGhosted ? false : rec.baseDepthWrite;
      }
    }
  };

  const setSharedFillMaterial = (mat: THREE.Material) => {
    for (const binding of collections.fillBindings) {
      if (binding.mesh.material !== mat) {
        binding.mesh.material = mat;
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

    for (const binding of collections.fillBindings) {
      setRigContourState(binding.mesh, state);
    }

    if (style === 'shaded') {
      applyPbrMaterials(nextPalette, state);

      // Zero forced outlines/creases in normal/highlighted/dimmed; subtle silhouette hint only during hover X-ray ghosting
      sharedMats.edgeMat.color.copy(
        isLight
          ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text3Hex, 0.35)
          : mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, 0.25),
      );
      sharedMats.edgeMat.transparent = true;
      sharedMats.edgeMat.depthWrite = false;
      sharedMats.edgeMat.opacity = isGhosted ? 0.12 : 0.0;

      setGroupVisibility(collections.edgeLines, isGhosted);
      setGroupVisibility(collections.wireMeshes, false);
    } else if (style === 'cad') {
      // Calm PBR shaded surfaces; crisp outer silhouettes & part/crease contours are rendered
      // by RigContourPass (never noisy EdgesGeometry(33) triangle spiderwebbing).
      applyPbrMaterials(nextPalette, state, { cadCalm: true });

      setGroupVisibility(collections.edgeLines, false);
      setGroupVisibility(collections.wireMeshes, false);
    } else if (style === 'muted') {
      // Calm matte monochrome surface; crisp outer silhouettes & part/crease contours are rendered
      // by RigContourPass (never noisy EdgesGeometry(33) triangle spiderwebbing).
      // In Dark Mode, lift clay to a clean cool light-silver matte body with crisp dark contours
      // so Dark Mode matches Light Mode's high-contrast CAD clarity.
      setSharedFillMaterial(sharedMats.mutedMat);
      const mutedCol = isLight
        ? mixPaletteColor(nextPalette.bg2Hex, nextPalette.bg3Hex, 0.42)
        : mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, 0.12);
      if (isHighlighted) {
        mutedCol.lerp(new THREE.Color(isLight ? nextPalette.bg0Hex : nextPalette.text1Hex), 0.18);
      } else if (isDimmed) {
        mutedCol.lerp(new THREE.Color(isLight ? nextPalette.bg1Hex : nextPalette.bg2Hex), 0.46);
      }
      sharedMats.mutedMat.color.copy(mutedCol);
      sharedMats.mutedMat.roughness = isLight ? 0.84 : 0.82;
      sharedMats.mutedMat.metalness = 0.04;
      sharedMats.mutedMat.envMapIntensity = isLight ? 0.36 : 0.46;
      if (isHighlighted) {
        sharedMats.mutedMat.emissive.setHex(isLight ? nextPalette.bg0Hex : nextPalette.text1Hex);
        sharedMats.mutedMat.emissiveIntensity = isLight ? 0.06 : 0.1;
      } else {
        sharedMats.mutedMat.emissive.setRGB(0, 0, 0);
        sharedMats.mutedMat.emissiveIntensity = 0;
      }
      if (sharedMats.mutedMat.transparent !== isGhosted) {
        sharedMats.mutedMat.transparent = isGhosted;
        sharedMats.mutedMat.needsUpdate = true;
      }
      sharedMats.mutedMat.opacity = isGhosted ? 0.06 : 1.0;
      sharedMats.mutedMat.depthWrite = !isGhosted;

      setGroupVisibility(collections.edgeLines, false);
      setGroupVisibility(collections.wireMeshes, false);
    } else {
      // 'wireframe': global crisp hover-style wireframe — subtle depth-tinted translucent body fill
      // + clear structural wireframe mesh + razor-sharp feature creases in Dark and Light.
      setSharedFillMaterial(sharedMats.wireFillMat);
      const wireFillCol = isLight
        ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text3Hex, 0.35)
        : mixPaletteColor(nextPalette.text2Hex, nextPalette.bg3Hex, 0.22);
      if (isHighlighted) {
        wireFillCol.lerp(new THREE.Color(nextPalette.primaryHex), 0.36);
      } else if (isDimmed) {
        wireFillCol.lerp(new THREE.Color(nextPalette.bg2Hex), 0.48);
      }
      sharedMats.wireFillMat.color.copy(wireFillCol);
      if (!sharedMats.wireFillMat.transparent) {
        sharedMats.wireFillMat.transparent = true;
        sharedMats.wireFillMat.needsUpdate = true;
      }
      sharedMats.wireFillMat.opacity = isGhosted
        ? 0.05
        : isHighlighted
          ? 0.18
          : isDimmed
            ? 0.06
            : isLight
              ? 0.11
              : 0.12;
      sharedMats.wireFillMat.depthWrite = false;

      const wireLineCol = isHighlighted
        ? mixPaletteColor(nextPalette.text1Hex, nextPalette.primaryHex, 0.42)
        : isDimmed
          ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text3Hex, 0.35)
          : isLight
            ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text3Hex, 0.15)
            : mixPaletteColor(nextPalette.text2Hex, nextPalette.text1Hex, 0.35);
      sharedMats.wireLineMat.color.copy(wireLineCol);
      sharedMats.wireLineMat.transparent = true;
      sharedMats.wireLineMat.depthWrite = false;
      sharedMats.wireLineMat.opacity = isGhosted
        ? 0.06
        : isHighlighted
          ? 0.36
          : isDimmed
            ? 0.1
            : isLight
              ? 0.22
              : 0.24;

      const wireEdgeCol = isHighlighted
        ? mixPaletteColor(nextPalette.text1Hex, nextPalette.primaryHex, 0.3)
        : isDimmed
          ? mixPaletteColor(nextPalette.text2Hex, nextPalette.text3Hex, 0.25)
          : new THREE.Color(nextPalette.text1Hex);
      sharedMats.edgeMat.color.copy(wireEdgeCol);
      sharedMats.edgeMat.transparent = true;
      sharedMats.edgeMat.depthWrite = false;
      sharedMats.edgeMat.opacity = isGhosted
        ? 0.12
        : isHighlighted
          ? 0.95
          : isDimmed
            ? 0.32
            : isLight
              ? 0.86
              : 0.88;

      setGroupVisibility(collections.edgeLines, true);
      setGroupVisibility(collections.wireMeshes, true);
    }

    // Keep fiducial front texture crisp & high-contrast across all render styles & themes
    if (fiducialFaceMat) {
      if (isDimmed) {
        fiducialFaceMat.color.setRGB(0.86, 0.86, 0.86);
      } else {
        fiducialFaceMat.color.setRGB(1, 1, 1);
      }
      const nextTransparent = isGhosted || isDimmed;
      if (fiducialFaceMat.transparent !== nextTransparent) {
        fiducialFaceMat.transparent = nextTransparent;
        fiducialFaceMat.needsUpdate = true;
      }
      fiducialFaceMat.opacity = isGhosted ? 0.16 : isDimmed ? 0.82 : 1.0;
      fiducialFaceMat.depthWrite = !isGhosted;
    }
    if (fiducialPerimeterMat && fiducialPerimeterLines) {
      if (isHighlighted) {
        fiducialPerimeterMat.color.setHex(nextPalette.primaryHex);
        fiducialPerimeterMat.opacity = 0.95;
        fiducialPerimeterLines.visible = true;
      } else if (style === 'wireframe') {
        fiducialPerimeterMat.color.setHex(nextPalette.text1Hex);
        fiducialPerimeterMat.opacity = isGhosted ? 0.16 : isDimmed ? 0.3 : 0.72;
        fiducialPerimeterLines.visible = true;
      } else {
        fiducialPerimeterMat.color.setHex(nextPalette.border2Hex);
        fiducialPerimeterMat.opacity = isGhosted ? 0.1 : isLight ? 0.55 : 0.25;
        fiducialPerimeterLines.visible = !isGhosted;
      }
    }
  };

  const setRenderStyle = (nextStyle: RigRenderStyle) => {
    currentRenderStyle = nextStyle;
    applyStyle(currentPalette, currentState, nextStyle);
  };

  const getRenderStyle = (): RigRenderStyle => currentRenderStyle;

  // Retained as a safe no-op for caller compatibility (legacy BackSide outline hull removed)
  const setOutlineWorldWidth = (_worldWidth: number) => {};

  let currentRigId = rigId;
  const setRigId = (nextRigId: string) => {
    if (nextRigId === currentRigId) return;
    currentRigId = nextRigId;
    for (const binding of collections.fillBindings) {
      binding.mesh.userData.rigId = nextRigId;
      assignRigContourMetadata(
        binding.mesh,
        nextRigId,
        typeof binding.mesh.userData.linkName === 'string'
          ? binding.mesh.userData.linkName
          : undefined,
      );
      setRigContourState(binding.mesh, currentState);
    }
    if (fiducialFaceMesh) {
      fiducialFaceMesh.userData.rigId = nextRigId;
    }
  };

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const item of disposables) {
      item.dispose();
    }
    releaseTemplate?.();
    releaseTemplate = null;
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
    setRigId,
    dispose,
  };
}
