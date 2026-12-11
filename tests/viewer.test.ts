import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountAll, getInstance, unmount } from '../src/embed/index';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import { getThemePalette } from '../src/shared/theme';
import {
  computeFrameTransformsThree,
  extractGlbLinkTransforms,
  rosTransformToThreeMatrix,
} from '../src/spec/coords';
import { parseRigSpecJson } from '../src/spec/loader';
import type { RigSpec } from '../src/spec/types';
import {
  buildLineArtRigVisual,
  DEFAULT_RIG_RENDER_STYLE,
  parseRigRenderStyle,
  RIG_RENDER_STYLES,
} from '../src/viewer/lineArt';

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
      'DRAG ORBIT · CTRL+SCROLL ZOOM',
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
      'DRAG ORBIT · SCROLL ZOOM',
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
    expect(noneEl.querySelector('.rc-viewer-hint')?.textContent).toBe('DRAG ORBIT');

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
      new MouseEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointermove', { button: 0, clientX: 190, clientY: 150, bubbles: true }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointerup', { button: 0, clientX: 190, clientY: 150, bubbles: true }),
    );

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
      new MouseEvent('pointerdown', { button: 0, clientX: 120, clientY: 120, bubbles: true }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointermove', { button: 0, clientX: 60, clientY: 80, bubbles: true }),
    );
    canvas.dispatchEvent(
      new MouseEvent('pointerup', { button: 0, clientX: 60, clientY: 80, bubbles: true }),
    );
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

  it('loads specs with structured { target, kwargs } drivers cleanly in unified RibcageRigViewer', async () => {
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

    expect(el.querySelector('.rc-viewer-status.is-error')).toBeNull();
    expect(viewer.getSpec()?.mounts[0]?.rig.drivers?.mujoco).toEqual({
      target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
      kwargs: { hz: 10.0 },
    });
    expect(viewer.getViewport()?.getMountedSubRigCount()).toBe(1);

    viewer.destroy();
  });

  it('evaluates primitive base.joints FK with spec.pose for linkTransforms and body mesh placement', async () => {
    const articulatedSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'articulated_arm',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base', 'arm_link', 'slider_link', 'unused_link'],
        joints: [
          {
            name: 'wrist_slide',
            joint_type: 'prismatic',
            parent: 'arm_link',
            child: 'slider_link',
            xyz: [0.3, 0.0, 0.0],
            rpy_deg: [0, 0, 0],
            axis: [0, 0, 1],
          },
          {
            name: 'shoulder_yaw',
            joint_type: 'revolute',
            parent: 'base',
            child: 'arm_link',
            xyz: [0.2, 0.0, 0.1],
            rpy_deg: [0, 0, 0],
            axis: [0, 0, 1],
          },
        ],
        bodies: [
          {
            name: 'base_chassis',
            link: 'base',
            shape: { kind: 'box', size: [0.2, 0.2, 0.1] },
          },
          {
            name: 'arm_tip_visual',
            link: 'slider_link',
            xyz: [0.1, 0.0, 0.0],
            rpy_deg: [0, 0, 0],
            shape: {
              kind: 'box',
              size: [0.04, 0.04, 0.04],
              xyz: [0.0, 0.0, 0.02],
            },
          },
        ],
      },
      pose: {
        shoulder_yaw: Math.PI / 2,
        wrist_slide: 0.15,
      },
      frames: [
        {
          name: 'ee_frame',
          parent: 'slider_link',
          xyz: [0.05, 0.0, 0.0],
          rpy_deg: [0, 0, 0],
        },
      ],
      mounts: [],
    };

    const visual = await buildLineArtRigVisual(
      articulatedSpec,
      'root:articulated_arm',
      false,
      getThemePalette('dark'),
    );

    expect(visual.linkTransforms.has('base')).toBe(true);
    expect(visual.linkTransforms.has('arm_link')).toBe(true);
    expect(visual.linkTransforms.has('slider_link')).toBe(true);
    expect(visual.linkTransforms.has('unused_link')).toBe(true);

    // arm_link: ROS (0.2, 0, 0.1) yaw +90 deg -> Three (0.2, 0.1, 0)
    const armPos = new THREE.Vector3().setFromMatrixPosition(visual.linkTransforms.get('arm_link')!);
    expect(armPos.x).toBeCloseTo(0.2, 6);
    expect(armPos.y).toBeCloseTo(0.1, 6);
    expect(armPos.z).toBeCloseTo(0.0, 6);

    // slider_link: arm_link + Rz(+90)*(0.3, 0, 0) + (0, 0, 0.15) = ROS (0.2, 0.3, 0.25) -> Three (0.2, 0.25, -0.3)
    const sliderPos = new THREE.Vector3().setFromMatrixPosition(
      visual.linkTransforms.get('slider_link')!,
    );
    expect(sliderPos.x).toBeCloseTo(0.2, 6);
    expect(sliderPos.y).toBeCloseTo(0.25, 6);
    expect(sliderPos.z).toBeCloseTo(-0.3, 6);

    // Rendered pickMesh for arm_tip_visual must sit at ROS (0.2, 0.4, 0.27) -> Three (0.2, 0.27, -0.4)
    visual.group.updateMatrixWorld(true);
    const tipMesh = visual.pickMeshes.find((m) => m.userData.linkName === 'arm_tip_visual');
    expect(tipMesh).toBeDefined();
    const tipWorldPos = new THREE.Vector3().setFromMatrixPosition(tipMesh!.matrixWorld);
    expect(tipWorldPos.x).toBeCloseTo(0.2, 6);
    expect(tipWorldPos.y).toBeCloseTo(0.27, 6);
    expect(tipWorldPos.z).toBeCloseTo(-0.4, 6);

    // Downstream frame attached to slider_link composes cleanly: ROS (0.2, 0.35, 0.25) -> Three (0.2, 0.25, -0.35)
    const frames = computeFrameTransformsThree(articulatedSpec, visual.linkTransforms);
    const eePos = new THREE.Vector3().setFromMatrixPosition(frames.get('ee_frame')!);
    expect(eePos.x).toBeCloseTo(0.2, 6);
    expect(eePos.y).toBeCloseTo(0.25, 6);
    expect(eePos.z).toBeCloseTo(-0.35, 6);

    visual.dispose();
  });

  it('converts ros_z_up GLB mesh geometry and linkTransforms and unifies extractGlbLinkTransforms across coordinate systems', async () => {
    // 1) Raw ROS Z-up GLB (no ros_z_up_to_gltf_y_up wrapper, coordinate_system: 'ros_z_up')
    const rosScene = new THREE.Group();
    rosScene.name = 'Scene';

    const rosBase = new THREE.Group();
    rosBase.name = 'base';
    const rosBox = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.4));
    // Centered at ROS (0.0, 0.2, 0.5): +Y left = 0.2, +Z up = 0.5
    rosBox.position.set(0.0, 0.2, 0.5);
    rosBase.add(rosBox);
    rosScene.add(rosBase);

    const rosHead = new THREE.Group();
    rosHead.name = 'head';
    // ROS Z-up: pos (0.3, 0.1, 0.2), yaw +90 deg about ROS +Z
    rosHead.position.set(0.3, 0.1, 0.2);
    rosHead.rotation.z = Math.PI / 2;
    rosBase.add(rosHead);

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: rosScene } as never);
    });

    const rosSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'ros_glb_bot',
      root_link: 'base',
      base: { kind: 'urdf', path: '/assets/ros_bot.urdf' },
      links: ['base', 'head'],
      assets: {
        glb: '/assets/ros_bot.glb',
        coordinate_system: 'ros_z_up',
      },
      frames: [
        {
          name: 'head_tip',
          parent: 'head',
          xyz: [0.1, 0.0, 0.05],
          rpy_deg: [0, 0, 0],
        },
      ],
      mounts: [],
    };

    const rosVisual = await buildLineArtRigVisual(
      rosSpec,
      'root:ros_glb_bot',
      false,
      getThemePalette('dark'),
    );

    // Baked mesh must be rotated Rx(-90 deg) so ROS (0, 0.2, 0.5) -> Three (0, 0.5, -0.2)
    expect(rosVisual.pickMeshes).toHaveLength(1);
    const meshGeo = rosVisual.pickMeshes[0]!.geometry;
    meshGeo.computeBoundingBox();
    const center = new THREE.Vector3();
    meshGeo.boundingBox!.getCenter(center);
    expect(center.x).toBeCloseTo(0.0, 6);
    expect(center.y).toBeCloseTo(0.5, 6);
    expect(center.z).toBeCloseTo(-0.2, 6);

    // Extracted head link transform must match rosTransformToThreeMatrix([0.3, 0.1, 0.2], [0, 0, 90])
    const expectedHeadMat = rosTransformToThreeMatrix([0.3, 0.1, 0.2], [0, 0, 90]);
    const visualHeadMat = rosVisual.linkTransforms.get('head')!;
    const coordsExtracted = extractGlbLinkTransforms(rosScene, 'ros_z_up');
    const coordsHeadMat = coordsExtracted.get('head')!;
    for (let i = 0; i < 16; i++) {
      expect(visualHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
      expect(coordsHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
    }

    // Chained child frame on head composes identically: ROS (0.3, 0.2, 0.25) -> Three (0.3, 0.25, -0.2)
    const frames = computeFrameTransformsThree(rosSpec, rosVisual.linkTransforms);
    const tipPos = new THREE.Vector3().setFromMatrixPosition(frames.get('head_tip')!);
    expect(tipPos.x).toBeCloseTo(0.3, 6);
    expect(tipPos.y).toBeCloseTo(0.25, 6);
    expect(tipPos.z).toBeCloseTo(-0.2, 6);
    rosVisual.dispose();

    // 2) Pure gltf_y_up GLB (no ros_z_up_to_gltf_y_up wrapper): extractGlbLinkTransforms must NOT apply extra Rx(+90 deg)
    const pureYUpScene = new THREE.Group();
    pureYUpScene.name = 'Scene';
    const pureHead = new THREE.Group();
    pureHead.name = 'head';
    pureHead.position.set(0.3, 0.2, -0.1);
    pureHead.rotation.y = Math.PI / 2;
    pureYUpScene.add(pureHead);

    const pureExtracted = extractGlbLinkTransforms(pureYUpScene, 'gltf_y_up');
    const pureHeadMat = pureExtracted.get('head')!;
    for (let i = 0; i < 16; i++) {
      expect(pureHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
    }

    // 3) Wrapped gltf_y_up GLB (under ros_z_up_to_gltf_y_up): extractGlbLinkTransforms right-multiplies by Rx(+90 deg)
    const wrappedScene = new THREE.Group();
    wrappedScene.name = 'Scene';
    const wrapper = new THREE.Group();
    wrapper.name = 'ros_z_up_to_gltf_y_up';
    wrapper.rotation.x = -Math.PI / 2;
    wrappedScene.add(wrapper);
    const wrappedHead = new THREE.Group();
    wrappedHead.name = 'head';
    wrappedHead.position.set(0.3, 0.1, 0.2);
    wrappedHead.rotation.z = Math.PI / 2;
    wrapper.add(wrappedHead);

    const wrappedExtracted = extractGlbLinkTransforms(wrappedScene, 'gltf_y_up');
    expect(wrappedExtracted.has('ros_z_up_to_gltf_y_up')).toBe(false);
    const wrappedHeadMat = wrappedExtracted.get('head')!;
    for (let i = 0; i < 16; i++) {
      expect(wrappedHeadMat.elements[i]).toBeCloseTo(expectedHeadMat.elements[i]!, 6);
    }
  });

  it('recursively renders, highlights, and explodes depth-2 mounts (root -> arm -> wrist_lidar) in RibcageRigViewer', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const wristLidarSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'wrist_lidar',
      root_link: 'lidar_base',
      base: {
        kind: 'primitives',
        links: ['lidar_base'],
        bodies: [
          {
            name: 'lidar_body',
            link: 'lidar_base',
            shape: { kind: 'cylinder', radius: 0.03, height: 0.05 },
          },
        ],
      },
      frames: [],
      mounts: [],
      contract: {
        name: 'WristLidarContract',
        inputs: [],
        outputs: [{ port: 'scan', type: 'rc.msgs.PointCloud' }],
      },
      drivers: {
        mujoco: 'hardware.mid360.mujoco:MujocoMid360Sensor',
      },
    };

    const armSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'arm_rig',
      root_link: 'arm_base',
      base: {
        kind: 'primitives',
        links: ['arm_base', 'wrist_link'],
        joints: [
          {
            name: 'elbow',
            joint_type: 'fixed',
            parent: 'arm_base',
            child: 'wrist_link',
            xyz: [0.3, 0.0, 0.05],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          {
            name: 'arm_tube',
            link: 'arm_base',
            xyz: [0.15, 0.0, 0.025],
            shape: { kind: 'box', size: [0.3, 0.04, 0.04] },
          },
        ],
      },
      frames: [],
      mounts: [
        {
          name: 'wrist_lidar',
          parent: 'wrist_link',
          xyz: [0.0, 0.0, 0.04],
          rpy_deg: [0, 0, 0],
          rig: wristLidarSpec,
        },
      ],
      contract: {
        name: 'ArmContract',
        inputs: [{ port: 'joint_cmd', type: 'rc.msgs.JointCommand' }],
        outputs: [{ port: 'joint_state', type: 'rc.msgs.JointState' }],
      },
      drivers: {
        mujoco: 'hardware.arm.mujoco:MujocoArmDriver',
      },
    };

    const rootSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [
          {
            name: 'chassis',
            link: 'base',
            shape: { kind: 'box', size: [0.4, 0.2, 0.1] },
          },
        ],
      },
      frames: [
        {
          name: 'arm_socket',
          parent: 'base',
          xyz: [0.2, 0.0, 0.1],
          rpy_deg: [0, 0, 90],
        },
      ],
      mounts: [
        {
          name: 'arm',
          parent: 'arm_socket',
          xyz: [0.0, 0.0, 0.0],
          rpy_deg: [0, 0, 0],
          rig: armSpec,
        },
      ],
      contract: {
        name: 'Go2Contract',
        inputs: [{ port: 'cmd_vel', type: 'rc.msgs.Twist' }],
        outputs: [{ port: 'odom', type: 'rc.msgs.Pose' }],
      },
      drivers: {
        mujoco: 'hardware.go2.mujoco:MujocoGo2WebRtc',
      },
    };

    const viewer = new RibcageRigViewer(el, { spec: rootSpec, world: 'mujoco' });
    await flush();

    // Explode button is visible because mounted sub-rigs exist
    const explodeBtn = el.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    expect(explodeBtn).not.toBeNull();
    expect(explodeBtn.hidden).toBe(false);

    // Inspect unified StudioViewport internal subRigs for exact assembled world coordinates
    const viewport = viewer.getViewport()!;
    expect(viewport).not.toBeNull();
    const subRigs = (
      viewport as unknown as {
        subRigs: Array<{
          mountPath: string[];
          wrapper: THREE.Group;
          baseWorldPosition: THREE.Vector3;
          guideLine: THREE.Line;
          guideGeo: THREE.BufferGeometry;
        }>;
      }
    ).subRigs;
    expect(subRigs).toHaveLength(2);

    const armSub = subRigs.find((s) => s.mountPath.join('/') === 'arm')!;
    const lidarSub = subRigs.find((s) => s.mountPath.join('/') === 'arm/wrist_lidar')!;
    expect(armSub).toBeDefined();
    expect(lidarSub).toBeDefined();

    // arm mounted at ROS (0.2, 0, 0.1) yaw +90 deg -> Three (0.2, 0.1, 0)
    expect(armSub.wrapper.position.x).toBeCloseTo(0.2, 6);
    expect(armSub.wrapper.position.y).toBeCloseTo(0.1, 6);
    expect(armSub.wrapper.position.z).toBeCloseTo(0.0, 6);

    // wrist_lidar on arm's wrist_link (arm-local ROS [0.3, 0, 0.05] + mount [0, 0, 0.04]):
    // under +90 deg ROS yaw -> world ROS (0.2, 0.3, 0.19) -> Three (0.2, 0.19, -0.3)
    expect(lidarSub.wrapper.position.x).toBeCloseTo(0.2, 6);
    expect(lidarSub.wrapper.position.y).toBeCloseTo(0.19, 6);
    expect(lidarSub.wrapper.position.z).toBeCloseTo(-0.3, 6);

    // Hovering grandchild updates hovered rig key cleanly on the unified viewport
    viewport.setHoveredRigKey('arm/wrist_lidar');
    expect(viewer.getHoveredRigId()).toBe('arm/wrist_lidar');
    viewport.setHoveredRigKey(null);
    expect(viewer.getHoveredRigId()).toBeNull();

    // Exploding moves both sub-rigs outward away from root center with visible dashed 3D guides
    const armAssembled = armSub.wrapper.position.clone();
    const lidarAssembled = lidarSub.wrapper.position.clone();
    viewer.setExploded(true, { immediate: true });

    expect(armSub.guideLine.visible).toBe(true);
    expect(lidarSub.guideLine.visible).toBe(true);
    expect(armSub.wrapper.position.distanceTo(armAssembled)).toBeGreaterThan(0.15);
    expect(lidarSub.wrapper.position.distanceTo(lidarAssembled)).toBeGreaterThan(0.3);
    // Grandchild explodes strictly further from its parent's exploded socket
    const armOffset = armSub.wrapper.position.clone().sub(armAssembled);
    const expectedLidarGuideStart = lidarAssembled.clone().add(armOffset);
    const lidarGuidePos = lidarSub.guideGeo.getAttribute('position') as THREE.BufferAttribute;
    expect(lidarGuidePos.getX(0)).toBeCloseTo(expectedLidarGuideStart.x, 5);
    expect(lidarGuidePos.getY(0)).toBeCloseTo(expectedLidarGuideStart.y, 5);
    expect(lidarGuidePos.getZ(0)).toBeCloseTo(expectedLidarGuideStart.z, 5);
    expect(lidarSub.wrapper.position.distanceTo(expectedLidarGuideStart)).toBeGreaterThan(0.15);

    viewer.destroy();
  });

  it('supports 4 normal render styles (shaded, cad, muted, wireframe), alias parsing, lifted Dark Muted, and clean interaction/ghosting states', async () => {
    const simpleSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mid360',
      root_link: 'mid360_base',
      base: {
        kind: 'primitives',
        links: ['mid360_base'],
        bodies: [
          {
            name: 'housing',
            link: 'mid360_base',
            rgba: [0.85, 0.25, 0.15, 1.0],
            shape: { kind: 'cylinder', radius: 0.04, height: 0.06 },
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const extractParts = (group: THREE.Group) => {
      let fillMesh: THREE.Mesh | null = null;
      let wireMesh: THREE.Mesh | null = null;
      let softEdge: THREE.LineSegments | null = null;
      group.traverse((obj) => {
        const role = obj.userData?.partRole as string | undefined;
        if (role === 'fill' && (obj as THREE.Mesh).isMesh) fillMesh = obj as THREE.Mesh;
        if (role === 'wireframe' && (obj as THREE.Mesh).isMesh) wireMesh = obj as THREE.Mesh;
        if (role === 'edges_soft' && (obj as THREE.LineSegments).isLineSegments) {
          softEdge = obj as THREE.LineSegments;
        }
      });
      return {
        fillMesh: fillMesh!,
        wireMesh: wireMesh!,
        softEdge: softEdge!,
        wireMat: wireMesh!.material as THREE.MeshBasicMaterial,
        softEdgeMat: softEdge!.material as THREE.LineBasicMaterial,
      };
    };

    const dark = getThemePalette('dark');
    const light = getThemePalette('light');

    // 1. Canonical render styles & backwards-compatible alias parsing
    expect(RIG_RENDER_STYLES).toEqual(['shaded', 'cad', 'muted', 'wireframe']);
    expect(DEFAULT_RIG_RENDER_STYLE).toBe('shaded');

    for (const alias of ['shaded', 'SHADED', 'normal', 'solid', 'pbr', 'original']) {
      expect(parseRigRenderStyle(alias)).toBe('shaded');
    }
    for (const alias of ['cad', 'CAD', 'edges', 'shaded-edges']) {
      expect(parseRigRenderStyle(alias)).toBe('cad');
    }
    for (const alias of ['muted', 'MUTED', 'crisp', 'clay', 'silk', 'ink', 'rim', 'RIM']) {
      expect(parseRigRenderStyle(alias)).toBe('muted');
    }
    for (const alias of ['wireframe', 'WIREFRAME', 'wire']) {
      expect(parseRigRenderStyle(alias)).toBe('wireframe');
    }
    expect(parseRigRenderStyle('nonexistent')).toBeUndefined();
    expect(parseRigRenderStyle('')).toBeUndefined();
    expect(parseRigRenderStyle(null)).toBeUndefined();

    // 2. Default renderStyle is 'shaded': real PBR color preserved, zero forced edge lines or wireframe
    const visual = await buildLineArtRigVisual(simpleSpec, 'mount:lidar', true, dark);
    expect(visual.getRenderStyle()).toBe('shaded');
    const parts = extractParts(visual.group);
    expect(parts.fillMesh.material).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(parts.softEdge.visible).toBe(false);
    expect(parts.wireMesh.visible).toBe(false);

    // Primitive body.rgba [0.85, 0.25, 0.15, 1.0] preserved on fill material
    const shadedMat = parts.fillMesh.material as THREE.MeshStandardMaterial;
    const expectedColor = new THREE.Color().setRGB(0.85, 0.25, 0.15, THREE.SRGBColorSpace);
    expect(shadedMat.color.r).toBeCloseTo(expectedColor.r, 2);
    expect(shadedMat.color.g).toBeCloseTo(expectedColor.g, 2);
    expect(shadedMat.color.b).toBeCloseTo(expectedColor.b, 2);

    // 3. Dark Mode 'muted' is lifted well above dark bg3 for high contrast (comparable to Light Mode)
    //    and hides legacy EdgesGeometry(33) line overlays (contours come from RigContourPass)
    visual.applyStyle(dark, 'normal', 'muted');
    const mutedDarkMat = parts.fillMesh.material as THREE.MeshStandardMaterial;
    const mutedDarkL = mutedDarkMat.color.clone().getHSL({ h: 0, s: 0, l: 0 }).l;
    const bg3DarkL = new THREE.Color(dark.bg3Hex).getHSL({ h: 0, s: 0, l: 0 }).l;
    expect(mutedDarkL).toBeGreaterThan(bg3DarkL + 0.2);
    expect(parts.softEdge.visible).toBe(false);
    expect(parts.wireMesh.visible).toBe(false);

    // 4. All 4 styles transition cleanly across normal, highlighted, dimmed, ghosted and restore accurately
    for (const style of RIG_RENDER_STYLES) {
      for (const palette of [dark, light]) {
        visual.applyStyle(palette, 'normal', style);
        expect(visual.getRenderStyle()).toBe(style);

        if (style === 'shaded') {
          expect(parts.fillMesh.material).toBeInstanceOf(THREE.MeshStandardMaterial);
          expect(parts.softEdge.visible).toBe(false);
          expect(parts.wireMesh.visible).toBe(false);
          expect((parts.fillMesh.material as THREE.MeshStandardMaterial).transparent).toBe(false);
          expect((parts.fillMesh.material as THREE.MeshStandardMaterial).depthWrite).toBe(true);
        } else if (style === 'cad') {
          expect(parts.fillMesh.material).toBeInstanceOf(THREE.MeshStandardMaterial);
          expect(parts.softEdge.visible).toBe(false);
          expect(parts.wireMesh.visible).toBe(false);
          expect(parts.fillMesh.geometry.getAttribute('aContourNormal')).toBeDefined();
        } else if (style === 'muted') {
          expect(parts.fillMesh.material).toBeInstanceOf(THREE.MeshStandardMaterial);
          expect(parts.softEdge.visible).toBe(false);
          expect(parts.wireMesh.visible).toBe(false);
          expect(parts.fillMesh.geometry.getAttribute('aContourNormal')).toBeDefined();
        } else {
          // wireframe: translucent depth-tinted fill (~12-16%) + wireframe overlay + crisp feature creases
          const wireFill = parts.fillMesh.material as THREE.MeshStandardMaterial;
          expect(wireFill.transparent).toBe(true);
          expect(wireFill.depthWrite).toBe(false);
          expect(wireFill.opacity).toBeGreaterThanOrEqual(0.1);
          expect(wireFill.opacity).toBeLessThanOrEqual(0.2);
          expect(parts.wireMesh.visible).toBe(true);
          expect(parts.wireMat.wireframe).toBe(true);
          expect(parts.softEdge.visible).toBe(true);
          expect(parts.softEdgeMat.opacity).toBeGreaterThan(0.55);
        }

        // Highlighted & dimmed transitions succeed without throwing
        visual.applyStyle(palette, 'highlighted', style);
        visual.applyStyle(palette, 'dimmed', style);

        // Extra-transparent hover X-ray ghosting across EVERY rendering style
        visual.applyStyle(palette, 'ghosted', style);
        const activeFillMat = parts.fillMesh.material as THREE.Material & {
          opacity: number;
        };
        expect(activeFillMat.transparent).toBe(true);
        expect(activeFillMat.depthWrite).toBe(false);
        expect(activeFillMat.opacity).toBeLessThanOrEqual(0.08);
        expect(activeFillMat.opacity).toBeGreaterThan(0);

        if (parts.softEdge.visible) {
          expect(parts.softEdgeMat.opacity).toBeLessThanOrEqual(0.15);
          expect(parts.softEdgeMat.depthWrite).toBe(false);
        }
        if (parts.wireMesh.visible) {
          expect(parts.wireMat.opacity).toBeLessThanOrEqual(0.12);
          expect(parts.wireMat.depthWrite).toBe(false);
        }

        // Restoring to normal restores expected opacity & depthWrite
        visual.applyStyle(palette, 'normal', style);
        const restoredFillMat = parts.fillMesh.material as THREE.Material & { opacity: number };
        if (style === 'wireframe') {
          expect(restoredFillMat.transparent).toBe(true);
          expect(restoredFillMat.depthWrite).toBe(false);
          expect(restoredFillMat.opacity).toBeGreaterThanOrEqual(0.1);
        } else {
          expect(restoredFillMat.transparent).toBe(false);
          expect(restoredFillMat.depthWrite).toBe(true);
          expect(restoredFillMat.opacity).toBeCloseTo(1.0, 4);
        }
      }
    }

    // Returning to shaded restores the original primitive color exactly
    visual.applyStyle(dark, 'normal', 'shaded');
    const restoredPbr = parts.fillMesh.material as THREE.MeshStandardMaterial;
    expect(restoredPbr.color.r).toBeCloseTo(expectedColor.r, 2);
    expect(restoredPbr.color.g).toBeCloseTo(expectedColor.g, 2);
    expect(restoredPbr.color.b).toBeCloseTo(expectedColor.b, 2);

    visual.dispose();
  });

  it('preserves GLB PBR materials without mutating cached GLBs, applies dark-material legibility floor, and honors primitive fallback color', async () => {
    const glbScene = new THREE.Group();
    const darkJointMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(0.009, 0.009, 0.009),
      roughness: 0.75,
      metalness: 0.0,
    });
    const pureBlackMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(0, 0, 0),
      roughness: 0.85,
      metalness: 0.0,
    });
    const brightBlueMat = new THREE.MeshPhongMaterial({
      color: new THREE.Color().setRGB(0.1, 0.45, 0.9, THREE.SRGBColorSpace),
      shininess: 60,
    });

    const darkJointMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), darkJointMat);
    darkJointMesh.name = 'joint_dark';
    const blackFootMesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), pureBlackMat);
    blackFootMesh.name = 'foot_black';
    const blueShellMesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), brightBlueMat);
    blueShellMesh.name = 'shell_blue';
    glbScene.add(darkJointMesh, blackFootMesh, blueShellMesh);

    const glbCache = new Map<string, Promise<THREE.Object3D>>([
      ['https://example.test/robot.glb', Promise.resolve(glbScene)],
    ]);
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'color_bot',
      root_link: 'joint_dark',
      base: { kind: 'preset', ref: 'color_bot' },
      assets: { glb: 'https://example.test/robot.glb', coordinate_system: 'gltf_y_up' },
      frames: [],
      mounts: [],
    };

    const dark = getThemePalette('dark');
    const light = getThemePalette('light');
    const visual = await buildLineArtRigVisual(spec, 'root:color_bot', false, dark, { glbCache });

    const byName = new Map<string, THREE.Mesh>();
    for (const m of visual.pickMeshes) {
      byName.set(m.name, m);
    }

    const jointFillMat = byName.get('joint_dark')!.material as THREE.MeshStandardMaterial;
    const footFillMat = byName.get('foot_black')!.material as THREE.MeshStandardMaterial;
    const blueFillMat = byName.get('shell_blue')!.material as THREE.MeshStandardMaterial;

    // Owned cloned materials (never identical reference to cached GLB material)
    expect(jointFillMat).not.toBe(darkJointMat);
    expect(footFillMat).not.toBe(pureBlackMat);
    expect(blueFillMat).toBeInstanceOf(THREE.MeshStandardMaterial);

    // Dark-material legibility floor lifts pure black & near-black in Dark mode while keeping order
    const lum = (c: THREE.Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    expect(lum(footFillMat.color)).toBeGreaterThanOrEqual(0.05);
    expect(lum(jointFillMat.color)).toBeGreaterThan(lum(footFillMat.color));
    expect(jointFillMat.roughness).toBeLessThanOrEqual(0.65);
    expect(footFillMat.roughness).toBeLessThanOrEqual(0.65);

    // Non-Standard Phong material converted cleanly with blue color preserved
    expect(blueFillMat.color.b).toBeGreaterThan(blueFillMat.color.r * 3);

    // Switching through ghosted/dimmed/highlighted/light must NOT mutate cached GLB materials
    visual.applyStyle(dark, 'ghosted', 'shaded');
    visual.applyStyle(light, 'highlighted', 'cad');
    visual.applyStyle(dark, 'normal', 'shaded');
    expect(darkJointMat.color.r).toBeCloseTo(0.009, 5);
    expect(darkJointMat.transparent).toBe(false);
    expect(darkJointMat.opacity).toBe(1);
    expect(pureBlackMat.color.r).toBe(0);

    visual.dispose();

    // Primitive without rgba falls back to clean neutral silver-grey
    const uncoloredPrim: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'prim_fallback',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [{ name: 'box', link: 'base', shape: { kind: 'box', size: [0.2, 0.2, 0.2] } }],
      },
      frames: [],
      mounts: [],
    };
    const primVis = await buildLineArtRigVisual(uncoloredPrim, 'root:prim', false, dark);
    const primMat = primVis.pickMeshes[0]!.material as THREE.MeshStandardMaterial;
    expect(primMat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(lum(primMat.color)).toBeGreaterThan(0.3);
    expect(lum(primMat.color)).toBeLessThan(0.75);
    primVis.dispose();
  });

  it('defaults RibcageRigViewer to shaded renderStyle and supports runtime setRenderStyle switching', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageRigViewer(el, {
      spec: {
        schema_version: 'rig.spec.v1',
        name: 'demo',
        root_link: 'base',
        base: {
          kind: 'primitives',
          links: ['base'],
          bodies: [{ name: 'body', link: 'base', shape: { kind: 'box', size: [0.3, 0.2, 0.1] } }],
        },
        frames: [],
        mounts: [],
      },
    });
    await new Promise((r) => setTimeout(r, 15));

    expect(viewer.getRenderStyle()).toBe('shaded');
    expect(el.getAttribute('data-render-style')).toBe('shaded');

    for (const style of ['cad', 'muted', 'wireframe', 'shaded'] as const) {
      viewer.setRenderStyle(style);
      expect(viewer.getRenderStyle()).toBe(style);
      expect(el.getAttribute('data-render-style')).toBe(style);
    }

    viewer.destroy();
    el.remove();
  });
});

