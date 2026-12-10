import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractGlbLinkParents,
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosPosToThree,
  rosTransformToThreeMatrix,
} from '../src/spec/coords';
import { parseRigSpecJson } from '../src/spec/loader';
import type { RigSpec } from '../src/spec/types';
import { getThemePalette } from '../src/shared/theme';
import {
  addCustomFrameAtPath,
  attachSubRigAtPath,
  reparentMount,
  wouldCreateMountCycle,
} from '../src/studio/state';
import { StudioViewport } from '../src/studio/StudioViewport';
import {
  buildTfTreeGraph,
  classifyTfFrameProminence,
  computeAncestorChain,
  computeHoverMountConnections,
  computeMountedTransformFromWorld,
  computeVisibleTfRigKeys,
  findMagneticTetherCandidate,
  makeTfFrameId,
  resolveWireConnection,
} from '../src/studio/tfTree';
import { buildOrientedFrameSquare, defaultFillOpacityForEmphasis } from '../src/studio/tfVisuals';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadCatalogSpec(filename: string): RigSpec {
  return parseRigSpecJson(fs.readFileSync(path.join(CATALOG_DIR, filename), 'utf-8'));
}

function makeDepth2RigSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base', 'front_camera', 'FL_hip', 'FL_thigh', 'FL_foot'],
      joints: [
        {
          name: 'j_cam',
          joint_type: 'fixed',
          parent: 'base',
          child: 'front_camera',
          xyz: [0.3, 0, 0.04],
          rpy_deg: [0, 0, 0],
        },
        {
          name: 'j_fl_hip',
          joint_type: 'revolute',
          parent: 'base',
          child: 'FL_hip',
          xyz: [0.19, 0.05, 0],
          rpy_deg: [0, 0, 0],
        },
        {
          name: 'j_fl_thigh',
          joint_type: 'revolute',
          parent: 'FL_hip',
          child: 'FL_thigh',
          xyz: [0, 0.08, 0],
          rpy_deg: [0, 0, 0],
        },
        {
          name: 'j_fl_foot',
          joint_type: 'fixed',
          parent: 'FL_thigh',
          child: 'FL_foot',
          xyz: [0, 0, -0.35],
          rpy_deg: [0, 0, 0],
        },
      ],
      bodies: [{ name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.4, 0.2, 0.1] } }],
    },
    frames: [
      {
        name: 'top_rail',
        parent: 'front_camera',
        xyz: [-0.08, 0, 0.06],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [
      {
        name: 'arm',
        parent: 'top_rail',
        xyz: [0.02, 0, 0.05],
        rpy_deg: [0, 0, 90],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'arm_rig',
          root_link: 'arm_base',
          base: {
            kind: 'primitives',
            links: ['arm_base', 'wrist_link'],
            joints: [
              {
                name: 'j_wrist',
                joint_type: 'fixed',
                parent: 'arm_base',
                child: 'wrist_link',
                xyz: [0.25, 0, 0],
                rpy_deg: [0, 0, 0],
              },
            ],
            bodies: [
              { name: 'arm_body', link: 'arm_base', shape: { kind: 'box', size: [0.2, 0.05, 0.05] } },
            ],
          },
          frames: [
            {
              name: 'wrist_mount',
              parent: 'wrist_link',
              xyz: [0.04, 0, 0.02],
              rpy_deg: [0, 0, 0],
            },
          ],
          mounts: [
            {
              name: 'wrist_lidar',
              parent: 'wrist_mount',
              xyz: [0, 0, 0.03],
              rpy_deg: [0, 0, 0],
              rig: {
                schema_version: 'rig.spec.v1',
                name: 'mid360',
                root_link: 'mid360_base',
                base: {
                  kind: 'primitives',
                  links: ['mid360_base', 'mid360_link'],
                  joints: [
                    {
                      name: 'j_lidar',
                      joint_type: 'fixed',
                      parent: 'mid360_base',
                      child: 'mid360_link',
                      xyz: [0, 0, 0.04],
                      rpy_deg: [0, 0, 0],
                    },
                  ],
                  bodies: [
                    {
                      name: 'dome',
                      link: 'mid360_base',
                      shape: { kind: 'cylinder', radius: 0.03, height: 0.04 },
                    },
                  ],
                },
                frames: [],
                mounts: [],
              },
            },
          ],
        },
      },
      {
        name: 'rear_cam',
        parent: 'base',
        xyz: [-0.25, 0, 0.08],
        rpy_deg: [0, 0, 180],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'cam_rig',
          root_link: 'cam_base',
          base: {
            kind: 'primitives',
            links: ['cam_base'],
            bodies: [
              { name: 'cam_box', link: 'cam_base', shape: { kind: 'box', size: [0.05, 0.05, 0.04] } },
            ],
          },
          frames: [],
          mounts: [],
        },
      },
    ],
  };
}

