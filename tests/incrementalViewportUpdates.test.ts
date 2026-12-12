// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { RigSpec } from '../src/spec/types';
import { getThemePalette } from '../src/shared/theme';
import {
  clearInMemoryRigModel,
  makeInMemoryGlbUri,
  registerInMemoryRigModel,
} from '../src/spec/inMemoryRigRegistry';
import * as lineArtModule from '../src/viewer/lineArt';
import {
  buildLineArtRigVisual,
  clearLineArtGeometryCache,
  getLineArtGeometryCacheSize,
} from '../src/viewer/lineArt';
import * as contourPassModule from '../src/viewer/contourPass';
import { disposeObjectTree } from '../src/studio/tfVisuals';
import { StudioViewport } from '../src/studio/StudioViewport';
import { attachSubRig, removeMountAtPath, reparentMount, updateMountAtPath } from '../src/studio/state';

function makeGlbRigSpec(name: string, glbUrl: string): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link: 'base',
    links: ['base'],
    base: {
      kind: 'primitives',
      bodies: [
        {
          link: 'base',
          name: `${name}_body`,
          shape: { kind: 'box', size: [0.3, 0.2, 0.1] },
        },
      ],
    },
    frames: [
      {
        name: 'top_mount',
        parent: 'base',
        xyz: [0, 0, 0.08],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [],
    assets: {
      glb: glbUrl,
      coordinate_system: 'gltf_y_up',
      link_nodes: ['base'],
    },
  };
}

function makeMockGlbScene(width: number, height: number, depth: number): THREE.Group {
  const scene = new THREE.Group();
  scene.name = 'Scene';
  const base = new THREE.Group();
  base.name = 'base';
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(width, height, depth),
    new THREE.MeshStandardMaterial({ color: 0x667788 }),
  );
  mesh.name = 'base_mesh';
  base.add(mesh);
  scene.add(base);
  return scene;
}

interface ViewportInternal {
  rootVisual: lineArtModule.LineArtRigVisual | null;
  subRigs: Array<{
    mountName: string;
    mountPath: string[];
    parentFrame: string;
    parentSubRig: unknown;
    wrapper: THREE.Group;
    visual: lineArtModule.LineArtRigVisual;
    guideLine: THREE.Line;
  }>;
  assemblyGroup: THREE.Group;
  guidesGroup: THREE.Group;
  allPickMeshes: THREE.Mesh[];
}

