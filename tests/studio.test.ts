import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThemePalette } from '../src/shared/theme';
import {
  computeFrameTransformsThree,
  extractGlbLinkTransforms,
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosPosToThree,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
} from '../src/spec/coords';
import {
  formatDriverKwargs,
  parseRigSpecJson,
  prepareRigSpecForExport,
  serializeRigSpecJson,
  shortDriverName,
} from '../src/spec/loader';
import type { RigSpec, Vec3 } from '../src/spec/types';
import { fetchStudioCatalog } from '../src/studio/catalog';
import { aggregateComposedContract } from '../src/studio/contract';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import {
  addCustomFrame,
  attachSubRig,
  getValidParentsForFrame,
  removeCustomFrame,
  removeMount,
  updateCustomFrame,
  wouldCreateFrameCycle,
} from '../src/studio/state';
import { buildLineArtRigVisual } from '../src/viewer/lineArt';
import { StudioViewport } from '../src/studio/StudioViewport';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadCatalogSpecFromDisk(filename: string): RigSpec {
  const raw = fs.readFileSync(path.join(CATALOG_DIR, filename), 'utf-8');
  return parseRigSpecJson(raw);
}

describe('rig.spec.v1 schema parity & synced starter catalog round-trip', () => {
  const catalogFiles = [
    'go2_webrtc.rig.json',
    'go2_dds.rig.json',
    'mid360.rig.json',
    'go2_webrtc_mid360.rig.json',
    'piper.rig.json',
    'panda.rig.json',
    'rover.rig.json',
  ];

  it('loads and losslessly round-trips every real synced catalog *.rig.json', () => {
    for (const file of catalogFiles) {
      const rawText = fs.readFileSync(path.join(CATALOG_DIR, file), 'utf-8');
      const rawJson = JSON.parse(rawText) as Record<string, unknown>;
      const spec = parseRigSpecJson(rawText, `http://localhost/catalog/${file}`);

      expect(spec.schema_version).toBe('rig.spec.v1');
      expect(spec.assets?.coordinate_system).toBe('gltf_y_up');
      expect(spec.assets?.source_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(spec.assets?.link_nodes?.length).toBeGreaterThan(0);

      // Exported JSON restores relative glb path & strictly preserves schema fields
      const exported = prepareRigSpecForExport(spec);
      expect(exported.assets?.glb).toBe((rawJson.assets as Record<string, unknown>).glb);
      expect(exported.assets?.coordinate_system).toBe('gltf_y_up');
      expect(exported.assets?.source_hash).toBe(
        (rawJson.assets as Record<string, unknown>).source_hash,
      );

      // Re-parsing serialized output succeeds cleanly
      const serialized = serializeRigSpecJson(spec);
      const reparsed = parseRigSpecJson(serialized);
      expect(reparsed.name).toBe(spec.name);
      expect(reparsed.root_link).toBe(spec.root_link);
      expect(reparsed.mounts.length).toBe(spec.mounts.length);
    }
  });

  it('preserves structured { target, kwargs } drivers, optional contract ports, and class-based preset refs', () => {
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    expect(mid360.base).toEqual({
      kind: 'preset',
      ref: 'hardware.mid360.rig:Mid360',
      urdf_ref: 'hardware/mid360/data/urdf/mid360.urdf',
    });
    expect(mid360.drivers?.mujoco).toEqual({
      target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
      kwargs: { hz: 10.0 },
    });
    expect(shortDriverName(mid360.drivers?.mujoco)).toBe('MujocoMid360Sensor');
    expect(formatDriverKwargs(mid360.drivers?.mujoco)).toBe('hz=10');

    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    expect(go2.base).toEqual({
      kind: 'preset',
      ref: 'rigs.go2:Go2WebRtc',
      catalog_id: 'go2',
    });
    expect(go2.contract?.ref).toBe('hardware.go2.contracts:Go2WebRtcContract');
    const frontCamPort = go2.contract?.outputs.find((o) => o.port === 'front_camera');
    expect(frontCamPort?.optional).toBe(true);

    const go2Mid = loadCatalogSpecFromDisk('go2_webrtc_mid360.rig.json');
    expect(go2Mid.base).toEqual({
      kind: 'preset',
      ref: 'rigs.go2_mid360:Go2WebRtcMid360',
      catalog_id: 'go2',
    });
    expect(go2Mid.mounts[0]?.rig.base).toEqual({
      kind: 'preset',
      ref: 'hardware.mid360.rig:Mid360',
      kwargs: { occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
      urdf_ref: 'hardware/mid360/data/urdf/mid360.urdf',
    });

    const rover = loadCatalogSpecFromDisk('rover.rig.json');
    expect(rover.base).toEqual({
      kind: 'preset',
      ref: 'rigs.rover:Rover',
    });
    expect(rover.mounts[0]?.rig.base).toEqual({
      kind: 'preset',
      ref: 'rigs.rover:Lidar2D',
    });
    expect(rover.mounts[0]?.rig.contract?.ref).toBe('hardware.rover.contract:Lidar2DContract');
    expect(rover.mounts[0]?.rig.drivers?.mujoco).toEqual({
      target: 'hardware.rover.mujoco:MujocoLidar2D',
      kwargs: { hz: 10.0, max_range: 12.0, rays: 72 },
    });
    const exportedRover = JSON.parse(serializeRigSpecJson(rover)) as RigSpec;
    expect(exportedRover.base).toEqual({ kind: 'preset', ref: 'rigs.rover:Rover' });
    expect(exportedRover.mounts[0]?.rig.name).toBe('lidar');
  });
});

describe('GLB ros_z_up_to_gltf_y_up link conjugation algebra', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('conjugates gltf_y_up GLB link transforms by R^-1 = rotX(+90 deg) so chained frames & gltf_y_up mounts never double-rotate', async () => {
    // Construct a synthetic gltf_y_up scene matching ribcage's exact GLB hierarchy:
    // Scene -> ros_z_up_to_gltf_y_up (rotX -90 deg) -> base -> front_camera (ROS xyz=[0.32, 0, 0.04], yaw=90 deg)
    const glbScene = new THREE.Group();
    glbScene.name = 'Scene';

    const rosWrapper = new THREE.Group();
    rosWrapper.name = 'ros_z_up_to_gltf_y_up';
    rosWrapper.quaternion.setFromRotationMatrix(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
    glbScene.add(rosWrapper);

    const baseNode = new THREE.Group();
    baseNode.name = 'base';
    const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.2, 0.1));
    baseNode.add(baseMesh);
    rosWrapper.add(baseNode);

    const camNode = new THREE.Group();
    camNode.name = 'front_camera';
    // In ROS Z-up: x=+0.32 forward, y=+0.05 left, z=+0.04 up; rotated +90 deg about ROS +Z (yaw)
    camNode.position.set(0.32, 0.05, 0.04);
    camNode.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    baseNode.add(camNode);

    const extracted = extractGlbLinkTransforms(glbScene, 'gltf_y_up');
    expect(extracted.has('ros_z_up_to_gltf_y_up')).toBe(false);
    expect(extracted.has('base')).toBe(true);
    expect(extracted.has('front_camera')).toBe(true);

    // base link must be exact identity in Three.js Y-up basis (NOT rotX(-90 deg)!)
    const baseRos = threeMatrixToRosTransform(extracted.get('base')!);
    expect(baseRos.xyz[0]).toBeCloseTo(0, 6);
    expect(baseRos.xyz[1]).toBeCloseTo(0, 6);
    expect(baseRos.xyz[2]).toBeCloseTo(0, 6);
    expect(baseRos.rpy_deg[0]).toBeCloseTo(0, 5);
    expect(baseRos.rpy_deg[1]).toBeCloseTo(0, 5);
    expect(baseRos.rpy_deg[2]).toBeCloseTo(0, 5);

    // front_camera must match rosTransformToThreeMatrix([0.32, 0.05, 0.04], [0, 0, 90])
    const expectedCamThree = rosTransformToThreeMatrix([0.32, 0.05, 0.04], [0, 0, 90]);
    const actualCamThree = extracted.get('front_camera')!;
    for (let i = 0; i < 16; i++) {
      expect(actualCamThree.elements[i]).toBeCloseTo(expectedCamThree.elements[i]!, 6);
    }

    // Attach a custom TF frame at ROS local [0.1, 0, 0.08] on front_camera (which has +90 deg ROS yaw):
    // local +X (0.1) maps to world +Y_ros (+0.1), local +Z (0.08) maps to world +Z_ros (+0.08).
    // World ROS = [0.32, 0.15, 0.12] -> World Three = [0.32, 0.12, -0.15].
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const withFrame = addCustomFrame(go2, {
      name: 'lidar_bracket',
      parent: 'front_camera',
      xyz: [0.1, 0, 0.08],
      rpy_deg: [0, 0, 0],
    });

    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      onLoad({ scene: glbScene } as never);
    });

    const visual = await buildLineArtRigVisual(
      withFrame.spec,
      'root:go2',
      false,
      getThemePalette('dark'),
    );
    const frameMap = computeFrameTransformsThree(withFrame.spec, visual.linkTransforms);
    const bracketMat = frameMap.get('lidar_bracket')!;
    const bracketPosThree = new THREE.Vector3().setFromMatrixPosition(bracketMat);
    expect(bracketPosThree.x).toBeCloseTo(0.32, 6);
    expect(bracketPosThree.y).toBeCloseTo(0.12, 6);
    expect(bracketPosThree.z).toBeCloseTo(-0.15, 6);

    // Verify a gltf_y_up child vertex at ROS local [0, 0, 0.05] (already in Three.js Y-up as [0, 0.05, 0])
    // placed on lidar_bracket lands at ROS [0.32, 0.15, 0.17] -> Three [0.32, 0.17, -0.15] (NOT flipped!)
    const childVertexThree = rosPosToThree([0, 0, 0.05]);
    const worldChildVertex = childVertexThree.clone().applyMatrix4(bracketMat);
    expect(worldChildVertex.x).toBeCloseTo(0.32, 6);
    expect(worldChildVertex.y).toBeCloseTo(0.17, 6);
    expect(worldChildVertex.z).toBeCloseTo(-0.15, 6);

    visual.dispose();
  });
});