describe('TF tree topology, GLB hierarchy extraction & ancestor chains (Issue #352)', () => {
  it('extracts clean parent -> child link topology from GLB scene graph while skipping wrappers and visual nodes', () => {
    const glbScene = new THREE.Group();
    const rosWrapper = new THREE.Group();
    rosWrapper.name = 'ros_z_up_to_gltf_y_up';
    rosWrapper.quaternion.setFromRotationMatrix(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
    glbScene.add(rosWrapper);

    const base = new THREE.Group();
    base.name = 'base';
    rosWrapper.add(base);

    const hip = new THREE.Group();
    hip.name = 'FL_hip';
    base.add(hip);

    const visualNode = new THREE.Group();
    visualNode.name = 'FL_hip/visual_0';
    hip.add(visualNode);

    const thigh = new THREE.Group();
    thigh.name = 'FL_thigh';
    hip.add(thigh);

    const cam = new THREE.Group();
    cam.name = 'front_camera';
    base.add(cam);

    const parents = extractGlbLinkParents(glbScene);
    expect(parents.has('base')).toBe(false);
    expect(parents.has('FL_hip/visual_0')).toBe(false);
    expect(parents.get('FL_hip')).toBe('base');
    expect(parents.get('FL_thigh')).toBe('FL_hip');
    expect(parents.get('front_camera')).toBe('base');
  });

  it('builds complete multi-rig TF tree graph and ancestor chains across custom frames and depth-2 mounts', () => {
    const spec = makeDepth2RigSpec();
    const graph = buildTfTreeGraph(spec);

    // Root + arm (depth 1) + wrist_lidar (depth 2) + rear_cam (depth 1)
    expect(graph.rigKeys).toEqual(['', 'arm', 'arm/wrist_lidar', 'rear_cam']);
    expect(graph.mountEdges).toHaveLength(3);

    const grandchildLinkId = makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_link');
    const chain = computeAncestorChain(graph, grandchildLinkId);

    // Full cross-rig chain: base -> front_camera -> top_rail -> arm.arm_base -> arm.wrist_link -> arm.wrist_mount -> arm.wrist_lidar.mid360_base -> arm.wrist_lidar.mid360_link
    expect(chain.orderedNodeIds).toEqual([
      makeTfFrameId([], 'base'),
      makeTfFrameId([], 'front_camera'),
      makeTfFrameId([], 'top_rail'),
      makeTfFrameId(['arm'], 'arm_base'),
      makeTfFrameId(['arm'], 'wrist_link'),
      makeTfFrameId(['arm'], 'wrist_mount'),
      makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_base'),
      makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_link'),
    ]);
    expect(chain.edgeIds.size).toBe(7);
    expect(chain.labels[0]).toBe('base');
    expect(chain.labels[chain.labels.length - 1]).toBe('arm.wrist_lidar.mid360_link');
  });
});

describe('TF prominence classification & Auto / All / Off visibility modes', () => {
  it('prominently renders Go2 key/sensor/root/custom frames while dimming auxiliary leg/rotor links', () => {
    const go2 = loadCatalogSpec('go2_webrtc_mid360.rig.json');
    const graph = buildTfTreeGraph(go2);
    const rootNodes = graph.nodesByRigKey.get('')!;

    const byName = new Map(rootNodes.map((n) => [n.frameName, n]));
    expect(byName.get('base')?.prominence).toBe('primary');
    expect(byName.get('Head_upper')?.prominence).toBe('primary');
    expect(byName.get('front_camera')?.prominence).toBe('primary');
    expect(byName.get('imu')?.prominence).toBe('primary');
    expect(byName.get('radar')?.prominence).toBe('primary');

    // Auxiliary quadruped leg/rotor links are dimmed in Auto mode
    expect(byName.get('FL_hip')?.prominence).toBe('auxiliary');
    expect(byName.get('FL_hip_rotor')?.prominence).toBe('auxiliary');
    expect(byName.get('FR_thigh')?.prominence).toBe('auxiliary');
    expect(byName.get('RL_calflower1')?.prominence).toBe('auxiliary');
    expect(byName.get('RR_foot')?.prominence).toBe('auxiliary');

    // Custom frames and links with attached children are always primary
    expect(
      classifyTfFrameProminence({
        frameName: 'FL_foot',
        kind: 'link',
        hasAttachedChild: true,
        totalLinkCount: 43,
      }),
    ).toBe('primary');
    expect(
      classifyTfFrameProminence({
        frameName: 'custom_foot_sensor',
        kind: 'custom',
        hasAttachedChild: false,
        totalLinkCount: 43,
      }),
    ).toBe('primary');
  });

  it('computes visible rig keys accurately for Auto, All, Off, hover reveal, and active drag/connect states', () => {
    const allKeys = ['', 'arm', 'arm/wrist_lidar', 'rear_cam'];

    // Auto when idle (no selection, no hover) stays clean & uncluttered
    expect(computeVisibleTfRigKeys('auto', null, allKeys).size).toBe(0);

    // Auto reveals hovered rig immediately even with no selection
    expect(Array.from(computeVisibleTfRigKeys('auto', null, allKeys, undefined, ''))).toEqual([
      '',
    ]);
    expect(
      Array.from(computeVisibleTfRigKeys('auto', null, allKeys, undefined, 'arm/wrist_lidar')),
    ).toEqual(['arm/wrist_lidar']);

    // Auto shows explicitly selected rig, plus hovered rig simultaneously while hovering another rig
    expect(Array.from(computeVisibleTfRigKeys('auto', '', allKeys))).toEqual(['']);
    expect(Array.from(computeVisibleTfRigKeys('auto', 'arm/wrist_lidar', allKeys))).toEqual([
      'arm/wrist_lidar',
    ]);
    const selectedAndHovered = computeVisibleTfRigKeys('auto', '', allKeys, undefined, 'arm');
    expect(selectedAndHovered.has('')).toBe(true);
    expect(selectedAndHovered.has('arm')).toBe(true);
    expect(selectedAndHovered.size).toBe(2);

    // Unhovering hides hover-only tree while preserving selected rig
    expect(Array.from(computeVisibleTfRigKeys('auto', '', allKeys, undefined, null))).toEqual([
      '',
    ]);

    // Auto during drag/wire shows both host and connecting rigs
    const duringConnect = computeVisibleTfRigKeys('auto', 'rear_cam', allKeys, ['', 'arm']);
    expect(duringConnect.has('rear_cam')).toBe(true);
    expect(duringConnect.has('')).toBe(true);
    expect(duringConnect.has('arm')).toBe(true);

    // All shows every rig
    expect(Array.from(computeVisibleTfRigKeys('all', '', allKeys))).toEqual(allKeys);

    // Off hides all rigs when idle or hovered
    expect(computeVisibleTfRigKeys('off', '', allKeys).size).toBe(0);
    expect(computeVisibleTfRigKeys('off', null, allKeys, undefined, 'arm').size).toBe(0);
  });
});

describe('Magnetic tether proximity, flush vs Alt/offset snap, and cycle prevention', () => {
  it('detects closest eligible frame, snaps flush inside radius unless Alt held, and prevents self/descendant cycles', () => {
    const spec = makeDepth2RigSpec();
    const graph = buildTfTreeGraph(spec);

    const topRailNode = graph.nodeById.get(makeTfFrameId([], 'top_rail'))!;
    // Place dragged sub-rig 30mm from top_rail in ROS -X (away from arm_base at [+0.02, 0, +0.05])
    const closePos = topRailNode.worldPosition.clone().add(rosPosToThree([-0.03, 0, 0]));

    // Within 65mm flush radius, Alt NOT held -> flush snap
    const flushCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: closePos,
      draggedRigLabel: 'mid360',
      draggedRootFrameName: 'mid360_base',
      sourceMountPath: null,
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 0.4,
      flushSnapRadiusMeters: 0.065,
      altKey: false,
    });
    expect(flushCandidate).not.toBeNull();
    expect(flushCandidate!.hostNode.frameName).toBe('top_rail');
    expect(flushCandidate!.distanceMm).toBe(30);
    expect(flushCandidate!.snapMode).toBe('flush');
    expect(flushCandidate!.readout).toContain('top_rail ↔ mid360.mid360_base');
    expect(flushCandidate!.readout).toContain('30mm');

    const flushTf = computeMountedTransformFromWorld(
      flushCandidate!.hostNode.worldMatrix,
      new THREE.Matrix4().compose(
        closePos,
        flushCandidate!.hostNode.worldQuaternion,
        new THREE.Vector3(1, 1, 1),
      ),
      flushCandidate!.snapMode,
    );
    expect(flushTf.xyz).toEqual([0, 0, 0]);
    expect(flushTf.rpy_deg).toEqual([0, 0, 0]);

    // Same 30mm position WITH Alt held -> offset snap preserves exact ROS Z-up [-0.03, 0, 0]!
    const altCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: closePos,
      draggedRigLabel: 'mid360',
      draggedRootFrameName: 'mid360_base',
      sourceMountPath: null,
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 0.4,
      flushSnapRadiusMeters: 0.065,
      altKey: true,
    });
    expect(altCandidate!.snapMode).toBe('offset');
    const offsetTf = computeMountedTransformFromWorld(
      altCandidate!.hostNode.worldMatrix,
      new THREE.Matrix4().compose(
        closePos,
        altCandidate!.hostNode.worldQuaternion,
        new THREE.Vector3(1, 1, 1),
      ),
      altCandidate!.snapMode,
    );
    expect(offsetTf.xyz[0]).toBeCloseTo(-0.03, 5);
    expect(offsetTf.xyz[1]).toBeCloseTo(0, 5);
    expect(offsetTf.xyz[2]).toBeCloseTo(0, 5);

    // Tethered outside flush radius (108mm away from top_rail in -X/+Z) -> offset snap
    const farPos = topRailNode.worldPosition.clone().add(rosPosToThree([-0.08, -0.04, 0.06]));
    const tetheredCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: farPos,
      draggedRigLabel: 'rear_cam',
      draggedRootFrameName: 'cam_base',
      sourceMountPath: ['rear_cam'],
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 0.4,
      flushSnapRadiusMeters: 0.065,
      altKey: false,
    });
    expect(tetheredCandidate!.hostNode.frameName).toBe('top_rail');
    expect(tetheredCandidate!.snapMode).toBe('offset');
    const tetheredTf = computeMountedTransformFromWorld(
      tetheredCandidate!.hostNode.worldMatrix,
      new THREE.Matrix4().compose(
        farPos,
        tetheredCandidate!.hostNode.worldQuaternion,
        new THREE.Vector3(1, 1, 1),
      ),
      tetheredCandidate!.snapMode,
    );
    expect(tetheredTf.xyz[0]).toBeCloseTo(-0.08, 4);
    expect(tetheredTf.xyz[1]).toBeCloseTo(-0.04, 4);
    expect(tetheredTf.xyz[2]).toBeCloseTo(0.06, 4);

    // Cycle prevention: dragging `arm` right on top of its own child `wrist_lidar` must skip `arm` & `arm/wrist_lidar`
    const wristLidarNode = graph.nodeById.get(makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_base'))!;
    const cycleSafeCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: wristLidarNode.worldPosition.clone(),
      draggedRigLabel: 'arm',
      draggedRootFrameName: 'arm_base',
      sourceMountPath: ['arm'],
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 1.0,
      flushSnapRadiusMeters: 0.065,
      altKey: false,
    });
    expect(cycleSafeCandidate).not.toBeNull();
    expect(wouldCreateMountCycle(['arm'], cycleSafeCandidate!.hostNode.rigPath)).toBe(false);
    expect(cycleSafeCandidate!.hostNode.rigKey).not.toBe('arm');
    expect(cycleSafeCandidate!.hostNode.rigKey).not.toBe('arm/wrist_lidar');
  });
});

