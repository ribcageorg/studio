import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { parseRigSpecJson, resolveAssetUrl, serializeRigSpecJson } from '../src/spec/loader';
import { addCustomFrameAtPath, addOpticalFrameAtPath, attachSubRigAtPath } from '../src/studio/state';
import type { RigSpec } from '../src/spec/types';
import {
  applyMeshExportFormat,
  composeJoinedUrdfForSpec,
  joinRigSpecUrdf,
  parseUrdfXml,
  type XmlElement,
} from '../src/spec/urdfJoin';
import { bundleJoinedUrdfZip, crc32 } from '../src/spec/zipWriter';
import {
  fetchStudioCatalog,
  loadCatalogEntrySpec,
  resolveCatalogEntryUrdfAssets,
  type LoadedCatalog,
} from '../src/studio/catalog';

const GO2_URDF = `<?xml version="1.0"?>
<robot name="go2">
  <material name="dark_grey">
    <color rgba="0.2 0.2 0.2 1.0"/>
  </material>
  <link name="base">
    <inertial>
      <origin xyz="0.02 0 0" rpy="0 0 0"/>
      <mass value="6.921"/>
      <inertia ixx="0.024" ixy="0.0" ixz="0.0" iyy="0.098" iyz="0.0" izz="0.107"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://go2_description/meshes/base.dae" scale="1 1 1"/>
      </geometry>
      <material name="dark_grey"/>
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://go2_description/meshes/base.dae"/>
      </geometry>
    </collision>
  </link>
  <link name="FL_hip">
    <inertial>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <mass value="0.678"/>
      <inertia ixx="0.00048" ixy="0" ixz="0" iyy="0.00088" iyz="0" izz="0.00059"/>
    </inertial>
    <visual>
      <geometry>
        <mesh filename="meshes/hip.stl"/>
      </geometry>
      <material name="dark_grey"/>
    </visual>
    <collision>
      <geometry>
        <cylinder radius="0.046" length="0.04"/>
      </geometry>
    </collision>
  </link>
  <link name="front_camera"/>
  <joint name="FL_hip_joint" type="revolute">
    <origin xyz="0.1934 0.0465 0" rpy="0 0 0"/>
    <parent link="base"/>
    <child link="FL_hip"/>
    <axis xyz="1 0 0"/>
    <limit lower="-1.0472" upper="1.0472" effort="23.7" velocity="30.1"/>
    <dynamics damping="0.01" friction="0.2"/>
    <calibration rising="0.0" falling="0.0"/>
    <safety_controller soft_lower_limit="-1.0" soft_upper_limit="1.0" k_position="10" k_velocity="1"/>
  </joint>
  <joint name="front_camera_joint" type="fixed">
    <origin xyz="0.32 0 0.04" rpy="0 0 0"/>
    <parent link="base"/>
    <child link="front_camera"/>
  </joint>
</robot>
`;

const COMPUTE_URDF = `<?xml version="1.0"?>
<robot name="go2_compute">
  <material name="dark_grey">
    <color rgba="0.15 0.15 0.15 1.0"/>
  </material>
  <link name="compute_base">
    <inertial>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <mass value="0.85"/>
      <inertia ixx="0.002" ixy="0" ixz="0" iyy="0.003" iyz="0" izz="0.004"/>
    </inertial>
    <visual>
      <geometry>
        <mesh filename="meshes/compute_box.stl"/>
      </geometry>
      <material name="dark_grey"/>
    </visual>
    <collision>
      <geometry>
        <box size="0.18 0.12 0.04"/>
      </geometry>
    </collision>
  </link>
  <link name="compute_top"/>
  <joint name="compute_top_joint" type="fixed">
    <origin xyz="0 0 0.045" rpy="0 0 0"/>
    <parent link="compute_base"/>
    <child link="compute_top"/>
  </joint>
</robot>
`;

const MID360_URDF = `<?xml version="1.0"?>
<robot name="mid360">
  <material name="dark_grey">
    <color rgba="0.1 0.1 0.1 1.0"/>
  </material>
  <link name="mid360_base">
    <inertial>
      <origin xyz="0 0 0.03" rpy="0 0 0"/>
      <mass value="0.265"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0002" iyz="0" izz="0.00025"/>
    </inertial>
    <visual>
      <geometry>
        <mesh filename="meshes/mid360.stl"/>
      </geometry>
      <material name="dark_grey"/>
    </visual>
    <collision>
      <geometry>
        <cylinder radius="0.033" length="0.06"/>
      </geometry>
    </collision>
  </link>
  <link name="mid360_link"/>
  <joint name="mid360_optical_joint" type="fixed">
    <origin xyz="0 0 0.047" rpy="0 0 0"/>
    <parent link="mid360_base"/>
    <child link="mid360_link"/>
  </joint>
  <joint name="mid360_mimic_helper" type="revolute">
    <origin xyz="0 0 0" rpy="0 0 0"/>
    <parent link="mid360_base"/>
    <child link="mid360_link"/>
    <axis xyz="0 0 1"/>
    <limit lower="-1" upper="1" effort="1" velocity="1"/>
    <mimic joint="mid360_optical_joint" multiplier="1.0" offset="0.0"/>
  </joint>
</robot>
`;

function parseAttrNumbers(raw: string | undefined): number[] {
  return (raw ?? '')
    .trim()
    .split(/\s+/)
    .map((s) => Number(s));
}

function getChildrenByTag(el: XmlElement, tag: string): XmlElement[] {
  return el.children.filter((c) => c.tag === tag);
}