describe('Studio custom TF frames, cycle-safe reparenting & child mount inheritance', () => {
  it('creates custom TF frames, blocks cycles, cascades renames/deletes, and propagates transforms to mounts', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');

    // Add frame A on front_camera, then child frame B on A
    const step1 = addCustomFrame(go2, {
      name: 'lidar_bracket',
      parent: 'front_camera',
      xyz: [-0.07, 0, 0.09],
      rpy_deg: [0, 0, 0],
    });
    const step2 = addCustomFrame(step1.spec, {
      name: 'lidar_riser',
      parent: 'lidar_bracket',
      xyz: [0, 0, 0.03],
      rpy_deg: [0, 0, 0],
    });

    // Cycle protection
    expect(wouldCreateFrameCycle(step2.spec, 'lidar_bracket', 'lidar_bracket')).toBe(true);
    expect(wouldCreateFrameCycle(step2.spec, 'lidar_bracket', 'lidar_riser')).toBe(true);
    expect(wouldCreateFrameCycle(step2.spec, 'lidar_bracket', 'Head_upper')).toBe(false);

    const validParents = getValidParentsForFrame(step2.spec, 'lidar_bracket');
    expect(validParents).toContain('front_camera');
    expect(validParents).toContain('base');
    expect(validParents).not.toContain('lidar_bracket');
    expect(validParents).not.toContain('lidar_riser');

    expect(() =>
      updateCustomFrame(step2.spec, 'lidar_bracket', { parent: 'lidar_riser' }),
    ).toThrow(/cycle/i);

    // Attach Mid-360 to lidar_riser
    const step3 = attachSubRig(step2.spec, mid360, {
      name: 'lidar',
      parent: 'lidar_riser',
      xyz: [0, 0, 0.01],
      rpy_deg: [0, 60, 0],
    });
    expect(step3.spec.mounts).toHaveLength(1);
    expect(step3.mount.parent).toBe('lidar_riser');

    // Renaming lidar_riser updates the mount's parent reference
    const step4 = updateCustomFrame(step3.spec, 'lidar_riser', { name: 'sensor_mast' });
    expect(step4.spec.mounts[0]!.parent).toBe('sensor_mast');

    // Verify full inherited transform chain: front_camera -> lidar_bracket -> sensor_mast -> lidar
    const baseLinks = new Map<string, THREE.Matrix4>([
      ['front_camera', rosTransformToThreeMatrix([0.3, 0, 0.04], [0, 0, 0])],
    ]);
    const frames = computeFrameTransformsThree(step4.spec, baseLinks);
    const mount = step4.spec.mounts[0]!;
    const mountWorld = frames
      .get(mount.parent)!
      .clone()
      .multiply(rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg));
    const mountRos = threeMatrixToRosTransform(mountWorld);
    expect(mountRos.xyz[0]).toBeCloseTo(0.23, 5);
    expect(mountRos.xyz[1]).toBeCloseTo(0, 5);
    expect(mountRos.xyz[2]).toBeCloseTo(0.17, 5);
    expect(mountRos.rpy_deg[1]).toBeCloseTo(60, 4);

    // Deleting sensor_mast re-parents mount cleanly to lidar_bracket
    const step5 = removeCustomFrame(step4.spec, 'sensor_mast');
    expect(step5.frames.map((f) => f.name)).toEqual(['lidar_bracket']);
    expect(step5.mounts[0]!.parent).toBe('lidar_bracket');

    // Removing mount cleans up mounts & links
    const step6 = removeMount(step5, 'lidar');
    expect(step6.mounts).toHaveLength(0);
  });
});

