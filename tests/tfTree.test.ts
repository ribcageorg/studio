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
  attachSubRig,
  attachSubRigAtPath,
  reparentMount,
  resolveMountPlacement,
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
  makeFloorRigKey,
  makeFloorTfFrameId,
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
    expect(flushCandidate!.readout).toBe('SNAP · top_rail');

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

    // Tilted rig (45° or 60° pitch) dragged in offset mode preserves its exact tilt (not clobbered to 0°/90°)
    for (const tiltDeg of [45, 60]) {
      const tiltedChildMat = tetheredCandidate!.hostNode.worldMatrix
        .clone()
        .multiply(rosTransformToThreeMatrix([-0.08, -0.04, 0.06], [0, tiltDeg, 0]));
      const tiltedOffsetTf = computeMountedTransformFromWorld(
        tetheredCandidate!.hostNode.worldMatrix,
        tiltedChildMat,
        'offset',
      );
      expect(tiltedOffsetTf.xyz[0]).toBeCloseTo(-0.08, 4);
      expect(tiltedOffsetTf.xyz[1]).toBeCloseTo(-0.04, 4);
      expect(tiltedOffsetTf.xyz[2]).toBeCloseTo(0.06, 4);
      expect(tiltedOffsetTf.rpy_deg[0]).toBeCloseTo(0, 3);
      expect(tiltedOffsetTf.rpy_deg[1]).toBeCloseTo(tiltDeg, 3);
      expect(tiltedOffsetTf.rpy_deg[2]).toBeCloseTo(0, 3);
    }

    // Same tilted rig dragged within flush radius (12mm) still snaps flush to [0,0,0] / [0,0,0]
    const tiltedFlushMat = flushCandidate!.hostNode.worldMatrix
      .clone()
      .multiply(rosTransformToThreeMatrix([0.005, 0, 0.005], [0, 45, 0]));
    const tiltedFlushTf = computeMountedTransformFromWorld(
      flushCandidate!.hostNode.worldMatrix,
      tiltedFlushMat,
      'flush',
    );
    expect(tiltedFlushTf.xyz).toEqual([0, 0, 0]);
    expect(tiltedFlushTf.rpy_deg).toEqual([0, 0, 0]);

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
    expect(readout.textContent).toBe('SNAP · front_camera (71mm)');

    // Also verify exact ROS Z-up transform roundtrip helper
    const m = rosTransformToThreeMatrix([0.1, -0.2, 0.3], [0, 0, 0]);
    expect(m.elements[12]).toBeCloseTo(0.1, 6);

    viewport.destroy();
  });

  it('builds natural-size single-square DoubleSide 3D TF quads with zero double concentric ring and color/opacity emphasis', () => {
    const dark = getThemePalette('dark');

    expect(defaultFillOpacityForEmphasis('normal')).toBeCloseTo(0.24, 5);
    expect(defaultFillOpacityForEmphasis('custom')).toBeCloseTo(0.24, 5);
    expect(defaultFillOpacityForEmphasis('auxiliary')).toBeCloseTo(0.12, 5);
    expect(defaultFillOpacityForEmphasis('hovered')).toBeCloseTo(0.46, 5);
    expect(defaultFillOpacityForEmphasis('ancestor')).toBeCloseTo(0.4, 5);
    expect(defaultFillOpacityForEmphasis('target')).toBeCloseTo(0.58, 5);
    expect(defaultFillOpacityForEmphasis('selected')).toBeCloseTo(0.72, 5);

    const normalSq = buildOrientedFrameSquare({
      halfSize: 0.04,
      colorHex: dark.tfHex,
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
    expect(fillMat.opacity).toBeCloseTo(0.24, 5);
    expect(fillMat.color.getHex()).toBe(dark.tfHex);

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

    // Selected square uses accent1 signal orange & high fillOpacity (0.72) with the EXACT SAME
    // single-square wireframe vertex count (ZERO double inner/outer concentric square ring!)
    const selectedSq = buildOrientedFrameSquare({
      halfSize: 0.04,
      colorHex: dark.accent1Hex,
      frontOpacity: 1.0,
      ghostOpacity: 0.82,
      emphasis: 'selected',
    });
    const normalBorder = normalSq.getObjectByName('tf_square_border_front') as THREE.LineSegments;
    const selectedBorder = selectedSq.getObjectByName('tf_square_border_front') as THREE.LineSegments;
    expect(selectedBorder.geometry.getAttribute('position').count).toBe(
      normalBorder.geometry.getAttribute('position').count,
    );
    // 4 square edges + 2 +X tick segments + 2 +Z stem segments = 8 segments = 16 vertices (no inner ring!)
    expect(selectedBorder.geometry.getAttribute('position').count).toBe(16);

    const selectedFillMat = (selectedSq.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    expect(selectedFillMat.color.getHex()).toBe(dark.accent1Hex);
    expect(selectedFillMat.opacity).toBeCloseTo(0.72, 5);
  });

  it('renders muted default style, extra-transparent hover X-ray, solid teal cross-rig connections, flat natural-size TF squares, and unified orange selected chain', async () => {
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
    // Add an auxiliary joint link so we can verify exact flat 1.0x primary vs 0.48x auxiliary sizing
    spec.base = {
      kind: 'primitives',
      links: ['base', 'FL_calf'],
      joints: [
        {
          name: 'fl_calf_joint',
          parent: 'base',
          child: 'FL_calf',
          joint_type: 'revolute',
          xyz: [0.15, 0.12, -0.18],
          rpy_deg: [0, 0, 0],
        },
      ],
      bodies: [
        { name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.4, 0.24, 0.16] } },
      ],
    };
    await viewport.setSpec(spec, { selection: null });

    type InternalViewport = {
      rootVisual: { group: THREE.Group; pickMeshes: THREE.Mesh[] };
      subRigs: Array<{ mountPath: string[]; wrapper: THREE.Group; visual: { group: THREE.Group; pickMeshes: THREE.Mesh[] } }>;
      tfTreeGroup: THREE.Group;
      renderedTfNodes: Array<{ id: string; rigKey: string; frameName: string; kind: string; prominence: string; worldPosition: THREE.Vector3 }>;
      renderedMountEdges: Array<{ mountPath: string[]; mountName: string; startWorld: THREE.Vector3; endWorld: THREE.Vector3 }>;
      projectToStage: (w: THREE.Vector3, r: DOMRect) => { x: number; y: number } | null;
      updateHoverState: (clientX: number, clientY: number) => void;
      handleCanvasClick: (clientX: number, clientY: number) => void;
      framePillEl: HTMLElement;
    };
    const internal = viewport as unknown as InternalViewport;

    const getRigParts = (group: THREE.Group) => {
      let fillMesh!: THREE.Mesh;
      let wireMesh!: THREE.Mesh;
      let softEdge!: THREE.LineSegments;
      group.traverse((obj) => {
        if (obj.userData?.partRole === 'fill') fillMesh = obj as THREE.Mesh;
        if (obj.userData?.partRole === 'wireframe') wireMesh = obj as THREE.Mesh;
        if (obj.userData?.partRole === 'edges_soft') softEdge = obj as THREE.LineSegments;
      });
      return {
        fillMat: fillMesh.material as THREE.MeshStandardMaterial,
        wireMesh,
        softEdge,
        softEdgeMat: softEdge.material as THREE.LineBasicMaterial,
      };
    };

    const dark = getThemePalette('dark');
    const light = getThemePalette('light');

    // 1. Default style is 'shaded' (opaque PBR shaded surface, zero forced creases/wireframe)
    expect(viewport.getRenderStyle()).toBe('shaded');
    const rootParts = getRigParts(internal.rootVisual.group);
    expect(rootParts.wireMesh.visible).toBe(false);
    expect(rootParts.softEdge.visible).toBe(false);
    expect(internal.subRigs.length).toBe(3); // arm, arm/wrist_lidar, rear_cam

    // 2. Idle state (selection === null, TF: AUTO): uncluttered (0 TF nodes, 0 mount edges), all rigs opaque
    expect(viewport.getHoveredRigKey()).toBeNull();
    expect(internal.renderedTfNodes).toHaveLength(0);
    expect(internal.renderedMountEdges).toHaveLength(0);
    expect(rootParts.fillMat.transparent).toBe(false);
    expect(rootParts.fillMat.depthWrite).toBe(true);

    // 3. Hovering root rig mesh -> extra-transparent X-ray (fill <= 0.08, edge <= 0.15),
    //    reveals root TF tree + SOLID accent2 teal cross-rig mount connections (distinct from dashed violet intra-rig)
    const rootWorldCenter = new THREE.Vector3(0, 0, 0);
    const rootStage = internal.projectToStage(rootWorldCenter, mockRect)!;
    internal.updateHoverState(rootStage.x, rootStage.y);

    expect(viewport.getHoveredRigKey()).toBe('');
    expect(rootParts.fillMat.transparent).toBe(true);
    expect(rootParts.fillMat.opacity).toBeLessThanOrEqual(0.08);
    expect(rootParts.fillMat.depthWrite).toBe(false);
    expect(rootParts.wireMesh.visible).toBe(false);
    expect(rootParts.softEdge.visible).toBe(true);
    expect(rootParts.softEdgeMat.opacity).toBeLessThanOrEqual(0.15);
    expect(rootParts.softEdgeMat.depthWrite).toBe(false);

    // Unselected intra-rig edges are DASHED accent4 violet; hover-revealed cross-rig mount edges are SOLID accent2 teal!
    const intraPrimaryEdges = internal.tfTreeGroup.getObjectByName('tf_edges_primary')!;
    expect(intraPrimaryEdges).toBeDefined();
    expect(intraPrimaryEdges.userData.edgeStyle).toBe('dashed');
    expect(intraPrimaryEdges.userData.colorHex).toBe(dark.tfHex);

    const mountAccentEdges = internal.tfTreeGroup.getObjectByName('tf_mount_edges_accent')!;
    expect(mountAccentEdges).toBeDefined();
    expect(mountAccentEdges.userData.edgeStyle).toBe('solid');
    expect(mountAccentEdges.userData.colorHex).toBe(dark.accent2Hex);
    const mountLineSeg = mountAccentEdges.children[0] as THREE.LineSegments;
    expect(mountLineSeg.material).toBeInstanceOf(THREE.LineBasicMaterial);
    expect(mountLineSeg.material).not.toBeInstanceOf(THREE.LineDashedMaterial);

    // Sub-rigs stay crisp & opaque while root is hovered
    const rearCamSub = internal.subRigs.find((s) => s.mountPath.join('/') === 'rear_cam')!;
    const rearCamParts = getRigParts(rearCamSub.visual.group);
    expect(rearCamParts.fillMat.transparent).toBe(false);
    expect(rearCamParts.fillMat.depthWrite).toBe(true);

    // Flat natural sizing: root (`base`), custom (`top_rail`), and primary (`arm::arm_base`)
    // ALL share exact flat 1.0x baseHalf, while auxiliary (`FL_calf`) is exact 0.48x baseHalf!
    const topRailId = makeTfFrameId([], 'top_rail');
    const baseId = makeTfFrameId([], 'base');
    const auxId = makeTfFrameId([], 'FL_calf');
    const topRailGroup = internal.tfTreeGroup.getObjectByName(`tf_square:${topRailId}`)!;
    const baseGroup = internal.tfTreeGroup.getObjectByName(`tf_square:${baseId}`)!;
    const auxGroup = internal.tfTreeGroup.getObjectByName(`tf_square:${auxId}`)!;
    const naturalPrimaryHalf = baseGroup.userData.halfSize as number;
    expect(topRailGroup.userData.halfSize).toBeCloseTo(naturalPrimaryHalf, 6);
    expect(auxGroup.userData.halfSize).toBeCloseTo(naturalPrimaryHalf * 0.48, 6);

    const topRailFill = (topRailGroup.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    const baseFill = (baseGroup.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    expect(topRailFill.color.getHex()).toBe(dark.tfHex);
    expect(topRailFill.opacity).toBeCloseTo(0.24, 5);
    expect(baseFill.color.getHex()).toBe(dark.tfHex);
    expect(baseFill.opacity).toBeCloseTo(0.24, 5);

    // 4. Frame-hover stickiness: hovering `top_rail` keeps EXACT SAME natural size (zero inflation!)
    //    and boosts fill opacity to ~0.46
    const topRailNode = internal.renderedTfNodes.find((n) => n.frameName === 'top_rail')!;
    const topRailStage = internal.projectToStage(topRailNode.worldPosition, mockRect)!;
    internal.updateHoverState(topRailStage.x, topRailStage.y);
    expect(viewport.getHoveredRigKey()).toBe('');
    const hoveredTopRailSq = internal.tfTreeGroup.getObjectByName(`tf_square:${topRailId}`)!;
    expect(hoveredTopRailSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf, 6);
    const hoveredTopRailFill = (hoveredTopRailSq.getObjectByName('tf_square_fill') as THREE.Mesh)
      .material as THREE.MeshBasicMaterial;
    expect(hoveredTopRailFill.color.getHex()).toBe(dark.tfHex);
    expect(hoveredTopRailFill.opacity).toBeCloseTo(0.46, 5);

    // Hovering auxiliary frame (`FL_calf`) also preserves exact 0.48x size with zero inflation!
    const auxNode = internal.renderedTfNodes.find((n) => n.frameName === 'FL_calf')!;
    const auxStage = internal.projectToStage(auxNode.worldPosition, mockRect)!;
    internal.updateHoverState(auxStage.x, auxStage.y);
    const hoveredAuxSq = internal.tfTreeGroup.getObjectByName(`tf_square:${auxId}`)!;
    expect(hoveredAuxSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf * 0.48, 6);

    // Selecting auxiliary frame preserves exact 0.48x size while turning accent1 orange (0.72 fill)
    viewport.setSelection({ kind: 'link', name: 'FL_calf' });
    const selectedAuxSq = internal.tfTreeGroup.getObjectByName(`tf_square:${auxId}`)!;
    expect(selectedAuxSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf * 0.48, 6);
    expect(selectedAuxSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(selectedAuxSq.userData.fillOpacity).toBeCloseTo(0.72, 5);

    // 5. Selecting mounted rig `arm` lights up the FULL ancestor chain (`base -> top_rail -> arm_base`)
    //    in unified accent1 signal orange at exact flat 1.0x natural size + solid accent1 orange chain edges!
    viewport.setSelection({ kind: 'mount', name: 'arm', mountPath: ['arm'] });
    const armRootId = makeTfFrameId(['arm'], 'arm_base');
    const selectedArmSq = internal.tfTreeGroup.getObjectByName(`tf_square:${armRootId}`)!;
    const ancestorTopRailSq = internal.tfTreeGroup.getObjectByName(`tf_square:${topRailId}`)!;
    const ancestorBaseSq = internal.tfTreeGroup.getObjectByName(`tf_square:${baseId}`)!;

    expect(selectedArmSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf, 6);
    expect(selectedArmSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(selectedArmSq.userData.fillOpacity).toBeCloseTo(0.72, 5);

    expect(ancestorTopRailSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf, 6);
    expect(ancestorTopRailSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(ancestorTopRailSq.userData.fillOpacity).toBeCloseTo(0.4, 5);

    expect(ancestorBaseSq.userData.halfSize).toBeCloseTo(naturalPrimaryHalf, 6);
    expect(ancestorBaseSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(ancestorBaseSq.userData.fillOpacity).toBeCloseTo(0.4, 5);

    const selectedChainIntraEdges = internal.tfTreeGroup.getObjectByName('tf_edges_selected_chain')!;
    expect(selectedChainIntraEdges).toBeDefined();
    expect(selectedChainIntraEdges.userData.edgeStyle).toBe('solid');
    expect(selectedChainIntraEdges.userData.colorHex).toBe(dark.accent1Hex);

    const selectedMountEdges = internal.tfTreeGroup.getObjectByName('tf_mount_edges_selected')!;
    expect(selectedMountEdges).toBeDefined();
    expect(selectedMountEdges.userData.edgeStyle).toBe('solid');
    expect(selectedMountEdges.userData.colorHex).toBe(dark.accent1Hex);

    // 6. Selecting host link `base` (which mounts `rear_cam`) ALSO lights up the connected
    //    `base -> cam_base` mount edge & `cam_base` TF in solid accent1 orange!
    viewport.setSelection({ kind: 'link', name: 'base' });
    const hostBaseSq = internal.tfTreeGroup.getObjectByName(`tf_square:${baseId}`)!;
    const connectedCamSq = internal.tfTreeGroup.getObjectByName(
      `tf_square:${makeTfFrameId(['rear_cam'], 'cam_base')}`,
    )!;
    expect(hostBaseSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(hostBaseSq.userData.fillOpacity).toBeCloseTo(0.72, 5);
    expect(connectedCamSq.userData.colorHex).toBe(dark.accent1Hex);
    expect(connectedCamSq.userData.fillOpacity).toBeCloseTo(0.4, 5);
    const hostMountEdge = internal.tfTreeGroup.getObjectByName('tf_mount_edges_selected')!;
    expect(hostMountEdge).toBeDefined();
    expect(hostMountEdge.userData.edgeStyle).toBe('solid');
    expect(hostMountEdge.userData.colorHex).toBe(dark.accent1Hex);

    // 7. Hovering mounted sub-rig (`rear_cam`) ghosts ONLY `rear_cam` with extra-transparent X-ray
    //    and clicking the revealed solid teal cross-rig mount edge selects `rear_cam` mount!
    viewport.setSelection(null);
    const rearCamWorld = rearCamSub.wrapper.position.clone();
    const rearCamStage = internal.projectToStage(rearCamWorld, mockRect)!;
    internal.updateHoverState(rearCamStage.x, rearCamStage.y);

    expect(viewport.getHoveredRigKey()).toBe('rear_cam');
    expect(rearCamParts.fillMat.transparent).toBe(true);
    expect(rearCamParts.fillMat.opacity).toBeLessThanOrEqual(0.08);
    expect(rearCamParts.softEdgeMat.opacity).toBeLessThanOrEqual(0.15);
    expect(rootParts.fillMat.transparent).toBe(false);
    expect(rootParts.fillMat.depthWrite).toBe(true);

    const rearHoverIds = new Set(internal.renderedTfNodes.map((n) => n.id));
    expect(rearHoverIds.has(makeTfFrameId(['rear_cam'], 'cam_base'))).toBe(true);
    expect(rearHoverIds.has(makeTfFrameId([], 'base'))).toBe(true); // host counterpart endpoint
    expect(rearHoverIds.has(makeTfFrameId([], 'top_rail'))).toBe(false); // rest of root tree hidden!
    expect(rearHoverIds.has(makeTfFrameId(['arm'], 'arm_base'))).toBe(false);
    expect(internal.renderedMountEdges.map((e) => e.mountPath.join('/'))).toEqual(['rear_cam']);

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

    // Clicking the mounted sub-rig's root link TF (`cam_base`) directly resolves to `{ kind: 'mount', name: 'rear_cam', mountPath: ['rear_cam'] }`!
    const camBaseNode = internal.renderedTfNodes.find((n) => n.frameName === 'cam_base')!;
    const camBaseStage = internal.projectToStage(camBaseNode.worldPosition, mockRect)!;
    onSelect.mockClear();
    internal.handleCanvasClick(camBaseStage.x, camBaseStage.y);
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'mount',
      name: 'rear_cam',
      mountPath: ['rear_cam'],
    });
    viewport.setSelection(null);

    // 8. Theme toggle to light updates violet `tfHex` TF square colors & crease contrast cleanly
    viewport.setTheme('light');
    const rearCamBaseId = makeTfFrameId(['rear_cam'], 'cam_base');
    const rearCamTfFill = (
      internal.tfTreeGroup
        .getObjectByName(`tf_square:${rearCamBaseId}`)!
        .getObjectByName('tf_square_fill') as THREE.Mesh
    ).material as THREE.MeshBasicMaterial;
    expect(rearCamTfFill.color.getHex()).toBe(light.tfHex);

    // 9. TF: OFF suppresses hover X-ray ghosting so hovered rigs stay completely opaque (pure-model mode)
    viewport.setTfMode('off');
    expect(viewport.getHoveredRigKey()).toBe('rear_cam');
    expect(rearCamParts.fillMat.transparent).toBe(false);
    expect(rearCamParts.fillMat.depthWrite).toBe(true);
    expect(rootParts.fillMat.transparent).toBe(false);
    expect(rootParts.fillMat.depthWrite).toBe(true);
    expect(internal.renderedTfNodes).toHaveLength(0);
    // Restoring TF: AUTO immediately re-enables hover X-ray ghosting for hovered rig
    viewport.setTfMode('auto');
    expect(rearCamParts.fillMat.transparent).toBe(true);
    expect(rearCamParts.fillMat.depthWrite).toBe(false);

    // 10. Pointer leaving canvas onto floating pill keeps hover sticky; leaving elsewhere clears it
    canvas.dispatchEvent(
      new MouseEvent('pointerleave', { relatedTarget: internal.framePillEl }),
    );
    expect(viewport.getHoveredRigKey()).toBe('rear_cam');

    canvas.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: document.body }));
    expect(viewport.getHoveredRigKey()).toBeNull();
    expect(rearCamParts.fillMat.transparent).toBe(false);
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
    expect(snapBadge.textContent).toBe('SNAP Y=0 · tilted_cam');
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
    expect(snapBadge.textContent).toBe('SNAP Y=0 · tilted_cam');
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

    // 5. Switch to Rotate gizmo on tilted +15° tilted_cam: snap world-flat -> local pitch -15°
    viewport.setGizmoMode('rotate');
    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: true });
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, -12, 0]);

    const lastCall = onLiveTransformChange.mock.calls.at(-1)!;
    expect(lastCall[2][0]).toBeCloseTo(0, 4);
    expect(lastCall[2][1]).toBeCloseTo(-15, 4);
    expect(lastCall[2][2]).toBeCloseTo(0, 4);
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 0° · WORLD');
    expect(internal.snapGuidesGroup.visible).toBe(false);

    // 6. Rotate near relative 90° yaw on tilted parent -> SNAP 90° · tilted_cam
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, 2, 92]);
    expect(onLiveTransformChange.mock.calls.at(-1)![2]).toEqual([0, 0, 90]);
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 90° · tilted_cam');

    // 7. Rotate outside ±6° -> unsnapped, badge hides immediately
    setGizmoLocalPose([0.12, 0.04, 0.04], [0, 22, 35]);
    expect(snapBadge.style.display).toBe('none');

    internal.transformControls?.dispatchEvent({ type: 'dragging-changed', value: false });
    expect(snapBadge.style.display).toBe('none');

    viewport.destroy();
  });

  it('preserves tilted rig orientation and hides bogus snap badge in offset drag-to-connect, while showing target TF name on genuine snaps (#372)', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onReparentMount = vi.fn();

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      gizmoMode: 'translate',
      callbacks: { onReparentMount },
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

    const spec = makeDepth2RigSpec();
    spec.mounts.push({
      name: 'tilted_lidar',
      parent: 'top_rail',
      xyz: [0.08, 0, 0.05],
      rpy_deg: [0, 45, 0],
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

    await viewport.setSpec(spec);

    const snapBadge = host.querySelector<HTMLElement>('[data-snap-readout="true"]')!;
    const topRailNode = viewport.getTfGraph()!.nodeById.get(makeTfFrameId([], 'top_rail'))!;

    const internal = viewport as unknown as {
      subRigs: Array<{
        mountName: string;
        mountPath: string[];
        spec: { root_link: string };
        wrapper: THREE.Group;
      }>;
      mountDrag: {
        subRig: {
          mountName: string;
          mountPath: string[];
          spec: { root_link: string };
          wrapper: THREE.Group;
        };
        descendants: unknown[];
        dragPlane: THREE.Plane;
        grabOffset: THREE.Vector3;
        initialPositions: Map<unknown, THREE.Vector3>;
        currentRootWorldPos: THREE.Vector3;
        currentQuaternion: THREE.Quaternion;
        altKey: boolean;
        tether: ReturnType<typeof findMagneticTetherCandidate>;
      } | null;
      updateOverlayPositions: () => void;
      finishMountDrag: (altKey: boolean) => void;
    };

    const subRig = internal.subRigs.find((s) => s.mountName === 'tilted_lidar')!;
    expect(subRig).toBeDefined();

    const makeMountDragAt = (
      offsetRos: [number, number, number],
      localRpyDeg: [number, number, number],
      snapMode: 'flush' | 'offset',
    ) => {
      const worldMat = topRailNode.worldMatrix
        .clone()
        .multiply(rosTransformToThreeMatrix(offsetRos, localRpyDeg));
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      worldMat.decompose(pos, quat, scale);
      const dist = pos.distanceTo(topRailNode.worldPosition);
      internal.mountDrag = {
        subRig,
        descendants: [],
        dragPlane: new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
        grabOffset: new THREE.Vector3(),
        initialPositions: new Map([[subRig, pos.clone()]]),
        currentRootWorldPos: pos,
        currentQuaternion: quat,
        altKey: false,
        tether: {
          hostNode: topRailNode,
          distanceMeters: dist,
          distanceMm: Math.round(dist * 1000),
          snapMode,
          hostLabel: 'top_rail',
          childLabel: 'tilted_lidar.lidar_base',
          readout:
            snapMode === 'flush'
              ? 'SNAP · top_rail'
              : `SNAP · top_rail (${Math.round(dist * 1000)}mm)`,
        },
      };
      internal.updateOverlayPositions();
    };

    // 1. 45°-tilted rig in offset mode -> NO bogus SNAP 0°/90° badge, and drop preserves 45° tilt
    makeMountDragAt([0.08, -0.02, 0.05], [0, 45, 0], 'offset');
    expect(snapBadge.style.display).toBe('none');
    expect(snapBadge.textContent).toBe('');

    internal.finishMountDrag(false);
    expect(onReparentMount).toHaveBeenCalledTimes(1);
    const [, , targetFrame1, tf1] = onReparentMount.mock.calls[0]!;
    expect(targetFrame1).toBe('top_rail');
    expect(tf1.xyz[0]).toBeCloseTo(0.08, 4);
    expect(tf1.xyz[1]).toBeCloseTo(-0.02, 4);
    expect(tf1.xyz[2]).toBeCloseTo(0.05, 4);
    expect(tf1.rpy_deg[0]).toBeCloseTo(0, 3);
    expect(tf1.rpy_deg[1]).toBeCloseTo(45, 3);
    expect(tf1.rpy_deg[2]).toBeCloseTo(0, 3);

    // 2. Rig within ±6° of 90° in offset mode -> displays target TF frame name `SNAP 90° · top_rail`
    makeMountDragAt([0.08, -0.02, 0.05], [0, 2, 88], 'offset');
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 90° · top_rail');

    // 3. Rig within 12mm (flush mode) -> displays `SNAP · top_rail` and drops flush to [0,0,0]/[0,0,0]
    makeMountDragAt([0.005, 0, 0.004], [0, 45, 0], 'flush');
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP · top_rail');

    internal.finishMountDrag(false);
    expect(onReparentMount).toHaveBeenCalledTimes(2);
    const [, , targetFrame2, tf2] = onReparentMount.mock.calls[1]!;
    expect(targetFrame2).toBe('top_rail');
    expect(tf2.xyz).toEqual([0, 0, 0]);
    expect(tf2.rpy_deg).toEqual([0, 0, 0]);

    // 4. Tether preview (catalog drag path) also passes targetFrameName -> `SNAP 0° · front_camera`
    viewport.setTetherPreview({
      hostFrameName: 'front_camera',
      childRigLabel: 'mid360',
      childRootFrameName: 'mid360_base',
      offsetRos: [0.05, 0, 0.05],
    });
    expect(snapBadge.style.display).toBe('inline-flex');
    expect(snapBadge.textContent).toBe('SNAP 0° · front_camera');

    viewport.destroy();
  });

  it('syncs Go2Compute top_mount + ReSpeaker mount_hints and includes unattached floor items in TF graph, visuals, picking, and wire-connect (#448)', async () => {
    const go2Compute = loadCatalogSpec('go2_compute.rig.json');
    const respeaker = loadCatalogSpec('respeaker.rig.json');

    // 1. Synced catalog contract: Go2Compute exposes `top_mount` (zero stale `respeaker_mount`),
    //    ReSpeaker mount_hints target `top_mount` flush at [0,0,0]/[0,0,0]
    expect(go2Compute.links).toContain('top_mount');
    expect(go2Compute.links).not.toContain('respeaker_mount');
    expect(go2Compute.assets?.link_nodes).toContain('top_mount');
    expect(go2Compute.assets?.link_nodes).not.toContain('respeaker_mount');
    const go2ComputeUrdf = fs.readFileSync(
      path.join(CATALOG_DIR, 'urdf/go2_compute.urdf'),
      'utf-8',
    );
    expect(go2ComputeUrdf).toContain('name="top_mount"');
    expect(go2ComputeUrdf).not.toContain('respeaker_mount');

    expect(respeaker.root_link).toBe('respeaker_base');
    expect(respeaker.links).toEqual(['respeaker_base', 'respeaker_mic_array']);
    expect(respeaker.mount_hints?.[0]).toMatchObject({
      parent: 'top_mount',
      mount_name: 'respeaker',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });

    const placement = resolveMountPlacement(go2Compute, respeaker, { isRootTarget: true });
    expect(placement.parent).toBe('top_mount');
    expect(placement.xyz).toEqual([0, 0, 0]);
    expect(placement.rpy_deg).toEqual([0, 0, 0]);
    expect(placement.mountName).toBe('respeaker');

    const { spec: attachedSpec, mount } = attachSubRig(go2Compute, respeaker, {
      name: placement.mountName,
      parent: placement.parent,
      xyz: placement.xyz,
      rpy_deg: placement.rpy_deg,
    });
    expect(mount.parent).toBe('top_mount');
    expect(mount.xyz).toEqual([0, 0, 0]);
    expect(mount.rpy_deg).toEqual([0, 0, 0]);
    expect(attachedSpec.mounts).toHaveLength(1);

    // 2. Pure TF graph construction includes unattached floor items with exact world poses
    const floorWorldMat = rosTransformToThreeMatrix([0.35, -0.2, 0], [0, 0, 0]);
    const respeakerLinks = new Map<string, THREE.Matrix4>([
      ['respeaker_base', new THREE.Matrix4().identity()],
      ['respeaker_mic_array', rosTransformToThreeMatrix([0, 0, 0.0184], [0, 0, 0])],
    ]);
    const go2ComputeLinks = new Map<string, THREE.Matrix4>([
      ['go2_compute_base', new THREE.Matrix4().identity()],
      ['lidar_mount', rosTransformToThreeMatrix([0.15, 0, 0.06], [0, 0, 0])],
      ['top_mount', rosTransformToThreeMatrix([0.002905, -0.0002, 0.15025], [0, 0, -90])],
    ]);
    const graph = buildTfTreeGraph(
      go2Compute,
      new Map([
        [
          '',
          {
            linkTransforms: go2ComputeLinks,
            linkParents: new Map([
              ['lidar_mount', 'go2_compute_base'],
              ['top_mount', 'go2_compute_base'],
            ]),
            worldMatrix: new THREE.Matrix4().identity(),
          },
        ],
      ]),
      [
        {
          id: 'floor-respeaker',
          name: 'respeaker',
          spec: respeaker,
          worldMatrix: floorWorldMat,
          runtimeBySubPath: new Map([
            [
              '',
              {
                linkTransforms: respeakerLinks,
                linkParents: new Map([['respeaker_mic_array', 'respeaker_base']]),
                worldMatrix: floorWorldMat,
              },
            ],
          ]),
        },
      ],
    );

    const topMountId = makeTfFrameId([], 'top_mount');
    const floorBaseId = makeFloorTfFrameId('floor-respeaker', [], 'respeaker_base');
    const floorMicId = makeFloorTfFrameId('floor-respeaker', [], 'respeaker_mic_array');

    const topMountNode = graph.nodeById.get(topMountId)!;
    const floorBaseNode = graph.nodeById.get(floorBaseId)!;
    const floorMicNode = graph.nodeById.get(floorMicId)!;
    expect(topMountNode).toBeDefined();
    expect(floorBaseNode).toBeDefined();
    expect(floorMicNode).toBeDefined();

    expect(floorBaseNode.floorItemId).toBe('floor-respeaker');
    expect(floorBaseNode.kind).toBe('root');
    expect(floorBaseNode.prominence).toBe('primary');
    expect(floorBaseNode.worldPosition.x).toBeCloseTo(0.35, 5);
    expect(floorBaseNode.worldPosition.y).toBeCloseTo(0, 5);
    expect(floorBaseNode.worldPosition.z).toBeCloseTo(0.2, 5);

    expect(floorMicNode.floorItemId).toBe('floor-respeaker');
    expect(floorMicNode.parentId).toBe(floorBaseId);
    expect(floorMicNode.worldPosition.x).toBeCloseTo(0.35, 5);
    expect(floorMicNode.worldPosition.y).toBeCloseTo(0.0184, 5);
    expect(floorMicNode.worldPosition.z).toBeCloseTo(0.2, 5);

    expect(graph.edges.some((e) => e.parentId === floorBaseId && e.childId === floorMicId)).toBe(
      true,
    );

    // Magnetic tether ignores unattached floor items (never self-snaps onto floor respeaker_base)
    const selfSnapCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: floorBaseNode.worldPosition.clone(),
      draggedRigLabel: 'respeaker',
      draggedRootFrameName: 'respeaker_base',
      sourceMountPath: null,
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 0.15,
      flushSnapRadiusMeters: 0.012,
      altKey: false,
    });
    expect(selfSnapCandidate).toBeNull();

    // Dragging near Go2Compute's top_mount snaps flush to top_mount!
    const topMountCandidate = findMagneticTetherCandidate({
      draggedRootWorldPos: topMountNode.worldPosition.clone().add(new THREE.Vector3(0.002, 0.003, 0)),
      draggedRigLabel: 'respeaker',
      draggedRootFrameName: 'respeaker_base',
      sourceMountPath: null,
      candidateNodes: graph.nodes,
      tetherRadiusMeters: 0.3,
      flushSnapRadiusMeters: 0.012,
      altKey: false,
    });
    expect(topMountCandidate).not.toBeNull();
    expect(topMountCandidate!.hostNode.id).toBe(topMountId);
    expect(topMountCandidate!.snapMode).toBe('flush');

    // Wire-connecting floor respeaker_base <-> host top_mount resolves to flush attach-floor-item
    const wireRes = resolveWireConnection(go2Compute, graph, floorBaseId, topMountId);
    expect(wireRes).toEqual({
      kind: 'attach-floor-item',
      floorItemId: 'floor-respeaker',
      targetRigPath: [],
      targetParentFrame: 'top_mount',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    const wireResReverse = resolveWireConnection(go2Compute, graph, topMountId, floorBaseId);
    expect(wireResReverse).toEqual(wireRes);

    // 3. StudioViewport renders floor item TF squares in Auto/All/Off modes and supports picking + wire-connect
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onSelect = vi.fn();
    const onAttachFloorItemToFrame = vi.fn();
    const viewport = new StudioViewport(host, {
      theme: 'dark',
      callbacks: { onSelect, onAttachFloorItemToFrame },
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

    const primitiveCompute: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2_compute',
      root_link: 'go2_compute_base',
      base: {
        kind: 'primitives',
        links: ['go2_compute_base', 'lidar_mount', 'top_mount'],
        joints: [
          {
            name: 'top_mount_joint',
            joint_type: 'fixed',
            parent: 'go2_compute_base',
            child: 'top_mount',
            xyz: [0.002905, -0.0002, 0.15025],
            rpy_deg: [0, 0, -90],
          },
        ],
        bodies: [
          {
            name: 'frame',
            link: 'go2_compute_base',
            shape: { kind: 'box', size: [0.24, 0.18, 0.15] },
          },
        ],
      },
      frames: [],
      mounts: [],
    };
    const primitiveRespeaker: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'respeaker',
      root_link: 'respeaker_base',
      base: {
        kind: 'primitives',
        links: ['respeaker_base', 'respeaker_mic_array'],
        joints: [
          {
            name: 'respeaker_mic_array_joint',
            joint_type: 'fixed',
            parent: 'respeaker_base',
            child: 'respeaker_mic_array',
            xyz: [0, 0, 0.0184],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          {
            name: 'puck',
            link: 'respeaker_base',
            xyz: [0, 0, 0.0092],
            shape: { kind: 'cylinder', radius: 0.054, height: 0.0184 },
          },
        ],
      },
      frames: [],
      mounts: [],
      mount_hints: [{ parent: 'top_mount', mount_name: 'respeaker', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] }],
    };

    await viewport.setSpec(primitiveCompute);
    await viewport.setFloorItems([
      {
        id: 'floor-1',
        name: 'respeaker',
        catalogId: 'respeaker',
        spec: primitiveRespeaker,
        xyz: [0.3, -0.15, 0],
        rpy_deg: [0, 0, 0],
      },
    ]);

    const vpGraph = viewport.getTfGraph()!;
    const vpFloorBaseId = makeFloorTfFrameId('floor-1', [], 'respeaker_base');
    const vpFloorMicId = makeFloorTfFrameId('floor-1', [], 'respeaker_mic_array');
    const vpTopMountId = makeTfFrameId([], 'top_mount');
    expect(vpGraph.nodeById.has(vpFloorBaseId)).toBe(true);
    expect(vpGraph.nodeById.has(vpFloorMicId)).toBe(true);
    expect(vpGraph.nodeById.get(vpFloorBaseId)!.worldPosition.y).toBeCloseTo(0, 5);
    expect(vpGraph.nodeById.get(vpFloorMicId)!.worldPosition.y).toBeCloseTo(0.0184, 5);

    const internal = viewport as unknown as {
      tfTreeGroup: THREE.Group;
      tfSquarePickMeshes: THREE.Mesh[];
      commitWireConnect: (src: string, dst: string) => void;
    };

    // In default `auto` mode while idle: floor root `respeaker_base` IS visible & pickable,
    // with depthTest=false on fill, ghost border, and core anchor so it's never occluded at y = 0!
    const idleFloorBaseSq = internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorBaseId}`)!;
    expect(idleFloorBaseSq).toBeDefined();
    expect(
      ((idleFloorBaseSq.getObjectByName('tf_square_fill') as THREE.Mesh).material as THREE.MeshBasicMaterial)
        .depthTest,
    ).toBe(false);
    expect(
      ((idleFloorBaseSq.getObjectByName('tf_square_core') as THREE.Mesh).material as THREE.MeshBasicMaterial)
        .depthTest,
    ).toBe(false);
    expect(internal.tfSquarePickMeshes.some((m) => m.userData.tfFrameId === vpFloorBaseId)).toBe(
      true,
    );
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorMicId}`)).toBeUndefined();

    // Selecting the floor item reveals both `respeaker_base` and child `respeaker_mic_array`
    viewport.setSelection({ kind: 'floor', id: 'floor-1', name: 'respeaker' });
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorBaseId}`)).toBeDefined();
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorMicId}`)).toBeDefined();
    expect(viewport.getHoveredRigKey()).toBeNull();

    // Hovering the floor rig key when unselected also reveals child frames
    viewport.setSelection(null);
    viewport.setHoveredRigKey(makeFloorRigKey('floor-1'));
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorBaseId}`)).toBeDefined();
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorMicId}`)).toBeDefined();
    viewport.setHoveredRigKey(null);

    // TF=All shows all frames on floor items; TF=Off hides them
    viewport.setTfMode('all');
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorBaseId}`)).toBeDefined();
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorMicId}`)).toBeDefined();
    viewport.setTfMode('off');
    expect(internal.tfTreeGroup.getObjectByName(`tf_square:${vpFloorBaseId}`)).toBeUndefined();
    viewport.setTfMode('auto');

    // Moving the floor item updates its TF graph world positions live
    viewport.updateFloorItemsTransforms([
      {
        id: 'floor-1',
        name: 'respeaker',
        catalogId: 'respeaker',
        spec: primitiveRespeaker,
        xyz: [0.42, 0.1, 0],
        rpy_deg: [0, 0, 0],
      },
    ]);
    expect(viewport.getTfGraph()!.nodeById.get(vpFloorBaseId)!.worldPosition.x).toBeCloseTo(0.42, 5);
    expect(viewport.getTfGraph()!.nodeById.get(vpFloorBaseId)!.worldPosition.z).toBeCloseTo(-0.1, 5);

    // Wire-connecting floor `respeaker_base` to `go2_compute`'s `top_mount` triggers attach callback flush
    internal.commitWireConnect(vpFloorBaseId, vpTopMountId);
    expect(onAttachFloorItemToFrame).toHaveBeenCalledTimes(1);
    expect(onAttachFloorItemToFrame).toHaveBeenCalledWith('floor-1', [], 'top_mount', {
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });

    viewport.destroy();
  });
});
