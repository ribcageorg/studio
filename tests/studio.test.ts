import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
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
import {
  BUILT_IN_COMPOSED_PRESETS,
  BUILT_IN_FIDUCIAL_ENTRIES,
  fetchStudioCatalog,
} from '../src/studio/catalog';
import { aggregateComposedContract } from '../src/studio/contract';
import { StudioHistory } from '../src/studio/history';
import {
  formatPythonTransformExpr,
  generateRigPythonCode,
  isOpticalRotationDeg,
} from '../src/studio/pythonCodegen';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import { DEFAULT_STUDIO_RENDER_STYLE, RibcageStudioApp } from '../src/studio/StudioApp';
import { restyleRotateGizmo, STUDIO_CATALOG_MIME, StudioViewport } from '../src/studio/StudioViewport';
import {
  addCustomFrame,
  addOpticalFrame,
  addOpticalFrameAtPath,
  attachSubRig,
  getValidParentsForFrame,
  OPTICAL_FRAME_RPY_DEG,
  OPTICAL_FRAME_XYZ,
  removeCustomFrame,
  removeMount,
  resolveActiveMountForSelection,
  resolveMountPlacement,
  updateCustomFrame,
  wouldCreateFrameCycle,
} from '../src/studio/state';
import { makeFloorTfFrameId, makeTfFrameId } from '../src/studio/tfTree';
import { buildLineArtRigVisual, DEFAULT_RIG_RENDER_STYLE } from '../src/viewer/lineArt';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadCatalogSpecFromDisk(filename: string): RigSpec {
  const raw = fs.readFileSync(path.join(CATALOG_DIR, filename), 'utf-8');
  return parseRigSpecJson(raw);
}