describe('Composed Contract & Drivers aggregation', () => {
  it('aggregates live SinkPorts, Streams, and per-world drivers across root + mounted sub-rigs', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    const composed = attachSubRig(go2, mid360, {
      name: 'lidar',
      parent: 'front_camera',
      xyz: [-0.072, 0, 0.095],
      rpy_deg: [0, 60, 0],
    }).spec;

    const summary = aggregateComposedContract(composed);
    expect(summary.rigs).toHaveLength(2);
    expect(summary.allInputs.map((i) => i.topic)).toEqual(['cmd_vel']);
    expect(summary.allOutputs.map((o) => o.topic)).toEqual([
      'odom',
      'lidar',
      'front_camera',
      'lidar.scan',
    ]);

    const mujocoDrivers = summary.driversForWorld('mujoco');
    expect(mujocoDrivers[0]!.className).toBe('MujocoGo2WebRtc');
    expect(mujocoDrivers[1]!.className).toBe('MujocoMid360Sensor');
    expect(mujocoDrivers[1]!.kwargsSummary).toBe('hz=10');

    // Worlds without bound drivers gracefully show "unbound"
    const replayDrivers = summary.driversForWorld('replay');
    expect(replayDrivers[0]!.className).toBe('unbound');
  });
});

describe('Deterministic Python codegen (Copy as Python)', () => {
  it('emits exact class-based Python matching ribcage #350 across all starter presets', () => {
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('go2_webrtc.rig.json'))).toBe(
      'from rigs.go2 import Go2WebRtc\n\nrig = Go2WebRtc()\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('go2_dds.rig.json'))).toBe(
      'from rigs.go2 import Go2Dds\n\nrig = Go2Dds()\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('mid360.rig.json'))).toBe(
      'from hardware.mid360.rig import Mid360\n\nrig = Mid360()\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('go2_webrtc_mid360.rig.json'))).toBe(
      'from rigs.go2_mid360 import Go2WebRtcMid360\n\nrig = Go2WebRtcMid360()\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('rover.rig.json'))).toBe(
      'from rigs.rover import Rover\n\nrig = Rover()\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('piper.rig.json'))).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.piper)\n',
    );
    expect(generateRigPythonCode(loadCatalogSpecFromDisk('panda.rig.json'))).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.panda)\n',
    );

    const go2BaseSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: { kind: 'preset', ref: 'hardware.go2.rig:Go2Base', catalog_id: 'go2' },
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(go2BaseSpec)).toBe(
      'from hardware.go2.rig import Go2Base\n\nrig = Go2Base()\n',
    );
    expect(generateRigPythonCode({ ...go2BaseSpec, name: 'dog_alpha' })).toBe(
      'from hardware.go2.rig import Go2Base\n\nrig = Go2Base(name="dog_alpha")\n',
    );
  });

  it('emits clean idiomatic Ribcage Python for composed Go2WebRtc + custom TF frame + Mid360', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    const withFrame = addCustomFrame(go2, {
      name: 'lidar_bracket',
      parent: 'front_camera',
      xyz: [-0.072, 0, 0.095] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;
    const composed = attachSubRig(withFrame, mid360, {
      name: 'lidar',
      parent: 'lidar_bracket',
      xyz: [0, 0, 0.015] as Vec3,
      rpy_deg: [0, 60, 0] as Vec3,
    }).spec;

    const code = generateRigPythonCode(composed);
    expect(code).toContain('from ribcage.msgs import Transform');
    expect(code).toContain('from rigs.go2 import Go2WebRtc');
    expect(code).toContain('from hardware.mid360.rig import Mid360');
    expect(code).toContain('rig = Go2WebRtc()');
    expect(code).toContain(
      'rig.add_frame("lidar_bracket", parent="front_camera", transform=Transform.from_xyz(x=-0.072, z=0.095))',
    );
    expect(code).toContain('lidar_1 = Mid360()');
    expect(code).toContain(
      'rig.attach(lidar_1, parent="lidar_bracket", name="lidar", transform=Transform.from_xyz(z=0.015) * Transform.from_rpy(pitch=60.0, degrees=True))',
    );
    // Deterministic across calls
    expect(generateRigPythonCode(composed)).toBe(code);
  });

  it('detaches and re-attaches built-in composite mounts when edited or removed on Go2WebRtcMid360 and Rover', () => {
    const go2Mid = loadCatalogSpecFromDisk('go2_webrtc_mid360.rig.json');
    const movedGo2Mid: RigSpec = structuredClone(go2Mid);
    movedGo2Mid.mounts[0]!.xyz = [-0.05, 0, 0.12];

    const movedCode = generateRigPythonCode(movedGo2Mid);
    expect(movedCode).toContain('from pathlib import Path');
    expect(movedCode).toContain('from ribcage.msgs import Transform');
    expect(movedCode).toContain('from hardware.mid360.rig import Mid360');
    expect(movedCode).toContain('from rigs.go2_mid360 import Go2WebRtcMid360');
    expect(movedCode).toContain('rig = Go2WebRtcMid360()');
    expect(movedCode).toContain('rig._detach_mount("lidar")');
    expect(movedCode).toContain(
      'lidar_1 = Mid360(occlusion_path=Path("rigs/data/go2_mid360_occlusion.npz"))',
    );
    expect(movedCode).toContain(
      'rig.attach(lidar_1, parent="front_camera", name="lidar", transform=Transform.from_xyz(x=-0.05, z=0.12) * Transform.from_rpy(pitch=60.0, degrees=True))',
    );

    const detachedGo2Mid = removeMount(go2Mid, 'lidar');
    expect(generateRigPythonCode(detachedGo2Mid)).toBe(
      'from rigs.go2_mid360 import Go2WebRtcMid360\n\nrig = Go2WebRtcMid360()\nrig._detach_mount("lidar")\n',
    );

    const rover = loadCatalogSpecFromDisk('rover.rig.json');
    const movedRover: RigSpec = structuredClone(rover);
    movedRover.mounts[0]!.xyz = [0.1, 0, 0.2];
    const movedRoverCode = generateRigPythonCode(movedRover);
    expect(movedRoverCode).toContain('from rigs.rover import Lidar2D');
    expect(movedRoverCode).toContain('from rigs.rover import Rover');
    expect(movedRoverCode).toContain('rig = Rover()');
    expect(movedRoverCode).toContain('rig._detach_mount("lidar")');
    expect(movedRoverCode).toContain('lidar_1 = Lidar2D()');
    expect(movedRoverCode).toContain(
      'rig.attach(lidar_1, parent="base_link", name="lidar", transform=Transform.from_xyz(x=0.1, z=0.2))',
    );
  });

  it('supports mjcf bases, primitive mjcf_path, and nested depth-2 sub-rig mounts', () => {
    const mjcfSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mjcf_bot',
      root_link: 'trunk',
      base: { kind: 'mjcf', path: 'robots/bot.xml' },
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(mjcfSpec)).toBe(
      'import ribcage as rc\n\nrig = rc.Rig.from_mjcf("robots/bot.xml", name="mjcf_bot")\n',
    );

    const primWithMjcf: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'custom_rover',
      root_link: 'base_link',
      base: {
        kind: 'primitives',
        links: ['base_link'],
        bodies: [{ link: 'base_link', shape: { kind: 'box', size: [0.4, 0.3, 0.2] } }],
        mjcf_path: 'robots/custom_rover.xml',
      },
      frames: [],
      mounts: [],
    };
    const primCode = generateRigPythonCode(primWithMjcf);
    expect(primCode).toContain('mjcf_path="robots/custom_rover.xml"');

    const go2Dds = loadCatalogSpecFromDisk('go2_dds.rig.json');
    const rover = loadCatalogSpecFromDisk('rover.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    const roverWithTopMid = attachSubRig(rover, mid360, {
      name: 'top_mid360',
      parent: 'base_link',
      xyz: [0, 0, 0.25] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;
    const nested = attachSubRig(go2Dds, roverWithTopMid, {
      name: 'payload',
      parent: 'base',
      xyz: [0, 0, 0.15] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;

    const nestedCode = generateRigPythonCode(nested);
    expect(nestedCode).toContain('from rigs.go2 import Go2Dds');
    expect(nestedCode).toContain('from rigs.rover import Rover');
    expect(nestedCode).toContain('from hardware.mid360.rig import Mid360');
    expect(nestedCode).toContain('rig = Go2Dds()');
    expect(nestedCode).toContain('payload_1 = Rover()');
    expect(nestedCode).toContain('top_mid360_2 = Mid360()');
    expect(nestedCode).toContain(
      'payload_1.attach(top_mid360_2, parent="base_link", name="top_mid360", transform=Transform.from_xyz(z=0.25))',
    );
    expect(nestedCode).toContain(
      'rig.attach(payload_1, parent="base", name="payload", transform=Transform.from_xyz(z=0.15))',
    );
  });
});