describe('Pure client-side physics-grade URDF merger (src/spec/urdfJoin.ts)', () => {
  it('merges arbitrary-depth mounts (Go2 -> Compute -> Mid-360), preserves full physics & joints, resolves TF frames, and rewrites meshes', () => {
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2_stack',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      frames: [
        {
          name: 'back_deck',
          parent: 'base',
          xyz: [-0.05, 0, 0.08],
          rpy_deg: [0, 0, 180],
        },
        {
          name: 'deck_riser',
          parent: 'back_deck',
          xyz: [0.02, 0.01, 0.03],
          rpy_deg: [90, -45, 0],
        },
      ],
      mounts: [
        {
          name: 'go2-compute',
          parent: 'deck_riser',
          xyz: [0, 0, 0.01],
          rpy_deg: [0, 0, 90],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'go2_compute',
            root_link: 'compute_base',
            base: { kind: 'catalog', robot: 'go2_compute' },
            frames: [],
            mounts: [
              {
                name: 'mid-360',
                parent: 'compute_top',
                xyz: [0.04, 0, 0.02],
                rpy_deg: [0, 30, 0],
                rig: {
                  schema_version: 'rig.spec.v1',
                  name: 'mid360',
                  root_link: 'mid360_base',
                  base: { kind: 'catalog', robot: 'mid360' },
                  frames: [],
                  mounts: [],
                },
              },
            ],
          },
        },
      ],
    };

    const result = joinRigSpecUrdf(spec, {
      sources: {
        '': {
          urdfXml: GO2_URDF,
          meshes: {
            'package://go2_description/meshes/base.dae': '/api/meshes/go2/base.dae',
            'meshes/hip.stl': '/api/meshes/go2/hip.stl',
          },
        },
        'go2-compute': {
          urdfXml: COMPUTE_URDF,
          meshes: {
            'meshes/compute_box.stl': '/api/meshes/compute/compute_box.stl',
          },
        },
        'go2-compute/mid-360': {
          urdfXml: MID360_URDF,
          meshes: {
            'meshes/mid360.stl': '/api/meshes/mid360/mid360.stl',
          },
        },
      },
    });

    const robot = parseUrdfXml(result.urdfXml);
    expect(robot.tag).toBe('robot');
    expect(robot.attrs.name).toBe('go2_stack');

    const links = getChildrenByTag(robot, 'link');
    const joints = getChildrenByTag(robot, 'joint');
    const materials = getChildrenByTag(robot, 'material');

    const linkNames = links.map((l) => l.attrs.name);
    const jointNames = joints.map((j) => j.attrs.name);
    const materialNames = materials.map((m) => m.attrs.name);

    // Zero duplicate names across links, joints, and top-level materials
    expect(new Set(linkNames).size).toBe(linkNames.length);
    expect(new Set(jointNames).size).toBe(jointNames.length);
    expect(new Set(materialNames).size).toBe(materialNames.length);

    // Root links unprefixed; depth-1 and depth-2 deterministically prefixed with sanitized mount paths
    expect(linkNames).toContain('base');
    expect(linkNames).toContain('FL_hip');
    expect(linkNames).toContain('back_deck');
    expect(linkNames).toContain('deck_riser');
    expect(linkNames).toContain('go2_compute__compute_base');
    expect(linkNames).toContain('go2_compute__compute_top');
    expect(linkNames).toContain('go2_compute__mid_360__mid360_base');
    expect(linkNames).toContain('go2_compute__mid_360__mid360_link');

    // Materials prefixed per mount so dark_grey never collides
    expect(materialNames).toEqual([
      'dark_grey',
      'go2_compute__dark_grey',
      'go2_compute__mid_360__dark_grey',
    ]);

    // Articulated revolute joint preserves axis, limit, dynamics, calibration, safety_controller
    const flHipJoint = joints.find((j) => j.attrs.name === 'FL_hip_joint')!;
    expect(flHipJoint.attrs.type).toBe('revolute');
    expect(flHipJoint.children.find((c) => c.tag === 'axis')?.attrs.xyz).toBe('1 0 0');
    expect(flHipJoint.children.find((c) => c.tag === 'limit')?.attrs).toEqual({
      lower: '-1.0472',
      upper: '1.0472',
      effort: '23.7',
      velocity: '30.1',
    });
    expect(flHipJoint.children.find((c) => c.tag === 'dynamics')?.attrs).toEqual({
      damping: '0.01',
      friction: '0.2',
    });
    expect(flHipJoint.children.find((c) => c.tag === 'calibration')).toBeDefined();
    expect(flHipJoint.children.find((c) => c.tag === 'safety_controller')).toBeDefined();

    // Mimic joint reference is rewritten with sub-rig prefix
    const mimicJoint = joints.find((j) => j.attrs.name === 'go2_compute__mid_360__mid360_mimic_helper')!;
    expect(mimicJoint.children.find((c) => c.tag === 'mimic')?.attrs.joint).toBe(
      'go2_compute__mid_360__mid360_optical_joint',
    );

    // Custom TF frame chain: deck_riser attached to back_deck with exact rpy_deg -> rad conversion
    const deckRiserJoint = joints.find((j) => j.attrs.name === 'deck_riser_joint')!;
    expect(deckRiserJoint.attrs.type).toBe('fixed');
    expect(deckRiserJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe('back_deck');
    expect(deckRiserJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe('deck_riser');
    const riserOrigin = deckRiserJoint.children.find((c) => c.tag === 'origin')!;
    expect(parseAttrNumbers(riserOrigin.attrs.xyz)).toEqual([0.02, 0.01, 0.03]);
    const riserRpy = parseAttrNumbers(riserOrigin.attrs.rpy);
    expect(riserRpy[0]).toBeCloseTo(Math.PI / 2, 6);
    expect(riserRpy[1]).toBeCloseTo(-Math.PI / 4, 6);
    expect(riserRpy[2]).toBeCloseTo(0, 6);

    // Mount joint attaches go2-compute to custom TF frame `deck_riser`
    const computeMountJoint = joints.find((j) => j.attrs.name === 'go2_compute__mount_joint')!;
    expect(computeMountJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe('deck_riser');
    expect(computeMountJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe(
      'go2_compute__compute_base',
    );
    const computeRpy = parseAttrNumbers(
      computeMountJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy,
    );
    expect(computeRpy[2]).toBeCloseTo(Math.PI / 2, 6);

    // Nested mount joint attaches mid-360 to go2_compute__compute_top with 30 deg pitch
    const lidarMountJoint = joints.find(
      (j) => j.attrs.name === 'go2_compute__mid_360__mount_joint',
    )!;
    expect(lidarMountJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe(
      'go2_compute__compute_top',
    );
    expect(lidarMountJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe(
      'go2_compute__mid_360__mid360_base',
    );
    const lidarRpy = parseAttrNumbers(
      lidarMountJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy,
    );
    expect(lidarRpy[1]).toBeCloseTo((30 * Math.PI) / 180, 6);

    // Mesh paths rewritten in both <visual> and <collision>, deduplicated to 4 unique files
    expect(result.meshes).toHaveLength(4);
    expect(result.meshes.map((m) => m.archivePath)).toEqual([
      'meshes/base.dae',
      'meshes/hip.stl',
      'meshes/go2_compute__compute_box.stl',
      'meshes/go2_compute__mid_360__mid360.stl',
    ]);
    expect(result.meshes[0]?.url).toBe('/api/meshes/go2/base.dae');
    expect(result.meshes[0]?.format).toBe('dae');
    expect(result.meshes[0]?.coordinateSystem).toBe('ros_z_up');

    // Base link visual & collision both point to rewritten `meshes/base.dae` and preserve `scale`
    const baseLink = links.find((l) => l.attrs.name === 'base')!;
    const baseVisMesh = baseLink.children
      .find((c) => c.tag === 'visual')!
      .children.find((c) => c.tag === 'geometry')!
      .children.find((c) => c.tag === 'mesh')!;
    const baseColMesh = baseLink.children
      .find((c) => c.tag === 'collision')!
      .children.find((c) => c.tag === 'geometry')!
      .children.find((c) => c.tag === 'mesh')!;
    expect(baseVisMesh.attrs.filename).toBe('meshes/base.dae');
    expect(baseVisMesh.attrs.scale).toBe('1 1 1');
    expect(baseColMesh.attrs.filename).toBe('meshes/base.dae');

    // Summary counts
    expect(result.summary).toEqual({
      linkCount: 9,
      jointCount: 9,
      actuatedJointCount: 2,
      inertialCount: 4,
      collisionCount: 4,
      meshCount: 4,
      synthesizedRigs: [],
    });
  });

  it('handles duplicate mounts (2x Mid-360) with zero link, joint, material, or mesh collisions', () => {
    const mid360Spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mid360',
      root_link: 'mid360_base',
      base: { kind: 'catalog', robot: 'mid360' },
      frames: [],
      mounts: [],
    };
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'dual_lidar_go2',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      frames: [],
      mounts: [
        {
          name: 'lidar_front',
          parent: 'front_camera',
          xyz: [0.05, 0, 0.08],
          rpy_deg: [0, 30, 0],
          rig: structuredClone(mid360Spec),
        },
        {
          name: 'lidar_rear',
          parent: 'base',
          xyz: [-0.25, 0, 0.12],
          rpy_deg: [0, -20, 180],
          rig: structuredClone(mid360Spec),
        },
      ],
    };

    const result = joinRigSpecUrdf(spec, {
      sources: {
        '': { urdfXml: GO2_URDF },
        mid360: {
          urdfXml: MID360_URDF,
          meshes: { 'meshes/mid360.stl': 'https://cdn.example.com/meshes/mid360.stl' },
        },
      },
    });

    const robot = parseUrdfXml(result.urdfXml);
    const linkNames = getChildrenByTag(robot, 'link').map((l) => l.attrs.name);
    const jointNames = getChildrenByTag(robot, 'joint').map((j) => j.attrs.name);
    const materialNames = getChildrenByTag(robot, 'material').map((m) => m.attrs.name);

    expect(new Set(linkNames).size).toBe(linkNames.length);
    expect(new Set(jointNames).size).toBe(jointNames.length);
    expect(new Set(materialNames).size).toBe(materialNames.length);

    expect(linkNames).toContain('lidar_front__mid360_base');
    expect(linkNames).toContain('lidar_rear__mid360_base');
    expect(materialNames).toContain('lidar_front__dark_grey');
    expect(materialNames).toContain('lidar_rear__dark_grey');

    const meshPaths = result.meshes.map((m) => m.archivePath);
    expect(new Set(meshPaths).size).toBe(meshPaths.length);
    expect(meshPaths).toContain('meshes/lidar_front__mid360.stl');
    expect(meshPaths).toContain('meshes/lidar_rear__mid360.stl');
  });

  it('synthesizes physically valid URDF with computed inertials & articulated joints for primitive-body rigs', () => {
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'demo_rover',
      root_link: 'base_link',
      base: {
        kind: 'primitives',
        links: ['base_link', 'wheel_left'],
        bodies: [
          {
            link: 'base_link',
            name: 'chassis',
            shape: { kind: 'box', size: [0.6, 0.4, 0.2] },
            mass: 12,
            rgba: [0.2, 0.3, 0.4, 1],
          },
          {
            link: 'wheel_left',
            name: 'wheel',
            shape: { kind: 'cylinder', radius: 0.1, height: 0.05 },
            mass: 1.5,
          },
        ],
        joints: [
          {
            name: 'wheel_left_joint',
            joint_type: 'continuous',
            parent: 'base_link',
            child: 'wheel_left',
            xyz: [0, 0.22, -0.05],
            rpy_deg: [90, 0, 0],
            axis: [0, 0, 1],
          },
        ],
      },
      frames: [
        { name: 'imu_frame', parent: 'base_link', xyz: [0.1, 0, 0.12], rpy_deg: [0, 0, 0] },
      ],
      mounts: [],
    };

    const result = joinRigSpecUrdf(spec);
    expect(result.summary.synthesizedRigs).toEqual(['demo_rover']);
    expect(result.summary.linkCount).toBe(3); // base_link, wheel_left, imu_frame
    expect(result.summary.jointCount).toBe(2); // wheel_left_joint, imu_frame_joint
    expect(result.summary.actuatedJointCount).toBe(1);
    expect(result.summary.inertialCount).toBe(2);
    expect(result.summary.collisionCount).toBe(2);

    const robot = parseUrdfXml(result.urdfXml);
    const baseLink = getChildrenByTag(robot, 'link').find((l) => l.attrs.name === 'base_link')!;
    const inertial = baseLink.children.find((c) => c.tag === 'inertial')!;
    const mass = Number(inertial.children.find((c) => c.tag === 'mass')!.attrs.value);
    const inertia = inertial.children.find((c) => c.tag === 'inertia')!.attrs;

    // Exact solid box inertia for m=12, size=(0.6, 0.4, 0.2):
    // ixx = 12/12 * (0.16 + 0.04) = 0.2, iyy = 0.4, izz = 0.52
    expect(mass).toBeCloseTo(12, 6);
    expect(Number(inertia.ixx)).toBeCloseTo(0.2, 6);
    expect(Number(inertia.iyy)).toBeCloseTo(0.4, 6);
    expect(Number(inertia.izz)).toBeCloseTo(0.52, 6);

    const wheelJoint = getChildrenByTag(robot, 'joint').find(
      (j) => j.attrs.name === 'wheel_left_joint',
    )!;
    expect(wheelJoint.attrs.type).toBe('continuous');
    expect(wheelJoint.children.find((c) => c.tag === 'axis')?.attrs.xyz).toBe('0 0 1');
  });

  it('synthesizes GLB-fallback URDF cleanly and rewrites .glb -> .stl in stl format mode', () => {
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2_offline',
      root_link: 'base',
      base: { kind: 'preset', ref: 'rigs.go2:Go2' },
      frames: [],
      mounts: [
        {
          name: 'lidar',
          parent: 'front_camera',
          xyz: [0, 0, 0.1],
          rpy_deg: [0, 0, 0],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'mid360',
            root_link: 'mid360_base',
            base: { kind: 'preset', ref: 'hardware.mid360:Mid360' },
            frames: [],
            mounts: [],
            assets: {
              glb: 'https://cdn.example.com/catalog/mid360.glb',
              coordinate_system: 'gltf_y_up',
              bounds: { min: [-0.04, 0, -0.03], max: [0.04, 0.06, 0.03] },
            },
          },
        },
      ],
      assets: {
        glb: 'https://cdn.example.com/catalog/go2.glb',
        coordinate_system: 'gltf_y_up',
        bounds: { min: [-0.35, -0.2, -0.15], max: [0.35, 0.2, 0.15] },
      },
    };

    const raw = joinRigSpecUrdf(spec);
    expect(raw.summary.synthesizedRigs).toEqual(['go2_offline', 'lidar']);
    expect(raw.meshes.map((m) => m.archivePath)).toEqual([
      'meshes/go2.glb',
      'meshes/lidar__mid360.glb',
    ]);
    expect(raw.meshes[0]?.coordinateSystem).toBe('gltf_y_up');

    // Stub link `front_camera` is synthesized so mount joint parent is never dangling
    const rawRobot = parseUrdfXml(raw.urdfXml);
    const linkNames = getChildrenByTag(rawRobot, 'link').map((l) => l.attrs.name);
    expect(linkNames).toContain('front_camera');

    // Switching to STL mode updates mesh filenames in both manifest and XML
    const asStl = applyMeshExportFormat(raw, 'stl');
    expect(asStl.meshes.map((m) => m.archivePath)).toEqual([
      'meshes/go2.stl',
      'meshes/lidar__mid360.stl',
    ]);
    expect(asStl.urdfXml).toContain('filename="meshes/go2.stl"');
    expect(asStl.urdfXml).toContain('filename="meshes/lidar__mid360.stl"');
    expect(asStl.urdfXml).not.toContain('.glb"');

    // Switching to GLB mode keeps .glb paths
    const asGlb = applyMeshExportFormat(raw, 'glb');
    expect(asGlb.urdfXml).toContain('filename="meshes/go2.glb"');
    expect(asGlb.urdfXml).toContain('filename="meshes/lidar__mid360.glb"');
  });

  it('composeJoinedUrdfForSpec resolves spec.assets, catalog entries, lazy urdf_manifest, and falls back gracefully on 404', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/catalog/urdf/go2.urdf') {
        return new Response(GO2_URDF, { status: 200 });
      }
      if (url === 'https://cdn.example.com/catalog/manifests/mid360.json') {
        return new Response(
          JSON.stringify({
            urdf: '../urdf/mid360.urdf',
            meshes: { 'meshes/mid360.stl': '../meshes/mid360.stl' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://cdn.example.com/catalog/urdf/mid360.urdf') {
        return new Response(MID360_URDF, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const catalog: LoadedCatalog = {
      source: 'remote',
      baseUrl: 'https://cdn.example.com/catalog/catalog.json',
      entries: [
        {
          id: 'mid360',
          title: 'Mid-360',
          category: 'sensor',
          description: '',
          spec: 'mid360.rig.json',
          glb: 'mid360.glb',
          glb_bytes: 1000,
          source_hash: 'a'.repeat(64),
          link_count: 2,
          mount_count: 0,
          urdf_manifest: 'https://cdn.example.com/catalog/manifests/mid360.json',
        },
      ],
    };

    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      frames: [],
      assets: {
        urdf: 'https://cdn.example.com/catalog/urdf/go2.urdf',
        urdf_meshes: {
          'package://go2_description/meshes/base.dae': 'https://cdn.example.com/catalog/meshes/base.dae',
          'meshes/hip.stl': 'https://cdn.example.com/catalog/meshes/hip.stl',
        },
      },
      mounts: [
        {
          name: 'lidar',
          parent: 'front_camera',
          xyz: [0, 0, 0.1],
          rpy_deg: [0, 0, 0],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'mid360',
            root_link: 'mid360_base',
            base: { kind: 'catalog', robot: 'mid360' },
            frames: [],
            mounts: [],
          },
        },
        {
          name: 'broken_cam',
          parent: 'base',
          xyz: [0.2, 0, 0.05],
          rpy_deg: [0, 0, 0],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'broken_cam',
            root_link: 'cam_link',
            base: { kind: 'catalog', robot: 'broken_cam' },
            frames: [],
            mounts: [],
            assets: {
              urdf: 'https://cdn.example.com/catalog/urdf/missing.urdf',
              glb: 'https://cdn.example.com/catalog/broken_cam.glb',
            },
          },
        },
      ],
    };

    const joined = await composeJoinedUrdfForSpec(spec, {
      catalog,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Go2 and Mid-360 loaded from real URDF; broken_cam gracefully synthesized from GLB!
    expect(joined.summary.synthesizedRigs).toEqual(['broken_cam']);
    expect(joined.meshes.find((m) => m.archivePath === 'meshes/lidar__mid360.stl')?.url).toBe(
      'https://cdn.example.com/catalog/meshes/mid360.stl',
    );
    expect(joined.meshes.find((m) => m.archivePath === 'meshes/broken_cam__broken_cam.glb')?.url).toBe(
      'https://cdn.example.com/catalog/broken_cam.glb',
    );
  });

  it('passes absolute HTTPS/HTTP CDN mesh URLs verbatim through rebased fallback, filename sanitization, and ZIP bundling (#382)', async () => {
    const cdnDae =
      'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/0123456789abcdef0123456789abcdef01234567/robots/go2_description/dae/Base%20Shell.DAE?raw=1#v1';
    const cdnStl =
      'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/0123456789abcdef0123456789abcdef01234567/robots/go2_description/meshes/hip.STL?download=1';
    const httpObj = 'http://cdn.internal.local/meshes/bracket.stl';
    const relLocalMesh = 'urdf_meshes/custom_pod/pod.stl';
    const apiLocalMesh = '/api/urdf-meshes/custom_pod/cap.stl';

    const customUrdf = `<?xml version="1.0"?>
<robot name="hybrid_bot">
  <link name="base">
    <visual><geometry><mesh filename="package://go2_description/dae/Base%20Shell.DAE?raw=1#v1"/></geometry></visual>
    <visual><geometry><mesh filename="package://go2_description/meshes/hip"/></geometry></visual>
    <visual><geometry><mesh filename="${httpObj}"/></geometry></visual>
    <visual><geometry><mesh filename="meshes/pod.stl"/></geometry></visual>
    <visual><geometry><mesh filename="meshes/cap.stl"/></geometry></visual>
  </link>
</robot>`;

    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === 'http://studio.local/catalog/urdf/hybrid_bot.urdf') {
        return new Response(customUrdf, { status: 200 });
      }
      if (
        url === cdnDae ||
        url === cdnStl ||
        url === httpObj ||
        url === 'http://studio.local/catalog/urdf_meshes/custom_pod/pod.stl' ||
        url === apiLocalMesh
      ) {
        return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { status: 200 });
      }
      return new Response(`Not found: ${url}`, { status: 404 });
    });

    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'http://studio.local/catalog/catalog.json',
      entries: [],
    };

    // Spec with catalog-relative `urdf` triggers the #378 rebased fallback path in composeJoinedUrdfForSpec
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'hybrid_bot',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'hybrid_bot' },
      frames: [],
      mounts: [],
      assets: {
        urdf: 'urdf/hybrid_bot.urdf',
        urdf_meshes: {
          'package://go2_description/dae/Base%20Shell.DAE?raw=1#v1': cdnDae,
          'package://go2_description/meshes/hip': cdnStl,
          'meshes/pod.stl': relLocalMesh,
          'meshes/cap.stl': apiLocalMesh,
        },
      },
    };

    const joined = await composeJoinedUrdfForSpec(spec, {
      catalog,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(joined.summary.synthesizedRigs).toEqual([]);
    expect(joined.meshes).toHaveLength(5);

    const byUrl = new Map(joined.meshes.map((m) => [m.url, m]));
    // Absolute https:// and http:// URLs pass through verbatim without prepending catalog.baseUrl
    expect(byUrl.get(cdnDae)?.archivePath).toBe('meshes/Base_Shell.dae');
    expect(byUrl.get(cdnDae)?.format).toBe('dae');
    // Extensionless rawFilename inherits clean `.stl` extension from resolved CDN URL
    expect(byUrl.get(cdnStl)?.archivePath).toBe('meshes/hip.stl');
    expect(byUrl.get(cdnStl)?.format).toBe('stl');
    expect(byUrl.get(httpObj)?.archivePath).toBe('meshes/bracket.stl');
    // Relative path rebased against catalog.baseUrl; root-relative /api path preserved
    expect(byUrl.get('http://studio.local/catalog/urdf_meshes/custom_pod/pod.stl')?.archivePath).toBe(
      'meshes/pod.stl',
    );
    expect(byUrl.get(apiLocalMesh)?.archivePath).toBe('meshes/cap.stl');

    const bundled = await bundleJoinedUrdfZip(joined, {
      format: 'stl',
      fetchImpl: fetchMock as unknown as typeof fetch,
      compression: 'store',
    });
    expect(bundled.meshCount).toBe(5);
    expect(fetchedUrls).toContain(cdnDae);
    expect(fetchedUrls).toContain(cdnStl);
    expect(fetchedUrls).toContain(httpObj);
    expect(fetchedUrls).toContain('http://studio.local/catalog/urdf_meshes/custom_pod/pod.stl');
    expect(fetchedUrls).toContain(apiLocalMesh);
    const zipFiles = readAndVerifyZipArchive(bundled.zipBytes);
    expect(zipFiles.has('hybrid_bot/meshes/Base_Shell.dae')).toBe(true);
    expect(zipFiles.has('hybrid_bot/meshes/hip.stl')).toBe(true);
    expect(zipFiles.has('hybrid_bot/meshes/bracket.stl')).toBe(true);
    expect(zipFiles.has('hybrid_bot/meshes/pod.stl')).toBe(true);
    expect(zipFiles.has('hybrid_bot/meshes/cap.stl')).toBe(true);
  });
});

