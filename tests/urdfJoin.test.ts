import { describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import {
  applyMeshExportFormat,
  composeJoinedUrdfForSpec,
  joinRigSpecUrdf,
  parseUrdfXml,
  type XmlElement,
} from '../src/spec/urdfJoin';
import type { LoadedCatalog } from '../src/studio/catalog';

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
});