describe('Incremental StudioViewport.setSpec reconciliation (#597)', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    clearLineArtGeometryCache();
    clearInMemoryRigModel();
    container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
    document.body.appendChild(container);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLineArtGeometryCache();
    clearInMemoryRigModel();
    container.remove();
  });

  it('reuses root and untouched sibling visuals on mount delete (including nested children) without calling buildLineArtRigVisual', async () => {
    const mockScenes = new Map<string, THREE.Group>([
      ['/test-597/go2.glb', makeMockGlbScene(0.6, 0.25, 0.3)],
      ['/test-597/compute.glb', makeMockGlbScene(0.18, 0.08, 0.14)],
      ['/test-597/mid360.glb', makeMockGlbScene(0.07, 0.07, 0.07)],
      ['/test-597/realsense.glb', makeMockGlbScene(0.09, 0.03, 0.03)],
    ]);
    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
      const scene = mockScenes.get(url);
      if (!scene) throw new Error(`Unexpected GLB url ${url}`);
      onLoad({ scene } as never);
    });

    const buildSpy = vi.spyOn(lineArtModule, 'buildLineArtRigVisual');

    const rootSpec = makeGlbRigSpec('go2', '/test-597/go2.glb');
    const computeSpec = makeGlbRigSpec('compute', '/test-597/compute.glb');
    const mid360Spec = makeGlbRigSpec('mid360', '/test-597/mid360.glb');
    const realsenseSpec = makeGlbRigSpec('realsense_d435i', '/test-597/realsense.glb');

    const computeWithLidar = attachSubRig(computeSpec, mid360Spec, {
      name: 'mid360',
      parent: 'top_mount',
      xyz: [0, 0, 0.02],
      rpy_deg: [0, 0, 0],
    }).spec;
    const withCompute = attachSubRig(rootSpec, computeWithLidar, {
      name: 'compute',
      parent: 'top_mount',
      xyz: [0, 0, 0.04],
      rpy_deg: [0, 0, 0],
    }).spec;
    const fullSpec = attachSubRig(withCompute, realsenseSpec, {
      name: 'realsense',
      parent: 'base',
      xyz: [0.28, 0, 0.02],
      rpy_deg: [0, 0, 0],
    }).spec;

    const viewport = new StudioViewport(container);
    await viewport.setSpec(fullSpec, { resetCamera: true });
    expect(buildSpy).toHaveBeenCalledTimes(4); // root + compute + mid360 + realsense

    const internal = viewport as unknown as ViewportInternal;
    const initialRootVisual = internal.rootVisual!;
    const initialComputeSub = internal.subRigs.find((s) => s.mountPath.join('/') === 'compute')!;
    const initialMid360Sub = internal.subRigs.find((s) => s.mountPath.join('/') === 'compute/mid360')!;
    const initialRealsenseSub = internal.subRigs.find((s) => s.mountPath.join('/') === 'realsense')!;
    expect(initialComputeSub).toBeDefined();
    expect(initialMid360Sub).toBeDefined();
    expect(initialRealsenseSub).toBeDefined();

    const realsenseDisposeSpy = vi.spyOn(initialRealsenseSub.visual, 'dispose');
    const rootDisposeSpy = vi.spyOn(initialRootVisual, 'dispose');
    const computeDisposeSpy = vi.spyOn(initialComputeSub.visual, 'dispose');
    const mid360DisposeSpy = vi.spyOn(initialMid360Sub.visual, 'dispose');

    // Hover the mount we are about to delete so we verify stale hover cleanup
    viewport.setHoveredRigKey('realsense', { notify: false });
    buildSpy.mockClear();

    // 1. Delete leaf sibling mount 'realsense'
    const afterDeleteLeaf = removeMountAtPath(fullSpec, ['realsense']);
    await viewport.setSpec(afterDeleteLeaf, { selection: null, resetCamera: false });

    expect(buildSpy).toHaveBeenCalledTimes(0);
    expect(rootDisposeSpy).not.toHaveBeenCalled();
    expect(computeDisposeSpy).not.toHaveBeenCalled();
    expect(mid360DisposeSpy).not.toHaveBeenCalled();
    expect(realsenseDisposeSpy).toHaveBeenCalledTimes(1);

    expect(internal.rootVisual).toBe(initialRootVisual);
    expect(internal.subRigs.map((s) => s.mountPath.join('/'))).toEqual([
      'compute',
      'compute/mid360',
    ]);
    expect(internal.subRigs[0]!.visual).toBe(initialComputeSub.visual);
    expect(internal.subRigs[1]!.visual).toBe(initialMid360Sub.visual);
    expect(internal.assemblyGroup.children).not.toContain(initialRealsenseSub.wrapper);
    expect(internal.guidesGroup.children).not.toContain(initialRealsenseSub.guideLine);
    expect(internal.allPickMeshes.some((m) => m.userData.rigKey === 'realsense')).toBe(false);
    expect(viewport.getHoveredRigKey()).toBeNull();

    // 2. Delete parent mount 'compute' (must detach & dispose both 'compute' and nested 'compute/mid360')
    const afterDeleteParent = removeMountAtPath(afterDeleteLeaf, ['compute']);
    await viewport.setSpec(afterDeleteParent, { selection: null, resetCamera: false });

    expect(buildSpy).toHaveBeenCalledTimes(0);
    expect(rootDisposeSpy).not.toHaveBeenCalled();
    expect(computeDisposeSpy).toHaveBeenCalledTimes(1);
    expect(mid360DisposeSpy).toHaveBeenCalledTimes(1);
    expect(internal.rootVisual).toBe(initialRootVisual);
    expect(internal.subRigs).toHaveLength(0);
    expect(internal.assemblyGroup.children).toEqual([initialRootVisual.group]);
    expect(internal.guidesGroup.children).toHaveLength(0);
    expect(internal.allPickMeshes).toEqual(initialRootVisual.pickMeshes);
    expect(viewport.getTfGraph()?.nodes.some((n) => n.rigPath.length > 0)).toBe(false);

    // 3. Undo (restore fullSpec): root is STILL reused; only restored mounts build (and hit geometry cache)
    await viewport.setSpec(fullSpec, { selection: null, resetCamera: false });
    expect(internal.rootVisual).toBe(initialRootVisual);
    expect(rootDisposeSpy).not.toHaveBeenCalled();
    expect(buildSpy).toHaveBeenCalledTimes(3); // compute + mid360 + realsense, NOT root!
    expect(internal.subRigs).toHaveLength(3);

    // Verify explode, render style, theme, and TF mode remain healthy on reused + restored visuals
    viewport.setExploded(true, { immediate: true });
    viewport.setRenderStyle('wireframe');
    viewport.setTheme('light');
    viewport.setTfMode('all');
    expect(viewport.getTfGraph()?.nodes.length).toBeGreaterThan(3);

    viewport.destroy();
  });

  it('reuses unchanged visuals on attach, rename, and reparent while syncing pickMeshes and contour metadata', async () => {
    const mockScenes = new Map<string, THREE.Group>([
      ['/test-597-edit/root.glb', makeMockGlbScene(0.5, 0.2, 0.25)],
      ['/test-597-edit/rack.glb', makeMockGlbScene(0.16, 0.08, 0.14)],
      ['/test-597-edit/cam.glb', makeMockGlbScene(0.08, 0.03, 0.03)],
    ]);
    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
      const scene = mockScenes.get(url);
      if (!scene) throw new Error(`Unexpected GLB url ${url}`);
      onLoad({ scene } as never);
    });
    const buildSpy = vi.spyOn(lineArtModule, 'buildLineArtRigVisual');

    const rootSpec = makeGlbRigSpec('go2', '/test-597-edit/root.glb');
    const rackSpec = makeGlbRigSpec('rack', '/test-597-edit/rack.glb');
    const camSpec = makeGlbRigSpec('cam', '/test-597-edit/cam.glb');

    const specWithRack = attachSubRig(rootSpec, rackSpec, {
      name: 'rack',
      parent: 'top_mount',
      xyz: [0, 0, 0.05],
      rpy_deg: [0, 0, 0],
    }).spec;

    const viewport = new StudioViewport(container);
    await viewport.setSpec(specWithRack, { resetCamera: true });
    expect(buildSpy).toHaveBeenCalledTimes(2);

    const internal = viewport as unknown as ViewportInternal;
    const rootVis = internal.rootVisual!;
    const rackVis = internal.subRigs[0]!.visual;

    // 1. Attach cam: ONLY cam should be built
    buildSpy.mockClear();
    const specWithCam = attachSubRig(specWithRack, camSpec, {
      name: 'cam',
      parent: 'base',
      xyz: [0.25, 0, 0.02],
      rpy_deg: [0, 0, 0],
    }).spec;
    await viewport.setSpec(specWithCam, {
      selection: { kind: 'mount', name: 'cam', mountPath: ['cam'] },
      resetCamera: false,
    });
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(internal.rootVisual).toBe(rootVis);
    expect(internal.subRigs.find((s) => s.mountName === 'rack')!.visual).toBe(rackVis);
    const camSub = internal.subRigs.find((s) => s.mountName === 'cam')!;
    const camVis = camSub.visual;
    const camPartIdBefore = camVis.pickMeshes[0]!.userData.contourPartId;

    // 2. Rename cam -> front_cam: 0 builds, reused visual with updated metadata
    buildSpy.mockClear();
    const renamedSpec = updateMountAtPath(specWithCam, ['cam'], { name: 'front_cam' }).spec;
    await viewport.setSpec(renamedSpec, {
      selection: { kind: 'mount', name: 'front_cam', mountPath: ['front_cam'] },
      resetCamera: false,
    });
    expect(buildSpy).toHaveBeenCalledTimes(0);
    const renamedSub = internal.subRigs.find((s) => s.mountName === 'front_cam')!;
    expect(renamedSub.visual).toBe(camVis);
    expect(renamedSub.wrapper.name).toBe('mount:front_cam');
    expect(renamedSub.visual.pickMeshes[0]!.userData.mountPath).toBe('front_cam');
    expect(renamedSub.visual.pickMeshes[0]!.userData.rigKey).toBe('front_cam');
    expect(renamedSub.visual.pickMeshes[0]!.userData.contourPartId).not.toBe(camPartIdBefore);

    // 3. Reparent front_cam onto rack/top_mount: 0 builds, parentSubRig & mountPath updated
    buildSpy.mockClear();
    const reparented = reparentMount(renamedSpec, ['front_cam'], ['rack'], 'top_mount', {
      xyz: [0.02, 0, 0.04],
      rpy_deg: [0, 0, 0],
    });
    await viewport.setSpec(reparented.spec, {
      selection: { kind: 'mount', name: reparented.mount.name, mountPath: reparented.mountPath },
      resetCamera: false,
    });
    expect(buildSpy).toHaveBeenCalledTimes(0);
    const reparentedSub = internal.subRigs.find(
      (s) => s.mountPath.join('/') === reparented.mountPath.join('/'),
    )!;
    const rackSubAfter = internal.subRigs.find((s) => s.mountPath.join('/') === 'rack')!;
    expect(reparentedSub.visual).toBe(camVis);
    expect(reparentedSub.parentSubRig).toBe(rackSubAfter);
    expect(reparentedSub.visual.pickMeshes[0]!.userData.mountName).toBe('rack');
    expect(reparentedSub.visual.pickMeshes[0]!.userData.mountPath).toBe(
      reparented.mountPath.join('/'),
    );

    viewport.destroy();
  });
});

