import * as THREE from 'three';

export const IN_MEMORY_GLB_SCHEME = 'urdf-mem://';

const inMemoryRigModels = new Map<string, THREE.Object3D>();
const inMemoryUrdfXmlCache = new Map<string, string>();

export function makeInMemoryGlbUri(id: string): string {
  const cleaned = id.trim() || 'robot';
  return `${IN_MEMORY_GLB_SCHEME}${cleaned}`;
}

export function isInMemoryGlbUri(uri: string | null | undefined): uri is string {
  return typeof uri === 'string' && uri.startsWith(IN_MEMORY_GLB_SCHEME);
}

export function registerInMemoryRigModel(uri: string, model: THREE.Object3D): void {
  inMemoryRigModels.set(uri, model);
}

export function getInMemoryRigModel(uri: string): THREE.Object3D | undefined {
  return inMemoryRigModels.get(uri);
}

/**
 * Returns an independent scene-graph clone of the registered in-memory model.
 * Geometries and materials are cloned onto the returned tree so caller mutations
 * or disposal cannot corrupt the master cached model.
 */
export function cloneInMemoryRigModel(uri: string): THREE.Object3D | undefined {
  const master = inMemoryRigModels.get(uri);
  if (!master) return undefined;
  const cloned = master.clone(true);
  cloned.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) {
        mesh.geometry = mesh.geometry.clone();
      }
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => (m ? m.clone() : m));
      } else if (mesh.material) {
        mesh.material = mesh.material.clone();
      }
    }
  });
  return cloned;
}

export function clearInMemoryRigModel(uri?: string): void {
  if (uri === undefined) {
    inMemoryRigModels.clear();
    return;
  }
  inMemoryRigModels.delete(uri);
}

export function registerInMemoryUrdfXml(url: string, xml: string): void {
  inMemoryUrdfXmlCache.set(url, xml);
}

export function getInMemoryUrdfXml(url: string): string | undefined {
  return inMemoryUrdfXmlCache.get(url);
}

export function clearInMemoryUrdfXml(url?: string): void {
  if (url === undefined) {
    inMemoryUrdfXmlCache.clear();
    return;
  }
  inMemoryUrdfXmlCache.delete(url);
}
