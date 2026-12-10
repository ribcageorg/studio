import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountAll, unmount } from '../src/embed/index';
import { getThemePalette } from '../src/shared/theme';
import { computeFrameTransformsThree, rosTransformToThreeMatrix } from '../src/spec/coords';
import { parseRigSpecJson } from '../src/spec/loader';
import { buildLineArtRigVisual } from '../src/viewer/lineArt';
import { RibcageRigViewer } from '../src/viewer/RigViewer';

const FIXTURE_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);
const FIXTURE_SPEC = parseRigSpecJson(FIXTURE_RAW);

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('RibcageRigViewer wheel-zoom modes & resetView', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('defaults to modifier wheelZoom: bare wheel is unblocked, ctrl/meta wheel zooms', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: FIXTURE_SPEC });
    await flush();

    expect(viewer.getWheelZoom()).toBe('modifier');
    expect(el.getAttribute('data-wheel-zoom')).toBe('modifier');
    expect(el.querySelector('.rc-viewer-hint')?.textContent).toBe(
      'DRAG TO ORBIT · CTRL+SCROLL TO ZOOM · HOVER TO EXPLODE',
    );

    const canvas = el.querySelector('canvas')!;
    const initialZoom = viewer.getCameraZoom();
    expect(initialZoom).toBeCloseTo(1.0, 6);

    // Bare wheel must NOT call preventDefault() or zoom
    const bareWheel = new WheelEvent('wheel', { deltaY: -120, cancelable: true });
    canvas.dispatchEvent(bareWheel);
    expect(bareWheel.defaultPrevented).toBe(false);
    expect(viewer.getCameraZoom()).toBeCloseTo(initialZoom, 6);

    // Ctrl+wheel calls preventDefault() and zooms in
    const ctrlWheel = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, cancelable: true });
    canvas.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(viewer.getCameraZoom()).toBeGreaterThan(initialZoom);

    // Meta+wheel also calls preventDefault() and zooms out
    const afterCtrlZoom = viewer.getCameraZoom();
    const metaWheel = new WheelEvent('wheel', { deltaY: 120, metaKey: true, cancelable: true });
    canvas.dispatchEvent(metaWheel);
    expect(metaWheel.defaultPrevented).toBe(true);
    expect(viewer.getCameraZoom()).toBeLessThan(afterCtrlZoom);

    viewer.destroy();
  });

  it('supports always and none wheelZoom modes via option and data-wheel-zoom attribute', async () => {
    const alwaysEl = document.createElement('div');
    alwaysEl.className = 'ribcage-rig-viewer';
    alwaysEl.setAttribute('data-wheel-zoom', 'always');
    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = FIXTURE_RAW;
    alwaysEl.appendChild(script);
    document.body.appendChild(alwaysEl);

    const mounted = mountAll(document);
    expect(mounted.length).toBe(1);
    const alwaysViewer = mounted[0] as RibcageRigViewer;
    await flush();

    expect(alwaysViewer.getWheelZoom()).toBe('always');
    expect(alwaysEl.querySelector('.rc-viewer-hint')?.textContent).toBe(
      'DRAG TO ORBIT · SCROLL TO ZOOM · HOVER TO EXPLODE',
    );

    const alwaysCanvas = alwaysEl.querySelector('canvas')!;
    const bareZoomIn = new WheelEvent('wheel', { deltaY: -100, cancelable: true });
    alwaysCanvas.dispatchEvent(bareZoomIn);
    expect(bareZoomIn.defaultPrevented).toBe(true);
    expect(alwaysViewer.getCameraZoom()).toBeGreaterThan(1.0);

    unmount(alwaysEl);

    // 'none' mode never zooms or prevents default, even with ctrlKey
    const noneEl = document.createElement('div');
    document.body.appendChild(noneEl);
    const noneViewer = new RibcageRigViewer(noneEl, { spec: FIXTURE_SPEC, wheelZoom: 'none' });
    await flush();

    expect(noneViewer.getWheelZoom()).toBe('none');
    expect(noneEl.querySelector('.rc-viewer-hint')?.textContent).toBe(
      'DRAG TO ORBIT · HOVER TO EXPLODE',
    );

    const noneCanvas = noneEl.querySelector('canvas')!;
    const ctrlWheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, cancelable: true });
    noneCanvas.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(false);
    expect(noneViewer.getCameraZoom()).toBeCloseTo(1.0, 6);

    noneViewer.destroy();
  });

  it('resets orbit angles and camera zoom via resetView() and the RESET toolbar button', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: FIXTURE_SPEC, wheelZoom: 'always' });
    await flush();

    const defaultAngles = viewer.getOrbitAngles();
    const canvas = el.querySelector('canvas')!;

    // Drag to change azimuth & elevation
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', { button: 0, clientX: 100, clientY: 100 }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointermove', { button: 0, clientX: 190, clientY: 150 }),
    );
    canvas.dispatchEvent(new MouseEvent('pointerup', { button: 0, clientX: 190, clientY: 150 }));

    // Wheel to change zoom
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, cancelable: true }));

    expect(viewer.getOrbitAngles().azimuth).not.toBeCloseTo(defaultAngles.azimuth, 4);
    expect(viewer.getOrbitAngles().elevation).not.toBeCloseTo(defaultAngles.elevation, 4);
    expect(viewer.getCameraZoom()).not.toBeCloseTo(1.0, 4);

    // Clicking RESET button snaps angles & zoom back to defaults
    const resetBtn = el.querySelector<HTMLButtonElement>('button[data-action="reset"]');
    expect(resetBtn).not.toBeNull();
    expect(resetBtn!.textContent).toBe('RESET');
    resetBtn!.click();

    expect(viewer.getOrbitAngles()).toEqual(defaultAngles);
    expect(viewer.getCameraZoom()).toBeCloseTo(1.0, 6);

    // Drag + zoom again, then call resetView() directly
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', { button: 0, clientX: 120, clientY: 120 }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointermove', { button: 0, clientX: 60, clientY: 80 }),
    );
    canvas.dispatchEvent(new MouseEvent('pointerup', { button: 0, clientX: 60, clientY: 80 }));
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, cancelable: true }));
    expect(viewer.getCameraZoom()).toBeLessThan(1.0);

    viewer.resetView();
    expect(viewer.getOrbitAngles()).toEqual(defaultAngles);
    expect(viewer.getCameraZoom()).toBeCloseTo(1.0, 6);

    viewer.destroy();
  });
});

