import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  computeFrameTransformsThree,
  rosPosToThree,
  rosRpyDegToThreeQuat,
  rosSizeToThreeSize,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
  threePosToRos,
  threeQuatToRosRpyDeg,
} from '../src/spec/coords';
import {
  formatDriverModule,
  getDriverTarget,
  loadRigSpec,
  parseRigSpecJson,
  RigSpecError,
  serializeRigSpecJson,
  shortDriverName,
  validateRigSpec,
} from '../src/spec/loader';
import type { Vec3 } from '../src/spec/types';

const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/go2_mid360.rig.json');
const FIXTURE_RAW = fs.readFileSync(FIXTURE_PATH, 'utf-8');

describe('rig.spec.v1 loader & validator', () => {
  it('parses and validates the canonical go2_mid360 seed fixture', () => {
    const spec = parseRigSpecJson(FIXTURE_RAW);
    expect(spec.schema_version).toBe('rig.spec.v1');
    expect(spec.name).toBe('go2');
    expect(spec.root_link).toBe('base');
    expect(spec.base.kind).toBe('primitives');
    if (spec.base.kind === 'primitives') {
      expect(spec.base.bodies.length).toBeGreaterThanOrEqual(20);
    }

    expect(spec.contract?.name).toBe('Go2WebRtcContract');
    expect(spec.contract?.inputs).toEqual([{ port: 'cmd_vel', type: 'rc.msgs.Twist' }]);
    expect(spec.contract?.outputs).toEqual([
      { port: 'odom', type: 'rc.msgs.Pose' },
      { port: 'lidar', type: 'rc.msgs.PointCloud' },
      { port: 'front_camera', type: 'rc.msgs.Image' },
    ]);
    expect(spec.drivers?.mujoco).toBe('hardware.go2.mujoco:MujocoGo2WebRtc');
    expect(spec.drivers?.real).toBe('hardware.go2.webrtc:RealGo2WebRtc');
    expect(spec.drivers?.replay).toBe('ribcage.replay:ReplayDriver');

    expect(spec.mounts).toHaveLength(1);
    const lidarMount = spec.mounts[0]!;
    expect(lidarMount.name).toBe('lidar');
    expect(lidarMount.parent).toBe('front_camera');
    expect(lidarMount.xyz).toEqual([-0.032, 0.0, 0.12]);
    expect(lidarMount.rpy_deg).toEqual([0, 60, 0]);
    expect(lidarMount.rig.name).toBe('mid360');
    expect(lidarMount.rig.contract?.name).toBe('Mid360Contract');
    expect(lidarMount.rig.contract?.inputs).toEqual([]);
    expect(lidarMount.rig.contract?.outputs).toEqual([
      { port: 'scan', type: 'rc.msgs.PointCloud' },
    ]);
  });

  it('declares every body.link in base.links across fixtures/go2_mid360.rig.json and its mounts', () => {
    const rootSpec = parseRigSpecJson(FIXTURE_RAW);
    const verifyPrimitiveBaseLinks = (rig: typeof rootSpec, label: string) => {
      if (rig.base.kind === 'primitives') {
        expect(rig.base.links, `${label} must declare base.links`).toBeDefined();
        const declared = new Set(rig.base.links);
        expect(declared.has(rig.root_link), `${label}.base.links must include root_link`).toBe(
          true,
        );
        for (const body of rig.base.bodies) {
          expect(
            declared.has(body.link),
            `${label}.base.links must include body.link "${body.link}" (body "${body.name ?? ''}")`,
          ).toBe(true);
        }
      }
      for (const mount of rig.mounts) {
        verifyPrimitiveBaseLinks(mount.rig, `${label}.${mount.name}`);
      }
    };

    verifyPrimitiveBaseLinks(rootSpec, rootSpec.name);
    if (rootSpec.base.kind === 'primitives') {
      expect(rootSpec.base.links).toContain('front_camera');
    }
  });

  it('rejects unsupported schema_version and invalid primitives', () => {
    expect(() =>
      validateRigSpec({
        schema_version: 'rig.spec.v2',
        name: 'bad',
        root_link: 'base',
        base: { kind: 'preset', preset: 'go2' },
      }),
    ).toThrow(RigSpecError);

    expect(() =>
      validateRigSpec({
        schema_version: 'rig.spec.v1',
        name: 'bad_box',
        root_link: 'base',
        base: {
          kind: 'primitives',
          bodies: [{ kind: 'box', size: [-1, 1, 1] }],
        },
      }),
    ).toThrow(RigSpecError);
  });

  it('resolves relative assets.glb URLs against baseUrl', async () => {
    const raw = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: { kind: 'preset', preset: 'go2' },
      assets: { glb: './meshes/go2.glb' },
    };

    const { spec } = await loadRigSpec(JSON.stringify(raw), {
      baseUrl: 'https://docs.ribcage.dev/rigs/go2/spec.rig.json',
    });

    expect(spec.assets?.glb).toBe('https://docs.ribcage.dev/rigs/go2/meshes/go2.glb');
  });

  it('extracts concise driver targets, names, and modules from string and structured bindings', () => {
    expect(getDriverTarget('hardware.go2.mujoco:MujocoGo2WebRtc')).toBe(
      'hardware.go2.mujoco:MujocoGo2WebRtc',
    );
    expect(
      getDriverTarget({
        target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
        kwargs: { hz: 10.0 },
      }),
    ).toBe('hardware.mid360.mujoco:MujocoMid360Sensor');
    expect(getDriverTarget(undefined)).toBeUndefined();
    expect(getDriverTarget(null)).toBeUndefined();

    expect(shortDriverName('hardware.go2.mujoco:MujocoGo2WebRtc')).toBe('MujocoGo2WebRtc');
    expect(shortDriverName('ribcage.replay.ReplayDriver')).toBe('ReplayDriver');
    expect(
      shortDriverName({
        target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
        kwargs: { hz: 10.0, occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
      }),
    ).toBe('MujocoMid360Sensor');
    expect(shortDriverName(undefined)).toBe('unbound');

    expect(formatDriverModule('hardware.go2.mujoco:MujocoGo2WebRtc')).toBe('hardware.go2.mujoco');
    expect(
      formatDriverModule({
        target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
        kwargs: { hz: 10.0 },
      }),
    ).toBe('hardware.mid360.mujoco');
    expect(formatDriverModule(undefined)).toBe('no driver bound for world');
  });

  it('validates canonical preset, catalog, urdf, mjcf, and primitives bases plus legacy fallbacks', () => {
    const presetSpec = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: {
        kind: 'preset',
        ref: 'rigs.go2:Go2WebRtc',
        kwargs: { standing: true },
        catalog_id: 'go2',
        urdf_ref: 'hardware/go2/go2.urdf',
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['base'],
    });
    expect(presetSpec.base).toEqual({
      kind: 'preset',
      ref: 'rigs.go2:Go2WebRtc',
      kwargs: { standing: true },
      catalog_id: 'go2',
      urdf_ref: 'hardware/go2/go2.urdf',
    });

    const legacyPreset = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'go2_legacy',
      root_link: 'base',
      base: { kind: 'preset', preset: 'rigs.go2:Go2WebRtc' },
    });
    expect(legacyPreset.base).toEqual({ kind: 'preset', ref: 'rigs.go2:Go2WebRtc' });

    const catalogSpec = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'piper',
      root_link: 'base_link',
      base: { kind: 'catalog', robot: 'piper' },
    });
    expect(catalogSpec.base).toEqual({ kind: 'catalog', robot: 'piper' });

    const legacyCatalog = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'panda_legacy',
      root_link: 'panda_link0',
      base: { kind: 'catalog', id: 'panda' },
    });
    expect(legacyCatalog.base).toEqual({ kind: 'catalog', robot: 'panda' });

    const urdfSpec = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'custom_arm',
      root_link: 'base_link',
      base: {
        kind: 'urdf',
        path: 'robots/arm.urdf',
        package_dirs: { arm_desc: '/opt/arm_desc' },
        mjcf_path: 'robots/arm.xml',
      },
    });
    expect(urdfSpec.base).toEqual({
      kind: 'urdf',
      path: 'robots/arm.urdf',
      package_dirs: { arm_desc: '/opt/arm_desc' },
      mjcf_path: 'robots/arm.xml',
    });

    const mjcfSpec = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'mjcf_bot',
      root_link: 'trunk',
      base: {
        kind: 'mjcf',
        path: 'robots/bot.xml',
      },
    });
    expect(mjcfSpec.base).toEqual({
      kind: 'mjcf',
      path: 'robots/bot.xml',
    });

    const primSpec = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'rover',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base', 'wheel_fl'],
        mjcf_path: 'robots/rover.xml',
        joints: [
          {
            name: 'wheel_fl_joint',
            joint_type: 'continuous',
            parent: 'base',
            child: 'wheel_fl',
            xyz: [0.2, 0.15, 0],
            rpy_deg: [0, 0, 0],
            axis: [0, 1, 0],
            lower: null,
            upper: null,
          },
        ],
        bodies: [
          {
            link: 'base',
            name: 'chassis',
            shape: {
              kind: 'box',
              size: [0.5, 0.3, 0.1],
              xyz: [0, 0, 0.05],
              rpy_deg: [0, 0, 0],
              rgba: [0.2, 0.4, 0.6, 1.0],
              architectural: false,
            },
            xyz: [0, 0, 0],
            rpy_deg: [0, 0, 0],
            collision: true,
            visual: true,
            mass: 4.5,
            friction: [1.0, 0.005, 0.0001],
          },
          {
            link: 'wheel_fl',
            shape: {
              kind: 'cylinder',
              radius: 0.08,
              height: 0.04,
            },
            rgba: null,
            mass: null,
            friction: null,
          },
          // Legacy flat primitive fallback with cylinder length alias
          {
            name: 'legacy_mast',
            link: 'base',
            kind: 'cylinder',
            radius: 0.02,
            length: 0.25,
            xyz: [0, 0, 0.2],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
    });
    expect(primSpec.base.kind).toBe('primitives');
    if (primSpec.base.kind === 'primitives') {
      expect(primSpec.base.links).toEqual(['base', 'wheel_fl']);
      expect(primSpec.base.mjcf_path).toBe('robots/rover.xml');
      expect(primSpec.base.joints).toHaveLength(1);
      expect(primSpec.base.bodies).toHaveLength(3);
      expect(primSpec.base.bodies[0]!.shape).toMatchObject({ kind: 'box', size: [0.5, 0.3, 0.1] });
      expect(primSpec.base.bodies[1]!.shape).toEqual({
        kind: 'cylinder',
        radius: 0.08,
        height: 0.04,
      });
      expect(primSpec.base.bodies[2]).toEqual({
        link: 'base',
        name: 'legacy_mast',
        shape: { kind: 'cylinder', radius: 0.02, height: 0.25 },
        xyz: [0, 0, 0.2],
        rpy_deg: [0, 0, 0],
      });
    }
  });

  it('accepts nullable contract/assets/bounds and preserves extended rig.spec.v1 metadata', () => {
    const nullables = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'minimal',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      frames: [],
      mounts: [],
      contract: null,
      drivers: {},
      links: ['base'],
      bounds: null,
      assets: null,
    });
    expect(nullables.contract).toBeUndefined();
    expect(nullables.bounds).toBeUndefined();
    expect(nullables.assets).toBeUndefined();

    const go2RealBundle = validateRigSpec(
      {
        schema_version: 'rig.spec.v1',
        name: 'go2',
        root_link: 'base',
        base: {
          kind: 'preset',
          ref: 'rigs.go2_mid360:Go2WebRtcMid360',
          catalog_id: 'go2',
        },
        frames: [],
        mounts: [
          {
            name: 'lidar',
            parent: 'front_camera',
            xyz: [-0.072703, 0.0, 0.0965],
            rpy_deg: [0.0, 60.0, 0.0],
            rig: {
              schema_version: 'rig.spec.v1',
              name: 'mid360',
              root_link: 'mid360_base',
              base: {
                kind: 'preset',
                ref: 'hardware.mid360.rig:Mid360',
                kwargs: { occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
                urdf_ref: 'hardware/mid360/data/urdf/mid360.urdf',
              },
              frames: [],
              mounts: [],
              drivers: {
                mujoco: {
                  target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
                  kwargs: { hz: 10.0, occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
                },
              },
              links: ['mid360_base', 'mid360_link'],
              contract: {
                name: 'Mid360Contract',
                ref: 'hardware.mid360.contract:Mid360Contract',
                inputs: [],
                outputs: [{ port: 'scan', type: 'PointCloud' }],
              },
              assets: {
                glb: 'go2_lidar.glb',
                coordinate_system: 'gltf_y_up',
                source_hash: 'e89f838905e57384b12312c8268243fc04e77637c744d3cccc858786afdde549',
                link_nodes: ['mid360_base', 'mid360_link'],
                center: [-0.004102, 0.030092, -0.000014],
                bounds: {
                  min: [-0.040298, 0.000086, -0.032391],
                  max: [0.032093, 0.060097, 0.032364],
                },
              },
            },
          },
        ],
        drivers: {
          mujoco: 'hardware.go2.mujoco:MujocoGo2WebRtc',
        },
        links: ['base', 'front_camera', 'go2.lidar.mid360_base', 'go2.lidar.mid360_link'],
        contract: {
          name: 'Go2WebRtcContract',
          ref: 'hardware.go2.contracts:Go2WebRtcContract',
          inputs: [{ port: 'cmd_vel', type: 'Twist' }],
          outputs: [
            { port: 'odom', type: 'Pose' },
            { port: 'lidar', type: 'PointCloud' },
            { port: 'front_camera', type: 'Image', optional: true },
          ],
        },
        bounds: {
          length: 0.73,
          width: 0.32,
          height: 0.39,
          xyz: [-0.035, 0.0, -0.105],
          rpy_deg: [0, 0, 0],
        },
        assets: {
          glb: 'go2.glb',
          coordinate_system: 'gltf_y_up',
          source_hash: '4e105f42728dd97403b4aed2175b1b882f91d93b6e1c32776e585810ee35dd02',
          link_nodes: ['base', 'front_camera'],
          center: [-0.035663, -0.105486, -0.000001],
          bounds: {
            min: [-0.400763, -0.299413, -0.161703],
            max: [0.329437, 0.08844, 0.161701],
          },
        },
      },
      'rig',
      'https://docs.ribcage.dev/assets/go2/go2.rig.json',
    );

    expect(go2RealBundle.contract?.ref).toBe('hardware.go2.contracts:Go2WebRtcContract');
    expect(go2RealBundle.contract?.outputs[2]?.optional).toBe(true);
    expect(go2RealBundle.bounds).toEqual({
      length: 0.73,
      width: 0.32,
      height: 0.39,
      xyz: [-0.035, 0.0, -0.105],
      rpy_deg: [0, 0, 0],
    });
    expect(go2RealBundle.assets?.glb).toBe('https://docs.ribcage.dev/assets/go2/go2.glb');
    expect(go2RealBundle.assets?.coordinate_system).toBe('gltf_y_up');
    expect(go2RealBundle.assets?.source_hash).toBe(
      '4e105f42728dd97403b4aed2175b1b882f91d93b6e1c32776e585810ee35dd02',
    );
    expect(go2RealBundle.assets?.link_nodes).toEqual(['base', 'front_camera']);
    const lidarRig = go2RealBundle.mounts[0]!.rig;
    expect(lidarRig.drivers?.mujoco).toEqual({
      target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
      kwargs: { hz: 10.0, occlusion_path: 'rigs/data/go2_mid360_occlusion.npz' },
    });
    expect(lidarRig.assets?.glb).toBe('https://docs.ribcage.dev/assets/go2/go2_lidar.glb');
  });

  it('parses every starter catalog entry from public/catalog/catalog.json and matches schema & metadata', () => {
    const catalogDir = path.resolve(__dirname, '../public/catalog');
    const catalogDoc = JSON.parse(
      fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf-8'),
    ) as {
      schema_version: string;
      entries: Array<{
        id: string;
        spec: string;
        glb: string;
        glb_bytes: number;
        source_hash: string;
        link_count: number;
        mount_count: number;
        lazy?: boolean;
        python_attr?: string;
        urdf_source?: { urdf_url: string; raw_base_url: string; commit: string };
      }>;
    };

    const schemaDoc = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../schemas/rig.spec.v1.schema.json'), 'utf-8'),
    ) as {
      $defs?: {
        baseDescriptor?: { oneOf?: Array<{ properties?: { kind?: { const?: string } } }> };
      };
    };
    const schemaBaseKinds = new Set(
      (schemaDoc.$defs?.baseDescriptor?.oneOf ?? [])
        .map((opt) => opt.properties?.kind?.const)
        .filter((k): k is string => typeof k === 'string'),
    );
    expect(schemaBaseKinds).toEqual(
      new Set(['preset', 'catalog', 'urdf', 'mjcf', 'primitives', 'fiducial']),
    );

    expect(catalogDoc.entries.length).toBeGreaterThanOrEqual(145);
    const seenIds = new Set<string>();
    const bundledEntries = catalogDoc.entries.filter((e) => !e.lazy);
    const lazyEntries = catalogDoc.entries.filter((e) => Boolean(e.lazy));
    expect(bundledEntries.length).toBe(19);
    expect(lazyEntries.length).toBeGreaterThanOrEqual(130);

    const presetRefPattern = /^[A-Za-z_][A-Za-z0-9_.]*:[A-Za-z_][A-Za-z0-9_]*$/;

    for (const entry of catalogDoc.entries) {
      expect(seenIds.has(entry.id), `duplicate catalog id ${entry.id}`).toBe(false);
      seenIds.add(entry.id);
    }

    for (const entry of bundledEntries) {
      const specPath = path.join(catalogDir, entry.spec);
      const glbPath = path.join(catalogDir, entry.glb);
      expect(fs.existsSync(specPath)).toBe(true);
      expect(fs.existsSync(glbPath)).toBe(true);
      expect(fs.statSync(glbPath).size).toBe(entry.glb_bytes);

      const spec = parseRigSpecJson(fs.readFileSync(specPath, 'utf-8'));
      expect(spec.schema_version).toBe('rig.spec.v1');
      expect(schemaBaseKinds.has(spec.base.kind)).toBe(true);
      if (spec.base.kind === 'preset') {
        expect(spec.base.ref).toMatch(presetRefPattern);
      }
      expect(spec.assets?.glb).toBe(entry.glb);
      expect(spec.assets?.source_hash).toBe(entry.source_hash);
      expect(spec.assets?.link_nodes?.length).toBe(entry.link_count);
      expect(spec.mounts.length).toBe(entry.mount_count);

      for (const mount of spec.mounts) {
        if (mount.rig.assets?.glb) {
          expect(fs.existsSync(path.join(catalogDir, mount.rig.assets.glb))).toBe(true);
        }
        if (mount.rig.base.kind === 'preset') {
          expect(mount.rig.base.ref).toMatch(presetRefPattern);
        }
      }
    }

    for (const entry of lazyEntries as Array<{
      id: string;
      spec: string;
      python_attr?: string;
      urdf_source?: { urdf_url: string; raw_base_url: string; commit: string };
    }>) {
      expect(entry.spec).toBe('');
      expect(entry.python_attr).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
      const urdfUrl = entry.urdf_source?.urdf_url ?? '';
      if (/^https:\/\//.test(urdfUrl)) {
        expect(urdfUrl).toMatch(/^https:\/\//);
      } else {
        expect(urdfUrl).toMatch(/^(?:\.\/catalog\/|catalog\/)?urdf\/[A-Za-z0-9_.-]+\.urdf$/);
        const relUnderCatalog = urdfUrl.replace(/^(?:\.\/)?catalog\//, '').replace(/^\.\//, '');
        const bakedPath = path.join(catalogDir, relUnderCatalog);
        expect(fs.existsSync(bakedPath), `missing baked URDF for ${entry.id}: ${bakedPath}`).toBe(
          true,
        );
      }
      expect(entry.urdf_source?.raw_base_url).toMatch(/^https:\/\//);
      expect(entry.urdf_source?.commit.length).toBeGreaterThan(0);
    }
  });
});