describe('Line-art geometry & EdgesGeometry caching and disposal safety (#597)', () => {
  beforeEach(() => {
    clearLineArtGeometryCache();
    clearInMemoryRigModel();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLineArtGeometryCache();
    clearInMemoryRigModel();
  });

  it('caches baked BufferGeometry + EdgesGeometry across repeated builds and never disposes shared geometries on instance disposal or disposeObjectTree', async () => {
    const glbUrl = '/test-597-cache/realsense_d435i.glb';
    const glbScene = makeMockGlbScene(0.09, 0.025, 0.025);
    const loadSpy = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: glbScene } as never);
    });
    const contourSpy = vi.spyOn(contourPassModule, 'computeContourNormals');

    const spec = makeGlbRigSpec('d435i', glbUrl);
    const palette = getThemePalette('dark');
    const glbCache = new Map<string, Promise<THREE.Object3D>>();

    const visual1 = await buildLineArtRigVisual(spec, 'mount:cam1:d435i', true, palette, {
      glbCache,
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(contourSpy).toHaveBeenCalledTimes(1);
    expect(getLineArtGeometryCacheSize()).toBe(1);

    const fill1 = visual1.pickMeshes[0]!;
    const edges1 = visual1.group.children.find(
      (c) => (c as THREE.LineSegments).isLineSegments && c.userData.partRole === 'edges_soft',
    ) as THREE.LineSegments;
    expect(edges1).toBeDefined();
    expect(fill1.geometry.userData.sharedGeometry).toBe(true);
    expect(edges1.geometry.userData.sharedGeometry).toBe(true);

    // Second build hits cache: zero GLTFLoader calls and zero computeContourNormals/EdgesGeometry recomputation
    const visual2 = await buildLineArtRigVisual(spec, 'mount:cam2:d435i', true, palette, {
      glbCache,
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(contourSpy).toHaveBeenCalledTimes(1);

    const fill2 = visual2.pickMeshes[0]!;
    const edges2 = visual2.group.children.find(
      (c) => (c as THREE.LineSegments).isLineSegments && c.userData.partRole === 'edges_soft',
    ) as THREE.LineSegments;

    // Shared geometries reused; instance materials remain independent
    expect(fill2.geometry).toBe(fill1.geometry);
    expect(edges2.geometry).toBe(edges1.geometry);
    expect(fill2.material).not.toBe(fill1.material);

    // Spy on geometry & material dispose calls
    const bakedGeoDisposeSpy = vi.spyOn(fill1.geometry, 'dispose');
    const edgesGeoDisposeSpy = vi.spyOn(edges1.geometry, 'dispose');
    const mat1 = fill1.material as THREE.Material;
    const mat1DisposeSpy = vi.spyOn(mat1, 'dispose');

    // Dispose visual1 AND also pass visual1.group to disposeObjectTree
    visual1.dispose();
    disposeObjectTree(visual1.group);

    expect(mat1DisposeSpy).toHaveBeenCalled();
    expect(bakedGeoDisposeSpy).not.toHaveBeenCalled();
    expect(edgesGeoDisposeSpy).not.toHaveBeenCalled();

    // Third build (e.g. Undo after delete) still gets intact shared geometries from cache
    const visual3 = await buildLineArtRigVisual(spec, 'mount:cam1:d435i', true, palette, {
      glbCache,
    });
    expect(contourSpy).toHaveBeenCalledTimes(1);
    expect(visual3.pickMeshes[0]!.geometry).toBe(fill1.geometry);
    expect(visual3.pickMeshes[0]!.geometry.getAttribute('position').count).toBeGreaterThan(0);

    visual2.dispose();
    visual3.dispose();
  });

  it('invalidates cached geometry when an ephemeral urdf-mem:// model is re-registered and enforces LRU bound', async () => {
    const uri = makeInMemoryGlbUri('dynamic_sensor');
    const master1 = makeMockGlbScene(0.1, 0.1, 0.1);
    registerInMemoryRigModel(uri, master1);
    const spec = makeGlbRigSpec('dynamic_sensor', uri);
    const palette = getThemePalette('dark');

    const v1 = await buildLineArtRigVisual(spec, 'rig:1', true, palette);
    const v2 = await buildLineArtRigVisual(spec, 'rig:2', true, palette);
    expect(v2.pickMeshes[0]!.geometry).toBe(v1.pickMeshes[0]!.geometry);

    // Re-registering a fresh master model at the same URI must invalidate the old cache entry
    const master2 = makeMockGlbScene(0.4, 0.2, 0.2);
    registerInMemoryRigModel(uri, master2);
    const v3 = await buildLineArtRigVisual(spec, 'rig:3', true, palette);
    expect(v3.pickMeshes[0]!.geometry).not.toBe(v1.pickMeshes[0]!.geometry);

    // Disposing v1 & v2 drops refCount of the evicted entry to 0 cleanly
    const evictedGeoDisposeSpy = vi.spyOn(v1.pickMeshes[0]!.geometry, 'dispose');
    v1.dispose();
    expect(evictedGeoDisposeSpy).not.toHaveBeenCalled(); // v2 still holds it!
    v2.dispose();
    expect(evictedGeoDisposeSpy).toHaveBeenCalledTimes(1); // now safely disposed!
    v3.dispose();

    // Verify bounded LRU cap (evicts once > 64 entries)
    for (let i = 0; i < 70; i++) {
      const capUri = makeInMemoryGlbUri(`cap_bot_${i}`);
      registerInMemoryRigModel(capUri, makeMockGlbScene(0.1, 0.1, 0.1));
      const v = await buildLineArtRigVisual(makeGlbRigSpec(`cap_${i}`, capUri), `rig:${i}`, true, palette);
      v.dispose();
    }
    expect(getLineArtGeometryCacheSize()).toBeLessThanOrEqual(64);
  });
});