// ==================== REAL-ASSET CATALOG E2E INTEGRATION TESTS ====================

const REAL_CATALOG_DIR = path.resolve(__dirname, '../public/catalog');
const REAL_CATALOG_ORIGIN = 'http://studio.local';
const IMMUTABLE_GITHUB_RAW_RE =
  /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\/.+$/;

function createDummyBinaryStlBytes(): Uint8Array {
  // Valid 1-triangle binary STL: 80-byte header + uint32 count (1) + 50-byte facet = 134 bytes
  const buf = new Uint8Array(84 + 50);
  const view = new DataView(buf.buffer);
  const header = new TextEncoder().encode('ribcage-test-cdn-stl');
  buf.set(header, 0);
  view.setUint32(80, 1, true);
  // normal (0, 0, 1)
  view.setFloat32(84 + 8, 1, true);
  // v0=(0,0,0), v1=(0.1,0,0), v2=(0,0.1,0)
  view.setFloat32(84 + 24, 0.1, true);
  view.setFloat32(84 + 40, 0.1, true);
  return buf;
}

function createDummyColladaBytes(url: string): Uint8Array {
  return new TextEncoder().encode(
    `<?xml version="1.0" encoding="utf-8"?><COLLADA version="1.4.1"><!-- fixture for ${url} --></COLLADA>\n`,
  );
}

function getDirectorySizeBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function createDiskCatalogFetch(): {
  fetchImpl: typeof fetch;
  fetchedCdnUrls: string[];
  fetchedLocalUrls: string[];
} {
  const fetchedCdnUrls: string[] = [];
  const fetchedLocalUrls: string[] = [];

  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Serve immutable upstream GitHub raw CDN URLs offline with realistic fixture bytes
    if (rawUrl.startsWith('https://raw.githubusercontent.com/')) {
      if (!IMMUTABLE_GITHUB_RAW_RE.test(rawUrl)) {
        return new Response(`Non-immutable GitHub raw URL rejected: ${rawUrl}`, { status: 400 });
      }
      fetchedCdnUrls.push(rawUrl);
      const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
      const bytes =
        ext === '.dae' ? createDummyColladaBytes(rawUrl) : createDummyBinaryStlBytes();
      const contentType = ext === '.dae' ? 'application/xml' : 'application/octet-stream';
      const res = new Response(Buffer.from(bytes), {
        status: 200,
        headers: { 'content-type': contentType },
      });
      Object.defineProperty(res, 'url', { value: rawUrl });
      return res;
    }

    const parsed = new URL(rawUrl, `${REAL_CATALOG_ORIGIN}/`);
    if (parsed.pathname === '/api/catalog') {
      return new Response('Not found', { status: 404 });
    }
    if (!parsed.pathname.startsWith('/catalog/')) {
      return new Response(`Not found: ${parsed.pathname}`, { status: 404 });
    }
    const rel = decodeURIComponent(parsed.pathname.slice('/catalog/'.length));
    const absPath = path.resolve(REAL_CATALOG_DIR, rel);
    if (!absPath.startsWith(REAL_CATALOG_DIR) || !fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      return new Response(`Missing catalog file: ${rel}`, { status: 404 });
    }
    fetchedLocalUrls.push(parsed.toString());
    const bytes = fs.readFileSync(absPath);
    const ext = path.extname(absPath).toLowerCase();
    const contentType =
      ext === '.json'
        ? 'application/json'
        : ext === '.urdf' || ext === '.dae'
          ? 'application/xml'
          : 'application/octet-stream';
    const res = new Response(bytes, {
      status: 200,
      headers: { 'content-type': contentType },
    });
    Object.defineProperty(res, 'url', { value: parsed.toString() });
    return res;
  };
  return {
    fetchImpl: impl as typeof fetch,
    fetchedCdnUrls,
    fetchedLocalUrls,
  };
}

function readAndVerifyZipArchive(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const eocdOffset = zipBytes.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const files = new Map<string, Uint8Array>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const entryPath = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = zipBytes.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? rawPayload : new Uint8Array(zlib.inflateRawSync(rawPayload));

    expect(data.length).toBe(uncompressedSize);
    expect(crc32(data)).toBe(expectedCrc);
    files.set(entryPath, data);
  }
  expect(pos).toBe(eocdOffset);
  return files;
}

function collectMeshFilenames(node: XmlElement, out: string[] = []): string[] {
  if (node.tag === 'mesh' && node.attrs.filename) {
    out.push(node.attrs.filename);
  }
  for (const ch of node.children) {
    collectMeshFilenames(ch, out);
  }
  return out;
}

