import * as THREE from 'three';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { CatalogEntry } from '../studio/catalog';
import { ROS_TO_GLTF_WRAPPER_NAME } from './coords';
import {
  clearInMemoryRigModel,
  clearInMemoryUrdfXml,
  cloneInMemoryRigModel,
  getInMemoryRigModel,
  getInMemoryUrdfXml,
  IN_MEMORY_GLB_SCHEME,
  isInMemoryGlbUri,
  makeInMemoryGlbUri,
  registerInMemoryRigModel,
  registerInMemoryUrdfXml,
} from './inMemoryRigRegistry';
import type { CatalogUrdfSource, JointType, RigBase, RigBounds, RigSpec, Vec3 } from './types';
import { parseUrdfXml, type XmlElement } from './urdfJoin';

export {
  clearInMemoryRigModel,
  clearInMemoryUrdfXml,
  cloneInMemoryRigModel,
  getInMemoryRigModel,
  getInMemoryUrdfXml,
  IN_MEMORY_GLB_SCHEME,
  isInMemoryGlbUri,
  makeInMemoryGlbUri,
  registerInMemoryRigModel,
  registerInMemoryUrdfXml,
};

const RAD2DEG = 180 / Math.PI;
const DEFAULT_MESH_CONCURRENCY = 6;
const TRANSPARENT_1X1_GIF_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

// ==================== POSIX PATH & REMOTE URL RESOLUTION ====================

function posixDirname(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx < 0 ? '' : trimmed.slice(0, idx);
}

function posixBasename(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx < 0 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Normalizes a repository-relative POSIX path, rejecting paths that escape repo root.
 * Mirrors `ribcage.urdf_fetch._normalize_posix_rel`.
 */
export function normalizePosixRel(pathStr: string): string {
  const cleaned = pathStr.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === '.') return '';

  const parts = cleaned.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) {
        throw new Error(`Refusing path escaping repository root: ${JSON.stringify(pathStr)}`);
      }
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

/**
 * Joins a repository-relative path onto a raw base URL (GitHub/Codeberg),
 * URI-encoding each path segment safely. Mirrors `ribcage.urdf_fetch._join_raw_url`.
 */