describe('Studio catalog loader (/api/catalog -> ./catalog/catalog.json fallback)', () => {
  it('prefers /api/catalog when available and falls back cleanly to static catalog.json', async () => {
    const sampleDoc = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
    );

    const apiFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/catalog') {
        return new Response(JSON.stringify(sampleDoc), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const fromApi = await fetchStudioCatalog({ fetchImpl: apiFetch as unknown as typeof fetch });
    expect(fromApi.source).toBe('api');
    expect(fromApi.entries.length).toBe(7);

    const staticFallbackFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/catalog') {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify(sampleDoc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const fromStatic = await fetchStudioCatalog({
      fetchImpl: staticFallbackFetch as unknown as typeof fetch,
    });
    expect(fromStatic.source).toBe('static');
    expect(fromStatic.entries.map((e) => e.id)).toContain('go2_webrtc');
    expect(fromStatic.entries.map((e) => e.id)).toContain('mid360');
  });
});

describe('StudioViewport recursive depth-2 mounts', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('renders nested grandchild mounts and propagates live parent mount transform updates', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const depth2Spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [{ name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.4, 0.2, 0.1] } }],
      },
      frames: [],
      mounts: [
        {
          name: 'arm',
          parent: 'base',
          xyz: [0.1, 0.0, 0.2],
          rpy_deg: [0, 0, 90],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'arm_rig',
            root_link: 'arm_base',
            base: {
              kind: 'primitives',
              links: ['arm_base'],
              bodies: [
                {
                  name: 'arm_link',
                  link: 'arm_base',
                  shape: { kind: 'box', size: [0.2, 0.05, 0.05] },
                },
              ],
            },
            frames: [
              {
                name: 'wrist',
                parent: 'arm_base',
                xyz: [0.25, 0.0, 0.0],
                rpy_deg: [0, 0, 0],
              },
            ],
            mounts: [
              {
                name: 'wrist_lidar',
                parent: 'wrist',
                xyz: [0.0, 0.0, 0.05],
                rpy_deg: [0, 0, 0],
                rig: {
                  schema_version: 'rig.spec.v1',
                  name: 'mid360',
                  root_link: 'mid360_base',
                  base: {
                    kind: 'primitives',
                    links: ['mid360_base'],
                    bodies: [
                      {
                        name: 'lidar_dome',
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
      ],
    };

    const viewport = new StudioViewport(host);
    await viewport.setSpec(depth2Spec);

    const subRigs = (
      viewport as unknown as {
        subRigs: Array<{
          mountPath: string[];
          wrapper: THREE.Group;
          guideLine: THREE.Line;
        }>;
      }
    ).subRigs;
    expect(subRigs).toHaveLength(2);

    const grandchild = subRigs.find((s) => s.mountPath.join('/') === 'arm/wrist_lidar')!;
    expect(grandchild).toBeDefined();
    // arm at ROS (0.1, 0, 0.2) yaw +90 deg + wrist (0.25, 0, 0) + lidar (0, 0, 0.05)
    // -> world ROS (0.1, 0.25, 0.25) -> Three (0.1, 0.25, -0.25)
    expect(grandchild.wrapper.position.x).toBeCloseTo(0.1, 6);
    expect(grandchild.wrapper.position.y).toBeCloseTo(0.25, 6);
    expect(grandchild.wrapper.position.z).toBeCloseTo(-0.25, 6);

    // Move parent arm mount in ROS +X by +0.15 -> grandchild tracks automatically
    const updated = structuredClone(depth2Spec);
    updated.mounts[0]!.xyz = [0.25, 0.0, 0.2];
    viewport.updateTransformsFromSpec(updated);
    expect(grandchild.wrapper.position.x).toBeCloseTo(0.25, 6);
    expect(grandchild.wrapper.position.y).toBeCloseTo(0.25, 6);
    expect(grandchild.wrapper.position.z).toBeCloseTo(-0.25, 6);

    viewport.destroy();
  });
});
