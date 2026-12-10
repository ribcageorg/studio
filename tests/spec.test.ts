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
  loadRigSpec,
  parseRigSpecJson,
  RigSpecError,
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

  it('extracts concise shortDriverName from Python import paths', () => {
    expect(shortDriverName('hardware.go2.mujoco:MujocoGo2WebRtc')).toBe('MujocoGo2WebRtc');
    expect(shortDriverName('ribcage.replay.ReplayDriver')).toBe('ReplayDriver');
    expect(shortDriverName(undefined)).toBe('unbound');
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
});