export function joinRawUrl(rawBaseUrl: string, relPath: string): string {
  const trimmedBase = rawBaseUrl.replace(/\/+$/, '');
  const trimmedRel = relPath.replace(/^\/+/, '');
  if (!trimmedRel) return trimmedBase;
  const encoded = trimmedRel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${trimmedBase}/${encoded}`;
}

export type MeshPathResolutionSource = Pick<
  CatalogUrdfSource,
  'raw_base_url' | 'package_dir' | 'urdf_path'
>;

/**
 * Resolves ordered candidate repository-relative paths for a URDF `<mesh filename="..."/>`.
 * Mirrors `ribcage.urdf_fetch._candidate_repo_paths_for_mesh` (lines 454-535).
 */
export function resolveCandidateRepoPathsForMesh(
  rawFilename: string,
  source: Pick<CatalogUrdfSource, 'package_dir' | 'urdf_path'>,
): string[] {
  const trimmed = rawFilename.trim();
  if (!trimmed) return [];

  let urdfRel = '';
  try {
    urdfRel = normalizePosixRel(source.urdf_path || '');
  } catch {
    urdfRel = '';
  }
  const urdfDir = posixDirname(urdfRel);

  let packageDir = '';
  try {
    packageDir = normalizePosixRel(source.package_dir || '');
  } catch {
    packageDir = '';
  }

  const candidates: string[] = [];
  const addCandidate = (repoRel: string): void => {
    try {
      const norm = normalizePosixRel(repoRel);
      if (norm && !candidates.includes(norm)) {
        candidates.push(norm);
      }
    } catch {
      // Ignore candidates that escape repo root
    }
  };

  if (trimmed.startsWith('package://')) {
    const rest = trimmed.slice('package://'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0 || slashIdx === rest.length - 1) {
      return [];
    }
    const pkg = rest.slice(0, slashIdx);
    const relRaw = rest.slice(slashIdx + 1);
    let rel: string;
    try {
      rel = normalizePosixRel(relRaw);
    } catch {
      return [];
    }
    if (!rel) return [];

    if (packageDir) {
      // Case A: `<rel>` already includes `package_dir` (e.g. example-robot-data).
      if (rel === packageDir || rel.startsWith(`${packageDir}/`)) {
        addCandidate(rel);
      }
      // Case B: `<pkg>` matches basename of `package_dir`.
      if (posixBasename(packageDir) === pkg) {
        addCandidate(`${packageDir}/${rel}`);
      }
      // Case C: `<pkg>` matches an ancestor component of `package_dir`.
      let cur = packageDir;
      while (cur) {
        if (posixBasename(cur) === pkg) {
          addCandidate(`${cur}/${rel}`);
        }
        const parent = posixDirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      // Case D: Fallback inside `package_dir`, sibling of `package_dir`, `<pkg>/`, repo root.
      addCandidate(`${packageDir}/${rel}`);
      const pkgParent = posixDirname(packageDir);
      if (pkgParent) {
        addCandidate(`${pkgParent}/${pkg}/${rel}`);
      }
      addCandidate(`${pkg}/${rel}`);
      addCandidate(rel);
    } else {
      // Walk ancestors of `urdf_dir` to find matching `<pkg>` directory.
      let cur = urdfDir;
      while (cur) {
        if (posixBasename(cur) === pkg) {
          addCandidate(`${cur}/${rel}`);
        }
        const parent = posixDirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      // Repo root itself, then `<pkg>/`, then parent of `urdf_dir`, then `urdf_dir`.
      addCandidate(rel);
      addCandidate(`${pkg}/${rel}`);
      if (urdfDir) {
        const urdfParent = posixDirname(urdfDir);
        if (urdfParent) {
          addCandidate(`${urdfParent}/${rel}`);
          addCandidate(`${urdfParent}/${pkg}/${rel}`);
        }
        addCandidate(`${urdfDir}/${rel}`);
      }
    }

    return candidates;
  }

  if (/^(file:\/\/|https?:\/\/|\/)/i.test(trimmed)) {
    return [];
  }

  const joined = urdfDir ? `${urdfDir}/${trimmed}` : trimmed;
  addCandidate(joined);
  // Secondary fallback when `package_dir` is set and relative path doesn't traverse upwards
  if (packageDir && !trimmed.startsWith('..')) {
    addCandidate(`${packageDir}/${trimmed}`);
  }
  return candidates;
}

/**
 * Returns ordered candidate HTTPS URLs for a URDF `<mesh filename="..."/>`.
 */
export function buildCandidateMeshUrls(
  rawFilename: string,
  source: MeshPathResolutionSource,
): string[] {
  const trimmed = rawFilename.trim();
  if (!trimmed) return [];
  if (/^https?:\/\//i.test(trimmed)) {
    return [trimmed];
  }
  if (/^(file:\/\/|\/)/i.test(trimmed)) {
    return [];
  }
  const repoPaths = resolveCandidateRepoPathsForMesh(trimmed, source);
  return repoPaths.map((rel) => joinRawUrl(source.raw_base_url, rel));
}

// ==================== URDF PARSING & ROS Z-UP KINEMATIC FK ====================

export interface UrdfOrigin {
  xyz: Vec3;
  rpy: Vec3; // radians (ROS extrinsic XYZ == intrinsic ZYX)
}

export type UrdfGeometrySpec =
  | { kind: 'mesh'; filename: string; scale: Vec3 }
  | { kind: 'box'; size: Vec3 }
  | { kind: 'cylinder'; radius: number; length: number }
  | { kind: 'sphere'; radius: number };

export interface UrdfShapeEntry {
  name?: string;
  origin: UrdfOrigin;
  geometry: UrdfGeometrySpec;
}

export interface UrdfInertialEntry {
  origin: UrdfOrigin;
  mass?: number;
}

export interface UrdfLinkEntry {
  name: string;
  visuals: UrdfShapeEntry[];
  collisions: UrdfShapeEntry[];
  inertial?: UrdfInertialEntry;
}

export interface UrdfJointEntry {
  name: string;
  joint_type: JointType;
  parent: string;
  child: string;
  origin: UrdfOrigin;
  rpy_deg: Vec3;
  axis?: Vec3;
  lower?: number | null;
  upper?: number | null;
  effort?: number | null;
  velocity?: number | null;
}

export interface ParsedBrowserUrdf {
  robotName: string;
  rootLink: string;
  links: Map<string, UrdfLinkEntry>;
  orderedLinks: string[];
  joints: UrdfJointEntry[];
  parentByChild: Map<string, UrdfJointEntry>;
  linkTransformsRos: Map<string, THREE.Matrix4>;
}

function parseVec3Attr(raw: string | undefined, fallback: Vec3): Vec3 {
  if (!raw) return [...fallback] as Vec3;
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((tok) => Number(tok));
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) {
    return [...fallback] as Vec3;
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

function parseFiniteNum(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

function findDirectChild(el: XmlElement, tag: string): XmlElement | undefined {
  return el.children.find((c) => c.tag === tag);
}

function findDirectChildren(el: XmlElement, tag: string): XmlElement[] {
  return el.children.filter((c) => c.tag === tag);
}

function parseOriginElement(el: XmlElement | undefined): UrdfOrigin {
  if (!el) {
    return { xyz: [0, 0, 0], rpy: [0, 0, 0] };
  }
  return {
    xyz: parseVec3Attr(el.attrs.xyz, [0, 0, 0]),
    rpy: parseVec3Attr(el.attrs.rpy, [0, 0, 0]),
  };
}

function parseGeometryElement(geomEl: XmlElement | undefined): UrdfGeometrySpec | null {
  if (!geomEl) return null;

  const meshEl = findDirectChild(geomEl, 'mesh');
  if (meshEl) {
    const filename = (meshEl.attrs.filename ?? '').trim();
    if (!filename) return null;
    const scale = parseVec3Attr(meshEl.attrs.scale, [1, 1, 1]);
    return { kind: 'mesh', filename, scale };
  }

  const boxEl = findDirectChild(geomEl, 'box');
  if (boxEl) {
    const size = parseVec3Attr(boxEl.attrs.size, [0.1, 0.1, 0.1]);
    return {
      kind: 'box',
      size: [Math.abs(size[0]), Math.abs(size[1]), Math.abs(size[2])],
    };
  }

  const cylEl = findDirectChild(geomEl, 'cylinder');
  if (cylEl) {
    const radius = Math.abs(parseFiniteNum(cylEl.attrs.radius) ?? 0.05);
    const length = Math.abs(parseFiniteNum(cylEl.attrs.length) ?? 0.1);
    return { kind: 'cylinder', radius, length };
  }

  const sphEl = findDirectChild(geomEl, 'sphere');
  if (sphEl) {
    const radius = Math.abs(parseFiniteNum(sphEl.attrs.radius) ?? 0.05);
    return { kind: 'sphere', radius };
  }

  return null;
}

function parseShapeEntries(linkEl: XmlElement, tag: 'visual' | 'collision'): UrdfShapeEntry[] {
  const entries: UrdfShapeEntry[] = [];
  for (const child of findDirectChildren(linkEl, tag)) {
    const geometry = parseGeometryElement(findDirectChild(child, 'geometry'));
    if (!geometry) continue;
    const origin = parseOriginElement(findDirectChild(child, 'origin'));
    const name = child.attrs.name?.trim() || undefined;
    entries.push({ ...(name ? { name } : {}), origin, geometry });
  }
  return entries;
}

function parseJointType(raw: string | undefined): JointType {
  const normalized = (raw ?? 'fixed').trim().toLowerCase();
  if (
    normalized === 'fixed' ||
    normalized === 'revolute' ||
    normalized === 'continuous' ||
    normalized === 'prismatic'
  ) {
    return normalized;
  }
  return 'fixed';
}

export function rosRpyRadToQuat(rpyRad: Readonly<Vec3>): THREE.Quaternion {
  const euler = new THREE.Euler(rpyRad[0], rpyRad[1], rpyRad[2], 'ZYX');
  return new THREE.Quaternion().setFromEuler(euler);
}

export function rosOriginToMatrix4(origin: UrdfOrigin): THREE.Matrix4 {
  const pos = new THREE.Vector3(origin.xyz[0], origin.xyz[1], origin.xyz[2]);
  const quat = rosRpyRadToQuat(origin.rpy);
  return new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
}

function normalizeZero(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return Math.abs(rounded) < 1e-9 ? 0 : rounded;
}

/**
 * Parses a URDF XML string using `parseUrdfXml`, detects the root link, and computes
 * exact ROS Z-up forward-kinematics transforms for every link.
 */
export function parseBrowserUrdfXml(xmlInput: string): ParsedBrowserUrdf {
  const root = parseUrdfXml(xmlInput);
  if (root.tag !== 'robot') {
    throw new Error(`Expected <robot> root element in URDF, got <${root.tag}>`);
  }

  const robotName = root.attrs.name?.trim() || 'robot';
  const links = new Map<string, UrdfLinkEntry>();
  const declaredOrder: string[] = [];

  for (const linkEl of findDirectChildren(root, 'link')) {
    const name = linkEl.attrs.name?.trim();
    if (!name) continue;
    const visuals = parseShapeEntries(linkEl, 'visual');
    const collisions = parseShapeEntries(linkEl, 'collision');
    const inertialEl = findDirectChild(linkEl, 'inertial');
    let inertial: UrdfInertialEntry | undefined;
    if (inertialEl) {
      const massEl = findDirectChild(inertialEl, 'mass');
      const massVal = parseFiniteNum(massEl?.attrs.value);
      inertial = {
        origin: parseOriginElement(findDirectChild(inertialEl, 'origin')),
        ...(massVal !== null ? { mass: massVal } : {}),
      };
    }

    const existing = links.get(name);
    if (existing) {
      existing.visuals.push(...visuals);
      existing.collisions.push(...collisions);
      if (inertial && !existing.inertial) {
        existing.inertial = inertial;
      }
    } else {
      links.set(name, {
        name,
        visuals,
        collisions,
        ...(inertial ? { inertial } : {}),
      });
      declaredOrder.push(name);
    }
  }

  const joints: UrdfJointEntry[] = [];
  const parentByChild = new Map<string, UrdfJointEntry>();
  const childrenByParent = new Map<string, UrdfJointEntry[]>();

  const ensureLinkExists = (linkName: string): void => {
    if (!links.has(linkName)) {
      links.set(linkName, { name: linkName, visuals: [], collisions: [] });
      declaredOrder.push(linkName);
    }
  };

  for (const jointEl of findDirectChildren(root, 'joint')) {
    const name = jointEl.attrs.name?.trim();
    const parentName = findDirectChild(jointEl, 'parent')?.attrs.link?.trim();
    const childName = findDirectChild(jointEl, 'child')?.attrs.link?.trim();
    if (!name || !parentName || !childName) continue;

    ensureLinkExists(parentName);
    ensureLinkExists(childName);

    const origin = parseOriginElement(findDirectChild(jointEl, 'origin'));
    const rpyDeg: Vec3 = [
      normalizeZero(origin.rpy[0] * RAD2DEG),
      normalizeZero(origin.rpy[1] * RAD2DEG),
      normalizeZero(origin.rpy[2] * RAD2DEG),
    ];
    const axisEl = findDirectChild(jointEl, 'axis');
    const limitEl = findDirectChild(jointEl, 'limit');

    const joint: UrdfJointEntry = {
      name,
      joint_type: parseJointType(jointEl.attrs.type),
      parent: parentName,
      child: childName,
      origin,
      rpy_deg: rpyDeg,
      ...(axisEl ? { axis: parseVec3Attr(axisEl.attrs.xyz, [0, 0, 1]) } : {}),
      ...(limitEl
        ? {
            lower: parseFiniteNum(limitEl.attrs.lower),
            upper: parseFiniteNum(limitEl.attrs.upper),
            effort: parseFiniteNum(limitEl.attrs.effort),
            velocity: parseFiniteNum(limitEl.attrs.velocity),
          }
        : {}),
    };
    joints.push(joint);

    if (!parentByChild.has(childName) && childName !== parentName) {
      parentByChild.set(childName, joint);
      const list = childrenByParent.get(parentName);
      if (list) {
        list.push(joint);
      } else {
        childrenByParent.set(parentName, [joint]);
      }
    }
  }

  // Root link: unique link with no incoming parent joint; deterministic fallback to first declared link
  const rootCandidates = declaredOrder.filter((name) => !parentByChild.has(name));
  const rootLink = rootCandidates[0] ?? declaredOrder[0] ?? 'base_link';
  ensureLinkExists(rootLink);

  // Compute exact ROS Z-up FK transforms via BFS from rootLink (plus disconnected roots)
  const linkTransformsRos = new Map<string, THREE.Matrix4>();
  const orderedLinks: string[] = [];
  const visited = new Set<string>();

  const bfsFrom = (startLink: string): void => {
    if (visited.has(startLink)) return;
    visited.add(startLink);
    linkTransformsRos.set(startLink, new THREE.Matrix4().identity());
    orderedLinks.push(startLink);

    const queue: string[] = [startLink];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const parentMat = linkTransformsRos.get(current)!;
      const outgoing = childrenByParent.get(current);
      if (!outgoing) continue;

      for (const joint of outgoing) {
        if (visited.has(joint.child)) continue;
        visited.add(joint.child);
        const childMat = parentMat.clone().multiply(rosOriginToMatrix4(joint.origin));
        linkTransformsRos.set(joint.child, childMat);
        orderedLinks.push(joint.child);
        queue.push(joint.child);
      }
    }
  };

  bfsFrom(rootLink);
  for (const name of declaredOrder) {
    bfsFrom(name);
  }

  return {
    robotName,
    rootLink,
    links,
    orderedLinks,
    joints,
    parentByChild,
    linkTransformsRos,
  };
}

// ==================== MESH PARSING (STL / DAE / OBJ / PRIMITIVES) ====================

function extractMeshExtension(urlOrFilename: string): string {
  const withoutQuery = urlOrFilename.split(/[?#]/, 1)[0] ?? urlOrFilename;
  const dotIdx = withoutQuery.lastIndexOf('.');
  if (dotIdx < 0) return '';
  return withoutQuery.slice(dotIdx).toLowerCase();
}

function detectColladaUpAxis(daeXml: string): 'Z_UP' | 'Y_UP' | 'X_UP' {
  const match = /<up_axis\b[^>]*>\s*([^<\s]+)\s*<\/up_axis>/i.exec(daeXml);
  const axis = match?.[1]?.trim().toUpperCase();
  if (axis === 'Z_UP') return 'Z_UP';
  if (axis === 'X_UP') return 'X_UP';
  return 'Y_UP';
}

/**
 * Strips external image/texture references from Collada XML so Three.js `ColladaLoader`
 * never attempts network/CORS texture fetches (Studio's CAD line-art pipeline ignores textures).
 */
function sanitizeColladaXmlForOfflineGeometry(daeXml: string): string {
  return daeXml
    .replace(/<library_images\b[^>]*>[\s\S]*?<\/library_images>/gi, '')
    .replace(/<library_images\b[^>]*\/>/gi, '')
    .replace(/<texture\b[^>]*>[\s\S]*?<\/texture>/gi, '')
    .replace(/<texture\b[^>]*\/>/gi, '');
}

function hasAnyRenderableMesh(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((obj) => {
    if (found) return;
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      const pos = mesh.geometry?.getAttribute('position');
      if (pos && pos.count > 0) {
        found = true;
      }
    }
  });
  return found;
}

function createOfflineSafeLoadingManager(): THREE.LoadingManager {
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(() => TRANSPARENT_1X1_GIF_DATA_URI);
  return manager;
}

/**
 * Parses a fetched mesh payload (`.stl`, `.dae`, `.obj`) into a `THREE.Object3D`
 * normalized into **ROS Z-up** link-local space (meters).
 */
export function parseMeshPayloadToRosZUp(
  payload: ArrayBuffer,
  urlOrFilename: string,
): THREE.Object3D {
  const ext = extractMeshExtension(urlOrFilename);
  const decoder = new TextDecoder('utf-8');

  if (ext === '.stl') {
    const loader = new STLLoader();
    const geometry = loader.parse(payload);
    const pos = geometry.getAttribute('position');
    if (!pos || pos.count === 0) {
      geometry.dispose();
      throw new Error(`STL mesh "${urlOrFilename}" contained zero vertices`);
    }
    if (!geometry.getAttribute('normal')) {
      geometry.computeVertexNormals();
    }
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
    mesh.name = posixBasename(urlOrFilename);
    return mesh;
  }

  if (ext === '.dae') {
    const rawText = decoder.decode(payload);
    const upAxis = detectColladaUpAxis(rawText);
    const sanitizedText = sanitizeColladaXmlForOfflineGeometry(rawText);
    const manager = createOfflineSafeLoadingManager();
    const loader = new ColladaLoader(manager);
    const collada = loader.parse(sanitizedText, '');
    const scene = collada.scene;

    // Normalize Collada scene from Three.js `ColladaLoader` output into ROS Z-up:
    // - Z_UP: ColladaLoader auto-set `scene.rotation.x = -PI/2` (Z_UP -> Y_UP). Undo to (0, 0, 0).
    // - Y_UP: ColladaLoader left rotation (0, 0, 0). Rotate +PI/2 around X: (x, y, z) -> (x, -z, y).
    // - X_UP: ColladaLoader left rotation (0, 0, 0). Rotate -PI/2 around Y: (x, y, z) -> (-z, y, x).
    // Preserve `scene.scale` (which ColladaLoader already multiplied by `<unit meter="..."/>`).
    if (upAxis === 'Z_UP') {
      scene.rotation.set(0, 0, 0);
    } else if (upAxis === 'Y_UP') {
      scene.rotation.set(Math.PI / 2, 0, 0);
    } else {
      scene.rotation.set(0, -Math.PI / 2, 0);
    }
    scene.updateMatrixWorld(true);

    if (!hasAnyRenderableMesh(scene)) {
      throw new Error(`Collada mesh "${urlOrFilename}" contained no renderable mesh geometry`);
    }
    return scene;
  }

  if (ext === '.obj') {
    const text = decoder.decode(payload);
    const loader = new OBJLoader();
    const objGroup = loader.parse(text);
    if (!hasAnyRenderableMesh(objGroup)) {
      throw new Error(`OBJ mesh "${urlOrFilename}" contained no renderable mesh geometry`);
    }
    return objGroup;
  }

  throw new Error(`Unsupported URDF mesh format "${ext || '(none)'}" for "${urlOrFilename}"`);
}

function buildPrimitiveObjectRosZUp(geometry: Exclude<UrdfGeometrySpec, { kind: 'mesh' }>): THREE.Mesh {
  let bufferGeo: THREE.BufferGeometry;
  if (geometry.kind === 'box') {
    bufferGeo = new THREE.BoxGeometry(
      Math.max(1e-4, geometry.size[0]),
      Math.max(1e-4, geometry.size[1]),
      Math.max(1e-4, geometry.size[2]),
    );
  } else if (geometry.kind === 'cylinder') {
    // Three.js CylinderGeometry is Y-axis aligned; URDF <cylinder> is Z-axis aligned in ROS Z-up.
    bufferGeo = new THREE.CylinderGeometry(
      Math.max(1e-4, geometry.radius),
      Math.max(1e-4, geometry.radius),
      Math.max(1e-4, geometry.length),
      24,
    );
    bufferGeo.rotateX(Math.PI / 2);
  } else {
    bufferGeo = new THREE.SphereGeometry(Math.max(1e-4, geometry.radius), 24, 16);
  }
  return new THREE.Mesh(bufferGeo, new THREE.MeshStandardMaterial());
}

function cloneObjectWithFreshGeometries(source: THREE.Object3D): THREE.Object3D {
  const cloned = source.clone(true);
  cloned.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) {
        mesh.geometry = mesh.geometry.clone();
      }
    }
  });
  return cloned;
}

// ==================== BOUNDED CONCURRENCY FETCH POOL ====================

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
}

interface FetchedMeshEntry {
  rawFilename: string;
  winningUrl: string;
  objectRos: THREE.Object3D;
}

async function fetchAndParseMeshWithCandidates(
  rawFilename: string,
  source: MeshPathResolutionSource,
  fetchFn: typeof fetch,
): Promise<{ entry?: FetchedMeshEntry; error?: string }> {
  const candidates = buildCandidateMeshUrls(rawFilename, source);
  if (candidates.length === 0) {
    return { error: `No resolvable remote URL candidates for mesh "${rawFilename}"` };
  }

  let lastError = `Failed to fetch mesh "${rawFilename}"`;
  for (const url of candidates) {
    try {
      const res = await fetchFn(url);
      if (!res.ok) {
        lastError = `HTTP ${res.status} fetching "${url}"`;
        continue;
      }
      const rawBuf = await res.arrayBuffer();
      const objectRos = parseMeshPayloadToRosZUp(rawBuf, url);
      return {
        entry: {
          rawFilename,
          winningUrl: res.url || url,
          objectRos,
        },
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { error: lastError };
}

// ==================== REMOTE URDF RIG LOADER ====================

export interface LoadRemoteUrdfOptions {
  source: CatalogUrdfSource;
  entry?: Partial<Pick<CatalogEntry, 'id' | 'title' | 'python_attr' | 'source_hash'>>;
  fetchImpl?: typeof fetch;
  concurrency?: number;
  onProgress?: (loaded: number, total: number, label: string) => void;
}

export interface BrowserUrdfLoadResult {
  spec: RigSpec;
  model: THREE.Object3D;
  urdfXml: string;
  urdfMeshes: Record<string, string>;
  linkTransformsRos: Map<string, THREE.Matrix4>;
  warnings: string[];
}

function deriveRobotSlugFromPath(urdfPath: string): string {
  const base = posixBasename(urdfPath);
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const cleaned = stem.replace(/_description$/i, '').replace(/[^A-Za-z0-9_-]+/g, '_');
  return cleaned || 'robot';
}

function chooseRigBase(
  source: CatalogUrdfSource,
  entry?: Partial<Pick<CatalogEntry, 'id' | 'python_attr'>>,
): RigBase {
  const pyAttr = entry?.python_attr?.trim();
  if (pyAttr) {
    return { kind: 'catalog', robot: pyAttr };
  }
  const entryId = entry?.id?.trim();
  if (entryId && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entryId)) {
    return { kind: 'catalog', robot: entryId };
  }
  return { kind: 'urdf', path: source.urdf_url };
}

function computeModelBoundsAndCenter(model: THREE.Object3D): {
  bounds: RigBounds;
  center: Vec3;
} {
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  if (
    box.isEmpty() ||
    !Number.isFinite(box.min.x) ||
    !Number.isFinite(box.max.x) ||
    !Number.isFinite(box.min.y) ||
    !Number.isFinite(box.max.y) ||
    !Number.isFinite(box.min.z) ||
    !Number.isFinite(box.max.z)
  ) {
    return {
      bounds: { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] },
      center: [0, 0, 0],
    };
  }
  const min: Vec3 = [
    normalizeZero(box.min.x),
    normalizeZero(box.min.y),
    normalizeZero(box.min.z),
  ];
  const max: Vec3 = [
    normalizeZero(box.max.x),
    normalizeZero(box.max.y),
    normalizeZero(box.max.z),
  ];
  const center: Vec3 = [
    normalizeZero(0.5 * (min[0] + max[0])),
    normalizeZero(0.5 * (min[1] + max[1])),
    normalizeZero(0.5 * (min[2] + max[2])),
  ];
  return { bounds: { min, max }, center };
}

/**
 * Fetches a remote pinned URDF and all referenced meshes directly in the browser,
 * parses STL/DAE/OBJ/primitives into an upright `gltf_y_up` Three.js scene graph
 * (with `ros_z_up_to_gltf_y_up` wrapper and named link groups matching `ribcage` GLBs),
 * caches the XML & in-memory model, and returns a complete `rig.spec.v1` `RigSpec`.
 */
export async function loadRemoteUrdfRig(
  options: LoadRemoteUrdfOptions,
): Promise<BrowserUrdfLoadResult> {
  const { source, entry, onProgress } = options;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (!fetchFn) {
    throw new Error('fetch is not available to load remote URDF');
  }
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_MESH_CONCURRENCY);
  const warnings: string[] = [];

  // 1. Fetch URDF XML (check in-memory cache first if already loaded)
  const urdfUrl = source.urdf_url.trim();
  let urdfXml = getInMemoryUrdfXml(urdfUrl);
  if (!urdfXml) {
    const res = await fetchFn(urdfUrl, {
      headers: { Accept: 'application/xml, text/xml, text/plain, */*' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch remote URDF "${urdfUrl}": HTTP ${res.status}`);
    }
    urdfXml = await res.text();
  }

  // 2. Parse URDF XML & compute ROS Z-up FK
  const parsed = parseBrowserUrdfXml(urdfXml);
  registerInMemoryUrdfXml(urdfUrl, urdfXml);

  // 3. Collect unique visual mesh filenames
  const uniqueVisualMeshes: string[] = [];
  const seenVisualMeshes = new Set<string>();
  for (const linkName of parsed.orderedLinks) {
    const link = parsed.links.get(linkName);
    if (!link) continue;
    for (const vis of link.visuals) {
      if (vis.geometry.kind === 'mesh' && !seenVisualMeshes.has(vis.geometry.filename)) {
        seenVisualMeshes.add(vis.geometry.filename);
        uniqueVisualMeshes.push(vis.geometry.filename);
      }
    }
  }

  const fetchedMeshes = new Map<string, FetchedMeshEntry>();
  const urdfMeshes: Record<string, string> = {};
  const totalMeshes = uniqueVisualMeshes.length;
  let loadedMeshes = 0;

  if (totalMeshes === 0) {
    onProgress?.(1, 1, posixBasename(source.urdf_path) || parsed.robotName);
  } else {
    await runWithBoundedConcurrency(uniqueVisualMeshes, concurrency, async (rawFilename) => {
      const outcome = await fetchAndParseMeshWithCandidates(rawFilename, source, fetchFn);
      if (outcome.entry) {
        fetchedMeshes.set(rawFilename, outcome.entry);
        urdfMeshes[rawFilename] = outcome.entry.winningUrl;
      } else {
        const msg = `Failed to load visual mesh "${rawFilename}": ${outcome.error ?? 'unknown error'}`;
        warnings.push(msg);
        console.warn(`[browserUrdfLoader] ${msg}`);
      }
      loadedMeshes += 1;
      onProgress?.(loadedMeshes, totalMeshes, posixBasename(rawFilename) || rawFilename);
    });
  }

  // 4. Identify any links needing collision-mesh fallback due to failed visual meshes
  const collisionFallbackMeshesNeeded: string[] = [];
  const seenCollisionFallback = new Set<string>();
  const linksWithFailedVisuals = new Set<string>();

  for (const linkName of parsed.orderedLinks) {
    const link = parsed.links.get(linkName);
    if (!link) continue;
    let linkHasFailure = false;
    let linkHasAnyVisualMeshOrPrim = false;
    for (const vis of link.visuals) {
      if (vis.geometry.kind === 'mesh') {
        if (fetchedMeshes.has(vis.geometry.filename)) {
          linkHasAnyVisualMeshOrPrim = true;
        } else {
          linkHasFailure = true;
        }
      } else {
        linkHasAnyVisualMeshOrPrim = true;
      }
    }
    if (linkHasFailure && !linkHasAnyVisualMeshOrPrim) {
      linksWithFailedVisuals.add(linkName);
      for (const col of link.collisions) {
        if (
          col.geometry.kind === 'mesh' &&
          !fetchedMeshes.has(col.geometry.filename) &&
          !seenCollisionFallback.has(col.geometry.filename)
        ) {
          seenCollisionFallback.add(col.geometry.filename);
          collisionFallbackMeshesNeeded.push(col.geometry.filename);
        }
      }
    }
  }

  if (collisionFallbackMeshesNeeded.length > 0) {
    await runWithBoundedConcurrency(collisionFallbackMeshesNeeded, concurrency, async (rawFilename) => {
      const outcome = await fetchAndParseMeshWithCandidates(rawFilename, source, fetchFn);
      if (outcome.entry) {
        fetchedMeshes.set(rawFilename, outcome.entry);
        urdfMeshes[rawFilename] = outcome.entry.winningUrl;
      } else {
        const msg = `Failed to load fallback collision mesh "${rawFilename}": ${outcome.error ?? 'unknown error'}`;
        warnings.push(msg);
        console.warn(`[browserUrdfLoader] ${msg}`);
      }
    });
  }

  // 5. Assemble Three.js scene graph:
  //    rootGroup -> ros_z_up_to_gltf_y_up (Rx(-90 deg)) -> nested link groups in ROS Z-up
  const rawEntryId = entry?.id?.trim();
  const pyAttr = entry?.python_attr?.trim();
  const preferredRigName =
    rawEntryId && pyAttr && rawEntryId === `robot_${pyAttr}` ? pyAttr : rawEntryId;
  const rigName = preferredRigName || parsed.robotName || deriveRobotSlugFromPath(source.urdf_path);
  const rootGroup = new THREE.Group();
  rootGroup.name = rigName;

  const rosWrapper = new THREE.Group();
  rosWrapper.name = ROS_TO_GLTF_WRAPPER_NAME;
  rosWrapper.rotation.set(-Math.PI / 2, 0, 0);
  rootGroup.add(rosWrapper);

  const linkGroups = new Map<string, THREE.Group>();
  for (const linkName of parsed.orderedLinks) {
    const grp = new THREE.Group();
    grp.name = linkName;
    linkGroups.set(linkName, grp);
  }

  // Wire link hierarchy in ROS Z-up matching joint origins
  for (const linkName of parsed.orderedLinks) {
    const grp = linkGroups.get(linkName)!;
    const incomingJoint = parsed.parentByChild.get(linkName);
    if (incomingJoint && linkGroups.has(incomingJoint.parent) && incomingJoint.parent !== linkName) {
      const parentGrp = linkGroups.get(incomingJoint.parent)!;
      grp.position.set(
        incomingJoint.origin.xyz[0],
        incomingJoint.origin.xyz[1],
        incomingJoint.origin.xyz[2],
      );
      grp.quaternion.copy(rosRpyRadToQuat(incomingJoint.origin.rpy));
      parentGrp.add(grp);
    } else {
      rosWrapper.add(grp);
    }
  }

  const attachShapeEntries = (
    linkGrp: THREE.Group,
    linkName: string,
    entries: readonly UrdfShapeEntry[],
    kind: 'visual' | 'collision',
  ): number => {
    let added = 0;
    for (let i = 0; i < entries.length; i++) {
      const entryShape = entries[i]!;
      let geomObj: THREE.Object3D | null = null;
      if (entryShape.geometry.kind === 'mesh') {
        const fetched = fetchedMeshes.get(entryShape.geometry.filename);
        if (!fetched) continue;
        geomObj = cloneObjectWithFreshGeometries(fetched.objectRos);
        const [sx, sy, sz] = entryShape.geometry.scale;
        if (sx !== 1 || sy !== 1 || sz !== 1) {
          const scaleWrapper = new THREE.Group();
          scaleWrapper.scale.set(sx, sy, sz);
          scaleWrapper.add(geomObj);
          geomObj = scaleWrapper;
        }
      } else {
        geomObj = buildPrimitiveObjectRosZUp(entryShape.geometry);
      }

      const shapeGroup = new THREE.Group();
      shapeGroup.name = `${linkName}/${kind}_${i}`;
      shapeGroup.position.set(
        entryShape.origin.xyz[0],
        entryShape.origin.xyz[1],
        entryShape.origin.xyz[2],
      );
      shapeGroup.quaternion.copy(rosRpyRadToQuat(entryShape.origin.rpy));
      shapeGroup.add(geomObj);
      linkGrp.add(shapeGroup);
      added += 1;
    }
    return added;
  };

  for (const linkName of parsed.orderedLinks) {
    const link = parsed.links.get(linkName);
    const linkGrp = linkGroups.get(linkName);
    if (!link || !linkGrp) continue;

    const addedVisuals = attachShapeEntries(linkGrp, linkName, link.visuals, 'visual');
    if (addedVisuals === 0 && linksWithFailedVisuals.has(linkName) && link.collisions.length > 0) {
      attachShapeEntries(linkGrp, linkName, link.collisions, 'collision');
    }
  }

  // 6. Compute Three.js Y-up bounds/center and register in-memory model
  const { bounds, center } = computeModelBoundsAndCenter(rootGroup);
  const glbUri = makeInMemoryGlbUri(entry?.id?.trim() || rigName);
  registerInMemoryRigModel(glbUri, rootGroup);

  const sourceHash = entry?.source_hash?.trim() || source.commit?.trim() || undefined;
  const spec: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: rigName,
    root_link: parsed.rootLink,
    base: chooseRigBase(source, entry),
    frames: [],
    mounts: [],
    drivers: {},
    links: [...parsed.orderedLinks],
    ...(pyAttr ? { python_attr: pyAttr } : {}),
    urdf_source: { ...source },
    assets: {
      glb: glbUri,
      coordinate_system: 'gltf_y_up',
      ...(sourceHash ? { source_hash: sourceHash } : {}),
      link_nodes: [...parsed.orderedLinks],
      center,
      bounds,
      urdf: urdfUrl,
      urdf_meshes: { ...urdfMeshes },
      urdf_source: { ...source },
    },
  };

  return {
    spec,
    model: rootGroup,
    urdfXml,
    urdfMeshes,
    linkTransformsRos: parsed.linkTransformsRos,
    warnings,
  };
}
