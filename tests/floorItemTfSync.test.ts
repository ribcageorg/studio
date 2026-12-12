// @vitest-environment jsdom
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { StudioViewport } from '../src/studio/StudioViewport';
import {
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosTransformToThreeMatrix,
  threePosToRos,
} from '../src/spec/coords';
import { createFloorItem, type FloorItem } from '../src/studio/state';
import { makeFloorTfFrameId } from '../src/studio/tfTree';
import type { RigSpec, Vec3 } from '../src/spec/types';

function makeBaseRigSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'base_robot',
    root_link: 'base_link',
    base: {
      kind: 'primitives',
      links: ['base_link'],
      bodies: [
        {
          name: 'chassis',
          link: 'base_link',
          xyz: [0, 0, 0.1],
          shape: { kind: 'box', size: [0.4, 0.3, 0.2] },
        },
      ],
    },
    frames: [],
    mounts: [],
  };
}

function makeRichFloorSensorSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'sensor_pod',
    root_link: 'pod_base',
    base: {
      kind: 'primitives',
      links: ['pod_base', 'pod_head'],
      joints: [
        {
          name: 'pod_neck',
          joint_type: 'fixed',
          parent: 'pod_base',
          child: 'pod_head',
          xyz: [0.2, 0, 0.1],
          rpy_deg: [0, 0, 0],
        },
      ],
      bodies: [
        {
          name: 'pod_body',
          link: 'pod_base',
          xyz: [0, 0, 0.05],
          shape: { kind: 'box', size: [0.16, 0.16, 0.1] },
        },
        {
          name: 'head_body',
          link: 'pod_head',
          xyz: [0, 0, 0.03],
          shape: { kind: 'cylinder', radius: 0.04, height: 0.06 },
        },
      ],
    },
    frames: [
      {
        name: 'optical_frame',
        parent: 'pod_head',
        xyz: [0.05, -0.02, 0.04],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [
      {
        name: 'lidar',
        parent: 'pod_base',
        xyz: [0, 0.15, 0.2],
        rpy_deg: [0, 0, 0],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'mini_lidar',
          root_link: 'lidar_base',
          base: {
            kind: 'primitives',
            links: ['lidar_base'],
            bodies: [
              {
                name: 'lidar_housing',
                link: 'lidar_base',
                xyz: [0, 0, 0.025],
                shape: { kind: 'cylinder', radius: 0.03, height: 0.05 },
              },
            ],
          },
          frames: [
            {
              name: 'laser_origin',
              parent: 'lidar_base',
              xyz: [0, 0, 0.06],
              rpy_deg: [0, 0, 0],
            },
          ],
          mounts: [],
        },
      },
    ],
  };
}

function setupDeterministicRaf(startTime = 1000) {
  let fakeNow = startTime;
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();

  vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    pending.delete(id);
  });

  const stepFrame = (dtMs = 16): number => {
    const entries = Array.from(pending.entries());
    pending.clear();
    fakeNow += dtMs;
    for (const [, cb] of entries) {
      cb(fakeNow);
    }
    return entries.length;
  };

  return { pending, stepFrame };
}

function mockCanvasRect(el: HTMLElement, width = 800, height = 600): void {
  const rect = {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect);
}

function expectVec3Close(actual: THREE.Vector3 | Vec3, expected: THREE.Vector3 | Vec3, eps = 1e-3): void {
  const a: Vec3 = Array.isArray(actual) ? actual : [actual.x, actual.y, actual.z];
  const e: Vec3 = Array.isArray(expected) ? expected : [expected.x, expected.y, expected.z];
  expect(a[0]).toBeCloseTo(e[0], 3);
  expect(a[1]).toBeCloseTo(e[1], 3);
  expect(a[2]).toBeCloseTo(e[2], 3);
  expect(Math.hypot(a[0] - e[0], a[1] - e[1], a[2] - e[2])).toBeLessThan(eps);
}

function expectQuatClose(actual: THREE.Quaternion, expected: THREE.Quaternion, eps = 1e-3): void {
  const dot = Math.abs(actual.dot(expected));
  expect(1 - dot).toBeLessThan(eps);
}