describe('rig.spec.v1 schema parity & synced starter catalog round-trip', () => {
  const catalogDoc = JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
  ) as {
    entries: Array<{
      id: string;
      spec: string;
      glb: string;
      lazy?: boolean;
      python_attr?: string;
      urdf_source?: { urdf_url: string };
    }>;
  };
  const bundledEntries = catalogDoc.entries.filter((e) => !e.lazy);
  const catalogFiles = bundledEntries.map((e) => e.spec);

  it('loads and losslessly round-trips every real synced catalog *.rig.json (19 bundled starters + 100+ library entries)', () => {
    expect(catalogDoc.entries.length).toBeGreaterThanOrEqual(110);
    expect(new Set(catalogDoc.entries.map((e) => e.id)).size).toBe(catalogDoc.entries.length);
    expect(bundledEntries.length).toBe(19);
    for (const entry of bundledEntries) {
      expect(fs.existsSync(path.join(CATALOG_DIR, entry.spec))).toBe(true);
      expect(fs.existsSync(path.join(CATALOG_DIR, entry.glb))).toBe(true);
    }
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
    const odomPort = go2.contract?.outputs.find((o) => o.port === 'odom');
    expect(odomPort).toEqual({ port: 'odom', type: 'Odometry' });
    const frontCamPort = go2.contract?.outputs.find((o) => o.port === 'front_camera');
    expect(frontCamPort).toEqual({ port: 'front_camera', type: 'Image' });
    expect(go2.links).not.toContain('go2.front_camera.optical');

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

  it('creates REP-103 optical TF frames with <parent>.optical naming, deduplication, and nested rig path support (#468)', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');

    // First optical frame on `front_camera`
    const opt1 = addOpticalFrame(go2, { parent: 'front_camera' });
    expect(opt1.frame).toEqual({
      name: 'front_camera.optical',
      parent: 'front_camera',
      xyz: [...OPTICAL_FRAME_XYZ],
      rpy_deg: [...OPTICAL_FRAME_RPY_DEG],
    });
    expect(opt1.frame.xyz).toEqual([0, 0, 0]);
    expect(opt1.frame.rpy_deg).toEqual([-90, 0, -90]);

    // Deduplicates cleanly as <parent>.optical_2, <parent>.optical_3
    const opt2 = addOpticalFrame(opt1.spec, { parent: 'front_camera' });
    expect(opt2.frame.name).toBe('front_camera.optical_2');
    expect(opt2.frame.parent).toBe('front_camera');
    expect(opt2.frame.xyz).toEqual([0, 0, 0]);
    expect(opt2.frame.rpy_deg).toEqual([-90, 0, -90]);

    const opt3 = addOpticalFrame(opt2.spec, { parent: 'front_camera' });
    expect(opt3.frame.name).toBe('front_camera.optical_3');

    // Falls back to root_link if parent is unknown
    const fallback = addOpticalFrame(go2, { parent: 'nonexistent_link' });
    expect(fallback.frame.parent).toBe(go2.root_link);
    expect(fallback.frame.name).toBe(`${go2.root_link}.optical`);

    // Works on nested mounted sub-rigs via addOpticalFrameAtPath
    const mounted = attachSubRig(go2, mid360, {
      name: 'lidar',
      parent: 'front_camera',
      xyz: [0, 0, 0.05],
      rpy_deg: [0, 0, 0],
    }).spec;
    const nestedOpt = addOpticalFrameAtPath(mounted, ['lidar'], { parent: 'mid360_base' });
    expect(nestedOpt.frame).toEqual({
      name: 'mid360_base.optical',
      parent: 'mid360_base',
      xyz: [0, 0, 0],
      rpy_deg: [-90, 0, -90],
    });
    expect(nestedOpt.spec.mounts[0]!.rig.frames).toEqual([nestedOpt.frame]);
    expect(nestedOpt.spec.frames).toEqual([]);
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
      default_name: 'go2',
      accepts_name: true,
      python_preset: 'hardware.go2.rig:Go2Base',
      python_import: 'from hardware.go2.rig import Go2Base',
    };
    expect(generateRigPythonCode(go2BaseSpec)).toBe(
      'from hardware.go2.rig import Go2Base\n\nrig = Go2Base()\n',
    );
    expect(generateRigPythonCode({ ...go2BaseSpec, name: 'dog_alpha' })).toBe(
      'from hardware.go2.rig import Go2Base\n\nrig = Go2Base(name="dog_alpha")\n',
    );
  });

  it('generates Python declaratively for custom synthetic presets without hardcoded tables and falls back to base.ref', () => {
    const syntheticChild: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'radar',
      root_link: 'radar_base',
      base: { kind: 'preset', ref: 'acme.sensors:Radar4D', kwargs: { range_m: 80 } },
      frames: [],
      mounts: [],
      default_name: 'radar',
      accepts_name: true,
      python_preset: 'acme.sensors:Radar4D',
      python_import: 'from acme.sensors import Radar4D',
    };
    const syntheticComposite: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'ugv',
      root_link: 'chassis',
      base: { kind: 'preset', ref: 'acme.robots:FieldUgv' },
      frames: [],
      mounts: [
        {
          name: 'front_radar',
          parent: 'bumper',
          xyz: [0.3, 0, 0.15],
          rpy_deg: [0, 0, 0],
          rig: syntheticChild,
        },
      ],
      default_name: 'ugv',
      accepts_name: true,
      python_preset: 'acme.robots:FieldUgv',
      python_import: 'from acme.robots import FieldUgv',
      builtin_mounts: [
        {
          name: 'front_radar',
          parent: 'bumper',
          xyz: [0.3, 0, 0.15],
          rpy_deg: [0, 0, 0],
          child_name: 'radar',
          child_ref: 'acme.sensors:Radar4D',
          child_kwargs: { range_m: 80 },
        },
      ],
    };

    // Unmodified composite skips re-attaching built-in mount and omits default name
    expect(generateRigPythonCode(syntheticComposite)).toBe(
      'from acme.robots import FieldUgv\n\nrig = FieldUgv()\n',
    );

    // Renamed composite emits name=... when accepts_name is true
    expect(generateRigPythonCode({ ...syntheticComposite, name: 'ugv_west' })).toBe(
      'from acme.robots import FieldUgv\n\nrig = FieldUgv(name="ugv_west")\n',
    );

    // accepts_name: false omits name=... even when renamed
    expect(
      generateRigPythonCode({ ...syntheticComposite, name: 'ugv_west', accepts_name: false }),
    ).toBe('from acme.robots import FieldUgv\n\nrig = FieldUgv()\n');

    // Editing a built-in mount emits public rig.detach(...) + re-attach (inlining leaf child)
    const edited = structuredClone(syntheticComposite);
    edited.mounts[0]!.xyz = [0.35, 0, 0.2];
    const editedCode = generateRigPythonCode(edited);
    expect(editedCode).not.toMatch(/\._\w+\(/);
    expect(editedCode).toContain('rig.detach("front_radar")');
    expect(editedCode).toContain(
      'rig.attach(Radar4D(range_m=80.0), parent="bumper", name="front_radar", transform=Transform.from_xyz(x=0.35, z=0.2))',
    );

    // Removing a built-in mount emits public rig.detach(...)
    const removed = removeMount(syntheticComposite, 'front_radar');
    expect(generateRigPythonCode(removed)).toBe(
      'from acme.robots import FieldUgv\n\nrig = FieldUgv()\nrig.detach("front_radar")\n',
    );

    // Generic fallback when python_preset / python_import / accepts_name are absent (uses base.ref)
    const barePreset: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'plain_bot',
      root_link: 'base',
      base: { kind: 'preset', ref: 'custom.pkg:PlainBot' },
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(barePreset)).toBe(
      'from custom.pkg import PlainBot\n\nrig = PlainBot()\n',
    );

    // Catalog-backed declarative metadata fallback when spec itself omits metadata fields
    const bareRenamed: RigSpec = { ...barePreset, name: 'plain_alpha' };
    expect(
      generateRigPythonCode(bareRenamed, 'rig', {
        catalog: [
          {
            id: 'plain_bot',
            python_preset: 'custom.pkg:PlainBot',
            python_import: 'from custom.pkg import PlainBot',
            default_name: 'plain_bot',
            accepts_name: true,
          },
        ],
      }),
    ).toBe('from custom.pkg import PlainBot\n\nrig = PlainBot(name="plain_alpha")\n');
  });

  it('resolves mount_hints and default_mount_name declaratively without hardcoded robot offsets', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    const go2Compute = loadCatalogSpecFromDisk('go2_compute.rig.json');
    const respeaker = loadCatalogSpecFromDisk('respeaker.rig.json');
    const rover = loadCatalogSpecFromDisk('rover.rig.json');
    const rplidarA1 = loadCatalogSpecFromDisk('rplidar_a1.rig.json');
    const rplidarA2 = loadCatalogSpecFromDisk('rplidar_a2.rig.json');

    // Synced Mid-360 onto root Go2 matches front_camera hint with root_only: true
    const midOnGo2 = resolveMountPlacement(go2, mid360, { isRootTarget: true });
    expect(midOnGo2.parent).toBe('front_camera');
    expect(midOnGo2.xyz).toEqual([-0.072, 0, 0.095]);
    expect(midOnGo2.rpy_deg).toEqual([0, 60, 0]);
    expect(midOnGo2.mountName).toBe('lidar');

    // root_only: true hint does NOT trigger when target is a non-root sub-rig
    const midOnNestedFrontCam = resolveMountPlacement(go2, mid360, {
      preferredParent: 'front_camera',
      isRootTarget: false,
    });
    expect(midOnNestedFrontCam.parent).toBe('front_camera');
    expect(midOnNestedFrontCam.xyz).toEqual([0, 0, 0]);
    expect(midOnNestedFrontCam.rpy_deg).toEqual([0, 0, 0]);
    expect(midOnNestedFrontCam.matchedHint).toBeNull();
    expect(midOnNestedFrontCam.mountName).toBe('lidar');

    // Mid-360 onto Go2 Compute matches lidar_mount flush [0, 0, 0]
    const midOnCompute = resolveMountPlacement(go2Compute, mid360, { isRootTarget: false });
    expect(midOnCompute.parent).toBe('lidar_mount');
    expect(midOnCompute.xyz).toEqual([0, 0, 0]);
    expect(midOnCompute.rpy_deg).toEqual([0, 0, 0]);
    expect(midOnCompute.mountName).toBe('lidar');

    // ReSpeaker onto Go2 Compute matches top_mount flush [0, 0, 0]
    const respeakerOnCompute = resolveMountPlacement(go2Compute, respeaker, { isRootTarget: false });
    expect(respeakerOnCompute.parent).toBe('top_mount');
    expect(respeakerOnCompute.xyz).toEqual([0, 0, 0]);
    expect(respeakerOnCompute.rpy_deg).toEqual([0, 0, 0]);
    expect(respeakerOnCompute.mountName).toBe('respeaker');

    // Go2 Compute onto Go2 matches base flush [0, 0, 0] with mount_name 'compute'
    const computeOnGo2 = resolveMountPlacement(go2, go2Compute, { isRootTarget: true });
    expect(computeOnGo2.parent).toBe('base');
    expect(computeOnGo2.xyz).toEqual([0, 0, 0]);
    expect(computeOnGo2.mountName).toBe('compute');

    // Slamtec RPLIDAR A1 & A2 onto Rover match base_link with [0.08, 0, 0.14]
    const rplidarA1OnRover = resolveMountPlacement(rover, rplidarA1, { isRootTarget: true });
    expect(rplidarA1OnRover.parent).toBe('base_link');
    expect(rplidarA1OnRover.xyz).toEqual([0.08, 0, 0.14]);
    expect(rplidarA1OnRover.mountName).toBe('lidar');

    const rplidarA2OnRover = resolveMountPlacement(rover, rplidarA2, { isRootTarget: true });
    expect(rplidarA2OnRover.parent).toBe('base_link');
    expect(rplidarA2OnRover.xyz).toEqual([0.08, 0, 0.14]);
    expect(rplidarA2OnRover.mountName).toBe('lidar');

    // Slamtec RPLIDAR A1 onto Go2 Compute matches lidar_mount flush [0, 0, 0]
    const rplidarOnCompute = resolveMountPlacement(go2Compute, rplidarA1, { isRootTarget: false });
    expect(rplidarOnCompute.parent).toBe('lidar_mount');
    expect(rplidarOnCompute.xyz).toEqual([0, 0, 0]);
    expect(rplidarOnCompute.mountName).toBe('lidar');

    // Custom synthetic sensor + custom parent rig (zero hardcoded robot names)
    const customParent: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'skid_steer',
      root_link: 'hull',
      base: { kind: 'primitives', bodies: [], links: ['hull', 'mast_top'] },
      frames: [],
      mounts: [],
      links: ['hull', 'mast_top'],
    };
    const customSensor: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'thermal_pod',
      root_link: 'pod_base',
      base: { kind: 'primitives', bodies: [], links: ['pod_base'] },
      frames: [],
      mounts: [],
      default_mount_name: 'thermal',
      mount_hints: [
        {
          parent: 'mast_top',
          xyz: [0.04, 0, 0.12],
          rpy_deg: [0, -10, 0],
          mount_name: 'mast_thermal',
        },
      ],
    };
    const matched = resolveMountPlacement(customParent, customSensor, { isRootTarget: true });
    expect(matched.parent).toBe('mast_top');
    expect(matched.xyz).toEqual([0.04, 0, 0.12]);
    expect(matched.rpy_deg).toEqual([0, -10, 0]);
    expect(matched.mountName).toBe('mast_thermal');

    // Generic fallback when no mount_hints match any parent frame
    const unmatchedParent: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'arm_bot',
      root_link: 'base_pedestal',
      base: { kind: 'primitives', bodies: [], links: ['base_pedestal'] },
      frames: [],
      mounts: [],
      links: ['base_pedestal'],
    };
    const fallback = resolveMountPlacement(unmatchedParent, customSensor, { isRootTarget: true });
    expect(fallback.parent).toBe('base_pedestal');
    expect(fallback.xyz).toEqual([0, 0, 0]);
    expect(fallback.rpy_deg).toEqual([0, 0, 0]);
    expect(fallback.mountName).toBe('thermal');
    expect(fallback.matchedHint).toBeNull();

    // attachSubRig uses declarative default_mount_name when options.name is omitted
    const attached = attachSubRig(unmatchedParent, customSensor, { parent: 'base_pedestal' });
    expect(attached.mount.name).toBe('thermal');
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
    expect(code).toContain(
      'rig.attach(Mid360(), parent="lidar_bracket", name="lidar", transform=Transform.from_xyz(z=0.015) * Transform.from_rpy(pitch=60.0, degrees=True))',
    );
    // Deterministic across calls
    expect(generateRigPythonCode(composed)).toBe(code);
  });

  it('detaches and re-attaches built-in composite mounts when edited or removed on Go2WebRtcMid360 and Rover', () => {
    const go2Mid = loadCatalogSpecFromDisk('go2_webrtc_mid360.rig.json');
    const movedGo2Mid: RigSpec = structuredClone(go2Mid);
    movedGo2Mid.mounts[0]!.xyz = [-0.05, 0, 0.12];

    const movedCode = generateRigPythonCode(movedGo2Mid);
    expect(movedCode).not.toMatch(/\._\w+\(/);
    expect(movedCode).toContain('from pathlib import Path');
    expect(movedCode).toContain('from ribcage.msgs import Transform');
    expect(movedCode).toContain('from hardware.mid360.rig import Mid360');
    expect(movedCode).toContain('from rigs.go2_mid360 import Go2WebRtcMid360');
    expect(movedCode).toContain('rig = Go2WebRtcMid360()');
    expect(movedCode).toContain('rig.detach("mid360")');
    expect(movedCode).toContain(
      'rig.attach(Mid360(occlusion_path=Path("rigs/data/go2_mid360_occlusion.npz")), parent="front_camera", name="mid360", transform=Transform.from_xyz(x=-0.05, z=0.12) * Transform.from_rpy(pitch=60.0, degrees=True))',
    );

    const detachedGo2Mid = removeMount(go2Mid, 'mid360');
    expect(generateRigPythonCode(detachedGo2Mid)).toBe(
      'from rigs.go2_mid360 import Go2WebRtcMid360\n\nrig = Go2WebRtcMid360()\nrig.detach("mid360")\n',
    );

    const rover = loadCatalogSpecFromDisk('rover.rig.json');
    const movedRover: RigSpec = structuredClone(rover);
    movedRover.mounts[0]!.xyz = [0.1, 0, 0.2];
    const movedRoverCode = generateRigPythonCode(movedRover);
    expect(movedRoverCode).not.toMatch(/\._\w+\(/);
    expect(movedRoverCode).toContain('from rigs.rover import Lidar2D');
    expect(movedRoverCode).toContain('from rigs.rover import Rover');
    expect(movedRoverCode).toContain('rig = Rover()');
    expect(movedRoverCode).toContain('rig.detach("lidar")');
    expect(movedRoverCode).toContain(
      'rig.attach(Lidar2D(), parent="base_link", name="lidar", transform=Transform.from_xyz(x=0.1, z=0.2))',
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
    expect(primCode).toContain('mjcf="robots/custom_rover.xml"');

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
    expect(nestedCode).toContain('payload = Rover()');
    expect(nestedCode).toContain(
      'payload.attach(Mid360(), parent="base_link", name="top_mid360", transform=Transform.from_xyz(z=0.25))',
    );
    expect(nestedCode).toContain(
      'rig.attach(payload, parent="base", name="payload", transform=Transform.from_xyz(z=0.15))',
    );
  });

  it('emits clean from ribcage import robots Python for remote library robots, renames, and composed mounts (#386)', () => {
    const spotSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'spot',
      root_link: 'body',
      base: { kind: 'catalog', robot: 'spot' },
      python_attr: 'spot',
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(spotSpec)).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.spot)\n',
    );
    // Default robot_<attr> catalog id name omits redundant name=...
    expect(generateRigPythonCode({ ...spotSpec, name: 'robot_spot' })).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.spot)\n',
    );
    // Explicit user rename preserves name="..."
    expect(generateRigPythonCode({ ...spotSpec, name: 'spot_field' })).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.spot, name="spot_field")\n',
    );
    // URDF base carrying python_attr metadata resolves cleanly to robots.<attr>
    const ur5UrdfSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'ur5',
      root_link: 'base_link',
      base: { kind: 'urdf', path: 'https://raw.githubusercontent.com/example/ur5.urdf' },
      python_attr: 'ur5',
      frames: [],
      mounts: [],
    };
    expect(generateRigPythonCode(ur5UrdfSpec)).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.ur5)\n',
    );
    // Composed remote base (spot) + attached bundled sensor (Mid360) + attached robot arm (piper)
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');
    const piper = loadCatalogSpecFromDisk('piper.rig.json');
    const withLidar = attachSubRig(spotSpec, mid360, {
      name: 'lidar',
      parent: 'body',
      xyz: [0.1, 0, 0.2] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;
    const withArm = attachSubRig(withLidar, piper, {
      name: 'arm',
      parent: 'body',
      xyz: [0.25, 0, 0.15] as Vec3,
      rpy_deg: [0, 0, 0] as Vec3,
    }).spec;

    const composedCode = generateRigPythonCode(withArm);
    expect(composedCode).toContain('from ribcage import robots');
    expect(composedCode).toContain('import ribcage as rc');
    expect(composedCode).toContain('from hardware.mid360.rig import Mid360');
    expect(composedCode).toContain('rig = rc.Rig.from_urdf(robots.spot)');
    expect(composedCode).toContain('rig.attach(Mid360(), parent="body", name="lidar"');
    expect(composedCode).toContain(
      'rig.attach(rc.Rig.from_urdf(robots.piper), parent="body", name="arm"',
    );
  });

  it('emits idiomatic .add_optical_frame() and Transform.optical() in Python codegen (#468)', () => {
    const go2 = loadCatalogSpecFromDisk('go2_webrtc.rig.json');
    const mid360 = loadCatalogSpecFromDisk('mid360.rig.json');

    // 1. Default <parent>.optical emits .frame(parent).add_optical_frame() with NO Transform import
    const withOpt = addOpticalFrame(go2, { parent: 'front_camera' }).spec;
    const code1 = generateRigPythonCode(withOpt);
    expect(code1).toContain('rig.frame("front_camera").add_optical_frame()');
    expect(code1).not.toContain('from ribcage.msgs import Transform');
    expect(code1).not.toContain('.add_optical(');
    expect(code1).not.toContain('rig.add_frame("front_camera.optical"');

    // 2. Deduplicated <parent>.optical_2 emits .frame(parent).add_optical_frame(name="optical_2") without Transform import
    const withOpt2 = addOpticalFrame(withOpt, { parent: 'front_camera' }).spec;
    const code2 = generateRigPythonCode(withOpt2);
    expect(code2).toContain('rig.frame("front_camera").add_optical_frame()');
    expect(code2).toContain('rig.frame("front_camera").add_optical_frame(name="optical_2")');
    expect(code2).not.toContain('from ribcage.msgs import Transform');

    // 3. Arbitrary non-prefixed optical frame and dotted suffix fall back to add_frame(..., transform=Transform.optical())
    const withCustomNamed = addCustomFrame(go2, {
      name: 'cam_optical',
      parent: 'front_camera',
      xyz: [0, 0, 0],
      rpy_deg: [-90, 0, -90],
    }).spec;
    const withDottedSuffix = addCustomFrame(withCustomNamed, {
      name: 'front_camera.sub.optical',
      parent: 'front_camera',
      xyz: [0, 0, 0],
      rpy_deg: [-90, 0, -90],
    }).spec;
    const codeCustom = generateRigPythonCode(withDottedSuffix);
    expect(codeCustom).toContain('from ribcage.msgs import Transform');
    expect(codeCustom).toContain(
      'rig.add_frame("cam_optical", parent="front_camera", transform=Transform.optical())',
    );
    expect(codeCustom).toContain(
      'rig.add_frame("front_camera.sub.optical", parent="front_camera", transform=Transform.optical())',
    );

    // 4. Non-zero translation or non-optical rotation stays on add_frame(...)
    const withTranslatedOpt = addCustomFrame(go2, {
      name: 'front_camera.optical',
      parent: 'front_camera',
      xyz: [0.05, 0, 0],
      rpy_deg: [-90, 0, -90],
    }).spec;
    const codeTranslated = generateRigPythonCode(withTranslatedOpt);
    expect(codeTranslated).toContain('from ribcage.msgs import Transform');
    expect(codeTranslated).toContain(
      'rig.add_frame("front_camera.optical", parent="front_camera", transform=Transform.from_xyz(x=0.05) * Transform.optical())',
    );

    const withNonOptical = addCustomFrame(go2, {
      name: 'front_camera.optical',
      parent: 'front_camera',
      xyz: [0, 0, 0],
      rpy_deg: [-90.02, 0, -90],
    }).spec;
    const codeNonOptical = generateRigPythonCode(withNonOptical);
    expect(codeNonOptical).toContain('from ribcage.msgs import Transform');
    expect(codeNonOptical).toContain(
      'rig.add_frame("front_camera.optical", parent="front_camera", transform=Transform.from_rpy(roll=-90.02, yaw=-90.0, degrees=True))',
    );

    // 5. Floating-point tolerance, 360° angle wrap, and Euler dual [90, 180, 90] all match optical rotation
    expect(isOpticalRotationDeg([-90, 0, -90])).toBe(true);
    expect(isOpticalRotationDeg([-90.0004, 0.0002, -89.9996])).toBe(true);
    expect(isOpticalRotationDeg([270, 0, 270])).toBe(true);
    expect(isOpticalRotationDeg([90, 180, 90])).toBe(true);
    expect(isOpticalRotationDeg([-90, 0, -89.99])).toBe(false);
    expect(formatPythonTransformExpr([0, 0, 0], [-90, 0, -90])).toBe('Transform.optical()');

    const withJitter = addCustomFrame(go2, {
      name: 'front_camera.optical',
      parent: 'front_camera',
      xyz: [1e-7, -5e-7, 2e-7],
      rpy_deg: [270.0003, -0.0002, -89.9997],
    }).spec;
    const codeJitter = generateRigPythonCode(withJitter);
    expect(codeJitter).toContain('rig.frame("front_camera").add_optical_frame()');
    expect(codeJitter).not.toContain('from ribcage.msgs import Transform');

    // 6. Nested mounted sub-rig emits childVar.frame(...).add_optical_frame()
    const mounted = attachSubRig(go2, mid360, {
      name: 'lidar',
      parent: 'front_camera',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    }).spec;
    const nestedOpt = addOpticalFrameAtPath(mounted, ['lidar'], { parent: 'mid360_base' }).spec;
    const nestedCode = generateRigPythonCode(nestedOpt);
    expect(nestedCode).toContain('lidar = Mid360()');
    expect(nestedCode).toContain('lidar.frame("mid360_base").add_optical_frame()');
    expect(nestedCode).toContain('rig.attach(lidar, parent="front_camera", name="lidar")');
    expect(nestedCode).not.toContain('from ribcage.msgs import Transform');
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
    expect(fromApi.entries.length).toBe(
      sampleDoc.entries.length +
        BUILT_IN_COMPOSED_PRESETS.length +
        BUILT_IN_FIDUCIAL_ENTRIES.length,
    );
    expect(fromApi.entries.length).toBeGreaterThanOrEqual(110);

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

function makeMockStudioSpecs(): {
  catalog: {
    schema_version: string;
    entries: Array<{
      id: string;
      title: string;
      category: string;
      description: string;
      spec: string;
      glb: string;
      glb_bytes: number;
      link_count: number;
    }>;
  };
  specs: Record<string, RigSpec>;
} {
  const lidarSpec: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: 'mid360',
    root_link: 'mid360_base',
    base: {
      kind: 'primitives',
      links: ['mid360_base'],
      bodies: [
        {
          name: 'dome',
          link: 'mid360_base',
          shape: { kind: 'cylinder', radius: 0.04, height: 0.05 },
        },
      ],
    },
    frames: [],
    mounts: [],
  };

  const robotSpec: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base', 'front_camera'],
      bodies: [
        {
          name: 'torso',
          link: 'base',
          shape: { kind: 'box', size: [0.4, 0.2, 0.12] },
        },
      ],
      joints: [
        {
          name: 'j_cam',
          joint_type: 'fixed',
          parent: 'base',
          child: 'front_camera',
          xyz: [0.2, 0, 0.04],
          rpy_deg: [0, 0, 0],
        },
      ],
    },
    frames: [
      { name: 'lidar_bracket', parent: 'front_camera', xyz: [0, 0, 0.08], rpy_deg: [0, 0, 0] },
    ],
    mounts: [
      {
        name: 'lidar',
        parent: 'lidar_bracket',
        xyz: [0, 0, 0.02],
        rpy_deg: [0, 0, 0],
        rig: structuredClone(lidarSpec),
      },
    ],
  };

  return {
    catalog: {
      schema_version: 'ribcage.studio.catalog.v1',
      entries: [
        {
          id: 'go2_webrtc_mid360',
          title: 'Go2 + Mid-360',
          category: 'quadruped',
          description: 'Test quadruped rig',
          spec: 'go2_webrtc_mid360.rig.json',
          glb: '',
          glb_bytes: 1024,
          link_count: 2,
        },
        {
          id: 'mid360',
          title: 'Livox Mid-360',
          category: 'sensor',
          description: 'Test LiDAR sensor',
          spec: 'mid360.rig.json',
          glb: '',
          glb_bytes: 512,
          link_count: 1,
        },
      ],
    },
    specs: {
      'go2_webrtc_mid360.rig.json': robotSpec,
      'mid360.rig.json': lidarSpec,
    },
  };
}