describe('Precision frame-to-frame wire reparenting (depth >= 2) & state mutations', () => {
  it('resolves cross-rig wire connections, supports depth >= 2 mounts, and blocks cycles', () => {
    const spec = makeDepth2RigSpec();
    const graph = buildTfTreeGraph(spec);

    // 1. Wire `rear_cam::cam_base` onto `arm::wrist_mount` -> creates a depth-2 mount under `arm`!
    const wireToDepth2 = resolveWireConnection(
      spec,
      graph,
      makeTfFrameId(['rear_cam'], 'cam_base'),
      makeTfFrameId(['arm'], 'wrist_mount'),
    );
    expect(wireToDepth2.kind).toBe('reparent-mount');
    if (wireToDepth2.kind === 'reparent-mount') {
      expect(wireToDepth2.sourceMountPath).toEqual(['rear_cam']);
      expect(wireToDepth2.targetRigPath).toEqual(['arm']);
      expect(wireToDepth2.targetParentFrame).toBe('wrist_mount');
      expect(wireToDepth2.xyz).toEqual([0, 0, 0]);
      expect(wireToDepth2.rpy_deg).toEqual([0, 0, 0]);

      const moved = reparentMount(
        spec,
        wireToDepth2.sourceMountPath,
        wireToDepth2.targetRigPath,
        wireToDepth2.targetParentFrame,
        { xyz: wireToDepth2.xyz, rpy_deg: wireToDepth2.rpy_deg },
      );
      expect(moved.mountPath).toEqual(['arm', 'rear_cam']);
      expect(moved.spec.mounts.map((m) => m.name)).toEqual(['arm']);
      expect(moved.spec.mounts[0]!.rig.mounts.map((m) => m.name)).toEqual([
        'wrist_lidar',
        'rear_cam',
      ]);
    }

    // 2. Wire non-root child frame `arm/wrist_lidar::mid360_link` onto root `front_camera` -> computes inverse local offset!
    const wireNonRoot = resolveWireConnection(
      spec,
      graph,
      makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_link'),
      makeTfFrameId([], 'front_camera'),
    );
    expect(wireNonRoot.kind).toBe('reparent-mount');
    if (wireNonRoot.kind === 'reparent-mount') {
      expect(wireNonRoot.sourceMountPath).toEqual(['arm', 'wrist_lidar']);
      expect(wireNonRoot.targetRigPath).toEqual([]);
      expect(wireNonRoot.targetParentFrame).toBe('front_camera');
      // mid360_link is at +0.04m Z in mid360_base, so inverse mount transform is z = -0.04m
      expect(wireNonRoot.xyz[2]).toBeCloseTo(-0.04, 5);
    }

    // 3. Cycle blocked: cannot mount `arm` onto its descendant `arm/wrist_lidar`
    expect(() => reparentMount(spec, ['arm'], ['arm', 'wrist_lidar'], 'mid360_base')).toThrow(
      /cycle/i,
    );
    expect(wouldCreateMountCycle(['arm'], ['arm'])).toBe(true);
    expect(wouldCreateMountCycle(['arm'], ['arm', 'wrist_lidar'])).toBe(true);
    expect(wouldCreateMountCycle(['arm', 'wrist_lidar'], ['arm'])).toBe(false);

    // 4. Adding a custom TF frame on a mounted sub-rig (depth >= 1) and attaching a depth-2 mount to it
    const subFrameRes = addCustomFrameAtPath(spec, ['rear_cam'], {
      name: 'cam_hood',
      parent: 'cam_base',
      xyz: [0.05, 0, 0.02],
      rpy_deg: [0, 0, 0],
    });
    const rearCamRig = subFrameRes.spec.mounts.find((m) => m.name === 'rear_cam')!.rig;
    expect(rearCamRig.frames.map((f) => f.name)).toContain('cam_hood');

    const childRig = loadCatalogSpec('mid360.rig.json');
    const nestedAttach = attachSubRigAtPath(subFrameRes.spec, ['rear_cam'], childRig, {
      name: 'aux_lidar',
      parent: 'cam_hood',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    expect(nestedAttach.mountPath).toEqual(['rear_cam', 'aux_lidar']);
  });
});

describe('StudioViewport TF mode toggle, inline + pill, and cross-rig mount edge picking', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('toggles TF: Auto | All | Off, renders inline + pill with focusable name input, and picks cross-rig mount edge', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onSelect = vi.fn();
    const onAddChildFrame = vi.fn();
    const onRenameCustomFrame = vi.fn();
    const onDeleteCustomFrame = vi.fn();
    const onTfModeChange = vi.fn();

    const viewport = new StudioViewport(host, {
      callbacks: {
        onSelect,
        onAddChildFrame,
        onRenameCustomFrame,
        onDeleteCustomFrame,
        onTfModeChange,
      },
    });

    // Mock bounding rects in JSDOM so screen projection & pill clamping run cleanly
    const mockRect = {
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(mockRect);
    const canvas = host.querySelector('canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    const spec = makeDepth2RigSpec();
    await viewport.setSpec(spec, { selection: { kind: 'frame', name: 'top_rail' } });

    // 1. TF toggle defaults to Auto and switches cleanly to All and Off
    expect(viewport.getTfMode()).toBe('auto');
    const allBtn = host.querySelector<HTMLButtonElement>('[data-tf-mode="all"]')!;
    const offBtn = host.querySelector<HTMLButtonElement>('[data-tf-mode="off"]')!;
    expect(allBtn).not.toBeNull();
    allBtn.click();
    expect(viewport.getTfMode()).toBe('all');
    expect(onTfModeChange).toHaveBeenCalledWith('all');
    offBtn.click();
    expect(viewport.getTfMode()).toBe('off');
    host.querySelector<HTMLButtonElement>('[data-tf-mode="auto"]')!.click();
    expect(viewport.getTfMode()).toBe('auto');

    // 2. Inline `+` pill is visible for selected frame `top_rail` and triggers child frame creation
    const pill = host.querySelector<HTMLElement>('[data-frame-pill="true"]')!;
    expect(pill.style.display).toBe('inline-flex');
    expect(pill.textContent).toContain('top_rail');

    const addBtn = pill.querySelector<HTMLButtonElement>('[data-pill-add="true"]')!;
    addBtn.click();
    expect(onAddChildFrame).toHaveBeenCalledWith([], 'top_rail');

    // Focusing inline name input renders `<input>` and commits rename on Enter
    viewport.focusInlineFrameNameInput();
    const nameInput = pill.querySelector<HTMLInputElement>('[data-pill-name-input="true"]')!;
    expect(nameInput).not.toBeNull();
    nameInput.value = 'lidar_rail_v2';
    nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onRenameCustomFrame).toHaveBeenCalledWith([], 'top_rail', 'lidar_rail_v2');

    // Delete button fires delete callback for custom frames
    const delBtn = pill.querySelector<HTMLButtonElement>('[data-pill-delete="true"]')!;
    delBtn.click();
    expect(onDeleteCustomFrame).toHaveBeenCalledWith([], 'top_rail');

    // 3. Connect button activates wire-connect mode and Esc cancels cleanly
    const connectBtn = pill.querySelector<HTMLButtonElement>('[data-pill-connect="true"]')!;
    connectBtn.click();
    expect(viewport.isWireConnectActive()).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(viewport.isWireConnectActive()).toBe(false);

    // 4. Clicking on a cross-rig mount edge selects that mount's editable transform
    viewport.setTfMode('all');
    const renderedEdges = (
      viewport as unknown as {
        renderedMountEdges: Array<{
          mountPath: string[];
          mountName: string;
          startWorld: THREE.Vector3;
          endWorld: THREE.Vector3;
        }>;
      }
    ).renderedMountEdges;
    expect(renderedEdges.length).toBeGreaterThan(0);

    // Pick the midpoint of the `rear_cam` cross-rig mount edge (non-zero offset from `base`)
    const rearCamEdge = renderedEdges.find((e) => e.mountName === 'rear_cam')!;
    expect(rearCamEdge).toBeDefined();
    const midWorld = rearCamEdge.startWorld.clone().lerp(rearCamEdge.endWorld, 0.5);
    const proj = (
      viewport as unknown as {
        projectToStage: (w: THREE.Vector3, r: DOMRect) => { x: number; y: number } | null;
      }
    ).projectToStage(midWorld, mockRect)!;

    onSelect.mockClear();
    (
      viewport as unknown as {
        handleCanvasClick: (x: number, y: number) => void;
      }
    ).handleCanvasClick(proj.x, proj.y);

    expect(onSelect).toHaveBeenCalledWith({
      kind: 'mount',
      name: 'rear_cam',
      mountPath: ['rear_cam'],
    });

    // 5. Programmatic tether preview displays readout overlay with `↔` and mm distance
    viewport.setTetherPreview({
      hostFrameName: 'front_camera',
      childRigLabel: 'mid360',
      childRootFrameName: 'mid360_base',
      offsetRos: [0.05, 0, 0.05],
    });
    const readout = host.querySelector<HTMLElement>('[data-tether-readout="true"]')!;
    expect(readout.style.display).toBe('inline-flex');
    expect(readout.textContent).toContain('front_camera ↔ mid360.mid360_base');
    expect(readout.textContent).toContain('71mm');

    // Also verify exact ROS Z-up transform roundtrip helper
    const m = rosTransformToThreeMatrix([0.1, -0.2, 0.3], [0, 0, 0]);
    expect(m.elements[12]).toBeCloseTo(0.1, 6);

    viewport.destroy();
  });

  it('builds semi-transparent filled DoubleSide 3D TF square quads with distinct opacities and bidirectional raycasting', () => {
    const dark = getThemePalette('dark');

    expect(defaultFillOpacityForEmphasis('normal')).toBeCloseTo(0.28, 5);
    expect(defaultFillOpacityForEmphasis('custom')).toBeCloseTo(0.28, 5);
    expect(defaultFillOpacityForEmphasis('auxiliary')).toBeCloseTo(0.12, 5);
    expect(defaultFillOpacityForEmphasis('selected')).toBeCloseTo(0.55, 5);
    expect(defaultFillOpacityForEmphasis('target')).toBeCloseTo(0.55, 5);
    expect(defaultFillOpacityForEmphasis('ancestor')).toBeCloseTo(0.55, 5);

    const normalSq = buildOrientedFrameSquare({
      halfSize: 0.04,
      colorHex: dark.tealHex,
      frontOpacity: 0.92,
      ghostOpacity: 0.52,
      emphasis: 'normal',
    });
    normalSq.updateMatrixWorld(true);

    const fillMesh = normalSq.getObjectByName('tf_square_fill') as THREE.Mesh;
    expect(fillMesh).toBeDefined();
    expect(fillMesh.userData.isTfSquareFill).toBe(true);
    const fillMat = fillMesh.material as THREE.MeshBasicMaterial;
    expect(fillMat.side).toBe(THREE.DoubleSide);
    expect(fillMat.transparent).toBe(true);
    expect(fillMat.depthWrite).toBe(false);
    expect(fillMat.depthTest).toBe(false);
    expect(fillMat.opacity).toBeCloseTo(0.28, 5);
    expect(fillMat.color.getHex()).toBe(dark.tealHex);

    // Every vertex of the rotated PlaneGeometry lies in the ROS XY plane (Three.js y = 0)
    const posAttr = fillMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < posAttr.count; i++) {
      expect(posAttr.getY(i)).toBeCloseTo(0, 6);
    }

    // Raycaster hits the DoubleSide filled quad cleanly from both +Y and -Y sides
    const rayTop = new THREE.Raycaster(new THREE.Vector3(0.015, 0.5, 0.005), new THREE.Vector3(0, -1, 0));
    expect(rayTop.intersectObject(fillMesh, false).length).toBeGreaterThanOrEqual(1);
    const rayBottom = new THREE.Raycaster(new THREE.Vector3(-0.015, -0.5, -0.005), new THREE.Vector3(0, 1, 0));
    expect(rayBottom.intersectObject(fillMesh, false).length).toBeGreaterThanOrEqual(1);

    // Active/custom emphasis honors explicit fillOpacity and warm amber color
    const customSelectedSq = buildOrientedFrameSquare({
      halfSize: 0.045,
      colorHex: dark.amberHex,
      frontOpacity: 1.0,
      ghostOpacity: 0.72,
      fillOpacity: 0.55,
      emphasis: 'selected',
    });
    const customFillMat = (customSelectedSq.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    expect(customFillMat.color.getHex()).toBe(dark.amberHex);
    expect(customFillMat.opacity).toBeCloseTo(0.55, 5);
  });

  it('renders uniform ink color, hover X-ray ghosting with live TF tree reveal, frame-hover stickiness, and empty-canvas deselect', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const onSelect = vi.fn();
    const viewport = new StudioViewport(host, {
      theme: 'dark',
      callbacks: { onSelect },
    });

    const mockRect = {
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue(mockRect);
    const canvas = host.querySelector('canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    const spec = makeDepth2RigSpec();
    await viewport.setSpec(spec, { selection: null });

    type InternalViewport = {
      rootVisual: { group: THREE.Group; pickMeshes: THREE.Mesh[] };
      subRigs: Array<{ mountPath: string[]; wrapper: THREE.Group; visual: { group: THREE.Group; pickMeshes: THREE.Mesh[] } }>;
      tfTreeGroup: THREE.Group;
      renderedTfNodes: Array<{ id: string; rigKey: string; frameName: string; kind: string; worldPosition: THREE.Vector3 }>;
      renderedMountEdges: Array<{ mountPath: string[]; mountName: string; startWorld: THREE.Vector3; endWorld: THREE.Vector3 }>;
      projectToStage: (w: THREE.Vector3, r: DOMRect) => { x: number; y: number } | null;
      updateHoverState: (clientX: number, clientY: number) => void;
      handleCanvasClick: (clientX: number, clientY: number) => void;
      framePillEl: HTMLElement;
    };
    const internal = viewport as unknown as InternalViewport;

    const getRigMats = (group: THREE.Group) => {
      let fillMat!: THREE.MeshBasicMaterial;
      let hullMat!: THREE.ShaderMaterial;
      let edgeMat!: THREE.LineBasicMaterial;
      group.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const m = (obj as THREE.Mesh).material;
          if (m instanceof THREE.MeshBasicMaterial) fillMat = m;
          if (m instanceof THREE.ShaderMaterial) hullMat = m;
        }
        if ((obj as THREE.LineSegments).isLineSegments) {
          const m = (obj as THREE.LineSegments).material;
          if (m instanceof THREE.LineBasicMaterial) edgeMat = m;
        }
      });
      return { fillMat, hullMat, edgeMat };
    };

    const dark = getThemePalette('dark');
    const light = getThemePalette('light');

    // 1. Uniform neutral ink (`text1` / `rigHex`) color across root AND all sub-rigs at every depth
    const rootMats = getRigMats(internal.rootVisual.group);
    expect(rootMats.edgeMat.color.getHex()).toBe(dark.rigHex);
    expect(internal.subRigs.length).toBe(3); // arm, arm/wrist_lidar, rear_cam
    for (const sub of internal.subRigs) {
      const m = getRigMats(sub.visual.group);
      expect(m.edgeMat.color.getHex()).toBe(dark.rigHex);
      expect((m.hullMat.uniforms.uColor!.value as THREE.Color).getHex()).toBe(dark.rigHex);
    }

    // 2. Idle state (selection === null, TF: AUTO): uncluttered (0 TF nodes, 0 mount edges), all rigs opaque
    expect(viewport.getHoveredRigKey()).toBeNull();
    expect(internal.renderedTfNodes).toHaveLength(0);
    expect(internal.renderedMountEdges).toHaveLength(0);
    expect(rootMats.fillMat.transparent).toBe(false);
    expect(rootMats.fillMat.depthWrite).toBe(true);
    expect(rootMats.edgeMat.opacity).toBe(1);

    // 3. Hovering root rig mesh via pointer projection -> ghosts ONLY root, reveals root TF tree,
    //    cross-rig mount dashed edges to direct child mounts (`arm`, `rear_cam`), and ONLY their
    //    single counterpart endpoint TF plates (`arm::arm_base`, `rear_cam::cam_base`) — NOT `arm`'s
    //    internal links (`arm::arm_wrist`) or grandchild `arm/wrist_lidar` (#8040)!
    const rootWorldCenter = new THREE.Vector3(0, 0, 0);
    const rootStage = internal.projectToStage(rootWorldCenter, mockRect)!;
    internal.updateHoverState(rootStage.x, rootStage.y);

    expect(viewport.getHoveredRigKey()).toBe('');
    expect(rootMats.fillMat.transparent).toBe(true);
    expect(rootMats.fillMat.opacity).toBeCloseTo(0.18, 5);
    expect(rootMats.fillMat.depthWrite).toBe(false);
    expect(rootMats.hullMat.uniforms.uOpacity!.value).toBeCloseTo(0.28, 5);
    expect(rootMats.edgeMat.opacity).toBeCloseTo(0.3, 5);

    // Sub-rigs stay crisp & opaque while root is hovered
    const rearCamSub = internal.subRigs.find((s) => s.mountPath.join('/') === 'rear_cam')!;
    const rearCamMats = getRigMats(rearCamSub.visual.group);
    expect(rearCamMats.fillMat.transparent).toBe(false);
    expect(rearCamMats.fillMat.depthWrite).toBe(true);
    expect(rearCamMats.edgeMat.opacity).toBe(1);

    const renderedIds = new Set(internal.renderedTfNodes.map((n) => n.id));
    expect(renderedIds.has(makeTfFrameId([], 'base'))).toBe(true);
    expect(renderedIds.has(makeTfFrameId([], 'top_rail'))).toBe(true);
    // Single counterpart endpoint TF plates on direct child rigs
    expect(renderedIds.has(makeTfFrameId(['arm'], 'arm_base'))).toBe(true);
    expect(renderedIds.has(makeTfFrameId(['rear_cam'], 'cam_base'))).toBe(true);
    // Rest of other rigs' TF trees MUST NOT be shown
    expect(renderedIds.has(makeTfFrameId(['arm'], 'arm_wrist'))).toBe(false);
    expect(renderedIds.has(makeTfFrameId(['arm', 'wrist_lidar'], 'lidar_base'))).toBe(false);
    // Cross-rig mount edges touching root are revealed & selectable
    const rootMountEdgeNames = internal.renderedMountEdges.map((e) => e.mountPath.join('/')).sort();
    expect(rootMountEdgeNames).toEqual(['arm', 'rear_cam']);

    const topRailId = makeTfFrameId([], 'top_rail');
    const baseId = makeTfFrameId([], 'base');
    const topRailGroup = internal.tfTreeGroup.getObjectByName(`tf_square:${topRailId}`)!;
    const baseGroup = internal.tfTreeGroup.getObjectByName(`tf_square:${baseId}`)!;
    expect(topRailGroup).toBeDefined();
    expect(baseGroup).toBeDefined();
    const topRailFill = (topRailGroup.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    const baseFill = (baseGroup.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    // Canonical accent4 violet (`tfHex`) for 3D TF plates
    expect(topRailFill.color.getHex()).toBe(dark.tfHex);
    expect(topRailFill.opacity).toBeCloseTo(0.34, 5);
    expect(baseFill.color.getHex()).toBe(dark.tfHex);
    expect(baseFill.opacity).toBeCloseTo(0.28, 5);

    // 4. Frame-hover stickiness: hovering `top_rail` TF square keeps hoveredRigKey sticky on ''
    //    and boosts hovered square fill opacity to ~0.55
    const topRailNode = internal.renderedTfNodes.find((n) => n.frameName === 'top_rail')!;
    const topRailStage = internal.projectToStage(topRailNode.worldPosition, mockRect)!;
    internal.updateHoverState(topRailStage.x, topRailStage.y);
    expect(viewport.getHoveredRigKey()).toBe('');
    const hoveredTopRailFill = (
      internal.tfTreeGroup
        .getObjectByName(`tf_square:${topRailId}`)!
        .getObjectByName('tf_square_fill') as THREE.Mesh
    ).material as THREE.MeshBasicMaterial;
    expect(hoveredTopRailFill.opacity).toBeCloseTo(0.55, 5);

    // 5. Hovering mounted sub-rig (`rear_cam`) ghosts ONLY `rear_cam`, restores opaque root,
    //    reveals `rear_cam`'s TF tree + dashed mount edge + ONLY host endpoint (`::base`) — NOT `::top_rail` (#8040)!
    const rearCamWorld = rearCamSub.wrapper.position.clone();
    const rearCamStage = internal.projectToStage(rearCamWorld, mockRect)!;
    internal.updateHoverState(rearCamStage.x, rearCamStage.y);

    expect(viewport.getHoveredRigKey()).toBe('rear_cam');
    expect(rearCamMats.fillMat.transparent).toBe(true);
    expect(rearCamMats.edgeMat.opacity).toBeCloseTo(0.3, 5);
    expect(rootMats.fillMat.transparent).toBe(false);
    expect(rootMats.fillMat.depthWrite).toBe(true);
    expect(rootMats.edgeMat.opacity).toBe(1);

    const rearHoverIds = new Set(internal.renderedTfNodes.map((n) => n.id));
    expect(rearHoverIds.has(makeTfFrameId(['rear_cam'], 'cam_base'))).toBe(true);
    expect(rearHoverIds.has(makeTfFrameId([], 'base'))).toBe(true); // host counterpart endpoint
    expect(rearHoverIds.has(makeTfFrameId([], 'top_rail'))).toBe(false); // rest of root tree hidden!
    expect(rearHoverIds.has(makeTfFrameId(['arm'], 'arm_base'))).toBe(false);
    expect(internal.renderedMountEdges.map((e) => e.mountPath.join('/'))).toEqual(['rear_cam']);

    // Clicking the revealed dashed cross-rig mount edge selects `rear_cam` mount!
    const rearMountEdge = internal.renderedMountEdges[0]!;
    const midWorld = rearMountEdge.startWorld.clone().lerp(rearMountEdge.endWorld, 0.5);
    const midStage = internal.projectToStage(midWorld, mockRect)!;
    onSelect.mockClear();
    internal.handleCanvasClick(midStage.x, midStage.y);
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'mount',
      name: 'rear_cam',
      mountPath: ['rear_cam'],
    });
    viewport.setSelection(null);

    // 6. Theme toggle to light preserves uniform neutral `text1` (`rigHex`) on all rigs & violet `tfHex` TF squares
    viewport.setTheme('light');
    expect(rootMats.edgeMat.color.getHex()).toBe(light.rigHex);
    expect(rearCamMats.edgeMat.color.getHex()).toBe(light.rigHex);
    const rearCamBaseId = makeTfFrameId(['rear_cam'], 'cam_base');
    const rearCamTfFill = (
      internal.tfTreeGroup
        .getObjectByName(`tf_square:${rearCamBaseId}`)!
        .getObjectByName('tf_square_fill') as THREE.Mesh
    ).material as THREE.MeshBasicMaterial;
    expect(rearCamTfFill.color.getHex()).toBe(light.tfHex);

    // 7. Pointer leaving canvas onto floating pill keeps hover sticky; leaving elsewhere clears it
    canvas.dispatchEvent(
      new MouseEvent('pointerleave', { relatedTarget: internal.framePillEl }),
    );
    expect(viewport.getHoveredRigKey()).toBe('rear_cam');

    canvas.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: document.body }));
    expect(viewport.getHoveredRigKey()).toBeNull();
    expect(rearCamMats.fillMat.transparent).toBe(false);
    expect(internal.renderedTfNodes).toHaveLength(0);

    // 8. Clicking empty canvas when a frame is selected calls onSelect(null) to return to idle
    viewport.setSelection({ kind: 'frame', name: 'top_rail' });
    onSelect.mockClear();
    internal.handleCanvasClick(5, 5);
    expect(onSelect).toHaveBeenCalledWith(null);

    viewport.destroy();
  });

  it('computes hover cross-rig mount connections for root, mid-level sub-rig, and leaf sub-rig (#8040)', () => {
    const spec = makeDepth2RigSpec();
    const graph = buildTfTreeGraph(spec);

    // Root hover: reveals child mounts to `arm` and `rear_cam`, plus ONLY their root frames
    const rootConn = computeHoverMountConnections(graph, '');
    expect(rootConn.mountEdges.map((e) => e.mountPath?.join('/')).sort()).toEqual(['arm', 'rear_cam']);
    expect([...rootConn.counterpartNodeIds].sort()).toEqual([
      makeTfFrameId(['arm'], 'arm_base'),
      makeTfFrameId(['rear_cam'], 'cam_base'),
    ]);

    // Mid-level `arm` hover: reveals BOTH parent mount (::top_rail -> arm::arm_base) AND child mount (arm::arm_wrist -> arm/wrist_lidar::lidar_base)
    const armConn = computeHoverMountConnections(graph, 'arm');
    expect(armConn.mountEdges.map((e) => e.mountPath?.join('/')).sort()).toEqual([
      'arm',
      'arm/wrist_lidar',
    ]);
    expect([...armConn.counterpartNodeIds].sort()).toEqual([
      makeTfFrameId([], 'top_rail'),
      makeTfFrameId(['arm', 'wrist_lidar'], 'mid360_base'),
    ]);

    // Leaf `arm/wrist_lidar` hover: reveals ONLY its parent mount and `arm::wrist_mount`
    const lidarConn = computeHoverMountConnections(graph, 'arm/wrist_lidar');
    expect(lidarConn.mountEdges.map((e) => e.mountPath?.join('/'))).toEqual(['arm/wrist_lidar']);
    expect([...lidarConn.counterpartNodeIds]).toEqual([makeTfFrameId(['arm'], 'wrist_mount')]);
  });

  it('deselects on clean empty-space click & Escape, but preserves selection on orbit/pan drags (#8041)', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onSelect = vi.fn();

    const viewport = new StudioViewport(host, {
      tfMode: 'auto',
      callbacks: { onSelect },
    });
    const canvas = host.querySelector('canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    const mockRect = {
      left: 0,
      top: 0,
      width: 640,
      height: 480,
      right: 640,
      bottom: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    await viewport.setSpec(makeDepth2RigSpec(), {
      selection: { kind: 'frame', name: 'top_rail' },
    });

    // 1. Orbit drag (> 4px) over empty space MUST NOT deselect
    onSelect.mockClear();
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', { button: 0, clientX: 8, clientY: 8, bubbles: true }),
    );
    window.dispatchEvent(
      new MouseEvent('pointermove', { clientX: 64, clientY: 42, bubbles: true }),
    );
    window.dispatchEvent(
      new MouseEvent('pointerup', { button: 0, clientX: 64, clientY: 42, bubbles: true }),
    );
    expect(onSelect).not.toHaveBeenCalled();

    // 2. Pan drag (right button) over empty space MUST NOT deselect
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', { button: 2, clientX: 10, clientY: 10, bubbles: true }),
    );
    window.dispatchEvent(
      new MouseEvent('pointerup', { button: 2, clientX: 10, clientY: 10, bubbles: true }),
    );
    expect(onSelect).not.toHaveBeenCalled();

    // 3. Clean click (pointerdown -> pointerup without drag) on empty space deselects everything
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', { button: 0, clientX: 6, clientY: 6, bubbles: true }),
    );
    window.dispatchEvent(
      new MouseEvent('pointerup', { button: 0, clientX: 6, clientY: 6, bubbles: true }),
    );
    expect(onSelect).toHaveBeenCalledWith(null);

    // 4. Escape cancels active wire-connect first without deselecting; second Escape deselects when idle
    viewport.setSelection({ kind: 'frame', name: 'top_rail' });
    viewport.startWireConnect(makeTfFrameId([], 'top_rail'), 'click');
    expect(viewport.isWireConnectActive()).toBe(true);
    onSelect.mockClear();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(viewport.isWireConnectActive()).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onSelect).toHaveBeenCalledWith(null);

    viewport.destroy();
  });

  it('applies live magnetic coplanar/right-angle/world-flat snapping, Alt bypass, badge & 3D guides in StudioViewport (#364)', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onLiveTransformChange = vi.fn();
    const onTransformCommit = vi.fn();

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      gizmoMode: 'translate',
      callbacks: { onLiveTransformChange, onTransformCommit },
    });

    const canvas = host.querySelector('canvas')!;
    const mockRect = {
      left: 0,
      top: 0,
      width: 640,
      height: 480,
      right: 640,
      bottom: 480,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(mockRect);

    // Build spec with a tilted +15° camera mount frame and a mounted lidar sub-rig on it
    const spec = makeDepth2RigSpec();
    spec.frames.push({
      name: 'tilted_cam',
      parent: 'base',
      xyz: [0.2, 0, 0.1],
      rpy_deg: [0, 15, 0],
    });
    spec.mounts.push({
      name: 'front_lidar',
      parent: 'tilted_cam',
      xyz: [0.05, 0.04, 0.08],
      rpy_deg: [0, 0, 0],
      rig: {
        schema_version: 'rig.spec.v1',
        name: 'mid360',
        root_link: 'lidar_base',
        base: {
          kind: 'primitives',
          links: ['lidar_base'],
          bodies: [
            {
              name: 'body',
              link: 'lidar_base',
              shape: { kind: 'box', size: [0.06, 0.06, 0.06] },
            },
          ],
        },
        frames: [],
        mounts: [],
      },
    });

    await viewport.setSpec(spec, {
      selection: { kind: 'mount', name: 'front_lidar', mountPath: ['front_lidar'] },
    });

    const internal = viewport as unknown as {
      gizmoAnchor: THREE.Group;
      snapGuidesGroup: THREE.Group;
      transformControls: {
        dispatchEvent: (event: { type: string; value?: unknown }) => void;
      } | null;
      handleGizmoObjectChange: () => void;
      getTfGraph: () => ReturnType<typeof buildTfTreeGraph> | null;
    };

    const snapBadge = host.querySelector<HTMLElement>('[data-snap-readout="true"]')!;
    expect(snapBadge).not.toBeNull();
    expect(snapBadge.style.display).toBe('none');
    expect(internal.snapGuidesGroup.visible).toBe(false);

    const parentNode = viewport
      .getTfGraph()!
      .nodeById.get(makeTfFrameId([], 'tilted_cam'))!;

    const setGizmoLocalPose = (xyz: [number, number, number], rpy: [number, number, number]) => {
      const worldMat = parentNode.worldMatrix
        .clone()
        .multiply(rosTransformToThreeMatrix(xyz, rpy));
      const gizmoMat = worldMat.clone().multiply(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      gizmoMat.decompose(pos, quat, scale);
      internal.gizmoAnchor.position.copy(pos);
      internal.gizmoAnchor.quaternion.copy(quat);
      internal.gizmoAnchor.updateMatrix();
      internal.handleGizmoObjectChange();
    };

    // 1. Translate drag near parent Y = 0 centerline (5mm within ±8mm threshold)
    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: true });
    setGizmoLocalPose([0.12, 0.005, 0.04], [0, 0, 0]);

    expect(onLiveTransformChange).toHaveBeenLastCalledWith(
      { kind: 'mount', name: 'front_lidar', mountPath: ['front_lidar'] },
      [0.12, 0, 0.04],
      [0, 0, 0],
    );
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('Y = 0.000m');
    expect(internal.snapGuidesGroup.visible).toBe(true);
    const guideObj = internal.snapGuidesGroup.getObjectByName('snap_coplanar_guides')!;
    expect(guideObj).toBeDefined();
    expect(guideObj.userData.snappedAxes).toEqual(['y']);
    const guideLine = guideObj.getObjectByName('snap_coplanar_guides_front') as THREE.LineSegments;
    expect((guideLine.material as THREE.LineBasicMaterial).color.getHex()).toBe(
      getThemePalette('dark').accent5Hex,
    );

    // 2. Live Alt keydown bypasses snap immediately, hides badge & 3D guides
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }));
    expect(onLiveTransformChange).toHaveBeenLastCalledWith(
      { kind: 'mount', name: 'front_lidar', mountPath: ['front_lidar'] },
      [0.12, 0.005, 0.04],
      [0, 0, 0],
    );
    expect(snapBadge.style.display).toBe('none');
    expect(internal.snapGuidesGroup.visible).toBe(false);

    // 3. Releasing Alt mid-drag immediately re-engages coplanar snap, badge, & 3D guides
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', altKey: false, bubbles: true }));
    expect(onLiveTransformChange).toHaveBeenLastCalledWith(
      { kind: 'mount', name: 'front_lidar', mountPath: ['front_lidar'] },
      [0.12, 0, 0.04],
      [0, 0, 0],
    );
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('Y = 0.000m');
    expect(internal.snapGuidesGroup.visible).toBe(true);

    // 4. Ending drag commits once & cleans up badge and 3D guides
    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: false });
    expect(onTransformCommit).toHaveBeenCalledTimes(1);
    expect(onTransformCommit).toHaveBeenLastCalledWith(
      { kind: 'mount', name: 'front_lidar', mountPath: ['front_lidar'] },
      [0.12, 0, 0.04],
      [0, 0, 0],
    );
    expect(snapBadge.style.display).toBe('none');
    expect(internal.snapGuidesGroup.visible).toBe(false);

    // 5. Switch to Rotate gizmo on tilted +15° front_camera: snap world-flat -> local pitch -15°
    viewport.setGizmoMode('rotate');
    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: true });
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, -12, 0]);

    const lastCall = onLiveTransformChange.mock.calls.at(-1)!;
    expect(lastCall[2][0]).toBeCloseTo(0, 4);
    expect(lastCall[2][1]).toBeCloseTo(-15, 4);
    expect(lastCall[2][2]).toBeCloseTo(0, 4);
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 0° WORLD FLAT');
    expect(internal.snapGuidesGroup.visible).toBe(false);

    // 6. Rotate near relative 90° yaw on tilted parent -> SNAP 90° REL
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, 2, 92]);
    expect(onLiveTransformChange.mock.calls.at(-1)![2]).toEqual([0, 0, 90]);
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 90° REL');

    // 7. Rotate outside ±6° -> unsnapped, badge hides immediately
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, 22, 35]);
    expect(snapBadge.style.display).toBe('none');

    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: false });
    expect(snapBadge.style.display).toBe('none');

    viewport.destroy();
  });
});