function setGizmoAnchorToRosPose(
  viewport: StudioViewport,
  xyz: Vec3,
  rpyDeg: Vec3,
): void {
  const anchor = (viewport as unknown as { gizmoAnchor: THREE.Object3D }).gizmoAnchor;
  const gizmoMat = rosTransformToThreeMatrix(xyz, rpyDeg).multiply(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  gizmoMat.decompose(pos, quat, scale);
  anchor.position.copy(pos);
  anchor.quaternion.copy(quat);
  anchor.scale.set(1, 1, 1);
  anchor.updateMatrix();
  anchor.updateMatrixWorld(true);
}

function dispatchGizmoEvent(
  viewport: StudioViewport,
  event: { type: 'objectChange' } | { type: 'dragging-changed'; value: boolean },
): void {
  const tc = (
    viewport as unknown as {
      transformControls: { dispatchEvent: (e: Record<string, unknown>) => void } | null;
    }
  ).transformControls;
  expect(tc).not.toBeNull();
  tc!.dispatchEvent(event);
}

function getTfSquareWorldPose(
  viewport: StudioViewport,
  frameId: string,
): { position: THREE.Vector3; quaternion: THREE.Quaternion } | null {
  const tfTreeGroup = (viewport as unknown as { tfTreeGroup: THREE.Group }).tfTreeGroup;
  const sq = tfTreeGroup.getObjectByName(`tf_square:${frameId}`);
  if (!sq) return null;
  sq.updateMatrixWorld(true);
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  sq.matrixWorld.decompose(position, quaternion, scale);
  return { position, quaternion };
}

function getTfPickMeshWorldPos(viewport: StudioViewport, frameId: string): THREE.Vector3 | null {
  const pickMeshes = (viewport as unknown as { tfSquarePickMeshes: THREE.Mesh[] }).tfSquarePickMeshes;
  const mesh = pickMeshes.find((m) => m.userData.tfFrameId === frameId);
  if (!mesh) return null;
  mesh.updateMatrixWorld(true);
  const pos = new THREE.Vector3();
  mesh.getWorldPosition(pos);
  return pos;
}

describe('Floor item TF tree & overlay sync (#491)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps floor-item TF graph, 3D TF squares, pick targets, and 2D pill in sync during live gizmo translate & rotate drags and commit', async () => {
    const raf = setupDeterministicRaf(1000);
    const onLiveTransformChange = vi.fn();
    const onTransformCommit = vi.fn();
    const onRenderFrame = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
      callbacks: {
        onLiveTransformChange,
        onTransformCommit,
        onRenderFrame,
      },
    });
    const canvasEl = host.querySelector('canvas') as HTMLElement;
    mockCanvasRect(canvasEl, 800, 600);

    await viewport.setSpec(makeBaseRigSpec(), { resetCamera: true });
    const floorItem: FloorItem = createFloorItem([], makeRichFloorSensorSpec(), {
      xyz: [1.0, 0.5, 0.0],
      rpy_deg: [0, 0, 0],
    });
    await viewport.setFloorItems([floorItem], {
      selection: { kind: 'floor', id: floorItem.id, name: floorItem.name },
    });
    viewport.resetView();
    viewport.setTfMode('all');

    // Drain initial render so idle rAF count is 0
    raf.stepFrame();
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);

    const rootFrameId = makeFloorTfFrameId(floorItem.id, [], 'pod_base');
    const headFrameId = makeFloorTfFrameId(floorItem.id, [], 'pod_head');
    const customFrameId = makeFloorTfFrameId(floorItem.id, [], 'optical_frame');
    const subRootFrameId = makeFloorTfFrameId(floorItem.id, ['lidar'], 'lidar_base');
    const subLaserFrameId = makeFloorTfFrameId(floorItem.id, ['lidar'], 'laser_origin');

    const initialRootNode = viewport.getTfGraph()!.nodeById.get(rootFrameId)!;
    expectVec3Close(threePosToRos(initialRootNode.worldPosition), [1.0, 0.5, 0.0]);
    const pillEl = host.querySelector('.studio-frame-pill') as HTMLElement;
    const initialPillLeft = pillEl.style.left;
    const initialPillTop = pillEl.style.top;

    // 1. Live gizmo TRANSLATE drag (bypass snap via Alt so exact coordinates land)
    viewport.setGizmoMode('translate');
    viewport.setSnapEnabled(false);
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: true });
    raf.stepFrame();

    const movedXyz: Vec3 = [1.85, -0.4, 0.25];
    setGizmoAnchorToRosPose(viewport, movedXyz, [0, 0, 0]);
    dispatchGizmoEvent(viewport, { type: 'objectChange' });

    // On-demand render scheduled once and settles back to 0 pending rAFs
    expect(raf.pending.size).toBe(1);
    const rendersBefore = onRenderFrame.mock.calls.length;
    raf.stepFrame();
    expect(onRenderFrame.mock.calls.length).toBe(rendersBefore + 1);
    expect(raf.pending.size).toBe(0);

    expect(onLiveTransformChange).toHaveBeenCalled();

    const graphAfterTranslate = viewport.getTfGraph()!;
    const expectedRootMat = rosTransformToThreeMatrix(movedXyz, [0, 0, 0]);
    const expectedHeadMat = expectedRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.2, 0, 0.1], [0, 0, 0]));
    const expectedOpticalMat = expectedHeadMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.05, -0.02, 0.04], [0, 0, 0]));
    const expectedSubRootMat = expectedRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0, 0.15, 0.2], [0, 0, 0]));
    const expectedSubLaserMat = expectedSubRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0, 0, 0.06], [0, 0, 0]));

    const expectedChecks: Array<[string, THREE.Matrix4]> = [
      [rootFrameId, expectedRootMat],
      [headFrameId, expectedHeadMat],
      [customFrameId, expectedOpticalMat],
      [subRootFrameId, expectedSubRootMat],
      [subLaserFrameId, expectedSubLaserMat],
    ];

    for (const [frameId, expectedMat] of expectedChecks) {
      const expectedPos = new THREE.Vector3();
      const expectedQuat = new THREE.Quaternion();
      expectedMat.decompose(expectedPos, expectedQuat, new THREE.Vector3());

      const node = graphAfterTranslate.nodeById.get(frameId)!;
      expect(node).toBeDefined();
      expectVec3Close(node.worldPosition, expectedPos);
      expectQuatClose(node.worldQuaternion, expectedQuat);

      const sqPose = getTfSquareWorldPose(viewport, frameId);
      expect(sqPose).not.toBeNull();
      expectVec3Close(sqPose!.position, expectedPos);
      expectQuatClose(sqPose!.quaternion, expectedQuat);

      const pickPos = getTfPickMeshWorldPos(viewport, frameId);
      expect(pickPos).not.toBeNull();
      expectVec3Close(pickPos!, expectedPos);
    }

    // No stale TF nodes remain at old [1.0, 0.5, 0.0] root location
    const floorNodesAfterTranslate = graphAfterTranslate.nodes.filter(
      (n) => n.floorItemId === floorItem.id,
    );
    expect(floorNodesAfterTranslate).toHaveLength(5);
    const oldRootWorld = rosTransformToThreeMatrix([1.0, 0.5, 0.0], [0, 0, 0]);
    const oldRootPos = new THREE.Vector3().setFromMatrixPosition(oldRootWorld);
    for (const n of floorNodesAfterTranslate) {
      expect(n.worldPosition.distanceTo(oldRootPos)).toBeGreaterThan(0.5);
    }

    // 2D floating frame pill moved with the TF node
    expect(pillEl.style.display).toBe('inline-flex');
    expect(pillEl.style.left !== initialPillLeft || pillEl.style.top !== initialPillTop).toBe(true);

    // Commit translate drag
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: false });
    expect(onTransformCommit).toHaveBeenCalledTimes(1);
    const [, committedXyz, committedRpy] = onTransformCommit.mock.calls[0]!;
    expectVec3Close(committedXyz as Vec3, movedXyz);
    expectVec3Close(committedRpy as Vec3, [0, 0, 0]);
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);

    // 2. Live gizmo ROTATE drag (90° yaw around ROS Z)
    viewport.setGizmoMode('rotate');
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: true });
    const rotatedRpy: Vec3 = [0, 0, 90];
    setGizmoAnchorToRosPose(viewport, movedXyz, rotatedRpy);
    dispatchGizmoEvent(viewport, { type: 'objectChange' });

    const graphAfterRotate = viewport.getTfGraph()!;
    const expectedRotRootMat = rosTransformToThreeMatrix(movedXyz, rotatedRpy);
    const expectedRotHeadMat = expectedRotRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.2, 0, 0.1], [0, 0, 0]));
    const expectedRotOpticalMat = expectedRotHeadMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0.05, -0.02, 0.04], [0, 0, 0]));
    const expectedRotSubRootMat = expectedRotRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0, 0.15, 0.2], [0, 0, 0]));
    const expectedRotSubLaserMat = expectedRotSubRootMat
      .clone()
      .multiply(rosTransformToThreeMatrix([0, 0, 0.06], [0, 0, 0]));

    for (const [frameId, expectedMat] of [
      [rootFrameId, expectedRotRootMat],
      [headFrameId, expectedRotHeadMat],
      [customFrameId, expectedRotOpticalMat],
      [subRootFrameId, expectedRotSubRootMat],
      [subLaserFrameId, expectedRotSubLaserMat],
    ] as Array<[string, THREE.Matrix4]>) {
      const expectedPos = new THREE.Vector3();
      const expectedQuat = new THREE.Quaternion();
      expectedMat.decompose(expectedPos, expectedQuat, new THREE.Vector3());

      const node = graphAfterRotate.nodeById.get(frameId)!;
      expectVec3Close(node.worldPosition, expectedPos);
      expectQuatClose(node.worldQuaternion, expectedQuat);

      const sqPose = getTfSquareWorldPose(viewport, frameId);
      expect(sqPose).not.toBeNull();
      expectVec3Close(sqPose!.position, expectedPos);
      expectQuatClose(sqPose!.quaternion, expectedQuat);

      const pickPos = getTfPickMeshWorldPos(viewport, frameId);
      expect(pickPos).not.toBeNull();
      expectVec3Close(pickPos!, expectedPos);
    }

    // Commit rotate drag
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: false });
    expect(onTransformCommit).toHaveBeenCalledTimes(2);
    expectVec3Close(onTransformCommit.mock.calls[1]![2] as Vec3, rotatedRpy);
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);

    viewport.dispose();
  });

  it('supports Alt modifier snap toggle and non-root frame selection on a floor-only canvas (spec === null)', async () => {
    const raf = setupDeterministicRaf(2000);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
    });
    const canvasEl = host.querySelector('canvas') as HTMLElement;
    mockCanvasRect(canvasEl, 800, 600);

    // No root spec loaded — floor-only canvas!
    const floorItem = createFloorItem([], makeRichFloorSensorSpec(), {
      xyz: [0.5, 0.25, 0.0],
      rpy_deg: [0, 0, 0],
    });
    await viewport.setFloorItems([floorItem], {
      selection: {
        kind: 'floor',
        id: floorItem.id,
        name: floorItem.name,
        frameName: 'optical_frame',
      },
    });
    viewport.setTfMode('all');
    viewport.setSnapEnabled(true);
    raf.stepFrame();

    const customFrameId = makeFloorTfFrameId(floorItem.id, [], 'optical_frame');
    const pillEl = host.querySelector('.studio-frame-pill') as HTMLElement;
    expect(pillEl.getAttribute('data-frame-id')).toBe(customFrameId);

    // Drag to a non-quantized pose with snap enabled (5mm step / magnetic axis-zero snap)
    viewport.setGizmoMode('translate');
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: true });
    setGizmoAnchorToRosPose(viewport, [0.503, 0.253, 0.002], [0, 0, 0]);
    dispatchGizmoEvent(viewport, { type: 'objectChange' });

    const rootFrameId = makeFloorTfFrameId(floorItem.id, [], 'pod_base');
    const snappedRootRos = threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition);
    // Z=0.002 snaps magnetically to 0.000 and X/Y quantize to 5mm steps (0.505, 0.255)
    expectVec3Close(snappedRootRos, [0.505, 0.255, 0.0]);

    // Hold Alt mid-drag even though this.spec === null -> bypasses snap live and updates TF graph!
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true }));
    const bypassedRootRos = threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition);
    expectVec3Close(bypassedRootRos, [0.503, 0.253, 0.002]);

    // Verify selected non-root custom frame TF node and square moved with the floor item
    const expectedCustomPos = new THREE.Vector3().setFromMatrixPosition(
      rosTransformToThreeMatrix([0.503, 0.253, 0.002], [0, 0, 0])
        .multiply(rosTransformToThreeMatrix([0.2, 0, 0.1], [0, 0, 0]))
        .multiply(rosTransformToThreeMatrix([0.05, -0.02, 0.04], [0, 0, 0])),
    );
    expectVec3Close(viewport.getTfGraph()!.nodeById.get(customFrameId)!.worldPosition, expectedCustomPos);
    expectVec3Close(getTfSquareWorldPose(viewport, customFrameId)!.position, expectedCustomPos);

    // Release Alt and end drag
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', altKey: false }));
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: false });

    // clearSpec() on a floor-only canvas preserves floor TF visuals and 2D frame pill
    viewport.clearSpec();
    expect(viewport.getTfGraph()!.nodeById.get(customFrameId)).toBeDefined();
    expect(pillEl.style.display).toBe('inline-flex');

    raf.stepFrame();
    expect(raf.pending.size).toBe(0);
    viewport.dispose();
  });

  it('syncs floor-item TF visuals across StudioApp gizmo commit, inspector inputs, Seat on Floor, direct floor drag, and Undo/Redo', async () => {
    const raf = setupDeterministicRaf(3000);
    const root = document.createElement('div');
    document.body.appendChild(root);

    const app = new RibcageStudioApp(root, {
      initialSpec: makeBaseRigSpec(),
      catalogUrl: null,
      fetchImpl: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const viewport = app.getViewport();
    const canvasEl = root.querySelector('canvas') as HTMLElement;
    mockCanvasRect(canvasEl, 800, 600);

    // Add an unattached floor item directly via StudioApp state + viewport
    const floorItem = createFloorItem([], makeRichFloorSensorSpec(), {
      xyz: [1.0, 0.0, 0.0],
      rpy_deg: [0, 0, 0],
    });
    (app as unknown as { floorItems: FloorItem[] }).floorItems = [floorItem];
    (app as unknown as { selection: unknown }).selection = {
      kind: 'floor',
      id: floorItem.id,
      name: floorItem.name,
    };
    await viewport.setFloorItems([floorItem], {
      selection: { kind: 'floor', id: floorItem.id, name: floorItem.name },
    });
    (app as unknown as { renderRightPane: () => void }).renderRightPane();
    viewport.setTfMode('all');
    viewport.setSnapEnabled(false);
    raf.stepFrame();

    const rootFrameId = makeFloorTfFrameId(floorItem.id, [], 'pod_base');
    const customFrameId = makeFloorTfFrameId(floorItem.id, [], 'optical_frame');

    const updateSpy = vi.spyOn(viewport, 'updateFloorItemsTransforms');

    // 1. Gizmo live drag + commit through StudioApp
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: true });
    setGizmoAnchorToRosPose(viewport, [1.6, 0.4, 0.15], [0, 0, 90]);
    dispatchGizmoEvent(viewport, { type: 'objectChange' });
    dispatchGizmoEvent(viewport, { type: 'dragging-changed', value: false });

    // StudioApp.handleCommitViewportTransform must re-sync viewport.updateFloorItemsTransforms
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expectVec3Close(app.getFloorItems()[0]!.xyz, [1.6, 0.4, 0.15]);
    expectVec3Close(app.getFloorItems()[0]!.rpy_deg, [0, 0, 90]);

    const committedOptPos = new THREE.Vector3().setFromMatrixPosition(
      rosTransformToThreeMatrix([1.6, 0.4, 0.15], [0, 0, 90])
        .multiply(rosTransformToThreeMatrix([0.2, 0, 0.1], [0, 0, 0]))
        .multiply(rosTransformToThreeMatrix([0.05, -0.02, 0.04], [0, 0, 0])),
    );
    expectVec3Close(viewport.getTfGraph()!.nodeById.get(customFrameId)!.worldPosition, committedOptPos);
    expectVec3Close(getTfSquareWorldPose(viewport, customFrameId)!.position, committedOptPos);

    // 2. Undo restores original pose & TF graph/squares, Redo reapplies moved pose & TF graph/squares
    expect(await app.handleUndo()).toBe(true);
    expectVec3Close(app.getFloorItems()[0]!.xyz, [1.0, 0.0, 0.0]);
    expectVec3Close(
      threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition),
      [1.0, 0.0, 0.0],
    );
    expectVec3Close(
      threePosToRos(getTfSquareWorldPose(viewport, rootFrameId)!.position),
      [1.0, 0.0, 0.0],
    );

    expect(await app.handleRedo()).toBe(true);
    expectVec3Close(app.getFloorItems()[0]!.xyz, [1.6, 0.4, 0.15]);
    expectVec3Close(
      threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition),
      [1.6, 0.4, 0.15],
    );
    expectVec3Close(getTfSquareWorldPose(viewport, customFrameId)!.position, committedOptPos);

    // 3. Inspector numeric XYZ input updates both floor item & TF graph/squares
    const numInputs = root.querySelectorAll<HTMLInputElement>('.studio-num-input');
    expect(numInputs.length).toBe(6);
    numInputs[0]!.value = '2.25';
    numInputs[0]!.dispatchEvent(new Event('input'));
    numInputs[0]!.dispatchEvent(new Event('change'));

    expectVec3Close(app.getFloorItems()[0]!.xyz, [2.25, 0.4, 0.15]);
    expectVec3Close(
      threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition),
      [2.25, 0.4, 0.15],
    );
    expectVec3Close(
      threePosToRos(getTfSquareWorldPose(viewport, rootFrameId)!.position),
      [2.25, 0.4, 0.15],
    );

    // 4. "Seat on Floor" button levels R/P and seats Z while keeping TF tree synced
    const seatBtn = Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent === 'Seat on Floor',
    )!;
    expect(seatBtn).toBeDefined();
    seatBtn.click();
    const seatedItem = app.getFloorItems()[0]!;
    expectVec3Close(
      threePosToRos(viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition),
      seatedItem.xyz,
    );
    expectVec3Close(
      threePosToRos(getTfSquareWorldPose(viewport, rootFrameId)!.position),
      seatedItem.xyz,
    );

    // 5. Direct floor drag finish & cancel keep TF tree & gizmo anchor synced
    const floorVisual = (
      viewport as unknown as {
        floorItemVisuals: Array<{
          id: string;
          wrapper: THREE.Group;
          item: FloorItem;
        }>;
      }
    ).floorItemVisuals[0]!;
    const origPos = floorVisual.wrapper.position.clone();
    const origQuat = floorVisual.wrapper.quaternion.clone();
    (viewport as unknown as { floorDrag: unknown }).floorDrag = {
      floorVisual,
      grabOffsetXZ: new THREE.Vector2(0, 0),
      initialPos: origPos.clone(),
      initialQuaternion: origQuat.clone(),
      currentRootWorldPos: origPos.clone().add(new THREE.Vector3(0.5, 0, -0.3)),
      currentQuaternion: origQuat.clone(),
      lastClientX: 400,
      lastClientY: 300,
      altKey: false,
      tether: null,
    };
    (viewport as unknown as { cancelFloorDrag: () => void }).cancelFloorDrag();
    expectVec3Close(
      viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition,
      origPos,
    );

    const draggedPos = origPos.clone().add(new THREE.Vector3(0.4, 0, -0.25));
    (viewport as unknown as { floorDrag: unknown }).floorDrag = {
      floorVisual,
      grabOffsetXZ: new THREE.Vector2(0, 0),
      initialPos: origPos.clone(),
      initialQuaternion: origQuat.clone(),
      currentRootWorldPos: draggedPos.clone(),
      currentQuaternion: origQuat.clone(),
      lastClientX: 420,
      lastClientY: 310,
      altKey: false,
      tether: null,
    };
    (viewport as unknown as { finishFloorDrag: (alt: boolean) => void }).finishFloorDrag(false);
    expectVec3Close(
      viewport.getTfGraph()!.nodeById.get(rootFrameId)!.worldPosition,
      draggedPos,
    );
    expectVec3Close(getTfSquareWorldPose(viewport, rootFrameId)!.position, draggedPos);

    raf.stepFrame();
    expect(raf.pending.size).toBe(0);
    app.destroy();
  });
});