async function flushStudioAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('StudioHistory & StudioApp Delete/Backspace, Empty Canvas, and Undo/Redo (#8042, #8067)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem('ribcage.studio.lastBuild.v1');
    document.body.innerHTML = '';
  });

  it('tracks multi-step undo, redo, and clears redo stack on new mutation', () => {
    const history = new StudioHistory();
    const { specs } = makeMockStudioSpecs();
    const baseSpec = specs['go2_webrtc_mid360.rig.json']!;
    const s0 = { spec: structuredClone(baseSpec), selection: null };
    const s1Spec = addCustomFrame(baseSpec, {
      name: 'aux_frame',
      parent: 'base',
      xyz: [0.1, 0, 0.1],
      rpy_deg: [0, 0, 0],
    }).spec;
    const s1 = { spec: s1Spec, selection: { kind: 'frame' as const, name: 'aux_frame' } };
    const s2 = { spec: null, selection: null };

    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);

    history.push(s0);
    history.push(s1);
    expect(history.canUndo).toBe(true);
    expect(history.undoCount).toBe(2);

    const undone1 = history.undo(s2);
    expect(undone1?.spec?.frames.some((f) => f.name === 'aux_frame')).toBe(true);
    expect(history.canRedo).toBe(true);

    const undone2 = history.undo(undone1!);
    expect(undone2?.spec?.frames.some((f) => f.name === 'aux_frame')).toBe(false);
    expect(history.canUndo).toBe(false);
    expect(history.redoCount).toBe(2);

    const redone1 = history.redo(undone2!);
    expect(redone1?.spec?.frames.some((f) => f.name === 'aux_frame')).toBe(true);
    expect(history.redoCount).toBe(1);

    // New mutation clears remaining redo entries
    history.push(redone1!);
    expect(history.canRedo).toBe(false);
    expect(history.redoCount).toBe(0);
  });

  it('supports Delete/Backspace on sub-rig, custom TF frame, root rig -> empty canvas + Catalog drop-to-load, input focus guard, and full Undo/Redo with toolbar buttons', async () => {
    const mockData = makeMockStudioSpecs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/api/catalog') || url.endsWith('catalog.json')) {
          return new Response(JSON.stringify(mockData.catalog), { status: 200 });
        }
        const key = Object.keys(mockData.specs).find((k) => url.endsWith(k));
        if (key) {
          return new Response(JSON.stringify(mockData.specs[key]), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { initialRigId: 'go2_webrtc_mid360' });
    await flushStudioAsync();

    const undoBtn = root.querySelector<HTMLButtonElement>('button[data-action="undo"]')!;
    const redoBtn = root.querySelector<HTMLButtonElement>('button[data-action="redo"]')!;
    const emptyHint = root.querySelector<HTMLElement>('[data-empty-canvas-hint]')!;
    const viewportStage = root.querySelector<HTMLElement>('.studio-viewport-stage')!;

    expect(undoBtn).not.toBeNull();
    expect(redoBtn).not.toBeNull();
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);
    expect(app.getSpec()?.name).toBe('go2');
    expect(app.getSpec()?.mounts).toHaveLength(1);
    expect(emptyHint.classList.contains('is-visible')).toBe(false);

    // 1. Editable input-focus guard: Delete and Ctrl+Z inside <input> must NOT mutate scene
    const appInternal = app as unknown as {
      select: (s: { kind: 'mount'; name: string; mountPath: string[] } | { kind: 'frame'; name: string } | { kind: 'link'; name: string; rigPath?: string[] } | null) => void;
      handleLiveViewportTransform: (sel: { kind: 'frame'; name: string }, xyz: [number, number, number], rpy: [number, number, number]) => void;
      handleCommitViewportTransform: (sel: { kind: 'frame'; name: string }, xyz: [number, number, number], rpy: [number, number, number]) => void;
      handleAddCustomFrame: (parentName?: string, rigPath?: string[]) => void;
    };

    appInternal.select({ kind: 'mount', name: 'lidar', mountPath: ['lidar'] });
    const guardInput = document.createElement('input');
    document.body.appendChild(guardInput);
    guardInput.focus();
    guardInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(1);
    guardInput.remove();

    // 2. Delete on selected mounted sub-rig removes that sub-rig
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(0);
    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(true);

    // 3. Undo restores the deleted sub-rig; Redo deletes it again
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(1);
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);

    // Clicking toolbar REDO button deletes it again
    redoBtn.click();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(0);

    // Undo once more so we also verify deleting a sub-rig via its selected link (`kind === 'link'` with rigPath)
    undoBtn.click();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(1);
    appInternal.select({ kind: 'link', name: 'mid360_base', rigPath: ['lidar'] });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.mounts).toHaveLength(0);

    // 4. Add custom TF frame + Gizmo live drag (multiple frames) + single commit = ONE undo step
    appInternal.handleAddCustomFrame('base', []);
    const addedFrameName = app.getSelection()!.name;
    expect(app.getSpec()?.frames.some((f) => f.name === addedFrameName)).toBe(true);

    const frameSel = { kind: 'frame' as const, name: addedFrameName };
    appInternal.handleLiveViewportTransform(frameSel, [0.1, 0, 0.06], [0, 0, 0]);
    appInternal.handleLiveViewportTransform(frameSel, [0.2, 0, 0.06], [0, 0, 0]);
    appInternal.handleCommitViewportTransform(frameSel, [0.3, 0, 0.06], [0, 0, 0]);
    expect(app.getSpec()?.frames.find((f) => f.name === addedFrameName)?.xyz).toEqual([0.3, 0, 0.06]);

    // Single Ctrl+Z reverts the ENTIRE gizmo drag back to [0, 0, 0.06] in one step!
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.frames.find((f) => f.name === addedFrameName)?.xyz).toEqual([0, 0, 0.06]);

    // Ctrl+Shift+Z redoes the gizmo commit cleanly
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true }),
    );
    await flushStudioAsync();
    expect(app.getSpec()?.frames.find((f) => f.name === addedFrameName)?.xyz).toEqual([0.3, 0, 0.06]);

    // 5. Backspace on selected custom TF frame deletes that frame
    appInternal.select(frameSel);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.frames.some((f) => f.name === addedFrameName)).toBe(false);

    // 6. Delete on selected root rig link clears scene to Empty Canvas
    appInternal.select({ kind: 'link', name: 'base' });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()).toBeNull();
    expect(app.getSelection()).toBeNull();
    expect(emptyHint.classList.contains('is-visible')).toBe(true);

    // 7. Dropping any rig from Catalog onto Empty Canvas loads it as new root rig!
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        getData: (mime: string) => (mime === STUDIO_CATALOG_MIME ? 'mid360' : ''),
        types: [STUDIO_CATALOG_MIME],
      },
    });
    viewportStage.dispatchEvent(dropEvent);
    await flushStudioAsync();
    expect(app.getSpec()?.name).toBe('mid360');
    expect(emptyHint.classList.contains('is-visible')).toBe(false);
    expect(redoBtn.disabled).toBe(true); // new mutation cleared redo stack

    // 8. Undo returns to empty canvas; Undo again restores `go2`!
    undoBtn.click();
    await flushStudioAsync();
    expect(app.getSpec()).toBeNull();
    expect(emptyHint.classList.contains('is-visible')).toBe(true);

    undoBtn.click();
    await flushStudioAsync();
    expect(app.getSpec()?.name).toBe('go2');
    expect(emptyHint.classList.contains('is-visible')).toBe(false);

    app.destroy();
  });

  it('resolves cross-rig TF selections (mounted root TF & host link TF with 1 or >1 mounts) to full mount movement controls + viewport style switcher persistence (#371)', async () => {
    window.localStorage.removeItem('ribcage.studio.renderStyle');

    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const composedSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      links: ['base', 'front_camera'],
      base: {
        kind: 'primitives',
        links: ['base', 'front_camera'],
        joints: [
          {
            name: 'front_cam_joint',
            parent: 'base',
            child: 'front_camera',
            joint_type: 'fixed',
            xyz: [0.32, 0, 0.04],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          { name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.5, 0.25, 0.16] } },
        ],
      },
      frames: [],
      mounts: [
        {
          name: 'lidar',
          parent: 'front_camera',
          xyz: [0.05, 0, 0.08],
          rpy_deg: [0, 0, 0],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'mid360',
            root_link: 'mid360_base',
            links: ['mid360_base'],
            base: {
              kind: 'primitives',
              links: ['mid360_base'],
              bodies: [
                {
                  name: 'lidar_body',
                  link: 'mid360_base',
                  shape: { kind: 'cylinder', radius: 0.035, height: 0.06 },
                },
              ],
            },
            frames: [],
            mounts: [],
          },
        },
      ],
    };

    const app = new RibcageStudioApp(rootEl, { initialTheme: 'dark' });
    await flushStudioAsync();

    const appInternal = app as unknown as {
      spec: RigSpec | null;
      select: (sel: unknown) => void;
      viewport: {
        setSpec: (spec: RigSpec, opts?: { selection?: null }) => Promise<void>;
        getEditableSelectionTarget: () => unknown;
      };
    };

    appInternal.spec = structuredClone(composedSpec);
    await appInternal.viewport.setSpec(appInternal.spec, { selection: null });

    // 1. Selecting mounted sub-rig's root link TF (`mid360_base` on `rigPath: ['lidar']`)
    //    resolves directly to `{ kind: 'mount', name: 'lidar', mountPath: ['lidar'] }` with full mount controls!
    appInternal.select({ kind: 'link', name: 'mid360_base', rigPath: ['lidar'] });
    expect(app.getSelection()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['lidar'],
    });
    expect(appInternal.viewport.getEditableSelectionTarget()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['lidar'],
    });
    expect(rootEl.textContent).toContain('Mount Name');
    expect(rootEl.textContent).toContain('Parent Link / TF Frame');
    expect(rootEl.textContent).toContain('Re-Connect Wire');
    expect(rootEl.textContent).toContain('Detach Mount');

    // 2. Selecting host link TF (`front_camera`) with 1 mounted child rig (`lidar`)
    //    attaches gizmo to `lidar`, shows full mount movement controls, AND keeps host link actions accessible!
    appInternal.select({ kind: 'link', name: 'front_camera' });
    expect(app.getSelection()).toEqual({ kind: 'link', name: 'front_camera' });
    expect(appInternal.viewport.getEditableSelectionTarget()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['lidar'],
    });
    expect(rootEl.querySelector('[data-host-link-mount-note="true"]')).not.toBeNull();
    expect(rootEl.textContent).toContain('Mount Name');
    expect(rootEl.textContent).toContain('Translation XYZ');
    expect(rootEl.textContent).toContain('Detach Mount');

    const hostActions = rootEl.querySelector('[data-host-link-actions="true"]');
    expect(hostActions).not.toBeNull();
    expect(hostActions!.textContent).toContain('+ Add TF Frame');
    expect(hostActions!.textContent).toContain('Connect Wire');

    // Editing the X coordinate input while `front_camera` is selected moves `lidar`!
    const numInputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    expect(numInputs.length).toBe(6);
    numInputs[0]!.value = '0.12';
    numInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(app.getSpec()!.mounts[0]!.xyz[0]).toBeCloseTo(0.12, 5);

    // 3. When >1 child mounts are attached to the same host link (`front_camera`),
    //    Inspector renders a connected-mount pill switcher so the user can switch which mount is controlled!
    const multiSpec = structuredClone(app.getSpec()!);
    multiSpec.mounts.push({
      name: 'aux_cam',
      parent: 'front_camera',
      xyz: [0.02, 0.08, 0.04],
      rpy_deg: [0, 0, 15],
      rig: {
        schema_version: 'rig.spec.v1',
        name: 'cam',
        root_link: 'cam_base',
        links: ['cam_base'],
        base: {
          kind: 'primitives',
          links: ['cam_base'],
          bodies: [{ name: 'cam_box', link: 'cam_base', shape: { kind: 'box', size: [0.04, 0.04, 0.04] } }],
        },
        frames: [],
        mounts: [],
      },
    });
    appInternal.spec = multiSpec;
    await appInternal.viewport.setSpec(multiSpec, { selection: null });
    appInternal.select({ kind: 'link', name: 'front_camera' });

    const pillBar = rootEl.querySelector('[data-connected-mount-pills="true"]');
    expect(pillBar).not.toBeNull();
    const lidarPill = pillBar!.querySelector<HTMLButtonElement>('[data-connected-mount="lidar"]')!;
    const auxPill = pillBar!.querySelector<HTMLButtonElement>('[data-connected-mount="aux_cam"]')!;
    expect(lidarPill.getAttribute('aria-pressed')).toBe('true');
    expect(auxPill.getAttribute('aria-pressed')).toBe('false');
    expect(appInternal.viewport.getEditableSelectionTarget()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['lidar'],
    });

    // Clicking the second mount pill switches active gizmo & numeric inputs to `aux_cam`
    auxPill.click();
    expect(appInternal.viewport.getEditableSelectionTarget()).toEqual({
      kind: 'mount',
      name: 'aux_cam',
      mountPath: ['aux_cam'],
    });
    const refreshedInputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    expect(parseFloat(refreshedInputs[1]!.value)).toBeCloseTo(0.08, 3);
    expect(rootEl.querySelector('[data-host-link-actions="true"]')).not.toBeNull();

    // 4. Catalog cards have draggable=false (pointer-event dragging) and synthetic dragstart uses a 1x1 transparent GIF HTMLImageElement
    const catalogCard = rootEl.querySelector<HTMLElement>('.studio-catalog-card');
    expect(catalogCard).not.toBeNull();
    expect(catalogCard!.draggable).toBe(false);
    const setDragImageSpy = vi.fn();
    const dragStartEv = new Event('dragstart', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dragStartEv, 'dataTransfer', {
      value: {
        setData: vi.fn(),
        setDragImage: setDragImageSpy,
        effectAllowed: '',
      },
    });
    catalogCard!.dispatchEvent(dragStartEv);
    expect(setDragImageSpy).toHaveBeenCalledTimes(1);
    const [dragImgEl, offsetX, offsetY] = setDragImageSpy.mock.calls[0]!;
    expect(dragImgEl).toBeInstanceOf(HTMLImageElement);
    expect((dragImgEl as HTMLImageElement).width).toBe(1);
    expect((dragImgEl as HTMLImageElement).height).toBe(1);
    expect((dragImgEl as HTMLImageElement).src).toContain('data:image/gif;base64,');
    expect(offsetX).toBe(0);
    expect(offsetY).toBe(0);

    // 5. Viewport style switcher (`Shaded | CAD | Muted | Wireframe`) defaults to CAD, switches & persists to localStorage
    expect(app.getRenderStyle()).toBe('cad');
    const styleToggle = rootEl.querySelector('[data-render-style-toggle="true"]')!;
    expect(styleToggle).not.toBeNull();
    const styleBtns = Array.from(styleToggle.querySelectorAll<HTMLButtonElement>('button'));
    expect(styleBtns.map((b) => b.getAttribute('data-render-style'))).toEqual([
      'shaded',
      'cad',
      'muted',
      'wireframe',
    ]);
    expect(styleBtns.map((b) => b.textContent?.trim())).toEqual([
      'Shaded',
      'CAD',
      'Muted',
      'Wireframe',
    ]);
    const shadedBtn = styleToggle.querySelector<HTMLButtonElement>('[data-render-style="shaded"]')!;
    shadedBtn.click();
    expect(app.getRenderStyle()).toBe('shaded');
    expect(shadedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem('ribcage.studio.renderStyle')).toBe('shaded');

    app.destroy();
    rootEl.remove();

    // New app instance without initialRenderStyle restores persisted 'shaded' (and legacy 'crisp'/'rim' map to 'muted')
    const rootEl2 = document.createElement('div');
    document.body.appendChild(rootEl2);
    const app2 = new RibcageStudioApp(rootEl2, { initialTheme: 'dark' });
    await flushStudioAsync();
    expect(app2.getRenderStyle()).toBe('shaded');
    app2.destroy();
    rootEl2.remove();

    window.localStorage.setItem('ribcage.studio.renderStyle', 'rim');
    const rootEl3 = document.createElement('div');
    document.body.appendChild(rootEl3);
    const app3 = new RibcageStudioApp(rootEl3, { initialTheme: 'dark' });
    await flushStudioAsync();
    expect(app3.getRenderStyle()).toBe('muted');
    app3.destroy();
    rootEl3.remove();
    window.localStorage.removeItem('ribcage.studio.renderStyle');
  });

  it('restyles TransformControls rotate gizmo into sleek RGB quarter-arcs with dual arrowheads and no E/XYZE rings', () => {
    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
    camera.position.set(1.5, 1.2, 1.5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const canvas = document.createElement('canvas');
    const controls = new TransformControls(camera, canvas);
    restyleRotateGizmo(controls);
    controls.setMode('rotate');
    controls.setSpace('local');

    const scene = new THREE.Scene();
    const anchor = new THREE.Object3D();
    scene.add(anchor);
    scene.add(controls.getHelper());
    controls.attach(anchor);
    scene.updateMatrixWorld(true);

    const gizmoRoot = (
      controls as unknown as {
        _gizmo: {
          gizmo: Record<string, THREE.Object3D>;
          picker: Record<string, THREE.Object3D>;
        };
      }
    )._gizmo;

    const rotateChildren = gizmoRoot.gizmo['rotate']!.children as THREE.Mesh[];
    const pickerChildren = gizmoRoot.picker['rotate']!.children as THREE.Mesh[];

    // Zero E / XYZE clutter rings in either visual gizmo or hit picker
    expect(rotateChildren.some((c) => c.name === 'E' || c.name === 'XYZE')).toBe(false);
    expect(pickerChildren.some((c) => c.name === 'E' || c.name === 'XYZE')).toBe(false);

    // Exactly 3 handles per axis (1 curved quarter-arc + 2 tangent arrowheads) = 9 visual meshes
    expect(rotateChildren.length).toBe(9);
    expect(pickerChildren.length).toBe(3);

    for (const axis of ['X', 'Y', 'Z'] as const) {
      const axisMeshes = rotateChildren.filter((c) => c.name === axis);
      expect(axisMeshes.length).toBe(3);
      const roles = axisMeshes.map((m) => m.userData.gizmoRole).sort();
      expect(roles).toEqual(['rotate_arc', 'rotate_arrow_neg', 'rotate_arrow_pos']);

      // All parts of an axis share its TransformControls material so hover highlighting works seamlessly
      const mat = axisMeshes[0]!.material;
      for (const m of axisMeshes) {
        expect(m.material).toBe(mat);
      }

      // Arc geometry sits strictly in the camera-facing quadrant (not a 360 deg full circle)
      const arcMesh = axisMeshes.find((m) => m.userData.gizmoRole === 'rotate_arc')!;
      arcMesh.geometry.computeBoundingBox();
      const bbox = arcMesh.geometry.boundingBox!;
      if (axis === 'X' || axis === 'Y') {
        expect(bbox.min.z).toBeGreaterThan(0.25);
      } else {
        expect(bbox.min.x).toBeGreaterThan(0.25);
      }

      // Matching quarter-arc hit picker exists for this axis
      const pickerMesh = pickerChildren.find((c) => c.name === axis)!;
      expect(pickerMesh).toBeDefined();
      expect(pickerMesh.userData.gizmoRole).toBe('rotate_picker');
    }

    // Exercise updateMatrixWorld() after restyle to verify zero runtime errors with TransformControls highlight logic
    controls.axis = 'Y';
    scene.updateMatrixWorld(true);
    expect(rotateChildren.every((c) => c.visible)).toBe(true);

    controls.dispose();
  });

  it('shows the floating 3D inline TF pill for mount selections with Reconnect, +, wire handle, and detach × (#374)', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const composedSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      links: ['base', 'front_camera'],
      base: {
        kind: 'primitives',
        links: ['base', 'front_camera'],
        joints: [
          {
            name: 'front_cam_joint',
            parent: 'base',
            child: 'front_camera',
            joint_type: 'fixed',
            xyz: [0.32, 0, 0.04],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          { name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.5, 0.25, 0.16] } },
        ],
      },
      frames: [],
      mounts: [
        {
          name: 'go2_compute',
          parent: 'base',
          xyz: [0, 0, 0.1],
          rpy_deg: [0, 0, 0],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'go2_compute',
            root_link: 'go2_compute_base',
            links: ['go2_compute_base', 'lidar_mount'],
            base: {
              kind: 'primitives',
              links: ['go2_compute_base', 'lidar_mount'],
              joints: [
                {
                  name: 'lidar_mount_joint',
                  parent: 'go2_compute_base',
                  child: 'lidar_mount',
                  joint_type: 'fixed',
                  xyz: [0.15, 0, 0.06],
                  rpy_deg: [0, 0, 0],
                },
              ],
              bodies: [
                {
                  name: 'cage',
                  link: 'go2_compute_base',
                  shape: { kind: 'box', size: [0.22, 0.16, 0.08] },
                },
              ],
            },
            frames: [],
            mounts: [
              {
                name: 'lidar',
                parent: 'lidar_mount',
                xyz: [0, 0, 0],
                rpy_deg: [0, 0, 0],
                rig: {
                  schema_version: 'rig.spec.v1',
                  name: 'mid360',
                  root_link: 'mid360_base',
                  links: ['mid360_base'],
                  base: {
                    kind: 'primitives',
                    links: ['mid360_base'],
                    bodies: [
                      {
                        name: 'lidar_body',
                        link: 'mid360_base',
                        shape: { kind: 'cylinder', radius: 0.035, height: 0.06 },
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

    const app = new RibcageStudioApp(rootEl, { initialTheme: 'dark' });
    await flushStudioAsync();

    // Give the viewport canvas a realistic DOMRect so projectToStage & updateFramePillOverlay run in jsdom
    const canvasEl = rootEl.querySelector<HTMLCanvasElement>('.studio-viewport-canvas')!;
    expect(canvasEl).not.toBeNull();
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    } as DOMRect);

    const appInternal = app as unknown as {
      spec: RigSpec | null;
      select: (sel: unknown) => void;
      viewport: {
        setSpec: (spec: RigSpec, opts?: { selection?: null }) => Promise<void>;
        isWireConnectActive: () => boolean;
        commitWireConnect: (sourceFrameId: string, targetFrameId: string) => void;
      };
    };

    appInternal.spec = structuredClone(composedSpec);
    await appInternal.viewport.setSpec(appInternal.spec, { selection: null });

    const pillEl = rootEl.querySelector<HTMLElement>('[data-frame-pill="true"]')!;
    expect(pillEl).not.toBeNull();
    expect(pillEl.style.display).toBe('none');

    // 1. Selecting a root link shows `Connect` and no delete button
    appInternal.select({ kind: 'link', name: 'front_camera' });
    expect(pillEl.style.display).not.toBe('none');
    expect(pillEl.querySelector('.studio-frame-pill-name')?.textContent).toBe('front_camera');
    expect(pillEl.querySelector('[data-pill-connect="true"]')?.textContent).toBe('Connect');
    expect(pillEl.querySelector('[data-pill-delete="true"]')).toBeNull();

    // 2. Selecting the nested mounted sub-rig's connecting root TF (`mid360_base`) resolves to
    //    `kind === 'mount'` AND keeps the floating 3D inline pill visible with mount actions
    appInternal.select({ kind: 'link', name: 'mid360_base', rigPath: ['go2_compute', 'lidar'] });
    expect(app.getSelection()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['go2_compute', 'lidar'],
    });
    expect(pillEl.style.display).not.toBe('none');
    expect(pillEl.getAttribute('data-frame-id')).toBe('go2_compute/lidar::mid360_base');
    expect(pillEl.querySelector('.studio-frame-pill-name')?.textContent).toBe(
      'go2_compute.lidar.mid360_base',
    );
    expect(pillEl.querySelector('[data-wire-handle="true"]')).not.toBeNull();
    expect(pillEl.querySelector('[data-pill-add="true"]')).not.toBeNull();

    const reconnectBtn = pillEl.querySelector<HTMLButtonElement>('[data-pill-connect="true"]')!;
    expect(reconnectBtn).not.toBeNull();
    expect(reconnectBtn.textContent).toBe('Reconnect');

    const detachBtn = pillEl.querySelector<HTMLButtonElement>('[data-pill-delete="true"]')!;
    expect(detachBtn).not.toBeNull();

    // 3. Clicking `Reconnect` starts wire-connect mode and toggles button label to `Esc`; clicking again cancels
    reconnectBtn.click();
    expect(appInternal.viewport.isWireConnectActive()).toBe(true);
    expect(pillEl.querySelector('[data-pill-connect="true"]')?.textContent).toBe('Esc');

    pillEl.querySelector<HTMLButtonElement>('[data-pill-connect="true"]')!.click();
    expect(appInternal.viewport.isWireConnectActive()).toBe(false);
    expect(pillEl.querySelector('[data-pill-connect="true"]')?.textContent).toBe('Reconnect');

    // 4. End-to-end wire reconnect from mounted sub-rig's root TF onto root `front_camera` reparents cleanly
    pillEl.querySelector<HTMLButtonElement>('[data-pill-connect="true"]')!.click();
    expect(appInternal.viewport.isWireConnectActive()).toBe(true);
    appInternal.viewport.commitWireConnect('go2_compute/lidar::mid360_base', '::front_camera');
    await flushStudioAsync();
    expect(appInternal.viewport.isWireConnectActive()).toBe(false);
    expect(app.getSpec()!.mounts.some((m) => m.name === 'lidar' && m.parent === 'front_camera')).toBe(
      true,
    );
    expect(app.getSelection()).toEqual({
      kind: 'mount',
      name: 'lidar',
      mountPath: ['lidar'],
    });
    expect(pillEl.style.display).not.toBe('none');
    expect(pillEl.querySelector('.studio-frame-pill-name')?.textContent).toBe('lidar.mid360_base');
    expect(pillEl.querySelector('[data-pill-connect="true"]')?.textContent).toBe('Reconnect');

    // 5. Clicking `+` on the mount pill adds a child custom TF frame parented to `mid360_base` on `lidar`
    pillEl.querySelector<HTMLButtonElement>('[data-pill-add="true"]')!.click();
    const lidarMountAfterAdd = app.getSpec()!.mounts.find((m) => m.name === 'lidar')!;
    expect(lidarMountAfterAdd.rig.frames.length).toBe(1);
    expect(lidarMountAfterAdd.rig.frames[0]!.parent).toBe('mid360_base');

    // 6. Reselecting the mount and clicking `×` detaches the mount cleanly and hides the pill
    appInternal.select({ kind: 'mount', name: 'lidar', mountPath: ['lidar'] });
    expect(pillEl.style.display).not.toBe('none');
    pillEl.querySelector<HTMLButtonElement>('[data-pill-delete="true"]')!.click();
    await flushStudioAsync();
    expect(app.getSpec()!.mounts.some((m) => m.name === 'lidar')).toBe(false);
    expect(app.getSelection()).toBeNull();
    expect(pillEl.style.display).toBe('none');

    app.destroy();
    rootEl.remove();
  });

  it('opens EXPORT URDF modal, toggles STL/GLB format live, copies XML, downloads .urdf and .zip, and closes cleanly (#377)', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const mockUrdf = `<?xml version="1.0"?>
<robot name="go2">
  <link name="base">
    <inertial>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <mass value="6.0"/>
      <inertia ixx="0.02" ixy="0" ixz="0" iyy="0.08" iyz="0" izz="0.09"/>
    </inertial>
    <visual>
      <geometry><mesh filename="meshes/trunk.stl"/></geometry>
    </visual>
    <collision>
      <geometry><mesh filename="meshes/trunk.stl"/></geometry>
    </collision>
  </link>
  <link name="hip"/>
  <joint name="hip_joint" type="revolute">
    <parent link="base"/>
    <child link="hip"/>
    <origin xyz="0.2 0 0" rpy="0 0 0"/>
    <axis xyz="1 0 0"/>
    <limit lower="-1" upper="1" effort="20" velocity="10"/>
  </joint>
</robot>`;

    const fakeStl = new Uint8Array(84 + 50);
    new DataView(fakeStl.buffer).setUint32(80, 1, true);
    let failMeshFetch = false;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/catalog')) {
        return new Response(
          JSON.stringify({
            schema_version: 'rig.spec.v1',
            entries: [
              {
                id: 'go2',
                title: 'Unitree Go2',
                category: 'quadruped',
                description: 'Go2 test',
                spec: '/api/specs/go2.rig.json',
                glb: '/api/meshes/go2.glb',
                glb_bytes: 1200,
                source_hash: 'a'.repeat(64),
                link_count: 2,
                mount_count: 0,
                urdf: '/api/urdf/go2.urdf',
                urdf_meshes: { 'meshes/trunk.stl': '/api/meshes/trunk.stl' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/specs/go2.rig.json')) {
        const spec: RigSpec = {
          schema_version: 'rig.spec.v1',
          name: 'go2',
          root_link: 'base',
          base: { kind: 'catalog', robot: 'go2' },
          links: ['base', 'hip'],
          frames: [{ name: 'top_deck', parent: 'base', xyz: [0, 0, 0.1], rpy_deg: [0, 0, 0] }],
          mounts: [
            {
              name: 'sensor_pod',
              parent: 'top_deck',
              xyz: [0.05, 0, 0.02],
              rpy_deg: [0, 0, 0],
              rig: {
                schema_version: 'rig.spec.v1',
                name: 'sensor_pod',
                root_link: 'pod_base',
                base: { kind: 'preset', ref: 'hardware.pod:Pod' },
                frames: [],
                mounts: [],
                assets: {
                  glb: '/api/meshes/pod.glb',
                  coordinate_system: 'gltf_y_up',
                },
              },
            },
          ],
          assets: {
            glb: '/api/meshes/go2.glb',
            coordinate_system: 'gltf_y_up',
          },
        };
        return new Response(JSON.stringify(spec), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/urdf/go2.urdf')) {
        return new Response(mockUrdf, { status: 200 });
      }
      if (url.includes('/api/meshes/trunk.stl')) {
        if (failMeshFetch) {
          return new Response('Upstream error', { status: 502 });
        }
        return new Response(fakeStl, { status: 200 });
      }
      if (url.includes('/api/meshes/pod.glb')) {
        if (failMeshFetch) {
          return new Response('Upstream error', { status: 502 });
        }
        return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const clipboardWrite = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWrite },
      configurable: true,
    });

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:urdf-test');
    URL.revokeObjectURL = vi.fn();
    const downloadedNames: string[] = [];
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloadedNames.push(this.download);
      });

    try {
      const app = new RibcageStudioApp(rootEl, {
        initialTheme: 'dark',
        initialRigId: 'go2',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      await flushStudioAsync();
      await flushStudioAsync();

      // Toolbar button exists right next to Export .rig.json and is enabled
      const exportUrdfBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="export-urdf"]')!;
      expect(exportUrdfBtn).not.toBeNull();
      expect(exportUrdfBtn.disabled).toBe(false);

      exportUrdfBtn.click();
      await flushStudioAsync();
      await flushStudioAsync();

      const modal = rootEl.querySelector<HTMLElement>('[data-modal="urdf"]')!;
      expect(modal).not.toBeNull();

      // Summary displays links, joints, actuated, inertials, collisions, meshes
      const summaryText = modal.querySelector('.studio-urdf-summary-line')?.textContent ?? '';
      expect(summaryText).toContain('4 links');
      expect(summaryText).toContain('3 joints');
      expect(summaryText).toContain('1 actuated');
      expect(summaryText).toContain('2 inertials');
      expect(summaryText).toContain('2 collisions');
      expect(summaryText).toContain('2 meshes');

      // Synthesized rig notice lists offline `sensor_pod`
      const synthNote = modal.querySelector<HTMLElement>('.studio-urdf-synth-note')!;
      expect(synthNote.textContent).toContain('sensor_pod');

      // Default format is STL: GLB-only pod mesh rewritten to .stl in XML preview
      const codeEl = modal.querySelector('.studio-urdf-code code')!;
      expect(codeEl.textContent).toContain('meshes/trunk.stl');
      expect(codeEl.textContent).toContain('meshes/sensor_pod__pod.stl');

      // Toggle to GLB format updates XML preview & active state live
      const glbBtn = modal.querySelector<HTMLButtonElement>('[data-urdf-format="glb"]')!;
      glbBtn.click();
      expect(glbBtn.getAttribute('aria-pressed')).toBe('true');
      expect(codeEl.textContent).toContain('meshes/sensor_pod__pod.glb');
      expect(codeEl.textContent).toContain('meshes/trunk.stl');

      // Copy XML copies current XML to clipboard
      const copyBtn = modal.querySelector<HTMLButtonElement>('[data-action="urdf-copy-xml"]')!;
      copyBtn.click();
      await flushStudioAsync();
      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      expect(clipboardWrite.mock.calls[0]?.[0]).toContain('<robot name="go2">');
      expect(copyBtn.textContent).toBe('COPIED ✓');

      // Download .urdf triggers `<name>.urdf`
      const dlUrdfBtn = modal.querySelector<HTMLButtonElement>('[data-action="urdf-download-xml"]')!;
      dlUrdfBtn.click();
      expect(downloadedNames).toContain('go2.urdf');

      // Download .zip (in GLB mode so pod.glb bundles directly) triggers `<name>.zip`
      const dlZipBtn = modal.querySelector<HTMLButtonElement>('[data-action="urdf-download-zip"]')!;
      dlZipBtn.click();
      await flushStudioAsync();
      await flushStudioAsync();
      expect(downloadedNames).toContain('go2.zip');

      // Failed mesh fetch surfaces clear error banner inside modal
      failMeshFetch = true;
      dlZipBtn.click();
      await flushStudioAsync();
      await flushStudioAsync();
      const errBanner = modal.querySelector('.studio-error-note');
      expect(errBanner).not.toBeNull();
      expect(errBanner?.textContent).toContain('HTTP 502');

      // Dismissible via Escape
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(rootEl.querySelector('[data-modal="urdf"]')).toBeNull();

      // Reopen and dismiss via Close (×) button
      exportUrdfBtn.click();
      await flushStudioAsync();
      expect(rootEl.querySelector('[data-modal="urdf"]')).not.toBeNull();
      rootEl.querySelector<HTMLButtonElement>('[data-action="modal-close"]')!.click();
      expect(rootEl.querySelector('[data-modal="urdf"]')).toBeNull();

      // Reopen and dismiss via backdrop click
      exportUrdfBtn.click();
      await flushStudioAsync();
      const backdrop = rootEl.querySelector<HTMLElement>('.studio-modal-backdrop')!;
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(rootEl.querySelector('[data-modal="urdf"]')).toBeNull();

      app.destroy();
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      anchorClickSpy.mockRestore();
      rootEl.remove();
    }
  });

  it('pointer-drags catalog cards without HTML card ghost and renders live 3D preview mesh with flush snap, Escape cancel, async hot-swap, empty canvas, and HTML5 fallback (#380)', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const mockRect: DOMRect = {
      x: 300,
      y: 40,
      left: 300,
      top: 40,
      right: 1100,
      bottom: 640,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };

    const go2BaseSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: {
        kind: 'primitives',
        bodies: [{ name: 'torso', link: 'base', shape: { kind: 'box', size: [0.36, 0.18, 0.12] } }],
      },
      frames: [{ name: 'lidar_mount', parent: 'base', xyz: [0.16, 0, 0.08], rpy_deg: [0, 45, 0] }],
      mounts: [],
      drivers: {},
      links: ['base'],
    };

    const mid360Spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mid360',
      root_link: 'mid360_base',
      base: {
        kind: 'primitives',
        bodies: [
          {
            name: 'housing',
            link: 'mid360_base',
            shape: { kind: 'cylinder', radius: 0.035, height: 0.06 },
          },
        ],
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['mid360_base'],
    };

    const slowPodSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'slow_pod',
      root_link: 'pod_base',
      base: {
        kind: 'primitives',
        bodies: [{ name: 'pod_body', link: 'pod_base', shape: { kind: 'box', size: [0.12, 0.08, 0.04] } }],
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['pod_base'],
    };

    let resolveSlowSpec: ((res: Response) => void) | null = null;
    const mockCatalog = {
      schema_version: 'ribcage.studio.catalog.v1',
      entries: [
        {
          id: 'go2',
          title: 'Unitree Go2',
          category: 'quadruped',
          description: 'Quadruped base',
          spec: 'go2.rig.json',
          link_count: 1,
          mount_count: 0,
        },
        {
          id: 'mid360',
          title: 'Livox Mid-360',
          category: 'sensor',
          description: '3D LiDAR',
          spec: 'mid360.rig.json',
          link_count: 1,
          mount_count: 0,
          attachable: true,
        },
        {
          id: 'slow_pod',
          title: 'Slow Compute Pod',
          category: 'other',
          description: 'Delayed spec fetch',
          spec: 'slow_pod.rig.json',
          link_count: 1,
          mount_count: 0,
          attachable: true,
        },
      ],
    };

    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/catalog') || url.endsWith('catalog.json')) {
        return new Response(JSON.stringify(mockCatalog), { status: 200 });
      }
      if (url.includes('go2.rig.json')) {
        return new Response(JSON.stringify(go2BaseSpec), { status: 200 });
      }
      if (url.includes('mid360.rig.json')) {
        return new Response(JSON.stringify(mid360Spec), { status: 200 });
      }
      if (url.includes('slow_pod.rig.json')) {
        return new Promise<Response>((resolve) => {
          resolveSlowSpec = resolve;
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = new RibcageStudioApp(rootEl, {
      initialTab: 'catalog',
      initialRigId: 'go2',
      fetchImpl: fetchMock,
    });
    await flushStudioAsync();
    await flushStudioAsync();

    const viewport = app.getViewport();
    const viewportStage = rootEl.querySelector<HTMLElement>('.studio-viewport-stage')!;
    const canvasEl = rootEl.querySelector<HTMLCanvasElement>('.studio-viewport-canvas')!;
    vi.spyOn(viewportStage, 'getBoundingClientRect').mockReturnValue(mockRect);
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue(mockRect);

    const previewGroup = viewport.getCatalogDragPreviewGroup();
    expect(previewGroup.visible).toBe(false);
    expect(previewGroup.children.length).toBe(0);

    // 1. Every catalog card has draggable === false (no native browser card box ghost)
    const cards = Array.from(rootEl.querySelectorAll<HTMLElement>('.studio-catalog-card'));
    expect(cards.length).toBe(3 + BUILT_IN_FIDUCIAL_ENTRIES.length);
    for (const card of cards) {
      expect(card.draggable).toBe(false);
    }

    const midCard = rootEl.querySelector<HTMLElement>('.studio-catalog-card[data-catalog-id="mid360"]')!;
    expect(midCard).not.toBeNull();

    // 2. Clicking `+ Attach` button inside the card does NOT start a pointer drag and still attaches
    const attachBtn = Array.from(midCard.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Attach'),
    )!;
    attachBtn.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 80, clientY: 160, bubbles: true }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 500, clientY: 300, bubbles: true }));
    expect(midCard.classList.contains('is-dragging')).toBe(false);
    expect(document.body.classList.contains('is-catalog-dragging')).toBe(false);
    expect(previewGroup.visible).toBe(false);
    attachBtn.click();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts.length).toBe(1);

    // Undo that button attach so we start cleanly with 0 mounts
    rootEl.querySelector<HTMLButtonElement>('[data-action="undo"]')!.click();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts.length).toBe(0);

    // 3. Pre-warm on pointerenter, movement <=4px does not activate drag, >4px activates live 3D preview!
    midCard.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
    await flushStudioAsync();

    midCard.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 160, bubbles: true }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 63, clientY: 160, bubbles: true }));
    expect(midCard.classList.contains('is-dragging')).toBe(false);
    expect(document.body.classList.contains('is-catalog-dragging')).toBe(false);

    // Move >4px into the viewport
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 680, clientY: 320, bubbles: true }));
    await flushStudioAsync();
    expect(midCard.classList.contains('is-dragging')).toBe(true);
    expect(document.body.classList.contains('is-catalog-dragging')).toBe(true);
    expect(previewGroup.visible).toBe(true);
    expect(previewGroup.children.length).toBeGreaterThan(0);

    // Verify real 3D mesh/line-art children exist inside catalogDragPreviewGroup (not just TF square)
    let meshCount = 0;
    previewGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) meshCount += 1;
    });
    expect(meshCount).toBeGreaterThan(0);

    const firstBuiltChild = previewGroup.children[0]!;
    const posBeforeMove = previewGroup.position.clone();

    // 4. Subsequent pointermove updates pose in-place without rebuilding the 3D mesh
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 740, clientY: 280, bubbles: true }));
    expect(previewGroup.children[0]).toBe(firstBuiltChild);
    expect(previewGroup.position.distanceTo(posBeforeMove)).toBeGreaterThan(1e-4);

    // 5. Flush magnetic snap pose: project tilted `lidar_mount` frame to screen coords and move onto it
    const vpInternal = viewport as unknown as {
      tfGraph: {
        nodes: Array<{
          frameName: string;
          worldPosition: THREE.Vector3;
          worldQuaternion: THREE.Quaternion;
        }>;
      };
      projectToStage: (p: THREE.Vector3, r: DOMRect) => { x: number; y: number } | null;
    };
    const lidarMountNode = vpInternal.tfGraph.nodes.find((n) => n.frameName === 'lidar_mount')!;
    expect(lidarMountNode).toBeDefined();
    const projFlush = vpInternal.projectToStage(lidarMountNode.worldPosition, mockRect)!;
    expect(projFlush).not.toBeNull();

    window.dispatchEvent(
      new MouseEvent('pointermove', {
        clientX: mockRect.left + projFlush.x,
        clientY: mockRect.top + projFlush.y,
        altKey: false,
        bubbles: true,
      }),
    );
    expect(previewGroup.position.distanceTo(lidarMountNode.worldPosition)).toBeLessThan(1e-4);
    expect(previewGroup.quaternion.angleTo(lidarMountNode.worldQuaternion)).toBeLessThan(1e-4);

    // 5b. Holding Alt toggles off flush snap while keeping live 3D preview aligned to host orientation
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }));
    window.dispatchEvent(
      new MouseEvent('pointermove', {
        clientX: mockRect.left + projFlush.x + 8,
        clientY: mockRect.top + projFlush.y - 6,
        altKey: true,
        bubbles: true,
      }),
    );
    expect(previewGroup.position.distanceTo(lidarMountNode.worldPosition)).toBeGreaterThan(1e-4);
    expect(previewGroup.quaternion.angleTo(lidarMountNode.worldQuaternion)).toBeLessThan(1e-4);
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', altKey: false, bubbles: true }));

    // 6. Pressing Escape cancels drag cleanly, restores body user-select, disposes preview mesh, does NOT attach
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(midCard.classList.contains('is-dragging')).toBe(false);
    expect(document.body.classList.contains('is-catalog-dragging')).toBe(false);
    expect(previewGroup.visible).toBe(false);
    expect(previewGroup.children.length).toBe(0);
    expect(app.getSpec()?.mounts.length).toBe(0);

    // 7. Pointer-drag onto `lidar_mount` and release (`pointerup`) attaches flush and clears preview
    midCard.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 160, bubbles: true }));
    window.dispatchEvent(
      new MouseEvent('pointermove', {
        clientX: mockRect.left + projFlush.x,
        clientY: mockRect.top + projFlush.y,
        bubbles: true,
      }),
    );
    await flushStudioAsync();
    expect(previewGroup.visible).toBe(true);

    window.dispatchEvent(
      new MouseEvent('pointerup', {
        clientX: mockRect.left + projFlush.x,
        clientY: mockRect.top + projFlush.y,
        bubbles: true,
      }),
    );
    await flushStudioAsync();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts.length).toBe(1);
    expect(app.getSpec()?.mounts[0]?.parent).toBe('lidar_mount');
    expect(app.getSpec()?.mounts[0]?.xyz).toEqual([0, 0, 0]);
    expect(app.getSpec()?.mounts[0]?.rpy_deg).toEqual([0, 0, 0]);
    expect(previewGroup.visible).toBe(false);
    expect(previewGroup.children.length).toBe(0);
    expect(document.body.classList.contains('is-catalog-dragging')).toBe(false);

    // 8. Async / slow spec hot-swap: dragging before spec resolves shows TF wireframe first, then hot-swaps 3D mesh
    const slowCard = rootEl.querySelector<HTMLElement>('.studio-catalog-card[data-catalog-id="slow_pod"]')!;
    slowCard.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 220, bubbles: true }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 660, clientY: 310, bubbles: true }));
    expect(slowCard.classList.contains('is-dragging')).toBe(true);
    expect(previewGroup.children.length).toBe(0); // spec still pending; TF square visible

    expect(resolveSlowSpec).not.toBeNull();
    resolveSlowSpec!(new Response(JSON.stringify(slowPodSpec), { status: 200 }));
    await flushStudioAsync();
    await flushStudioAsync();
    expect(previewGroup.visible).toBe(true);
    expect(previewGroup.children.length).toBeGreaterThan(0);

    // Releasing pointer OUTSIDE the viewport cancels without attaching
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 50, clientY: 220, bubbles: true }));
    expect(previewGroup.visible).toBe(false);
    expect(previewGroup.children.length).toBe(0);
    expect(app.getSpec()?.mounts.length).toBe(1); // unchanged

    // 9. Empty canvas live 3D preview & drop-to-load base rig
    const appInternal = app as unknown as { select: (s: unknown) => void };
    appInternal.select({ kind: 'link', name: 'base' });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()).toBeNull();

    const midCardAfterClear = rootEl.querySelector<HTMLElement>(
      '.studio-catalog-card[data-catalog-id="mid360"]',
    )!;
    midCardAfterClear.dispatchEvent(
      new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 160, bubbles: true }),
    );
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 680, clientY: 320, bubbles: true }));
    await flushStudioAsync();
    expect(previewGroup.visible).toBe(true);
    expect(previewGroup.children.length).toBeGreaterThan(0);

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 680, clientY: 320, bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()?.name).toBe('mid360');
    expect(previewGroup.visible).toBe(false);
    expect(previewGroup.children.length).toBe(0);

    // 10. Backward-compatible HTML5 dragover/drop still attaches cleanly
    const dragOverEv = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dragOverEv, 'clientX', { value: 680 });
    Object.defineProperty(dragOverEv, 'clientY', { value: 320 });
    Object.defineProperty(dragOverEv, 'dataTransfer', {
      value: {
        getData: (mime: string) => (mime === STUDIO_CATALOG_MIME ? 'slow_pod' : ''),
        types: [STUDIO_CATALOG_MIME],
        dropEffect: 'none',
      },
    });
    viewportStage.dispatchEvent(dragOverEv);
    const dropEv = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEv, 'clientX', { value: 680 });
    Object.defineProperty(dropEv, 'clientY', { value: 320 });
    Object.defineProperty(dropEv, 'dataTransfer', {
      value: {
        getData: (mime: string) => (mime === STUDIO_CATALOG_MIME ? 'slow_pod' : ''),
        types: [STUDIO_CATALOG_MIME],
      },
    });
    viewportStage.dispatchEvent(dropEv);
    await flushStudioAsync();
    expect(app.getSpec()?.mounts.length).toBe(1);
    expect(app.getSpec()?.mounts[0]?.rig.name).toBe('slow_pod');
    expect(previewGroup.visible).toBe(false);

    app.destroy();
    rootEl.remove();
  });

  it('supports floor grid on/off toggle, Ortho/Persp toggle, unattached floor placement, non-custom sub-rig TF control, and directory-tree Hierarchy', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const mockRect: DOMRect = {
      x: 300,
      y: 40,
      left: 300,
      top: 40,
      right: 1100,
      bottom: 640,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };

    const go2BaseSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base', 'trunk', 'front_camera'],
        joints: [
          {
            name: 'base_to_trunk',
            joint_type: 'fixed',
            parent: 'base',
            child: 'trunk',
            xyz: [0, 0, 0],
            rpy_deg: [0, 0, 0],
          },
          {
            name: 'trunk_to_cam',
            joint_type: 'fixed',
            parent: 'trunk',
            child: 'front_camera',
            xyz: [0.3, 0, 0.05],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          {
            link: 'base',
            name: 'chassis',
            shape: { kind: 'box', size: [0.5, 0.24, 0.14] },
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const mid360Spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mid360',
      root_link: 'mid360_base',
      base: {
        kind: 'primitives',
        links: ['mid360_base', 'mid360_link'],
        joints: [
          {
            name: 'mid360_opt',
            joint_type: 'fixed',
            parent: 'mid360_base',
            child: 'mid360_link',
            xyz: [0, 0, 0.047],
            rpy_deg: [0, 0, 0],
          },
        ],
        bodies: [
          {
            link: 'mid360_base',
            name: 'housing',
            shape: { kind: 'cylinder', radius: 0.032, height: 0.06 },
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const mockCatalog = {
      schema_version: 'rig.spec.v1',
      entries: [
        {
          id: 'go2_webrtc',
          title: 'Unitree Go2',
          category: 'quadruped',
          description: 'Go2 base',
          spec: 'go2.rig.json',
          glb: '',
          glb_bytes: 0,
          source_hash: 'h1',
          link_count: 3,
          mount_count: 0,
        },
        {
          id: 'mid360',
          title: 'Livox Mid-360',
          category: 'sensor',
          description: 'Mid-360 sensor',
          spec: 'mid360.rig.json',
          glb: '',
          glb_bytes: 0,
          source_hash: 'h2',
          link_count: 2,
          mount_count: 0,
        },
      ],
    };

    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('catalog.json')) {
        return new Response(JSON.stringify(mockCatalog), { status: 200 });
      }
      if (url.endsWith('go2.rig.json')) {
        return new Response(JSON.stringify(go2BaseSpec), { status: 200 });
      }
      if (url.endsWith('mid360.rig.json')) {
        return new Response(JSON.stringify(mid360Spec), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = new RibcageStudioApp(rootEl, {
      catalogUrl: 'https://example.test/catalog/catalog.json',
      initialRigId: 'go2_webrtc',
      fetchImpl: fetchMock,
    });
    await flushStudioAsync();
    await flushStudioAsync();

    const viewportStage = rootEl.querySelector<HTMLElement>('.studio-viewport-stage')!;
    const canvasEl = viewportStage.querySelector<HTMLCanvasElement>('.studio-viewport-canvas')!;
    viewportStage.getBoundingClientRect = () => mockRect;
    canvasEl.getBoundingClientRect = () => mockRect;

    // 1. Floor grid single on/off toggle defaults to 'grid' and switches cleanly between 'grid' and 'off'
    expect(app.getFloorGridStyle()).toBe('grid');
    const gridToggleGroup = rootEl.querySelector<HTMLElement>('[data-floor-grid-toggle="true"]')!;
    const gridToggleBtns = gridToggleGroup.querySelectorAll<HTMLButtonElement>('button');
    expect(gridToggleBtns).toHaveLength(1);
    const gridToggleBtn = gridToggleBtns[0]!;
    expect(gridToggleBtn.textContent).toBe('Grid');
    expect(gridToggleBtn.classList.contains('is-active')).toBe(true);
    expect(gridToggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(gridToggleBtn.getAttribute('data-floor-grid')).toBe('grid');

    gridToggleBtn.click();
    expect(app.getFloorGridStyle()).toBe('off');
    expect(gridToggleBtn.classList.contains('is-active')).toBe(false);
    expect(gridToggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(gridToggleBtn.getAttribute('data-floor-grid')).toBe('off');

    gridToggleBtn.click();
    expect(app.getFloorGridStyle()).toBe('grid');
    expect(gridToggleBtn.classList.contains('is-active')).toBe(true);
    expect(gridToggleBtn.getAttribute('aria-pressed')).toBe('true');

    // Legacy programmatic values normalize cleanly to 'grid'
    app.setFloorGridStyle('cross' as unknown as 'grid');
    expect(app.getFloorGridStyle()).toBe('grid');
    app.setFloorGridStyle('dots' as unknown as 'grid');
    expect(app.getFloorGridStyle()).toBe('grid');
    app.setFloorGridStyle('off');
    expect(app.getFloorGridStyle()).toBe('off');

    // 2. Ortho <-> Persp camera toggle via button and 'P' keyboard shortcut (with input focus guard)
    expect(app.getCameraProjection()).toBe('ortho');
    const perspBtn = rootEl.querySelector<HTMLButtonElement>('[data-camera-projection="persp"]')!;
    perspBtn.click();
    expect(app.getCameraProjection()).toBe('persp');
    const searchInput = rootEl.querySelector<HTMLInputElement>('[data-catalog-search="true"]')!;
    searchInput.focus();
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    expect(app.getCameraProjection()).toBe('persp');
    searchInput.blur();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    expect(app.getCameraProjection()).toBe('ortho');

    // 3. Dragging onto far open floor places unattached FloorItem without attaching to Go2
    const midCard = rootEl.querySelector<HTMLElement>('.studio-catalog-card[data-catalog-id="mid360"]')!;
    midCard.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 60, clientY: 160, bubbles: true }));
    // Move to far bottom-left corner of viewport (far from Go2 TF nodes -> open floor!)
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 330, clientY: 590, bubbles: true }));
    await flushStudioAsync();
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 330, clientY: 590, bubbles: true }));
    await flushStudioAsync();
    await flushStudioAsync();

    expect(app.getSpec()?.mounts.length).toBe(0);
    expect(app.getFloorItems().length).toBe(1);
    expect(app.getFloorItems()[0]?.spec.name).toBe('mid360');

    // Delete & Undo on floor item works cleanly
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(0);
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);

    // 4. Selecting ANY non-custom TF on a mounted sub-rig (e.g. mid360_link) enables rig-level mount controls
    const attachBtn = midCard.querySelector<HTMLButtonElement>('.st-btn.is-accent')!;
    attachBtn.click();
    await flushStudioAsync();
    await flushStudioAsync();
    expect(app.getSpec()?.mounts.length).toBe(1);
    const mountName = app.getSpec()!.mounts[0]!.name;
    const resolvedFromOptLink = resolveActiveMountForSelection(app.getSpec(), {
      kind: 'link',
      name: 'mid360_link',
      rigPath: [mountName],
    });
    expect(resolvedFromOptLink).not.toBeNull();
    expect(resolvedFromOptLink?.mountPath).toEqual([mountName]);
    expect(resolvedFromOptLink?.isHostLink).toBe(false);

    // Custom-added TF frame on a mounted sub-rig keeps its own TF frame editing (does NOT resolve to mount)
    expect(
      resolveActiveMountForSelection(app.getSpec(), {
        kind: 'frame',
        name: 'custom_sensor_tf',
        rigPath: [mountName],
      }),
    ).toBeNull();

    // 5. Directory-style TF Tree shows true nested depths, guides, collapse/expand, and Floor section
    const tfTreeTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_tree"]')!;
    const tfEditTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_edit"]')!;
    tfTreeTab.click();
    const baseRow = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-name="base"]')!;
    const trunkRow = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-name="trunk"]')!;
    const camRow = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-name="front_camera"]')!;
    expect(baseRow.getAttribute('data-tree-depth')).toBe('0');
    expect(trunkRow.getAttribute('data-tree-depth')).toBe('1');
    expect(camRow.getAttribute('data-tree-depth')).toBe('2');
    expect(trunkRow.querySelector('.studio-tree-guides')).not.toBeNull();
    expect(rootEl.querySelector('.studio-tree-row[data-tree-kind="floor"]')).not.toBeNull();

    // Collapsing 'trunk' hides its child 'front_camera' and shows collapsed badge
    const trunkCaret = trunkRow.querySelector<HTMLButtonElement>('[data-tree-toggle="true"]')!;
    trunkCaret.click();
    expect(rootEl.querySelector('.studio-tree-row[data-tree-name="front_camera"]')).toBeNull();
    expect(rootEl.querySelector('.studio-tree-collapsed-count')).not.toBeNull();

    // 6. Floor item remains inspectable even when root rig is deleted, and Undo restores root
    baseRow.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()).toBeNull();
    expect(app.getFloorItems().length).toBe(1);
    const floorRowAfterClear = rootEl.querySelector<HTMLElement>(
      '.studio-tree-row[data-tree-kind="floor"]',
    )!;
    floorRowAfterClear.click();
    tfEditTab.click();
    expect(rootEl.querySelector('.studio-kind-pill.is-floor')?.textContent).toBe('FLOOR');
    expect(
      Array.from(rootEl.querySelectorAll<HTMLButtonElement>('.studio-inspector-stack .st-btn')).some(
        (b) => b.textContent?.includes('Connect Wire') || b.textContent?.includes('Attach'),
      ),
    ).toBe(false);
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getSpec()?.name).toBe('go2');

    // 7. Floor inspector uses Connect Wire (never auto-teleport Attach → ...) and wire-connects onto host frame
    tfTreeTab.click();
    const floorRowForConnect = rootEl.querySelector<HTMLElement>(
      '.studio-tree-row[data-tree-kind="floor"]',
    )!;
    floorRowForConnect.click();
    tfEditTab.click();
    const floorInspectorBtns = Array.from(
      rootEl.querySelectorAll<HTMLButtonElement>('.studio-inspector-stack .st-btn'),
    );
    expect(floorInspectorBtns.some((b) => /Attach\s*(→|->)/.test(b.textContent ?? ''))).toBe(false);
    const connectWireBtn = floorInspectorBtns.find((b) => b.textContent?.trim() === 'Connect Wire');
    expect(connectWireBtn).toBeDefined();
    const floorItemId = app.getFloorItems()[0]!.id;
    const expectedFloorRootId = makeFloorTfFrameId(floorItemId, [], 'mid360_base');
    connectWireBtn!.click();
    const internalApp = app as unknown as { viewport: StudioViewport };
    const vpInternal = internalApp.viewport as unknown as {
      wireConnect: { sourceFrameId: string; mode: 'click' | 'drag' } | null;
      commitWireConnect: (src: string, dst: string) => void;
    };
    expect(internalApp.viewport.isWireConnectActive()).toBe(true);
    expect(vpInternal.wireConnect?.sourceFrameId).toBe(expectedFloorRootId);
    vpInternal.commitWireConnect(expectedFloorRootId, makeTfFrameId([], 'front_camera'));
    await flushStudioAsync();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(0);
    expect(app.getSpec()?.mounts.length).toBe(2);
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);
    expect(app.getSpec()?.mounts.length).toBe(1);

    app.destroy();
    rootEl.remove();
  });

  it('wires 1-click + Optical preset in TF tree & inspector with selection, deduplication, and undo/redo (#468)', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      links: ['base', 'front_camera'],
      base: {
        kind: 'primitives',
        links: ['base', 'front_camera'],
        bodies: [
          { name: 'body', link: 'base', shape: { kind: 'box', size: [0.4, 0.2, 0.1] } },
          { name: 'cam', link: 'front_camera', shape: { kind: 'box', size: [0.04, 0.06, 0.04] } },
        ],
        joints: [
          {
            name: 'front_cam_joint',
            parent: 'base',
            child: 'front_camera',
            joint_type: 'fixed',
            xyz: [0.2, 0, 0.05],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const app = new RibcageStudioApp(rootEl, { initialTheme: 'dark' });
    await flushStudioAsync();

    const appInternal = app as unknown as {
      spec: RigSpec | null;
      select: (sel: unknown) => void;
      viewport: {
        setSpec: (s: RigSpec, opts?: { selection?: null }) => Promise<void>;
      };
    };

    appInternal.spec = structuredClone(spec);
    await appInternal.viewport.setSpec(appInternal.spec, { selection: null });
    appInternal.select(null);

    // Inspector idle card (default TF Edit tab) offers + Optical targeting root_link
    const tfEditTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_edit"]')!;
    const tfTreeTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_tree"]')!;
    const idleOpticalBtn = rootEl.querySelector<HTMLButtonElement>(
      '.studio-inspector-stack button[data-action="add-optical-frame"]',
    );
    expect(idleOpticalBtn).not.toBeNull();
    expect(idleOpticalBtn!.textContent).toBe('+ Optical');

    // Switch right pane to TF Tree tab
    tfTreeTab.click();

    // When nothing is selected: TF tree + Optical button is disabled (matching + TF Frame)
    const treeOpticalDisabled = rootEl.querySelector<HTMLButtonElement>(
      '.studio-tree-controls button[data-action="add-optical-frame"]',
    );
    expect(treeOpticalDisabled).not.toBeNull();
    expect(treeOpticalDisabled!.disabled).toBe(true);

    // Select `front_camera` link -> TF tree + Optical is enabled
    appInternal.select({ kind: 'link', name: 'front_camera' });
    const treeOpticalBtn = rootEl.querySelector<HTMLButtonElement>(
      '.studio-tree-controls button[data-action="add-optical-frame"]',
    )!;
    expect(treeOpticalBtn.disabled).toBe(false);

    // Click + Optical -> creates front_camera.optical ([0,0,0], [-90,0,-90]) and selects it
    treeOpticalBtn.click();
    expect(app.getSpec()!.frames).toEqual([
      {
        name: 'front_camera.optical',
        parent: 'front_camera',
        xyz: [0, 0, 0],
        rpy_deg: [-90, 0, -90],
      },
    ]);
    expect(app.getSelection()).toEqual({ kind: 'frame', name: 'front_camera.optical' });

    // Re-select `front_camera`, switch to TF Edit, and click Inspector + Optical -> deduplicates as front_camera.optical_2
    appInternal.select({ kind: 'link', name: 'front_camera' });
    tfEditTab.click();
    const inspectorOpticalBtn = rootEl.querySelector<HTMLButtonElement>(
      '.studio-inspector-stack button[data-action="add-optical-frame"]',
    )!;
    inspectorOpticalBtn.click();
    expect(app.getSpec()!.frames.map((f) => f.name)).toEqual([
      'front_camera.optical',
      'front_camera.optical_2',
    ]);
    expect(app.getSelection()).toEqual({ kind: 'frame', name: 'front_camera.optical_2' });

    // Undo / Redo works cleanly
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getSpec()!.frames.map((f) => f.name)).toEqual(['front_camera.optical']);
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getSpec()!.frames).toEqual([]);
    await app.handleRedo();
    await flushStudioAsync();
    expect(app.getSpec()!.frames.map((f) => f.name)).toEqual(['front_camera.optical']);

    app.destroy();
    rootEl.remove();
  });

  it('defaults fresh Rig Studio to CAD render style and Grid ON while honoring options, localStorage, and keeping RigViewerEmbed shaded (#472)', async () => {
    window.localStorage.removeItem('ribcage.studio.renderStyle');
    window.localStorage.removeItem('ribcage.studio.floorGridStyle');

    expect(DEFAULT_STUDIO_RENDER_STYLE).toBe('cad');
    expect(DEFAULT_RIG_RENDER_STYLE).toBe('shaded');

    // 1. Fresh Rig Studio session (empty localStorage, no explicit overrides) -> CAD + Grid ON
    const freshRoot = document.createElement('div');
    document.body.appendChild(freshRoot);
    const freshApp = new RibcageStudioApp(freshRoot);
    await flushStudioAsync();

    expect(freshApp.getRenderStyle()).toBe('cad');
    expect(freshApp.getFloorGridStyle()).toBe('grid');

    const viewportStage = freshRoot.querySelector<HTMLElement>('.studio-viewport-stage')!;
    expect(viewportStage.getAttribute('data-render-style')).toBe('cad');
    expect(viewportStage.getAttribute('data-floor-grid')).toBe('grid');

    const cadBtn = freshRoot.querySelector<HTMLButtonElement>(
      '[data-render-style-toggle="true"] [data-render-style="cad"]',
    )!;
    const shadedBtn = freshRoot.querySelector<HTMLButtonElement>(
      '[data-render-style-toggle="true"] [data-render-style="shaded"]',
    )!;
    expect(cadBtn.classList.contains('is-active')).toBe(true);
    expect(cadBtn.getAttribute('aria-pressed')).toBe('true');
    expect(shadedBtn.classList.contains('is-active')).toBe(false);
    expect(shadedBtn.getAttribute('aria-pressed')).toBe('false');

    const gridBtn = freshRoot.querySelector<HTMLButtonElement>(
      '[data-floor-grid-toggle-btn="true"]',
    )!;
    expect(gridBtn.classList.contains('is-active')).toBe(true);
    expect(gridBtn.getAttribute('aria-pressed')).toBe('true');
    expect(gridBtn.getAttribute('data-floor-grid')).toBe('grid');

    freshApp.destroy();
    freshRoot.remove();

    // 2. Explicit StudioAppOptions override defaults
    const overrideRoot = document.createElement('div');
    document.body.appendChild(overrideRoot);
    const overrideApp = new RibcageStudioApp(overrideRoot, {
      initialRenderStyle: 'shaded',
      initialFloorGridStyle: 'off',
    });
    await flushStudioAsync();

    expect(overrideApp.getRenderStyle()).toBe('shaded');
    expect(overrideApp.getFloorGridStyle()).toBe('off');
    const overrideShadedBtn = overrideRoot.querySelector<HTMLButtonElement>(
      '[data-render-style-toggle="true"] [data-render-style="shaded"]',
    )!;
    const overrideGridBtn = overrideRoot.querySelector<HTMLButtonElement>(
      '[data-floor-grid-toggle-btn="true"]',
    )!;
    expect(overrideShadedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(overrideShadedBtn.classList.contains('is-active')).toBe(true);
    expect(overrideGridBtn.getAttribute('aria-pressed')).toBe('false');
    expect(overrideGridBtn.getAttribute('data-floor-grid')).toBe('off');
    expect(overrideGridBtn.classList.contains('is-active')).toBe(false);

    overrideApp.destroy();
    overrideRoot.remove();

    // 3. Persisted localStorage preferences take precedence over defaults on subsequent sessions
    window.localStorage.setItem('ribcage.studio.renderStyle', 'wireframe');
    window.localStorage.setItem('ribcage.studio.floorGridStyle', 'off');

    const persistedRoot = document.createElement('div');
    document.body.appendChild(persistedRoot);
    const persistedApp = new RibcageStudioApp(persistedRoot);
    await flushStudioAsync();

    expect(persistedApp.getRenderStyle()).toBe('wireframe');
    expect(persistedApp.getFloorGridStyle()).toBe('off');

    // Explicit options still win over persisted localStorage preferences
    const optionWinsRoot = document.createElement('div');
    document.body.appendChild(optionWinsRoot);
    const optionWinsApp = new RibcageStudioApp(optionWinsRoot, {
      initialRenderStyle: 'muted',
      initialFloorGridStyle: 'grid',
    });
    await flushStudioAsync();

    expect(optionWinsApp.getRenderStyle()).toBe('muted');
    expect(optionWinsApp.getFloorGridStyle()).toBe('grid');

    persistedApp.destroy();
    persistedRoot.remove();
    optionWinsApp.destroy();
    optionWinsRoot.remove();
    window.localStorage.removeItem('ribcage.studio.renderStyle');
    window.localStorage.removeItem('ribcage.studio.floorGridStyle');

    // 4. RigViewerEmbed default stays 'shaded'
    const embedEl = document.createElement('div');
    document.body.appendChild(embedEl);
    const embedViewer = new RibcageRigViewer(embedEl, {
      spec: {
        schema_version: 'rig.spec.v1',
        name: 'embed_default_check',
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
    await flushStudioAsync();

    expect(embedViewer.getRenderStyle()).toBe('shaded');
    expect(embedEl.getAttribute('data-render-style')).toBe('shaded');

    embedViewer.destroy();
    embedEl.remove();
  });

  it('replaces floor-item Attach button with frame-based Connect Wire action for root and non-root frames (#492)', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const hostSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2_compute',
      root_link: 'base',
      links: ['base', 'top_mount'],
      base: {
        kind: 'primitives',
        links: ['base', 'top_mount'],
        bodies: [
          { name: 'chassis', link: 'base', shape: { kind: 'box', size: [0.35, 0.2, 0.1] } },
          { name: 'plate', link: 'top_mount', shape: { kind: 'box', size: [0.12, 0.12, 0.01] } },
        ],
        joints: [
          {
            name: 'top_mount_joint',
            parent: 'base',
            child: 'top_mount',
            joint_type: 'fixed',
            xyz: [0.05, 0, 0.15],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [],
      mounts: [],
    };

    const floorSensorSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'respeaker',
      root_link: 'respeaker_base',
      links: ['respeaker_base', 'respeaker_mic_array'],
      base: {
        kind: 'primitives',
        links: ['respeaker_base', 'respeaker_mic_array'],
        bodies: [
          {
            name: 'puck',
            link: 'respeaker_base',
            xyz: [0, 0, 0.0092],
            shape: { kind: 'cylinder', radius: 0.054, height: 0.0184 },
          },
        ],
        joints: [
          {
            name: 'mic_array_joint',
            parent: 'respeaker_base',
            child: 'respeaker_mic_array',
            joint_type: 'fixed',
            xyz: [0, 0, 0.0184],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [
        {
          name: 'side_port',
          parent: 'respeaker_base',
          xyz: [0.04, 0, 0.02],
          rpy_deg: [0, 0, 90],
        },
      ],
      mounts: [],
      mount_hints: [{ parent: 'top_mount', mount_name: 'respeaker', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] }],
    };

    const mockCatalog = {
      schema_version: 'rig.spec.v1',
      entries: [
        {
          id: 'respeaker',
          title: 'ReSpeaker',
          category: 'sensor',
          description: 'ReSpeaker mic array',
          spec: 'respeaker.rig.json',
          glb: '',
          glb_bytes: 0,
          source_hash: 'h-respeaker',
          link_count: 2,
          mount_count: 0,
        },
      ],
    };

    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('catalog.json')) {
        return new Response(JSON.stringify(mockCatalog), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('respeaker.rig.json')) {
        return new Response(JSON.stringify(floorSensorSpec), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const app = new RibcageStudioApp(rootEl, {
      initialSpec: hostSpec,
      catalogUrl: 'https://example.test/catalog/catalog.json',
      fetchImpl: fetchMock,
    });
    await flushStudioAsync();

    // Mock viewport canvas geometry so TF screen-space picking & click-to-connect work cleanly in jsdom
    const canvas = rootEl.querySelector<HTMLCanvasElement>('.studio-viewport-canvas')!;
    const canvasRect = new DOMRect(0, 0, 800, 600);
    canvas.getBoundingClientRect = () => canvasRect;
    canvas.setPointerCapture = () => {};
    canvas.releasePointerCapture = () => {};

    const internal = app as unknown as {
      placeCatalogEntryOnFloor: (
        entryId: string,
        transform: { xyz: Vec3; rpy_deg: Vec3 },
      ) => Promise<void>;
      viewport: StudioViewport;
    };
    const vp = internal.viewport;
    const vpInternal = vp as unknown as {
      projectToStage: (worldPos: THREE.Vector3, rect: DOMRect) => { x: number; y: number } | null;
      handleCanvasClick: (clientX: number, clientY: number) => void;
      wireConnect: { sourceFrameId: string; mode: 'click' | 'drag' } | null;
      commitWireConnect: (src: string, dst: string) => void;
    };

    // Place ReSpeaker unattached on the floor far from the host rig
    await internal.placeCatalogEntryOnFloor('respeaker', {
      xyz: [0.55, -0.35, 0],
      rpy_deg: [0, 0, 0],
    });
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);
    const floorItem = app.getFloorItems()[0]!;
    const floorRootId = makeFloorTfFrameId(floorItem.id, [], 'respeaker_base');
    const floorMicId = makeFloorTfFrameId(floorItem.id, [], 'respeaker_mic_array');
    const floorSidePortId = makeFloorTfFrameId(floorItem.id, [], 'side_port');
    const hostTopMountId = makeTfFrameId([], 'top_mount');

    // 1. Neither TF Edit nor TF Tree renders any `Attach → ...` auto-teleport button for floor items
    const tfTreeTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_tree"]')!;
    const tfEditTab = rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_edit"]')!;
    tfTreeTab.click();
    const floorTreeRow = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-kind="floor"]')!;
    expect(floorTreeRow).not.toBeNull();
    expect(/Attach\s*(→|->)/.test(floorTreeRow.textContent ?? '')).toBe(false);

    tfEditTab.click();
    const getInspectorButtons = () =>
      Array.from(rootEl.querySelectorAll<HTMLButtonElement>('.studio-inspector-stack .st-btn'));
    expect(getInspectorButtons().some((b) => /Attach\s*(→|->)/.test(b.textContent ?? ''))).toBe(false);

    // 2. Root default selection displays selected frame `respeaker_base` and renders `Connect Wire`
    const selectedFrameInput = () =>
      rootEl.querySelector<HTMLInputElement>('[data-floor-selected-frame="true"]');
    expect(selectedFrameInput()?.value).toBe('respeaker_base');
    expect(rootEl.querySelector('.studio-ancestor-chain')?.textContent).toBe('respeaker_base');

    const startWireSpy = vi.spyOn(vp, 'startWireConnect');
    const rootConnectBtn = getInspectorButtons().find((b) => b.textContent?.trim() === 'Connect Wire')!;
    expect(rootConnectBtn).toBeDefined();
    rootConnectBtn.click();
    expect(startWireSpy).toHaveBeenCalledWith(floorRootId, 'click');
    expect(vp.isWireConnectActive()).toBe(true);
    expect(vpInternal.wireConnect?.sourceFrameId).toBe(floorRootId);

    // Completing wire-connect from root frame onto host `top_mount` attaches flush `[0, 0, 0]`
    vpInternal.commitWireConnect(floorRootId, hostTopMountId);
    await flushStudioAsync();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(0);
    const rootAttachedMount = app.getSpec()!.mounts.find((m) => m.name === floorItem.name);
    expect(rootAttachedMount).toBeDefined();
    expect(rootAttachedMount!.parent).toBe('top_mount');
    expect(rootAttachedMount!.xyz).toEqual([0, 0, 0]);
    expect(rootAttachedMount!.rpy_deg).toEqual([0, 0, 0]);

    // Undo restores floor item to floor
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);
    expect(app.getSpec()!.mounts.length).toBe(0);

    // 3. Clicking a non-root TF frame (`respeaker_mic_array`) on the floor item in 3D selects that frame
    //    and clicking `Connect Wire` starts wire-connect from that exact frame and aligns it to host `top_mount`
    vp.setTfMode('all');
    const graphBeforeMicClick = vp.getTfGraph()!;
    const micNode = graphBeforeMicClick.nodeById.get(floorMicId)!;
    expect(micNode).toBeDefined();
    const micProj = vpInternal.projectToStage(micNode.worldPosition, canvasRect)!;
    expect(micProj).not.toBeNull();

    vpInternal.handleCanvasClick(micProj.x, micProj.y);
    expect(app.getSelection()).toEqual({
      kind: 'floor',
      id: floorItem.id,
      name: floorItem.name,
      frameName: 'respeaker_mic_array',
    });
    expect(selectedFrameInput()?.value).toBe('respeaker_mic_array');
    expect(rootEl.querySelector('.studio-ancestor-chain')?.textContent).toBe(
      'respeaker_base → respeaker_mic_array',
    );
    // Floor row remains highlighted in TF Tree when a non-root frame on that floor item is selected
    tfTreeTab.click();
    expect(
      rootEl
        .querySelector<HTMLElement>('.studio-tree-row[data-tree-kind="floor"]')
        ?.classList.contains('is-selected'),
    ).toBe(true);
    tfEditTab.click();

    startWireSpy.mockClear();
    const micConnectBtn = getInspectorButtons().find((b) => b.textContent?.trim() === 'Connect Wire')!;
    expect(micConnectBtn).toBeDefined();
    micConnectBtn.click();
    expect(startWireSpy).toHaveBeenCalledWith(floorMicId, 'click');
    expect(vpInternal.wireConnect?.sourceFrameId).toBe(floorMicId);

    // Complete wire-connect via pointer click onto projected host `top_mount` TF square
    const hostTopNode = vp.getTfGraph()!.nodeById.get(hostTopMountId)!;
    const hostTopProj = vpInternal.projectToStage(hostTopNode.worldPosition, canvasRect)!;
    expect(hostTopProj).not.toBeNull();
    canvas.dispatchEvent(
      new MouseEvent('pointerdown', {
        button: 0,
        clientX: hostTopProj.x,
        clientY: hostTopProj.y,
        bubbles: true,
      }),
    );
    await flushStudioAsync();
    await flushStudioAsync();

    expect(app.getFloorItems().length).toBe(0);
    const micAttachedMount = app.getSpec()!.mounts.find((m) => m.name === floorItem.name);
    expect(micAttachedMount).toBeDefined();
    expect(micAttachedMount!.parent).toBe('top_mount');
    // `respeaker_mic_array` sits at +0.0184m Z above `respeaker_base`, so aligning it flush to `top_mount`
    // places `respeaker_base` at [0, 0, -0.0184] relative to `top_mount`.
    expect(micAttachedMount!.xyz[0]).toBeCloseTo(0, 4);
    expect(micAttachedMount!.xyz[1]).toBeCloseTo(0, 4);
    expect(micAttachedMount!.xyz[2]).toBeCloseTo(-0.0184, 4);
    expect(micAttachedMount!.rpy_deg).toEqual([0, 0, 0]);

    // Verify mounted `respeaker_mic_array` world position matches host `top_mount` world position
    const postAttachGraph = vp.getTfGraph()!;
    const mountedMicNode = postAttachGraph.nodeById.get(
      makeTfFrameId([floorItem.name], 'respeaker_mic_array'),
    )!;
    const postHostTopNode = postAttachGraph.nodeById.get(hostTopMountId)!;
    expect(mountedMicNode.worldPosition.distanceTo(postHostTopNode.worldPosition)).toBeLessThan(1e-4);

    // Undo restores floor item; also verify rotated custom frame `side_port` wire-connects cleanly
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);

    const sidePortNode = vp.getTfGraph()!.nodeById.get(floorSidePortId)!;
    const sidePortProj = vpInternal.projectToStage(sidePortNode.worldPosition, canvasRect)!;
    vpInternal.handleCanvasClick(sidePortProj.x, sidePortProj.y);
    expect(selectedFrameInput()?.value).toBe('side_port');
    startWireSpy.mockClear();
    getInspectorButtons()
      .find((b) => b.textContent?.trim() === 'Connect Wire')!
      .click();
    expect(startWireSpy).toHaveBeenCalledWith(floorSidePortId, 'click');
    vpInternal.commitWireConnect(floorSidePortId, hostTopMountId);
    await flushStudioAsync();
    await flushStudioAsync();
    const postSideGraph = vp.getTfGraph()!;
    const mountedSideNode = postSideGraph.nodeById.get(
      makeTfFrameId([floorItem.name], 'side_port'),
    )!;
    const postSideHostTop = postSideGraph.nodeById.get(hostTopMountId)!;
    expect(mountedSideNode.worldPosition.distanceTo(postSideHostTop.worldPosition)).toBeLessThan(1e-4);

    // Undo back to floor to verify Seat on Floor, no-host-rig Connect Wire hiding, and Delete
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);

    // 4. Seat on Floor keeps working
    tfTreeTab.click();
    const floorRowForSeat = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-kind="floor"]')!;
    floorRowForSeat.click();
    tfEditTab.click();
    const zInput = rootEl.querySelectorAll<HTMLInputElement>('.studio-inspector-stack .studio-num-input')[2]!;
    zInput.value = '0.5';
    zInput.dispatchEvent(new Event('input', { bubbles: true }));
    zInput.dispatchEvent(new Event('change', { bubbles: true }));
    expect(app.getFloorItems()[0]!.xyz[2]).toBeCloseTo(0.5, 4);

    const expectedSeatedZ = vp.getFloorElevationY() - vp.getFloorItemLocalMinY(floorItem.id);
    const seatBtn = getInspectorButtons().find((b) => b.textContent?.trim() === 'Seat on Floor')!;
    expect(seatBtn).toBeDefined();
    seatBtn.click();
    expect(app.getFloorItems()[0]!.xyz[2]).toBeCloseTo(expectedSeatedZ, 4);
    expect(app.getFloorItems()[0]!.rpy_deg[0]).toBe(0);
    expect(app.getFloorItems()[0]!.rpy_deg[1]).toBe(0);

    // 5. When no host rig exists, Connect Wire is hidden while Selected Frame, Seat on Floor, and Delete remain
    tfTreeTab.click();
    const baseRow = rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-name="base"]')!;
    baseRow.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    await flushStudioAsync();
    expect(app.getSpec()).toBeNull();
    rootEl.querySelector<HTMLElement>('.studio-tree-row[data-tree-kind="floor"]')!.click();
    tfEditTab.click();
    expect(selectedFrameInput()?.value).toBe('respeaker_base');
    expect(getInspectorButtons().some((b) => b.textContent?.trim() === 'Connect Wire')).toBe(false);
    expect(getInspectorButtons().some((b) => /Attach\s*(→|->)/.test(b.textContent ?? ''))).toBe(false);
    expect(getInspectorButtons().some((b) => b.textContent?.trim() === 'Seat on Floor')).toBe(true);

    // 6. Delete button removes floor item and Undo restores it
    const delBtn = getInspectorButtons().find((b) => b.textContent?.trim() === 'Delete')!;
    expect(delBtn).toBeDefined();
    delBtn.click();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(0);
    await app.handleUndo();
    await flushStudioAsync();
    expect(app.getFloorItems().length).toBe(1);

    app.destroy();
    rootEl.remove();
  });
});
