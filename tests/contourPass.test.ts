import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { getThemePalette } from '../src/shared/theme';
import type { RigSpec } from '../src/spec/types';
import { StudioViewport } from '../src/studio/StudioViewport';
import {
  CONTOUR_NORMAL_ATTR,
  RIG_CONTOUR_GHOST_LAYER,
  RIG_CONTOUR_LAYER,
  RigContourPass,
  computeContourNormals,
  computeContourPartId,
  encodeContourStateWeight,
  isContourStyleActive,
  resolveContourStyleColors,
} from '../src/viewer/contourPass';
import { buildLineArtRigVisual } from '../src/viewer/lineArt';

interface MockRenderCall {
  target: THREE.WebGLRenderTarget | null;
  layerMask: number;
  overrideMaterial: THREE.Material | null;
  background: THREE.Color | THREE.Texture | THREE.CubeTexture | null;
  overlayVisible: boolean;
}

function createMockWebGLRenderer(opts?: {
  throwOnGBuffer?: boolean;
  dpr?: number;
}) {
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let clearColor = new THREE.Color(0x000000);
  let clearAlpha = 0;
  const renderCalls: MockRenderCall[] = [];
  const clearCalls: Array<{ color?: boolean; depth?: boolean; stencil?: boolean }> = [];

  const mock = {
    autoClear: true,
    capabilities: { isWebGL2: true },
    extensions: { has: () => true },
    getContext: () => ({ getExtension: () => ({}) }),
    getPixelRatio: () => opts?.dpr ?? 1,
    getRenderTarget: () => currentTarget,
    setRenderTarget: vi.fn((t: THREE.WebGLRenderTarget | null) => {
      currentTarget = t;
    }),
    getClearColor: (target: THREE.Color) => target.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: vi.fn((color: THREE.ColorRepresentation, alpha?: number) => {
      clearColor.set(color);
      if (alpha !== undefined) clearAlpha = alpha;
    }),
    clear: vi.fn((color?: boolean, depth?: boolean, stencil?: boolean) => {
      clearCalls.push({ color, depth, stencil });
    }),
    render: vi.fn((scene: THREE.Scene, camera: THREE.Camera) => {
      if (opts?.throwOnGBuffer && currentTarget !== null) {
        throw new Error('Simulated WebGL G-buffer failure');
      }
      const overlay = scene.getObjectByName('studio:contour_overlay');
      renderCalls.push({
        target: currentTarget,
        layerMask: camera.layers.mask,
        overrideMaterial: scene.overrideMaterial,
        background: scene.background,
        overlayVisible: Boolean(overlay?.visible),
      });
    }),
    renderCalls,
    clearCalls,
  };

  return mock;
}

const TEST_SPEC: RigSpec = {
  schema_version: 'rig.spec.v1',
  name: 'test_bot',
  root_link: 'base',
  base: {
    kind: 'primitives',
    links: ['base', 'arm_link'],
    joints: [{ name: 'j1', joint_type: 'fixed', parent: 'base', child: 'arm_link', xyz: [0, 0, 0.2], rpy_deg: [0, 0, 0] }],
    bodies: [
      {
        name: 'chassis',
        link: 'base',
        rgba: [0.8, 0.82, 0.85, 1.0],
        shape: { kind: 'box', size: [0.3, 0.2, 0.12] },
      },
      {
        name: 'turret',
        link: 'arm_link',
        rgba: [0.25, 0.3, 0.38, 1.0],
        shape: { kind: 'cylinder', radius: 0.06, height: 0.14 },
      },
    ],
  },
  frames: [],
  mounts: [],
};