describe('ROS Z-up <-> Three.js Y-up coordinate transforms', () => {
  it('round-trips positions accurately via [x, z, -y]', () => {
    const samples: Vec3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.295, -0.14, 0.383],
      [-0.032, 0.55, -0.12],
    ];

    for (const ros of samples) {
      const three = rosPosToThree(ros);
      expect(three.x).toBeCloseTo(ros[0], 9);
      expect(three.y).toBeCloseTo(ros[2], 9);
      expect(three.z).toBeCloseTo(-ros[1], 9);

      const back = threePosToRos(three);
      expect(back[0]).toBeCloseTo(ros[0], 9);
      expect(back[1]).toBeCloseTo(ros[1], 9);
      expect(back[2]).toBeCloseTo(ros[2], 9);
    }

    expect(rosSizeToThreeSize([0.38, 0.19, 0.1])).toEqual([0.38, 0.1, 0.19]);
  });

  it('round-trips extrinsic XYZ RPY angles in degrees cleanly', () => {
    const angles: Vec3[] = [
      [0, 0, 0],
      [0, 60, 0],
      [30, -25, 45],
      [-15, 42, -120],
      [10, 0, 90],
    ];

    for (const rpy of angles) {
      const qThree = rosRpyDegToThreeQuat(rpy);
      const back = threeQuatToRosRpyDeg(qThree);
      expect(back[0]).toBeCloseTo(rpy[0], 5);
      expect(back[1]).toBeCloseTo(rpy[1], 5);
      expect(back[2]).toBeCloseTo(rpy[2], 5);
    }
  });

  it('preserves ROS +60 deg pitch direction (tilts +Z top forward toward +X)', () => {
    const qThree = rosRpyDegToThreeQuat([0, 60, 0]);
    // ROS +Z is Three.js +Y
    const topVecThree = new THREE.Vector3(0, 1, 0).applyQuaternion(qThree);
    // In ROS, Ry(+60) * (0,0,1) = (sin 60, 0, cos 60) -> Three (sin 60, cos 60, 0)
    expect(topVecThree.x).toBeCloseTo(Math.sin(Math.PI / 3), 6);
    expect(topVecThree.y).toBeCloseTo(Math.cos(Math.PI / 3), 6);
    expect(topVecThree.z).toBeCloseTo(0, 6);
  });

  it('round-trips full Matrix4 transforms and preserves composition homomorphism', () => {
    const aXyz: Vec3 = [0.295, 0.05, 0.032];
    const aRpy: Vec3 = [10, 15, -20];
    const bXyz: Vec3 = [-0.032, 0.0, 0.12];
    const bRpy: Vec3 = [0, 60, 0];

    const mA = rosTransformToThreeMatrix(aXyz, aRpy);
    const backA = threeMatrixToRosTransform(mA);
    expect(backA.xyz[0]).toBeCloseTo(aXyz[0], 6);
    expect(backA.xyz[1]).toBeCloseTo(aXyz[1], 6);
    expect(backA.xyz[2]).toBeCloseTo(aXyz[2], 6);
    expect(backA.rpy_deg[0]).toBeCloseTo(aRpy[0], 5);
    expect(backA.rpy_deg[1]).toBeCloseTo(aRpy[1], 5);
    expect(backA.rpy_deg[2]).toBeCloseTo(aRpy[2], 5);

    const mB = rosTransformToThreeMatrix(bXyz, bRpy);
    const composedThree = mA.clone().multiply(mB);

    // Verify transforming a local point in Three space matches ROS composition
    const localPtRos: Vec3 = [0.1, 0.2, 0.3];
    const localPtThree = rosPosToThree(localPtRos);
    const worldPtThree = localPtThree.clone().applyMatrix4(composedThree);

    // Manual ROS composition
    const qA = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (aRpy[0] * Math.PI) / 180,
        (aRpy[1] * Math.PI) / 180,
        (aRpy[2] * Math.PI) / 180,
        'ZYX',
      ),
    );
    const qB = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (bRpy[0] * Math.PI) / 180,
        (bRpy[1] * Math.PI) / 180,
        (bRpy[2] * Math.PI) / 180,
        'ZYX',
      ),
    );
    const ptInA = new THREE.Vector3(...localPtRos)
      .applyQuaternion(qB)
      .add(new THREE.Vector3(...bXyz));
    const ptInWorldRos = ptInA.applyQuaternion(qA).add(new THREE.Vector3(...aXyz));
    const expectedThree = rosPosToThree([ptInWorldRos.x, ptInWorldRos.y, ptInWorldRos.z]);

    expect(worldPtThree.x).toBeCloseTo(expectedThree.x, 6);
    expect(worldPtThree.y).toBeCloseTo(expectedThree.y, 6);
    expect(worldPtThree.z).toBeCloseTo(expectedThree.z, 6);
  });

  it('resolves frame chains in computeFrameTransformsThree', () => {
    const spec = parseRigSpecJson(FIXTURE_RAW);
    const frames = computeFrameTransformsThree(spec);
    const frontCam = frames.get('front_camera');
    expect(frontCam).toBeDefined();
    const pos = new THREE.Vector3().setFromMatrixPosition(frontCam!);
    expect(pos.x).toBeCloseTo(0.295, 6);
    expect(pos.y).toBeCloseTo(0.032, 6);
    expect(pos.z).toBeCloseTo(0, 6);
  });

  it('resolves custom frames and mounts chained from baseLinkTransforms (named GLB links)', () => {
    const baseSpec = parseRigSpecJson(FIXTURE_RAW);
    const glbHeadMat = rosTransformToThreeMatrix([0.28, 0.0, 0.09], [0, 0, 90]);
    const glbCamMat = rosTransformToThreeMatrix([0.31, 0.02, 0.05], [0, 0, 0]);
    const baseLinkTransforms = new Map<string, THREE.Matrix4>([
      ['Head_upper', glbHeadMat],
      ['front_camera', glbCamMat],
    ]);

    const specWithGlbFrames = {
      ...baseSpec,
      frames: [
        {
          name: 'head_mount_plate',
          parent: 'Head_upper',
          xyz: [0.05, 0, 0.04] as [number, number, number],
          rpy_deg: [0, 0, 0] as [number, number, number],
        },
        {
          name: 'head_lidar_tip',
          parent: 'head_mount_plate',
          xyz: [0.02, 0.01, 0.03] as [number, number, number],
          rpy_deg: [0, 0, 0] as [number, number, number],
        },
      ],
    };

    const resolved = computeFrameTransformsThree(specWithGlbFrames, baseLinkTransforms);

    // root_link defaults to identity when absent from baseLinkTransforms
    const rootMat = resolved.get('base');
    expect(rootMat).toBeDefined();
    expect(rootMat!.equals(new THREE.Matrix4().identity())).toBe(true);

    // Direct named GLB link preserved for mount parents like front_camera
    const resolvedCam = resolved.get('front_camera');
    expect(resolvedCam).toBeDefined();
    const camPos = new THREE.Vector3().setFromMatrixPosition(resolvedCam!);
    expect(camPos.x).toBeCloseTo(0.31, 6);
    expect(camPos.y).toBeCloseTo(0.05, 6);
    expect(camPos.z).toBeCloseTo(-0.02, 6);

    // Multi-hop frame chain starting from GLB link Head_upper (rotated +90 deg ROS yaw: local +X -> world +Y_ros -> Three -Z)
    const resolvedTip = resolved.get('head_lidar_tip');
    expect(resolvedTip).toBeDefined();
    const tipPos = new THREE.Vector3().setFromMatrixPosition(resolvedTip!);
    // Head_upper at ROS (0.28, 0, 0.09) with yaw +90 deg:
    // combined local offset (0.07, 0.01, 0.07) rotates to ROS (-0.01, 0.07, 0.07)
    // world ROS = (0.27, 0.07, 0.16) -> Three.js = (0.27, 0.16, -0.07)
    expect(tipPos.x).toBeCloseTo(0.27, 6);
    expect(tipPos.y).toBeCloseTo(0.16, 6);
    expect(tipPos.z).toBeCloseTo(-0.07, 6);

    // Mount attached to named GLB link parent composes directly off resolved.get(mount.parent)
    const mountParent = resolved.get('Head_upper')!.clone();
    const mountComposed = mountParent.multiply(rosTransformToThreeMatrix([0, 0, 0.05], [0, 0, 0]));
    const mountPos = new THREE.Vector3().setFromMatrixPosition(mountComposed);
    expect(mountPos.x).toBeCloseTo(0.28, 6);
    expect(mountPos.y).toBeCloseTo(0.14, 6);
    expect(mountPos.z).toBeCloseTo(0, 6);
  });

  it('validates and round-trip preserves declarative rig.spec.v1 metadata fields (#433)', () => {
    const raw = {
      schema_version: 'rig.spec.v1',
      name: 'custom_drone',
      root_link: 'body',
      base: { kind: 'preset', ref: 'acme.drones:HexaDrone' },
      frames: [],
      mounts: [],
      category: 'composed',
      default_name: 'hexa',
      accepts_name: true,
      default_mount_name: 'payload',
      python_preset: 'acme.drones:HexaDrone',
      python_import: 'from acme.drones import HexaDrone',
      builtin_mounts: [
        {
          name: 'gimbal',
          parent: 'belly_plate',
          xyz: [0.05, 0, -0.08],
          rpy_deg: [0, 15, 0],
          child_name: 'cam_gimbal',
          child_ref: 'acme.sensors:GimbalCam',
          child_kwargs: { fps: 60 },
        },
      ],
      mount_hints: [
        {
          parent: 'top_deck',
          xyz: [0.1, 0, 0.04],
          rpy_deg: [0, 0, 90],
          mount_name: 'drone_dock',
          root_only: true,
        },
      ],
    };

    const validated = validateRigSpec(raw);
    expect(validated.category).toBe('composed');
    expect(validated.default_name).toBe('hexa');
    expect(validated.accepts_name).toBe(true);
    expect(validated.default_mount_name).toBe('payload');
    expect(validated.python_preset).toBe('acme.drones:HexaDrone');
    expect(validated.python_import).toBe('from acme.drones import HexaDrone');
    expect(validated.builtin_mounts).toEqual(raw.builtin_mounts);
    expect(validated.mount_hints).toEqual(raw.mount_hints);

    // Round-trip through serializeRigSpecJson -> parseRigSpecJson
    const exportedJson = serializeRigSpecJson(validated);
    const reparsed = parseRigSpecJson(exportedJson);
    expect(reparsed.category).toBe('composed');
    expect(reparsed.default_name).toBe('hexa');
    expect(reparsed.accepts_name).toBe(true);
    expect(reparsed.default_mount_name).toBe('payload');
    expect(reparsed.python_preset).toBe('acme.drones:HexaDrone');
    expect(reparsed.python_import).toBe('from acme.drones import HexaDrone');
    expect(reparsed.builtin_mounts).toEqual(raw.builtin_mounts);
    expect(reparsed.mount_hints).toEqual(raw.mount_hints);

    // Rejects invalid builtin_mounts / mount_hints
    expect(() =>
      validateRigSpec({ ...raw, builtin_mounts: [{ name: 'bad', parent: 'body' }] }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({ ...raw, mount_hints: [{ parent: '', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] }] }),
    ).toThrow(RigSpecError);
  });
});