describe('buildLineArtRigVisual linkTransforms & pickMesh linkName tagging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts named link transforms and userData.linkName from loaded GLB scene graphs', async () => {
    const glbScene = new THREE.Group();
    glbScene.name = 'Scene';

    const baseNode = new THREE.Group();
    baseNode.name = 'base';
    const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.1, 0.2));
    baseMesh.name = 'base_visual';
    baseNode.add(baseMesh);
    glbScene.add(baseNode);

    const headNode = new THREE.Group();
    headNode.name = 'Head_upper';
    headNode.position.set(0.25, 0.12, -0.02);
    const headMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, 0.12));
    headMesh.name = 'head_mesh_0';
    headNode.add(headMesh);

    const camNode = new THREE.Group();
    camNode.name = 'front_camera';
    camNode.position.set(0.06, 0.02, 0.0);
    headNode.add(camNode);

    baseNode.add(headNode);

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: glbScene } as never);
    });

    const glbSpec = {
      ...FIXTURE_SPEC,
      links: ['base', 'Head_upper', 'front_camera'],
      assets: { glb: '/assets/go2.glb' },
      frames: [
        {
          name: 'lidar_bracket',
          parent: 'Head_upper',
          xyz: [0.04, 0, 0.05] as [number, number, number],
          rpy_deg: [0, 0, 0] as [number, number, number],
        },
      ],
    };

    const visual = await buildLineArtRigVisual(glbSpec, 'root:go2', false, getThemePalette('dark'));

    expect(visual.linkTransforms.has('base')).toBe(true);
    expect(visual.linkTransforms.has('Head_upper')).toBe(true);
    expect(visual.linkTransforms.has('front_camera')).toBe(true);

    const camPos = new THREE.Vector3().setFromMatrixPosition(
      visual.linkTransforms.get('front_camera')!,
    );
    expect(camPos.x).toBeCloseTo(0.31, 6);
    expect(camPos.y).toBeCloseTo(0.14, 6);
    expect(camPos.z).toBeCloseTo(-0.02, 6);

    const linkNames = visual.pickMeshes.map((m) => m.userData.linkName);
    expect(linkNames).toContain('base');
    expect(linkNames).toContain('Head_upper');

    const frames = computeFrameTransformsThree(glbSpec, visual.linkTransforms);
    const bracketPos = new THREE.Vector3().setFromMatrixPosition(frames.get('lidar_bracket')!);
    expect(bracketPos.x).toBeCloseTo(0.29, 6);
    expect(bracketPos.y).toBeCloseTo(0.17, 6);
    expect(bracketPos.z).toBeCloseTo(-0.02, 6);

    visual.dispose();
  });

  it('records named primitive bodies in linkTransforms and tags pick meshes', async () => {
    const visual = await buildLineArtRigVisual(
      FIXTURE_SPEC,
      'root:go2',
      false,
      getThemePalette('dark'),
    );

    expect(visual.linkTransforms.has('torso_chassis')).toBe(true);
    expect(visual.linkTransforms.has('front_camera_housing')).toBe(true);

    const housingMat = visual.linkTransforms.get('front_camera_housing')!;
    const expectedMat = rosTransformToThreeMatrix([0.295, 0.0, 0.032], [0, 0, 0]);
    expect(housingMat.equals(expectedMat)).toBe(true);

    const taggedLinks = visual.pickMeshes.map((m) => m.userData.linkName);
    expect(taggedLinks).toContain('torso_chassis');
    expect(taggedLinks).toContain('front_camera_housing');

    visual.dispose();
  });
});