describe('Real synced public/catalog/ Joined URDF & ZIP E2E (#378, #382)', () => {
  it('keeps public/catalog/urdf_meshes/ compact (< 8 MiB) with only custom Ribcage hardware and valid upstream CDN URLs', () => {
    const meshesDir = path.join(REAL_CATALOG_DIR, 'urdf_meshes');
    expect(fs.existsSync(meshesDir)).toBe(true);

    const topDirs = fs
      .readdirSync(meshesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(topDirs).toEqual([
      'go2_compute',
      'mid360',
      'realsense_d435i',
      'realsense_d455',
      'respeaker',
      'rplidar_a1',
      'rplidar_a2',
    ]);

    const forbiddenUpstreamDirs = [
      'go2_dds',
      'go2_webrtc',
      'g1',
      'z1',
      'panda',
      'piper',
      'so_arm100',
      'robotiq_2f85',
      'cf2',
    ];
    for (const dirName of forbiddenUpstreamDirs) {
      expect(topDirs).not.toContain(dirName);
    }

    const totalSizeBytes = getDirectorySizeBytes(meshesDir);
    expect(totalSizeBytes).toBeGreaterThan(0);
    expect(totalSizeBytes).toBeLessThan(8 * 1024 * 1024);

    // Verify raw catalog.json URLs: immutable GitHub raw CDN for upstream robots, local disk files for custom hardware
    const rawCatalog = JSON.parse(
      fs.readFileSync(path.join(REAL_CATALOG_DIR, 'catalog.json'), 'utf-8'),
    ) as { entries: Array<{ id: string; urdf?: string; urdf_meshes?: Record<string, string> }> };

    const upstreamRobotIds = new Set([
      'go2_webrtc',
      'go2_dds',
      'go2_webrtc_mid360',
      'piper',
      'panda',
      'z1',
      'robotiq_2f85',
      'g1',
      'so_arm100',
      'cf2',
    ]);
    const customHardwareIds = new Set([
      'go2_compute',
      'mid360',
      'respeaker',
      'realsense_d435i',
      'realsense_d455',
      'rplidar_a1',
      'rplidar_a2',
    ]);

    for (const entry of rawCatalog.entries) {
      if (upstreamRobotIds.has(entry.id)) {
        const meshes = entry.urdf_meshes ?? {};
        expect(Object.keys(meshes).length, `${entry.id} should declare urdf_meshes`).toBeGreaterThan(0);
        for (const url of Object.values(meshes)) {
          expect(url, `${entry.id}: expected immutable GitHub raw URL`).toMatch(
            IMMUTABLE_GITHUB_RAW_RE,
          );
          expect(resolveAssetUrl(url, `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`)).toBe(url);
        }
        const resolved = resolveCatalogEntryUrdfAssets(
          entry as never,
          `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
        );
        expect(resolved.urdf_meshes).toEqual(meshes);
      } else if (customHardwareIds.has(entry.id)) {
        const meshes = entry.urdf_meshes ?? {};
        expect(Object.keys(meshes).length, `${entry.id} should declare local urdf_meshes`).toBeGreaterThan(
          0,
        );
        for (const rel of Object.values(meshes)) {
          expect(rel.startsWith('urdf_meshes/'), `${entry.id}: ${rel}`).toBe(true);
          expect(fs.existsSync(path.join(REAL_CATALOG_DIR, rel)), `${entry.id}: missing ${rel}`).toBe(
            true,
          );
        }
        const resolved = resolveCatalogEntryUrdfAssets(
          entry as never,
          `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
        );
        for (const url of Object.values(resolved.urdf_meshes ?? {})) {
          expect(url.startsWith(`${REAL_CATALOG_ORIGIN}/catalog/urdf_meshes/`)).toBe(true);
        }
      }
    }
  });

  it('composes every real bundled catalog spec cleanly with zero dangling mesh references', async () => {
    const { fetchImpl, fetchedCdnUrls, fetchedLocalUrls } = createDiskCatalogFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl,
      apiUrl: `${REAL_CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
    });
    expect(catalog.source).toBe('static');
    expect(catalog.entries.length).toBeGreaterThanOrEqual(15);

    const expectedUrdfBacked = new Set([
      'go2_webrtc',
      'go2_dds',
      'mid360',
      'go2_webrtc_mid360',
      'piper',
      'panda',
      'z1',
      'robotiq_2f85',
      'g1',
      'so_arm100',
      'cf2',
      'go2_compute',
      'respeaker',
      'realsense_d435i',
      'realsense_d455',
      'rplidar_a1',
      'rplidar_a2',
      'go2_compute_mid360_respeaker',
      'go2_realsense_d435i',
    ]);
    const upstreamRobotIds = new Set([
      'go2_webrtc',
      'go2_dds',
      'piper',
      'panda',
      'z1',
      'robotiq_2f85',
      'g1',
      'so_arm100',
      'cf2',
    ]);
    const customHardwareIds = new Set([
      'go2_compute',
      'mid360',
      'respeaker',
      'realsense_d435i',
      'realsense_d455',
      'rplidar_a1',
      'rplidar_a2',
    ]);

    const bundledEntries = catalog.entries.filter((e) => !e.lazy);
    expect(bundledEntries.length).toBe(22);

    for (const entry of bundledEntries) {
      const spec = await loadCatalogEntrySpec(catalog, entry, { fetchImpl });
      const joined = await composeJoinedUrdfForSpec(spec, { catalog, fetchImpl });

      const robot = parseUrdfXml(joined.urdfXml);
      expect(robot.tag).toBe('robot');
      expect(joined.summary.linkCount).toBeGreaterThan(0);

      if (expectedUrdfBacked.has(entry.id)) {
        expect(joined.summary.synthesizedRigs, `entry ${entry.id} should not synthesize`).toEqual([]);
      }

      // Every <mesh filename="..."> in XML must correspond to a MeshFileRef whose URL is either
      // an immutable upstream GitHub raw CDN URL or a local catalog asset, and fetches 200 OK.
      const xmlMeshPaths = collectMeshFilenames(robot);
      const refByArchivePath = new Map(joined.meshes.map((m) => [m.archivePath, m]));
      for (const mp of xmlMeshPaths) {
        const ref = refByArchivePath.get(mp);
        expect(ref, `entry ${entry.id}: dangling mesh ref "${mp}"`).toBeDefined();
        const isCdn = IMMUTABLE_GITHUB_RAW_RE.test(ref!.url);
        const isLocalCatalog = ref!.url.startsWith(`${REAL_CATALOG_ORIGIN}/catalog/`);
        const isProceduralFiducial = Boolean(ref!.fiducialSpec) && ref!.url.startsWith('fiducial://');
        expect(
          isCdn || isLocalCatalog || isProceduralFiducial,
          `${entry.id}: unexpected mesh URL ${ref!.url}`,
        ).toBe(true);
        if (isProceduralFiducial) {
          continue;
        }
        if (upstreamRobotIds.has(entry.id)) {
          expect(isCdn, `${entry.id}: upstream robot mesh should use immutable CDN URL (${ref!.url})`).toBe(
            true,
          );
        } else if (customHardwareIds.has(entry.id)) {
          expect(
            ref!.url.startsWith(`${REAL_CATALOG_ORIGIN}/catalog/urdf_meshes/`),
            `${entry.id}: custom hardware mesh should resolve to local urdf_meshes/ (${ref!.url})`,
          ).toBe(true);
        }
        const res = await fetchImpl(ref!.url);
        expect(res.ok, `${entry.id}: failed fetching ${ref!.url}`).toBe(true);
        const buf = await res.arrayBuffer();
        expect(buf.byteLength, `${entry.id}: empty mesh ${ref!.url}`).toBeGreaterThan(0);
      }
    }

    expect(fetchedCdnUrls.length).toBeGreaterThan(0);
    expect(fetchedLocalUrls.length).toBeGreaterThan(0);

    // Pre-composed go2_webrtc_mid360 must load BOTH Go2 (CDN meshes) and mounted Mid-360 (local disk mesh)
    const composedEntry = catalog.entries.find((e) => e.id === 'go2_webrtc_mid360')!;
    const composedSpec = await loadCatalogEntrySpec(catalog, composedEntry, { fetchImpl });
    const composedJoined = await composeJoinedUrdfForSpec(composedSpec, { catalog, fetchImpl });
    expect(composedJoined.summary.synthesizedRigs).toEqual([]);
    expect(composedJoined.summary.actuatedJointCount).toBe(12);
    const go2BaseRef = composedJoined.meshes.find((m) => m.archivePath === 'meshes/base.dae');
    const mid360Ref = composedJoined.meshes.find((m) => m.archivePath === 'meshes/mid360__mid360.glb');
    expect(go2BaseRef?.url).toMatch(IMMUTABLE_GITHUB_RAW_RE);
    expect(mid360Ref?.url).toBe(`${REAL_CATALOG_ORIGIN}/catalog/urdf_meshes/mid360/meshes/mid360.glb`);

    // Also verify catalog fallback when spec.assets.urdf & urdf_meshes are omitted or re-imported via JSON
    const strippedGo2 = await loadCatalogEntrySpec(
      catalog,
      catalog.entries.find((e) => e.id === 'go2_webrtc')!,
      { fetchImpl },
    );
    if (strippedGo2.assets) {
      delete strippedGo2.assets.urdf;
      delete strippedGo2.assets.urdf_meshes;
    }
    const recoveredGo2 = await composeJoinedUrdfForSpec(strippedGo2, { catalog, fetchImpl });
    expect(recoveredGo2.summary.synthesizedRigs).toEqual([]);
    expect(recoveredGo2.summary.actuatedJointCount).toBe(12);
    for (const meshRef of recoveredGo2.meshes) {
      expect(meshRef.url).toMatch(IMMUTABLE_GITHUB_RAW_RE);
    }

    // JSON export -> JSON import (without baseUrl) must still resolve real catalog URDF + CDN/local meshes
    const reimportedComposed = parseRigSpecJson(serializeRigSpecJson(composedSpec));
    const reimportedJoined = await composeJoinedUrdfForSpec(reimportedComposed, {
      catalog,
      fetchImpl,
    });
    expect(reimportedJoined.summary.synthesizedRigs).toEqual([]);
    expect(reimportedJoined.summary.actuatedJointCount).toBe(12);
    for (const meshRef of reimportedJoined.meshes) {
      const res = await fetchImpl(meshRef.url);
      expect(res.ok, `reimported mesh URL should fetch: ${meshRef.url}`).toBe(true);
    }
  });

  it('composes real Go2 (WebRTC) + Go2 Compute (flush on base) + Mid-360 (flush on lidar_mount) + deck_imu and bundles valid .zip archives in STL & GLB modes', async () => {
    const { fetchImpl, fetchedCdnUrls, fetchedLocalUrls } = createDiskCatalogFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl,
      apiUrl: `${REAL_CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const go2Entry = catalog.entries.find((e) => e.id === 'go2_webrtc')!;
    const computeEntry = catalog.entries.find((e) => e.id === 'go2_compute')!;
    const mid360Entry = catalog.entries.find((e) => e.id === 'mid360')!;

    const go2Spec = await loadCatalogEntrySpec(catalog, go2Entry, { fetchImpl });
    const computeSpec = await loadCatalogEntrySpec(catalog, computeEntry, { fetchImpl });
    const mid360Spec = await loadCatalogEntrySpec(catalog, mid360Entry, { fetchImpl });

    // Attach Go2 Compute flush on `base`
    const step1 = attachSubRigAtPath(go2Spec, [], computeSpec, {
      name: 'go2_compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    // Attach Livox Mid-360 flush on Go2 Compute's `lidar_mount`
    const step2 = attachSubRigAtPath(step1.spec, ['go2_compute'], mid360Spec, {
      name: 'mid360',
      parent: 'lidar_mount',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    // Add custom TF frame `deck_imu` on `base`
    const step3 = addCustomFrameAtPath(step2.spec, [], {
      name: 'deck_imu',
      parent: 'base',
      xyz: [0.05, 0, 0.08],
      rpy_deg: [0, 0, 90],
    });

    const joined = await composeJoinedUrdfForSpec(step3.spec, {
      catalog,
      fetchImpl,
      robotName: 'go2_compute_mid360',
    });

    // Zero synthesized rigs: all 3 rigs came from real synced source .urdf XML
    expect(joined.summary.synthesizedRigs).toEqual([]);
    expect(joined.summary.actuatedJointCount).toBe(12);
    expect(joined.summary.linkCount).toBe(48); // 42 Go2 + 3 Go2 Compute (incl. top_mount) + 2 Mid-360 + 1 deck_imu
    expect(joined.summary.jointCount).toBe(47); // 41 Go2 + 2 compute internal + 1 compute mount + 1 mid360 internal + 1 mid360 mount + 1 deck_imu
    expect(joined.summary.inertialCount).toBe(35); // 33 Go2 + 1 Go2 Compute + 1 Mid-360
    expect(joined.summary.collisionCount).toBe(29); // 27 Go2 + 1 Go2 Compute + 1 Mid-360
    expect(joined.summary.meshCount).toBe(9); // 7 Go2 .dae (CDN) + 1 Go2 Compute .glb (local) + 1 Mid-360 .glb (local)

    // Verify mixed CDN (Go2) + local disk (go2_compute, mid360) mesh URLs in the same joined rig
    const cdnRefs = joined.meshes.filter((m) => IMMUTABLE_GITHUB_RAW_RE.test(m.url));
    const localRefs = joined.meshes.filter((m) =>
      m.url.startsWith(`${REAL_CATALOG_ORIGIN}/catalog/urdf_meshes/`),
    );
    expect(cdnRefs).toHaveLength(7);
    expect(localRefs).toHaveLength(2);

    const robot = parseUrdfXml(joined.urdfXml);
    const links = getChildrenByTag(robot, 'link');
    const joints = getChildrenByTag(robot, 'joint');
    expect(new Set(links.map((l) => l.attrs.name)).size).toBe(links.length);
    expect(new Set(joints.map((j) => j.attrs.name)).size).toBe(joints.length);

    // Verify all 12 Go2 actuated revolute leg joints preserve <axis> and <limit>
    const revoluteJoints = joints.filter((j) => j.attrs.type === 'revolute');
    expect(revoluteJoints).toHaveLength(12);
    for (const j of revoluteJoints) {
      expect(j.children.find((c) => c.tag === 'axis')?.attrs.xyz).toBeTruthy();
      const limit = j.children.find((c) => c.tag === 'limit');
      expect(limit?.attrs.lower).toBeTruthy();
      expect(limit?.attrs.upper).toBeTruthy();
      expect(limit?.attrs.effort).toBeTruthy();
      expect(limit?.attrs.velocity).toBeTruthy();
    }

    // Verify Go2 Compute flush mount joint on `base`
    const computeMountJoint = joints.find((j) => j.attrs.name === 'go2_compute__mount_joint')!;
    expect(computeMountJoint.attrs.type).toBe('fixed');
    expect(computeMountJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe('base');
    expect(computeMountJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe(
      'go2_compute__go2_compute_base',
    );
    expect(parseAttrNumbers(computeMountJoint.children.find((c) => c.tag === 'origin')?.attrs.xyz)).toEqual([
      0, 0, 0,
    ]);
    expect(parseAttrNumbers(computeMountJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy)).toEqual([
      0, 0, 0,
    ]);

    // Verify exact 45 deg cradle frame from go2_compute.urdf
    const cradleJoint = joints.find(
      (j) => j.attrs.name === 'go2_compute__go2_compute_lidar_mount_joint',
    )!;
    expect(cradleJoint.attrs.type).toBe('fixed');
    expect(cradleJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe(
      'go2_compute__go2_compute_base',
    );
    expect(cradleJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe(
      'go2_compute__lidar_mount',
    );
    const cradleXyz = parseAttrNumbers(cradleJoint.children.find((c) => c.tag === 'origin')?.attrs.xyz);
    const cradleRpy = parseAttrNumbers(cradleJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy);
    expect(cradleXyz[0]).toBeCloseTo(0.26583, 5);
    expect(cradleXyz[1]).toBeCloseTo(-0.0002, 5);
    expect(cradleXyz[2]).toBeCloseTo(0.13015, 5);
    expect(cradleRpy[1]).toBeCloseTo(Math.PI / 4, 6);

    // Verify Mid-360 flush mount joint on `go2_compute__lidar_mount`
    const mid360MountJoint = joints.find(
      (j) => j.attrs.name === 'go2_compute__mid360__mount_joint',
    )!;
    expect(mid360MountJoint.attrs.type).toBe('fixed');
    expect(mid360MountJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe(
      'go2_compute__lidar_mount',
    );
    expect(mid360MountJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe(
      'go2_compute__mid360__mid360_base',
    );
    expect(parseAttrNumbers(mid360MountJoint.children.find((c) => c.tag === 'origin')?.attrs.xyz)).toEqual([
      0, 0, 0,
    ]);
    expect(parseAttrNumbers(mid360MountJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy)).toEqual([
      0, 0, 0,
    ]);

    // Verify custom TF frame `deck_imu`
    const deckImuJoint = joints.find((j) => j.attrs.name === 'deck_imu_joint')!;
    expect(deckImuJoint.attrs.type).toBe('fixed');
    expect(deckImuJoint.children.find((c) => c.tag === 'parent')?.attrs.link).toBe('base');
    expect(deckImuJoint.children.find((c) => c.tag === 'child')?.attrs.link).toBe('deck_imu');
    expect(parseAttrNumbers(deckImuJoint.children.find((c) => c.tag === 'origin')?.attrs.xyz)).toEqual([
      0.05, 0, 0.08,
    ]);
    const deckImuRpy = parseAttrNumbers(deckImuJoint.children.find((c) => c.tag === 'origin')?.attrs.rpy);
    expect(deckImuRpy[2]).toBeCloseTo(Math.PI / 2, 6);

    // Bundle PKZIP in BOTH `stl` (converting real GLB -> binary STL) and `glb` (compact) modes
    const computeStlBounds = (stlBytes: Uint8Array) => {
      const view = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
      const triCount = view.getUint32(80, true);
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let t = 0; t < triCount; t += 1) {
        const base = 84 + t * 50 + 12; // skip 12-byte normal
        for (let v = 0; v < 3; v += 1) {
          const x = view.getFloat32(base + v * 12, true);
          const y = view.getFloat32(base + v * 12 + 4, true);
          const z = view.getFloat32(base + v * 12 + 8, true);
          if (x < min[0]!) min[0] = x;
          if (y < min[1]!) min[1] = y;
          if (z < min[2]!) min[2] = z;
          if (x > max[0]!) max[0] = x;
          if (y > max[1]!) max[1] = y;
          if (z > max[2]!) max[2] = z;
        }
      }
      return { triCount, min, max };
    };

    for (const format of ['stl', 'glb'] as const) {
      const cdnCountBefore = fetchedCdnUrls.length;
      const localCountBefore = fetchedLocalUrls.length;
      const bundled = await bundleJoinedUrdfZip(joined, {
        format,
        fetchImpl,
        compression: 'store',
      });
      expect(bundled.filename).toBe('go2_compute_mid360.zip');
      expect(bundled.meshCount).toBe(9);
      // Prove BOTH mocked upstream CDN HTTPS fetches (7 Go2 .dae) and local disk fetches (2 custom .glb) ran
      expect(fetchedCdnUrls.length - cdnCountBefore).toBe(7);
      expect(fetchedLocalUrls.length - localCountBefore).toBe(2);

      const zipFiles = readAndVerifyZipArchive(bundled.zipBytes);
      const urdfEntryPath = 'go2_compute_mid360/go2_compute_mid360.urdf';
      expect(zipFiles.has(urdfEntryPath)).toBe(true);

      const extractedUrdf = new TextDecoder().decode(zipFiles.get(urdfEntryPath)!);
      const extractedRobot = parseUrdfXml(extractedUrdf);
      const referencedMeshPaths = collectMeshFilenames(extractedRobot);
      expect(referencedMeshPaths.length).toBeGreaterThan(0);

      for (const relMesh of referencedMeshPaths) {
        const archiveKey = `go2_compute_mid360/${relMesh}`;
        const meshBytes = zipFiles.get(archiveKey);
        expect(meshBytes, `format=${format}: missing ${archiveKey} in ZIP`).toBeDefined();
        expect(meshBytes!.byteLength, `format=${format}: empty ${archiveKey}`).toBeGreaterThan(0);
      }

      if (format === 'stl') {
        expect(extractedUrdf).not.toContain('.glb"');
        const computeStl = zipFiles.get(
          'go2_compute_mid360/meshes/go2_compute__go2_compute.stl',
        )!;
        const computeBounds = computeStlBounds(computeStl);
        expect(computeBounds.triCount).toBeGreaterThan(100);
        expect(computeStl.byteLength).toBe(84 + computeBounds.triCount * 50);
        // Verify ROS Z-up extents match go2_compute.urdf collision box (0.483 x 0.203 x 0.258)
        expect(computeBounds.max[0]! - computeBounds.min[0]!).toBeCloseTo(0.483, 2);
        expect(computeBounds.max[1]! - computeBounds.min[1]!).toBeCloseTo(0.203, 2);
        expect(computeBounds.max[2]! - computeBounds.min[2]!).toBeCloseTo(0.258, 2);

        const mid360Stl = zipFiles.get(
          'go2_compute_mid360/meshes/go2_compute__mid360__mid360.stl',
        )!;
        const mid360Bounds = computeStlBounds(mid360Stl);
        expect(mid360Bounds.triCount).toBeGreaterThan(100);
        expect(mid360Stl.byteLength).toBe(84 + mid360Bounds.triCount * 50);
        // Verify Mid-360 Z-up height is ~0.060 m
        expect(mid360Bounds.max[2]! - mid360Bounds.min[2]!).toBeCloseTo(0.06, 2);
      } else {
        expect(zipFiles.has('go2_compute_mid360/meshes/go2_compute__go2_compute.glb')).toBe(true);
        expect(zipFiles.has('go2_compute_mid360/meshes/go2_compute__mid360__mid360.glb')).toBe(true);
      }
    }
  });

  it('loads a lazy remote-URDF library robot, attaches a sensor, and exports Joined URDF + ZIP (#386)', async () => {
    // Minimal valid binary STL (1 triangle)
    const makeSingleTriStl = (): ArrayBuffer => {
      const buf = new ArrayBuffer(84 + 50);
      const view = new DataView(buf);
      view.setUint32(80, 1, true);
      // normal (0, 0, 1)
      view.setFloat32(84, 0, true);
      view.setFloat32(88, 0, true);
      view.setFloat32(92, 1, true);
      // v1 (0, 0, 0), v2 (0.4, 0, 0), v3 (0, 0.2, 0.3)
      view.setFloat32(96, 0, true);
      view.setFloat32(100, 0, true);
      view.setFloat32(104, 0, true);
      view.setFloat32(108, 0.4, true);
      view.setFloat32(112, 0, true);
      view.setFloat32(116, 0, true);
      view.setFloat32(120, 0, true);
      view.setFloat32(124, 0.2, true);
      view.setFloat32(128, 0.3, true);
      return buf;
    };

    const stlBytes = makeSingleTriStl();
    const rawBase =
      'https://raw.githubusercontent.com/example/spot_description/1234567890abcdef1234567890abcdef12345678';
    const remoteUrdfUrl = `${rawBase}/urdf/spot.urdf`;
    const remoteBodyMeshUrl = `${rawBase}/meshes/body.stl`;
    const remoteUrdfXml = `<?xml version="1.0"?>
<robot name="spot">
  <link name="body">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><mesh filename="package://spot_description/meshes/body.stl"/></geometry>
    </visual>
  </link>
  <link name="head">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><box size="0.1 0.1 0.1"/></geometry>
    </visual>
  </link>
  <joint name="head_joint" type="fixed">
    <parent link="body"/>
    <child link="head"/>
    <origin xyz="0.3 0 0.1" rpy="0 0 0"/>
  </joint>
</robot>`;

    const { fetchImpl: localFetch } = createDiskCatalogFetch();
    const hybridFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === remoteUrdfUrl) {
        return new Response(remoteUrdfXml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (url === remoteBodyMeshUrl) {
        return new Response(stlBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return localFetch(input, init);
    };

    const catalog = await fetchStudioCatalog({
      fetchImpl: hybridFetch,
      apiUrl: `${REAL_CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const remoteEntry = {
      id: 'robot_spot_mock',
      title: 'Spot Mock',
      category: 'quadruped',
      description: 'Remote mock quadruped',
      spec: '',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      lazy: true,
      cached: false,
      python_attr: 'spot',
      urdf: remoteUrdfUrl,
      urdf_source: {
        host: 'github.com',
        repo: 'example/spot_description',
        commit: '1234567890abcdef1234567890abcdef12345678',
        package_dir: '',
        urdf_path: 'urdf/spot.urdf',
        raw_base_url: rawBase,
        urdf_url: remoteUrdfUrl,
      },
    };

    const remoteSpec = await loadCatalogEntrySpec(catalog, remoteEntry, { fetchImpl: hybridFetch });
    expect(remoteSpec.base).toEqual({ kind: 'catalog', robot: 'spot' });
    expect(remoteSpec.assets?.urdf).toBe(remoteUrdfUrl);

    const mid360Entry = catalog.entries.find((e) => e.id === 'mid360')!;
    const mid360Spec = await loadCatalogEntrySpec(catalog, mid360Entry, { fetchImpl: hybridFetch });
    const composed = attachSubRigAtPath(remoteSpec, [], mid360Spec, {
      name: 'lidar',
      parent: 'body',
      xyz: [0.15, 0, 0.2],
      rpy_deg: [0, 0, 0],
    }).spec;

    const joined = await composeJoinedUrdfForSpec(composed, { catalog, fetchImpl: hybridFetch });
    const parsedRobot = parseUrdfXml(joined.urdfXml);
    expect(parsedRobot.tag).toBe('robot');
    expect(joined.summary.synthesizedRigs).toEqual([]);
    expect(joined.urdfXml).toContain('name="body"');
    expect(joined.urdfXml).toContain('name="lidar__mid360_base"');

    const bundled = await bundleJoinedUrdfZip(joined, {
      format: 'stl',
      fetchImpl: hybridFetch,
      compression: 'store',
    });
    const zipFiles = readAndVerifyZipArchive(bundled.zipBytes);
    const urdfKey = `${joined.robotName}/${joined.robotName}.urdf`;
    expect(zipFiles.has(urdfKey)).toBe(true);
    const extractedXml = new TextDecoder().decode(zipFiles.get(urdfKey)!);
    const extractedRobot = parseUrdfXml(extractedXml);
    const meshRefs = collectMeshFilenames(extractedRobot);
    expect(meshRefs.length).toBeGreaterThanOrEqual(2);
    for (const relPath of meshRefs) {
      expect(zipFiles.has(`${joined.robotName}/${relPath}`)).toBe(true);
    }
  });

  it('exports Joined URDF (.urdf & .zip) with GitHub LFS fallback, package:///, package://../, and baked relative urdf_url + extra_raw_bases (#422)', async () => {
    const makeTriStl = (tag: number): Uint8Array<ArrayBuffer> => {
      const buf = new ArrayBuffer(134);
      const view = new DataView(buf);
      view.setUint8(0, tag);
      view.setUint32(80, 1, true);
      view.setFloat32(84, 0, true);
      view.setFloat32(88, 0, true);
      view.setFloat32(92, 1, true);
      view.setFloat32(96, 0, true);
      view.setFloat32(100, 0, true);
      view.setFloat32(104, 0, true);
      view.setFloat32(108, 0.3, true);
      view.setFloat32(112, 0, true);
      view.setFloat32(116, 0, true);
      view.setFloat32(120, 0, true);
      view.setFloat32(124, 0.3, true);
      view.setFloat32(128, 0.25, true);
      return new Uint8Array(buf);
    };

    const lfsPointerText =
      'version https://git-lfs.github.com/spec/v1\n' +
      'oid sha256:9999999999999999999999999999999999999999999999999999999999999999\n' +
      'size 134\n';
    const realLfsMeshBytes = makeTriStl(0x4c);
    const secondaryMeshBytes = makeTriStl(0x53);
    const duckFootBytes = makeTriStl(0x44);
    const bhlPelvisBytes = makeTriStl(0x42);

    const rawBase =
      'https://raw.githubusercontent.com/turtlebot/turtlebot4/dddddddddddddddddddddddddddddddddddddddd';
    const mediaBase =
      'https://media.githubusercontent.com/media/turtlebot/turtlebot4/dddddddddddddddddddddddddddddddddddddddd';
    const extraBase =
      'https://raw.githubusercontent.com/iRobotEducation/create3_sim/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/irobot_create_common/irobot_create_description';

    const bakedUrdfAbsUrl = `${REAL_CATALOG_ORIGIN}/catalog/urdf/turtlebot4_baked.urdf`;
    const lfsShellRawUrl = `${rawBase}/turtlebot4_description/meshes/shell_lfs.stl`;
    const lfsShellMediaUrl = `${mediaBase}/turtlebot4_description/meshes/shell_lfs.stl`;
    const create3BodyUrl = `${extraBase}/meshes/create3_body.stl`;
    const duckFootUrl = `${rawBase}/turtlebot4_description/urdf/assets/foot.stl`;
    const bhlPelvisUrl = `${rawBase}/turtlebot4_description/meshes/pelvis.stl`;

    const bakedUrdfXml = `<?xml version="1.0"?>
<robot name="turtlebot4_baked">
  <link name="base_link">
    <visual><geometry><mesh filename="package://irobot_create_description/meshes/create3_body.stl"/></geometry></visual>
  </link>
  <link name="shell_link">
    <visual><geometry><mesh filename="package://turtlebot4_description/meshes/shell_lfs.stl"/></geometry></visual>
  </link>
  <link name="foot_link">
    <visual><geometry><mesh filename="package:///assets/foot.stl"/></geometry></visual>
  </link>
  <link name="pelvis_link">
    <visual><geometry><mesh filename="package://../meshes/pelvis.stl"/></geometry></visual>
  </link>
  <joint name="shell_joint" type="fixed"><parent link="base_link"/><child link="shell_link"/><origin xyz="0 0 0.1" rpy="0 0 0"/></joint>
  <joint name="foot_joint" type="fixed"><parent link="base_link"/><child link="foot_link"/><origin xyz="0 0 -0.05" rpy="0 0 0"/></joint>
  <joint name="pelvis_joint" type="fixed"><parent link="shell_link"/><child link="pelvis_link"/><origin xyz="0 0 0.2" rpy="0 0 0"/></joint>
</robot>`;

    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url === bakedUrdfAbsUrl) {
        return new Response(bakedUrdfXml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (url === lfsShellRawUrl) {
        return new Response(lfsPointerText, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (url === lfsShellMediaUrl) {
        return new Response(realLfsMeshBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (url === create3BodyUrl) {
        return new Response(secondaryMeshBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (url === duckFootUrl) {
        return new Response(duckFootBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (url === bhlPelvisUrl) {
        return new Response(bhlPelvisBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
      entries: [],
    };

    // Spec with ONLY relative `urdf_source.urdf_url` + `extra_raw_bases` (no pre-populated `assets.urdf_meshes`!)
    // so `composeJoinedUrdfForSpec` resolves all 4 mesh schemes directly from `urdf_source`
    // and `bundleJoinedUrdfZip` exercises GitHub LFS fallback directly on `lfsShellRawUrl`.
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'turtlebot4_baked',
      root_link: 'base_link',
      base: { kind: 'catalog', robot: 'turtlebot4' },
      frames: [],
      mounts: [],
      urdf_source: {
        host: 'github.com',
        repo: 'turtlebot/turtlebot4',
        commit: 'dddddddddddddddddddddddddddddddddddddddd',
        package_dir: 'turtlebot4_description',
        urdf_path: 'turtlebot4_description/urdf/turtlebot4.urdf',
        raw_base_url: rawBase,
        urdf_url: 'urdf/turtlebot4_baked.urdf',
        extra_raw_bases: {
          irobot_create_description: extraBase,
        },
      },
    };

    const joined = await composeJoinedUrdfForSpec(spec, { catalog, fetchImpl: mockFetch });
    expect(joined.summary.synthesizedRigs).toEqual([]);
    const urls = joined.meshes.map((m) => m.url);
    expect(urls).toContain(create3BodyUrl);
    expect(urls).toContain(lfsShellRawUrl);
    expect(urls).toContain(duckFootUrl);
    expect(urls).toContain(bhlPelvisUrl);

    const bundled = await bundleJoinedUrdfZip(joined, {
      format: 'stl',
      fetchImpl: mockFetch,
      compression: 'store',
    });

    // Verify LFS pointer triggered media.githubusercontent.com retry inside bundleJoinedUrdfZip
    expect(fetchedUrls).toContain(lfsShellRawUrl);
    expect(fetchedUrls).toContain(lfsShellMediaUrl);

    const zipFiles = readAndVerifyZipArchive(bundled.zipBytes);
    const lfsMeshRef = joined.meshes.find((m) => m.url === lfsShellRawUrl)!;
    const bundledLfsBytes = zipFiles.get(`${joined.robotName}/${lfsMeshRef.archivePath}`)!;
    expect(bundledLfsBytes).toEqual(realLfsMeshBytes);
    // Must NOT be the 130-byte LFS pointer text
    expect(new TextDecoder().decode(bundledLfsBytes)).not.toContain('git-lfs.github.com/spec/v1');

    const secondaryRef = joined.meshes.find((m) => m.url === create3BodyUrl)!;
    expect(zipFiles.get(`${joined.robotName}/${secondaryRef.archivePath}`)).toEqual(
      secondaryMeshBytes,
    );
    const duckRef = joined.meshes.find((m) => m.url === duckFootUrl)!;
    expect(zipFiles.get(`${joined.robotName}/${duckRef.archivePath}`)).toEqual(duckFootBytes);
    const bhlRef = joined.meshes.find((m) => m.url === bhlPelvisUrl)!;
    expect(zipFiles.get(`${joined.robotName}/${bhlRef.archivePath}`)).toEqual(bhlPelvisBytes);
  });

  it('exports + Optical TF frames as <link> + fixed <joint> with REP-103 optical rpy in Joined URDF (#468)', async () => {
    const { fetchImpl } = createDiskCatalogFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl,
      apiUrl: `${REAL_CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${REAL_CATALOG_ORIGIN}/catalog/catalog.json`,
    });
    const go2Entry = catalog.entries.find((e) => e.id === 'go2_webrtc')!;
    const mid360Entry = catalog.entries.find((e) => e.id === 'mid360')!;

    const go2Spec = await loadCatalogEntrySpec(catalog, go2Entry, { fetchImpl });
    const mid360Spec = await loadCatalogEntrySpec(catalog, mid360Entry, { fetchImpl });

    const step1 = addOpticalFrameAtPath(go2Spec, [], { parent: 'front_camera' });
    const step2 = attachSubRigAtPath(step1.spec, [], mid360Spec, {
      name: 'lidar',
      parent: 'front_camera',
      xyz: [0, 0, 0.05],
      rpy_deg: [0, 0, 0],
    });
    const step3 = addOpticalFrameAtPath(step2.spec, ['lidar'], { parent: 'mid360_base' });

    const joined = await composeJoinedUrdfForSpec(step3.spec, {
      catalog,
      fetchImpl,
      robotName: 'go2_optical_test',
    });

    const robot = parseUrdfXml(joined.urdfXml);
    const links = getChildrenByTag(robot, 'link');
    const joints = getChildrenByTag(robot, 'joint');

    // Root rig optical frame: front_camera -> front_camera.optical
    expect(links.some((l) => l.attrs.name === 'front_camera.optical')).toBe(true);
    const rootOptJoint = joints.find(
      (j) => j.children.find((c) => c.tag === 'child')?.attrs.link === 'front_camera.optical',
    );
    expect(rootOptJoint).toBeDefined();
    expect(rootOptJoint!.attrs.type).toBe('fixed');
    expect(rootOptJoint!.children.find((c) => c.tag === 'parent')?.attrs.link).toBe('front_camera');
    const rootOrigin = rootOptJoint!.children.find((c) => c.tag === 'origin')!;
    expect(rootOrigin.attrs.xyz).toBe('0 0 0');
    const rootRpy = rootOrigin.attrs.rpy!.split(/\s+/).map(Number);
    expect(rootRpy[0]).toBeCloseTo(-Math.PI / 2, 6);
    expect(rootRpy[1]).toBeCloseTo(0, 6);
    expect(rootRpy[2]).toBeCloseTo(-Math.PI / 2, 6);

    // Mounted sub-rig optical frame: lidar__mid360_base -> lidar__mid360_base.optical
    expect(links.some((l) => l.attrs.name === 'lidar__mid360_base.optical')).toBe(true);
    const nestedOptJoint = joints.find(
      (j) => j.children.find((c) => c.tag === 'child')?.attrs.link === 'lidar__mid360_base.optical',
    );
    expect(nestedOptJoint).toBeDefined();
    expect(nestedOptJoint!.attrs.type).toBe('fixed');
    expect(nestedOptJoint!.children.find((c) => c.tag === 'parent')?.attrs.link).toBe(
      'lidar__mid360_base',
    );
    const nestedOrigin = nestedOptJoint!.children.find((c) => c.tag === 'origin')!;
    expect(nestedOrigin.attrs.xyz).toBe('0 0 0');
    const nestedRpy = nestedOrigin.attrs.rpy!.split(/\s+/).map(Number);
    expect(nestedRpy[0]).toBeCloseTo(-Math.PI / 2, 6);
    expect(nestedRpy[1]).toBeCloseTo(0, 6);
    expect(nestedRpy[2]).toBeCloseTo(-Math.PI / 2, 6);
  });
});
