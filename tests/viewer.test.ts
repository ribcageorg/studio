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

  it('conjugates linkTransforms under ros_z_up_to_gltf_y_up wrapper and leaves pure Y-up GLBs untouched', async () => {
    // 1) Legacy wrapped GLB: ros_z_up_to_gltf_y_up (Rx(-90 deg)) -> base -> Head_upper (ROS pos + +90 deg ROS yaw)
    const wrappedScene = new THREE.Group();
    wrappedScene.name = 'Scene';

    const wrapper = new THREE.Group();
    wrapper.name = 'ros_z_up_to_gltf_y_up';
    wrapper.rotation.x = -Math.PI / 2;
    wrappedScene.add(wrapper);

    const wrappedBase = new THREE.Group();
    wrappedBase.name = 'base';
    wrappedBase.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.2, 0.1)));
    wrapper.add(wrappedBase);

    const wrappedHead = new THREE.Group();
    wrappedHead.name = 'Head_upper';
    // ROS Z-up: pos (0.28, 0.0, 0.09), yaw +90 deg around ROS +Z
    wrappedHead.position.set(0.28, 0.0, 0.09);
    wrappedHead.rotation.z = Math.PI / 2;
    wrappedHead.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.08)));
    wrappedBase.add(wrappedHead);

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: wrappedScene } as never);
    });

    const wrappedSpec = {
      ...FIXTURE_SPEC,
      links: ['base', 'Head_upper'],
      assets: {
        glb: '/assets/go2_wrapped.glb',
        coordinate_system: 'gltf_y_up' as const,
        link_nodes: ['base', 'Head_upper'],
      },
      frames: [
        {
          name: 'lidar_tip',
          parent: 'Head_upper',
          xyz: [0.05, 0.0, 0.04] as [number, number, number],
          rpy_deg: [0, 0, 0] as [number, number, number],
        },
      ],
    };

    const wrappedVisual = await buildLineArtRigVisual(
      wrappedSpec,
      'root:go2',
      false,
      getThemePalette('dark'),
    );

    // Wrapper itself is not recorded as a rig link; base becomes identity in Three.js Y-up
    expect(wrappedVisual.linkTransforms.has('ros_z_up_to_gltf_y_up')).toBe(false);
    const baseMat = wrappedVisual.linkTransforms.get('base')!;
    const expectedIdentity = new THREE.Matrix4().identity();
    for (let i = 0; i < 16; i++) {
      expect(baseMat.elements[i]).toBeCloseTo(expectedIdentity.elements[i]!, 6);
    }

    // Head_upper transform matches pure conjugated rosTransformToThreeMatrix([0.28, 0, 0.09], [0, 0, 90])
    const expectedHeadMat = rosTransformToThreeMatrix([0.28, 0.0, 0.09], [0, 0, 90]);
    const wrappedHeadMat = wrappedVisual.linkTransforms.get('Head_upper')!;
    for (let i = 0; i < 16; i++) {
      expect(wrappedHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
    }

    // Chained child frame composes cleanly: ROS (0.28, 0, 0.09) + Rz(90)*(0.05, 0, 0.04) = ROS (0.28, 0.05, 0.13) -> Three (0.28, 0.13, -0.05)
    const wrappedFrames = computeFrameTransformsThree(wrappedSpec, wrappedVisual.linkTransforms);
    const wrappedTipPos = new THREE.Vector3().setFromMatrixPosition(
      wrappedFrames.get('lidar_tip')!,
    );
    expect(wrappedTipPos.x).toBeCloseTo(0.28, 6);
    expect(wrappedTipPos.y).toBeCloseTo(0.13, 6);
    expect(wrappedTipPos.z).toBeCloseTo(-0.05, 6);
    wrappedVisual.dispose();

    // 2) Pure glTF 2.0 Y-up conjugated GLB (no ros_z_up_to_gltf_y_up ancestor)
    const pureScene = new THREE.Group();
    pureScene.name = 'Scene';
    const pureBase = new THREE.Group();
    pureBase.name = 'base';
    pureBase.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.1, 0.2)));
    pureScene.add(pureBase);

    const pureHead = new THREE.Group();
    pureHead.name = 'Head_upper';
    // Already in Three.js Y-up: pos (0.28, 0.09, 0.0), rotation Ry(+90 deg)
    pureHead.position.set(0.28, 0.09, 0.0);
    pureHead.rotation.y = Math.PI / 2;
    pureHead.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, 0.1)));
    pureBase.add(pureHead);

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: pureScene } as never);
    });

    const pureVisual = await buildLineArtRigVisual(
      { ...wrappedSpec, assets: { glb: '/assets/go2_pure.glb', coordinate_system: 'gltf_y_up' } },
      'root:go2',
      false,
      getThemePalette('dark'),
    );

    const pureHeadMat = pureVisual.linkTransforms.get('Head_upper')!;
    for (let i = 0; i < 16; i++) {
      expect(pureHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
    }

    const pureFrames = computeFrameTransformsThree(wrappedSpec, pureVisual.linkTransforms);
    const pureTipPos = new THREE.Vector3().setFromMatrixPosition(pureFrames.get('lidar_tip')!);
    expect(pureTipPos.x).toBeCloseTo(0.28, 6);
    expect(pureTipPos.y).toBeCloseTo(0.13, 6);
    expect(pureTipPos.z).toBeCloseTo(-0.05, 6);
    pureVisual.dispose();
  });

  it('composes body + shape transforms for canonical nested primitives and skips visual:false bodies', async () => {
    const spec = {
      schema_version: 'rig.spec.v1' as const,
      name: 'nested_prim',
      root_link: 'base',
      base: {
        kind: 'primitives' as const,
        bodies: [
          {
            name: 'offset_cyl',
            link: 'base',
            xyz: [0.1, 0.0, 0.2] as [number, number, number],
            rpy_deg: [0, 0, 90] as [number, number, number],
            shape: {
              kind: 'cylinder' as const,
              radius: 0.03,
              height: 0.12,
              xyz: [0.05, 0.0, 0.0] as [number, number, number],
              rpy_deg: [0, 0, 0] as [number, number, number],
            },
          },
          {
            name: 'hidden_collider',
            link: 'base',
            visual: false,
            collision: true,
            shape: {
              kind: 'box' as const,
              size: [0.2, 0.2, 0.2] as [number, number, number],
            },
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const visual = await buildLineArtRigVisual(spec, 'root:nested', false, getThemePalette('dark'));
    expect(visual.linkTransforms.has('offset_cyl')).toBe(true);
    expect(visual.linkTransforms.has('hidden_collider')).toBe(false);
    expect(visual.pickMeshes).toHaveLength(1);

    // ROS: body at (0.1, 0, 0.2) yaw +90 deg, shape local (0.05, 0, 0) -> world ROS (0.1, 0.05, 0.2) -> Three (0.1, 0.2, -0.05)
    const pos = new THREE.Vector3().setFromMatrixPosition(visual.linkTransforms.get('offset_cyl')!);
    expect(pos.x).toBeCloseTo(0.1, 6);
    expect(pos.y).toBeCloseTo(0.2, 6);
    expect(pos.z).toBeCloseTo(-0.05, 6);

    visual.dispose();
  });

  it('renders structured { target, kwargs } drivers cleanly in RibcageRigViewer cards', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const spec = {
      ...FIXTURE_SPEC,
      mounts: [
        {
          ...FIXTURE_SPEC.mounts[0]!,
          rig: {
            ...FIXTURE_SPEC.mounts[0]!.rig,
            drivers: {
              mujoco: {
                target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
                kwargs: { hz: 10.0 },
              },
            },
          },
        },
      ],
    };

    const viewer = new RibcageRigViewer(el, { spec, world: 'mujoco' });
    await flush();

    const cardsText = el.textContent ?? '';
    expect(cardsText).toContain('MujocoGo2WebRtc');
    expect(cardsText).toContain('MujocoMid360Sensor');
    expect(cardsText).not.toContain('[object Object]');

    viewer.destroy();
  });
});