describe('Issue #459: Clean CAD & Muted silhouette/contour pass', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('welds duplicate UV/flat-shaded normals on curved shells while preserving crisp 90-deg box corners', () => {
    // 1. Flat-shaded / unindexed cylinder barrel: duplicate vertices at the same 3D position
    //    must receive welded smooth contour normals (zero facet/seam discontinuities).
    const smoothCyl = new THREE.CylinderGeometry(0.1, 0.1, 0.3, 24, 1, true);
    const unindexedCyl = smoothCyl.toNonIndexed();
    smoothCyl.dispose();
    const cylAttr = computeContourNormals(unindexedCyl, 65);
    expect(unindexedCyl.getAttribute(CONTOUR_NORMAL_ATTR)).toBe(cylAttr);

    const pos = unindexedCyl.getAttribute('position');
    const byPosKey = new Map<string, THREE.Vector3[]>();
    for (let i = 0; i < pos.count; i++) {
      const k = `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
      const n = new THREE.Vector3(cylAttr.getX(i), cylAttr.getY(i), cylAttr.getZ(i));
      expect(n.length()).toBeCloseTo(1.0, 4);
      const list = byPosKey.get(k) ?? [];
      list.push(n);
      byPosKey.set(k, list);
    }
    let checkedSharedVerts = 0;
    for (const normals of byPosKey.values()) {
      if (normals.length > 1) {
        checkedSharedVerts++;
        for (let j = 1; j < normals.length; j++) {
          expect(normals[0]!.dot(normals[j]!)).toBeGreaterThan(0.999);
        }
      }
    }
    expect(checkedSharedVerts).toBeGreaterThan(20);
    unindexedCyl.dispose();

    // 2. Box with 90-deg edges: perpendicular faces meeting at a corner must remain distinct!
    const box = new THREE.BoxGeometry(1, 1, 1);
    const boxAttr = computeContourNormals(box, 65);
    const boxPos = box.getAttribute('position');
    const cornerNormals: THREE.Vector3[] = [];
    for (let i = 0; i < boxPos.count; i++) {
      if (boxPos.getX(i) > 0.4 && boxPos.getY(i) > 0.4 && boxPos.getZ(i) > 0.4) {
        cornerNormals.push(new THREE.Vector3(boxAttr.getX(i), boxAttr.getY(i), boxAttr.getZ(i)));
      }
    }
    expect(cornerNormals).toHaveLength(3);
    expect(Math.abs(cornerNormals[0]!.dot(cornerNormals[1]!))).toBeLessThan(0.01);
    expect(Math.abs(cornerNormals[1]!.dot(cornerNormals[2]!))).toBeLessThan(0.01);
    box.dispose();

    // 3. Empty geometry guard
    const emptyGeo = new THREE.BufferGeometry();
    const emptyAttr = computeContourNormals(emptyGeo);
    expect(emptyAttr.count).toBe(0);
    emptyGeo.dispose();
  });

  it('assigns deterministic Part IDs and routes contour layers cleanly across highlight states', async () => {
    const dark = getThemePalette('dark');
    const idA = computeContourPartId('root', 'FL_thigh');
    const idA2 = computeContourPartId('root', 'FL_thigh');
    const idB = computeContourPartId('root', 'FL_calf');
    const idC = computeContourPartId('mount:lidar', 'mid360_link');
    expect(idA).toBe(idA2);
    expect(idA).toBeGreaterThanOrEqual(1);
    expect(idA).toBeLessThanOrEqual(254);
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(idC);

    expect(encodeContourStateWeight('ghosted')).toBeCloseTo(0.25, 4);
    expect(encodeContourStateWeight('dimmed')).toBeCloseTo(0.5, 4);
    expect(encodeContourStateWeight('normal')).toBeCloseTo(0.75, 4);
    expect(encodeContourStateWeight('highlighted')).toBeCloseTo(1.0, 4);

    const visual = await buildLineArtRigVisual(TEST_SPEC, 'root', false, dark, {
      renderStyle: 'cad',
    });

    const fillMeshes: THREE.Mesh[] = [];
    const edgeLines: THREE.LineSegments[] = [];
    const wireMeshes: THREE.Mesh[] = [];
    visual.group.traverse((obj) => {
      if (obj.userData?.partRole === 'fill' && (obj as THREE.Mesh).isMesh) {
        fillMeshes.push(obj as THREE.Mesh);
      } else if (obj.userData?.partRole === 'edges_soft' && (obj as THREE.LineSegments).isLineSegments) {
        edgeLines.push(obj as THREE.LineSegments);
      } else if (obj.userData?.partRole === 'wireframe' && (obj as THREE.Mesh).isMesh) {
        wireMeshes.push(obj as THREE.Mesh);
      }
    });

    expect(fillMeshes.length).toBe(2);
    expect(edgeLines.length).toBeGreaterThan(0);
    expect(wireMeshes.length).toBeGreaterThan(0);

    // CAD and Muted hide EdgesGeometry line overlays and wireMeshes completely
    for (const style of ['cad', 'muted'] as const) {
      visual.applyStyle(dark, 'normal', style);
      for (const e of edgeLines) expect(e.visible).toBe(false);
      for (const w of wireMeshes) expect(w.visible).toBe(false);
      for (const f of fillMeshes) {
        expect(f.geometry.getAttribute(CONTOUR_NORMAL_ATTR)).toBeDefined();
        expect(f.layers.isEnabled(RIG_CONTOUR_LAYER)).toBe(true);
        expect(f.layers.isEnabled(RIG_CONTOUR_GHOST_LAYER)).toBe(false);
        expect(f.userData.contourState).toBe('normal');
      }

      // Ghosted state moves rig fill meshes onto RIG_CONTOUR_GHOST_LAYER so they never occlude opaque rigs
      visual.applyStyle(dark, 'ghosted', style);
      for (const e of edgeLines) expect(e.visible).toBe(false);
      for (const f of fillMeshes) {
        expect(f.layers.isEnabled(RIG_CONTOUR_LAYER)).toBe(false);
        expect(f.layers.isEnabled(RIG_CONTOUR_GHOST_LAYER)).toBe(true);
        expect(f.userData.contourState).toBe('ghosted');
      }
    }

    // Wireframe keeps full crisp wireframe + feature creases intact
    visual.applyStyle(dark, 'normal', 'wireframe');
    for (const e of edgeLines) expect(e.visible).toBe(true);
    for (const w of wireMeshes) expect(w.visible).toBe(true);

    // Shaded keeps zero forced outlines in normal state
    visual.applyStyle(dark, 'normal', 'shaded');
    for (const e of edgeLines) expect(e.visible).toBe(false);
    for (const w of wireMeshes) expect(w.visible).toBe(false);

    visual.dispose();
  });

  it('activates RigContourPass strictly for CAD/Muted, skips Shaded/Wireframe, tracks theme/camera/resize, preserves transparent background, and disposes cleanly', () => {
    expect(isContourStyleActive('cad')).toBe(true);
    expect(isContourStyleActive('muted')).toBe(true);
    expect(isContourStyleActive('shaded')).toBe(false);
    expect(isContourStyleActive('wireframe')).toBe(false);

    const dark = getThemePalette('dark');
    const light = getThemePalette('light');
    const scene = new THREE.Scene();
    scene.background = null; // transparentBackground: true

    const ortho = new THREE.OrthographicCamera(-2, 2, 1.5, -1.5, 0.01, 50);
    const persp = new THREE.PerspectiveCamera(40, 4 / 3, 0.02, 80);

    const mockRenderer = createMockWebGLRenderer({ dpr: 2 });
    const renderer = mockRenderer as unknown as THREE.WebGLRenderer;
    const pass = new RigContourPass(dark, 'shaded');
    pass.attachToScene(scene);

    expect(scene.children).toContain(pass.overlayMesh);
    expect(pass.overlayMesh.renderOrder).toBe(5);
    expect(pass.overlayMesh.visible).toBe(false);

    // 1. Shaded & Wireframe: completely skip contour G-buffer pass (1 single main render call)
    for (const style of ['shaded', 'wireframe'] as const) {
      mockRenderer.renderCalls.length = 0;
      pass.renderFrame({
        renderer,
        scene,
        camera: ortho,
        renderStyle: style,
        palette: dark,
        width: 600,
        height: 400,
        dpr: 2,
      });
      expect(pass.isLastPassActive()).toBe(false);
      expect(pass.getTargetSize()).toEqual({ width: 0, height: 0 });
      expect(mockRenderer.renderCalls).toHaveLength(1);
      expect(mockRenderer.renderCalls[0]!.target).toBeNull();
      expect(mockRenderer.renderCalls[0]!.overlayVisible).toBe(false);
    }

    // 2. CAD with Ortho + transparent background: runs opaque + ghost G-buffer passes then main pass with overlay visible
    mockRenderer.renderCalls.length = 0;
    pass.renderFrame({
      renderer,
      scene,
      camera: ortho,
      renderStyle: 'cad',
      palette: dark,
      width: 600,
      height: 400,
      dpr: 2,
    });
    expect(pass.isLastPassActive()).toBe(true);
    expect(pass.getTargetSize()).toEqual({ width: 1200, height: 800 });
    expect(mockRenderer.renderCalls).toHaveLength(3);
    // Pass 1a: opaque rig contour layer
    expect(mockRenderer.renderCalls[0]!.target).not.toBeNull();
    expect(mockRenderer.renderCalls[0]!.layerMask).toBe(1 << RIG_CONTOUR_LAYER);
    expect(mockRenderer.renderCalls[0]!.overrideMaterial).not.toBeNull();
    expect(mockRenderer.renderCalls[0]!.background).toBeNull();
    // Pass 1b: ghosted rig contour layer
    expect(mockRenderer.renderCalls[1]!.target).toBe(mockRenderer.renderCalls[0]!.target);
    expect(mockRenderer.renderCalls[1]!.layerMask).toBe(1 << RIG_CONTOUR_GHOST_LAYER);
    // Pass 2: main canvas render with overlay quad enabled at renderOrder 5
    expect(mockRenderer.renderCalls[2]!.target).toBeNull();
    expect(mockRenderer.renderCalls[2]!.layerMask).toBe(1);
    expect(mockRenderer.renderCalls[2]!.overrideMaterial).toBeNull();
    expect(mockRenderer.renderCalls[2]!.background).toBeNull();
    expect(mockRenderer.renderCalls[2]!.overlayVisible).toBe(true);
    // Overlay hidden again after frame so bounding boxes / raycasts never see it
    expect(pass.overlayMesh.visible).toBe(false);
    expect(scene.background).toBeNull();
    expect(scene.overrideMaterial).toBeNull();

    const uniforms = pass.getOverlayUniforms();
    expect(uniforms.uIsOrtho!.value).toBe(1.0);
    expect(uniforms.uOrthoPixelScale!.value).toBeCloseTo(3.0 / 800, 6);
    expect(uniforms.uDpr!.value).toBe(2);

    // 3. Switching to Muted + Light + Persp + resized viewport + opaque scene.background
    const opaqueBg = new THREE.Color(light.bg0Hex);
    scene.background = opaqueBg;
    mockRenderer.renderCalls.length = 0;
    pass.renderFrame({
      renderer,
      scene,
      camera: persp,
      renderStyle: 'muted',
      palette: light,
      width: 500,
      height: 300,
      dpr: 1,
    });
    expect(pass.isLastPassActive()).toBe(true);
    expect(pass.getTargetSize()).toEqual({ width: 500, height: 300 });
    expect(scene.background).toBe(opaqueBg);
    // G-buffer cleared with null background even when scene.background is opaque
    expect(mockRenderer.renderCalls[0]!.background).toBeNull();
    expect(mockRenderer.renderCalls[2]!.background).toBe(opaqueBg);
    expect(uniforms.uIsOrtho!.value).toBe(0.0);
    expect(uniforms.uPerspPixelScale!.value).toBeGreaterThan(0);
    expect(uniforms.uCameraNear!.value).toBeCloseTo(0.02, 5);
    expect(uniforms.uCameraFar!.value).toBeCloseTo(80, 5);

    const lightMutedColors = resolveContourStyleColors(light, 'muted');
    expect((uniforms.uOuterColor!.value as THREE.Color).getHex()).toBe(
      lightMutedColors.outerColor.getHex(),
    );
    expect((uniforms.uInnerColor!.value as THREE.Color).getHex()).toBe(
      lightMutedColors.innerColor.getHex(),
    );

    // 4. Graceful recovery if G-buffer render throws (restores state & still renders main scene without overlay)
    const failingRenderer = createMockWebGLRenderer({ throwOnGBuffer: true });
    pass.renderFrame({
      renderer: failingRenderer as unknown as THREE.WebGLRenderer,
      scene,
      camera: ortho,
      renderStyle: 'cad',
      palette: dark,
      width: 400,
      height: 300,
      dpr: 1,
    });
    expect(pass.isLastPassActive()).toBe(false);
    expect(scene.overrideMaterial).toBeNull();
    expect(scene.background).toBe(opaqueBg);
    expect(ortho.layers.mask).toBe(1);
    expect(failingRenderer.renderCalls.at(-1)?.overlayVisible).toBe(false);

    // 5. Safe no-op with null / minimal non-WebGL renderer
    expect(() =>
      pass.renderFrame({
        renderer: null,
        scene,
        camera: ortho,
        renderStyle: 'cad',
        palette: dark,
        width: 400,
        height: 300,
        dpr: 1,
      }),
    ).not.toThrow();

    // 6. Clean resource disposal
    pass.dispose();
    expect(scene.children).not.toContain(pass.overlayMesh);
    expect(pass.getTargetSize()).toEqual({ width: 0, height: 0 });
    expect(pass.isLastPassActive()).toBe(false);
  });

  it('integrates cleanly with StudioViewport in jsdom (transparentBackground, theme/style toggles, destroy)', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const vp = new StudioViewport(el, {
      theme: 'dark',
      renderStyle: 'cad',
      readOnly: true,
      transparentBackground: true,
    });
    await vp.setSpec(TEST_SPEC, { resetCamera: true });

    const internal = vp as unknown as {
      scene: THREE.Scene;
      contourPass: RigContourPass | null;
    };

    expect(internal.scene.background).toBeNull();
    expect(internal.contourPass).not.toBeNull();
    expect(internal.scene.children).toContain(internal.contourPass!.overlayMesh);

    const darkCadOuter = (
      internal.contourPass!.getOverlayUniforms().uOuterColor!.value as THREE.Color
    ).getHex();

    vp.setTheme('light');
    const lightCadOuter = (
      internal.contourPass!.getOverlayUniforms().uOuterColor!.value as THREE.Color
    ).getHex();
    expect(lightCadOuter).not.toBe(darkCadOuter);
    expect(internal.scene.background).toBeNull();

    vp.setRenderStyle('muted');
    expect(vp.getRenderStyle()).toBe('muted');
    vp.setRenderStyle('wireframe');
    expect(vp.getRenderStyle()).toBe('wireframe');
    vp.setRenderStyle('shaded');
    expect(vp.getRenderStyle()).toBe('shaded');

    vp.destroy();
    expect(internal.contourPass).toBeNull();
  });
});