describe('Issue #426: unified StudioViewport read-only embed viewer', () => {
  const SINGLE_RIG_SPEC: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: 'single_demo',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base'],
      bodies: [{ name: 'body', link: 'base', shape: { kind: 'box', size: [0.3, 0.2, 0.1] } }],
    },
    frames: [],
    mounts: [],
  };

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('mounts read-only StudioViewport without TransformControls or Studio editor chrome and preserves ViewCube', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: FIXTURE_SPEC });
    await flush();

    const viewport = viewer.getViewport();
    expect(viewport).not.toBeNull();
    expect(viewport!.isReadOnly()).toBe(true);

    // No TransformControls constructed in read-only mode
    const vpInternal = viewport as unknown as { transformControls: unknown };
    expect(vpInternal.transformControls).toBeNull();

    // No Studio editor toolbar / HUD / empty hint; ViewCube is mounted
    expect(el.querySelector('.studio-viewport-bar')).toBeNull();
    expect(el.querySelector('.studio-viewport-hud')).toBeNull();
    expect(el.querySelector('[data-view-cube="true"]')).not.toBeNull();

    viewer.destroy();
  });

  it('supports lazy IntersectionObserver initialization and off-screen RAF pause/resume', async () => {
    type ObserverRecord = {
      callback: IntersectionObserverCallback;
      elements: Set<Element>;
      disconnected: boolean;
    };
    const records: ObserverRecord[] = [];

    class MockIntersectionObserver {
      private readonly rec: ObserverRecord;
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { callback: cb, elements: new Set(), disconnected: false };
        records.push(this.rec);
      }
      observe(el: Element): void {
        this.rec.elements.add(el);
      }
      unobserve(el: Element): void {
        this.rec.elements.delete(el);
      }
      disconnect(): void {
        this.rec.disconnected = true;
        this.rec.elements.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = '200px 0px';
      readonly thresholds = [0];
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: FIXTURE_SPEC });
    await flush();

    // Off-screen initially: no StudioViewport / canvas created yet
    expect(records).toHaveLength(1);
    expect(viewer.isViewportMounted()).toBe(false);
    expect(el.querySelector('canvas')).toBeNull();
    expect(viewer.isPaused()).toBe(true);

    // Trigger intersection (enters viewport): mounts StudioViewport and resumes RAF
    records[0]!.callback(
      [{ target: el, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await flush();

    expect(viewer.isViewportMounted()).toBe(true);
    expect(el.querySelector('canvas')).not.toBeNull();
    expect(viewer.isPaused()).toBe(false);
    expect(viewer.getViewport()?.getMountedSubRigCount()).toBe(1);

    // Trigger scroll off-screen: pauses RAF without destroying viewport
    records[0]!.callback(
      [{ target: el, isIntersecting: false } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(viewer.isViewportMounted()).toBe(true);
    expect(viewer.isPaused()).toBe(true);

    // Re-enter viewport: resumes RAF
    records[0]!.callback(
      [{ target: el, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(viewer.isPaused()).toBe(false);

    // Destroy disconnects observer and disposes viewport
    viewer.destroy();
    expect(records[0]!.disconnected).toBe(true);
    expect(viewer.isViewportMounted()).toBe(false);
  });

  it('wires sleek toolbar controls and data-* attributes (title, studio-url, render-style, tf, explode, camera, grid)', async () => {
    const el = document.createElement('div');
    el.className = 'ribcage-rig-viewer';
    el.setAttribute('data-title', 'Unitree Go2 + Livox Mid-360');
    el.setAttribute('data-studio-url', 'https://studio.ribcage.dev/?preset=go2_mid360');
    el.setAttribute('data-render-style', 'cad');
    el.setAttribute('data-tf', 'true');
    el.setAttribute('data-grid', 'dots');
    el.setAttribute('data-camera', 'persp');
    el.setAttribute('data-exploded', 'true');
    el.setAttribute('data-height', '520px');

    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = FIXTURE_RAW;
    el.appendChild(script);
    document.body.appendChild(el);

    const mounted = mountAll(document);
    expect(mounted).toHaveLength(1);
    const viewer = getInstance(el) as RibcageRigViewer;
    expect(viewer).toBeInstanceOf(RibcageRigViewer);
    await flush();

    // Title & Open in Studio link
    expect(el.querySelector('[data-embed-title]')?.textContent).toBe('Unitree Go2 + Livox Mid-360');
    const studioLink = el.querySelector<HTMLAnchorElement>('a[data-action="open-studio"]');
    expect(studioLink).not.toBeNull();
    expect(studioLink!.href).toBe('https://studio.ribcage.dev/?preset=go2_mid360');
    expect(el.style.getPropertyValue('--rc-viewer-height')).toBe('520px');

    // Initial attribute states propagated to StudioViewport
    const vp = viewer.getViewport()!;
    expect(viewer.getRenderStyle()).toBe('cad');
    expect(vp.getRenderStyle()).toBe('cad');
    expect(viewer.getTfMode()).toBe('all');
    expect(vp.getTfMode()).toBe('all');
    // Legacy 'dots' attribute normalizes cleanly to simplified 'grid' mode
    expect(viewer.getFloorGridStyle()).toBe('grid');
    expect(vp.getFloorGridStyle()).toBe('grid');
    expect(viewer.getCameraProjection()).toBe('persp');
    expect(vp.getCameraProjection()).toBe('persp');
    expect(viewer.isExploded()).toBe(true);
    expect(vp.isExploded()).toBe(true);

    // Click render style pill -> updates viewer & viewport
    const wireframeBtn = el.querySelector<HTMLButtonElement>(
      'button[data-action="render-style"][data-render-style="wireframe"]',
    )!;
    wireframeBtn.click();
    expect(viewer.getRenderStyle()).toBe('wireframe');
    expect(vp.getRenderStyle()).toBe('wireframe');
    expect(wireframeBtn.getAttribute('aria-pressed')).toBe('true');

    // Click TF toggle -> switches all <-> off
    const tfBtn = el.querySelector<HTMLButtonElement>('button[data-action="tf"]')!;
    expect(tfBtn.getAttribute('aria-pressed')).toBe('true');
    tfBtn.click();
    expect(viewer.getTfMode()).toBe('off');
    expect(vp.getTfMode()).toBe('off');
    expect(tfBtn.getAttribute('aria-pressed')).toBe('false');
    tfBtn.click();
    expect(viewer.getTfMode()).toBe('all');
    expect(vp.getTfMode()).toBe('all');

    // Click Ortho/Persp toggle -> switches persp <-> ortho
    const camBtn = el.querySelector<HTMLButtonElement>('button[data-action="camera"]')!;
    expect(camBtn.textContent).toBe('PERSP');
    camBtn.click();
    expect(viewer.getCameraProjection()).toBe('ortho');
    expect(vp.getCameraProjection()).toBe('ortho');
    expect(camBtn.textContent).toBe('ORTHO');

    // Click Explode toggle -> switches true <-> false
    const explodeBtn = el.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    expect(explodeBtn.hidden).toBe(false);
    explodeBtn.click();
    expect(viewer.isExploded()).toBe(false);
    expect(explodeBtn.getAttribute('aria-pressed')).toBe('false');

    unmount(el);
  });

  it('hides Explode button, title badge, and Open in Studio link when omitted on single-rig specs', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: SINGLE_RIG_SPEC });
    await flush();

    expect(el.querySelector('[data-embed-title]')).toBeNull();
    expect(el.querySelector('a[data-action="open-studio"]')).toBeNull();
    const explodeBtn = el.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    expect(explodeBtn.hidden).toBe(true);

    // Defaults: shaded, tf off, grid on ('grid'), camera ortho
    expect(viewer.getRenderStyle()).toBe('shaded');
    expect(viewer.getTfMode()).toBe('off');
    expect(viewer.getFloorGridStyle()).toBe('grid');
    expect(viewer.getCameraProjection()).toBe('ortho');

    viewer.destroy();
  });
});
