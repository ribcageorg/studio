import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThemePalette } from '../src/shared/theme';
import {
  buildCandidateMeshUrls,
  clearInMemoryRigModel,
  clearInMemoryUrdfXml,
  cloneInMemoryRigModel,
  fetchWithGitHubLfsFallback,
  getInMemoryRigModel,
  getInMemoryUrdfXml,
  isGitHubLfsPointerBytes,
  loadRemoteUrdfRig,
  makeInMemoryGlbUri,
  parseBrowserUrdfXml,
  parseMeshPayloadToRosZUp,
  resolveCandidateRepoPathsForMesh,
  resolveGitHubLfsUrl,
  resolveUrdfUrl,
} from '../src/spec/browserUrdfLoader';
import {
  extractGlbLinkParents,
  extractGlbLinkTransforms,
  rosTransformToThreeMatrix,
} from '../src/spec/coords';
import type { CatalogUrdfSource, RigSpec } from '../src/spec/types';
import { composeJoinedUrdfForSpec, parseUrdfXml } from '../src/spec/urdfJoin';
import {
  loadCatalogEntrySpec,
  type CatalogEntry,
  type LoadedCatalog,
} from '../src/studio/catalog';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import { buildTfTreeGraph } from '../src/studio/tfTree';
import {
  buildLineArtRigVisual,
  prewarmGlbAsset,
  RIG_RENDER_STYLES,
} from '../src/viewer/lineArt';

// ==================== SYNTHETIC MESH FIXTURE BUILDERS ====================

function makeBinaryStlBox(
  min: [number, number, number],
  max: [number, number, number],
): ArrayBuffer {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  // 12 triangles forming a closed axis-aligned box
  const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1]],
    [[x0, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[x0, y0, z0], [x1, y1, z0], [x1, y0, z0]],
    [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1]],
    [[x0, y0, z0], [x1, y0, z1], [x0, y0, z1]],
    [[x0, y1, z0], [x1, y1, z1], [x1, y1, z0]],
    [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1]],
    [[x1, y0, z0], [x1, y1, z1], [x1, y0, z1]],
    [[x0, y0, z0], [x0, y1, z1], [x0, y1, z0]],
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
  ];

  const buf = new ArrayBuffer(84 + tris.length * 50);
  const view = new DataView(buf);
  view.setUint32(80, tris.length, true);

  let off = 84;
  for (const [v0, v1, v2] of tris) {
    // normal (0, 0, 1) placeholder; STLLoader recomputes/uses vertex data
    view.setFloat32(off + 0, 0, true);
    view.setFloat32(off + 4, 0, true);
    view.setFloat32(off + 8, 1, true);
    view.setFloat32(off + 12, v0[0], true);
    view.setFloat32(off + 16, v0[1], true);
    view.setFloat32(off + 20, v0[2], true);
    view.setFloat32(off + 24, v1[0], true);
    view.setFloat32(off + 28, v1[1], true);
    view.setFloat32(off + 32, v1[2], true);
    view.setFloat32(off + 36, v2[0], true);
    view.setFloat32(off + 40, v2[1], true);
    view.setFloat32(off + 44, v2[2], true);
    view.setUint16(off + 48, 0, true);
    off += 50;
  }
  return buf;
}

function makeAsciiStlTriangle(
  v0: [number, number, number],
  v1: [number, number, number],
  v2: [number, number, number],
): ArrayBuffer {
  const text = `solid ascii_tri
  facet normal 0 0 1
    outer loop
      vertex ${v0.join(' ')}
      vertex ${v1.join(' ')}
      vertex ${v2.join(' ')}
    endloop
  endfacet
endsolid ascii_tri
`;
  return new TextEncoder().encode(text).buffer;
}

function makeObjTriangle(
  v0: [number, number, number],
  v1: [number, number, number],
  v2: [number, number, number],
): ArrayBuffer {
  const text = `# test obj
v ${v0.join(' ')}
v ${v1.join(' ')}
v ${v2.join(' ')}
f 1 2 3
`;
  return new TextEncoder().encode(text).buffer;
}

function makeColladaDae(options: {
  upAxis: 'Z_UP' | 'Y_UP' | 'X_UP';
  unitMeter?: number;
  positions: number[];
  withBrokenTexture?: boolean;
}): ArrayBuffer {
  const { upAxis, unitMeter = 1, positions, withBrokenTexture = false } = options;
  const count = positions.length;
  const vertCount = Math.floor(count / 3);
  const triCount = Math.floor(vertCount / 3);
  const indices = Array.from({ length: triCount * 3 }, (_, i) => i).join(' ');

  const imagesSection = withBrokenTexture
    ? `<library_images>
    <image id="missing_tex_img"><init_from>textures/does_not_exist_404.png</init_from></image>
  </library_images>`
    : '';
  const textureDiffuse = withBrokenTexture
    ? `<diffuse><texture texture="missing_tex_img" texcoord="UV0"/></diffuse>`
    : `<diffuse><color>0.8 0.8 0.8 1</color></diffuse>`;

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset>
    <unit name="meter" meter="${unitMeter}"/>
    <up_axis>${upAxis}</up_axis>
  </asset>
  ${imagesSection}
  <library_effects>
    <effect id="mat-effect">
      <profile_COMMON>
        <technique sid="common">
          <lambert>
            ${textureDiffuse}
          </lambert>
        </technique>
      </profile_COMMON>
    </effect>
  </library_effects>
  <library_materials>
    <material id="mat" name="mat"><instance_effect url="#mat-effect"/></material>
  </library_materials>
  <library_geometries>
    <geometry id="mesh-geo" name="mesh-geo">
      <mesh>
        <source id="mesh-pos">
          <float_array id="mesh-pos-arr" count="${count}">${positions.join(' ')}</float_array>
          <technique_common>
            <accessor source="#mesh-pos-arr" count="${vertCount}" stride="3">
              <param name="X" type="float"/>
              <param name="Y" type="float"/>
              <param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <vertices id="mesh-verts">
          <input semantic="POSITION" source="#mesh-pos"/>
        </vertices>
        <triangles material="mat" count="${triCount}">
          <input semantic="VERTEX" source="#mesh-verts" offset="0"/>
          <p>${indices}</p>
        </triangles>
      </mesh>
    </geometry>
  </library_geometries>
  <library_visual_scenes>
    <visual_scene id="Scene" name="Scene">
      <node id="MeshNode" name="MeshNode" type="NODE">
        <instance_geometry url="#mesh-geo">
          <bind_material>
            <technique_common>
              <instance_material symbol="mat" target="#mat"/>
            </technique_common>
          </bind_material>
        </instance_geometry>
      </node>
    </visual_scene>
  </library_visual_scenes>
  <scene>
    <instance_visual_scene url="#Scene"/>
  </scene>
</COLLADA>`;
  return new TextEncoder().encode(xml).buffer;
}

function makeMockResponse(body: string | ArrayBuffer, url: string, status = 200): Response {
  const ok = status >= 200 && status < 300;
  const textStr =
    typeof body === 'string' ? body : new TextDecoder('utf-8').decode(body);
  const buf =
    typeof body === 'string'
      ? new TextEncoder().encode(body).buffer
      : body.slice(0);
  return {
    ok,
    status,
    url,
    headers: new Headers(),
    text: async () => textStr,
    arrayBuffer: async () => buf,
    json: async () => JSON.parse(textStr),
  } as unknown as Response;
}

afterEach(() => {
  clearInMemoryRigModel();
  clearInMemoryUrdfXml();
  vi.restoreAllMocks();
});

// ==================== 1. PATH & URL RESOLUTION TESTS ====================

describe('browserUrdfLoader path & candidate URL resolution', () => {
  it('resolves package:// paths when package_dir matches pkg basename (GitHub)', () => {
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'agilexrobotics/piper_ros',
      commit: 'abc1234',
      package_dir: 'src/piper_description',
      urdf_path: 'src/piper_description/urdf/piper.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/agilexrobotics/piper_ros/abc1234',
      urdf_url:
        'https://raw.githubusercontent.com/agilexrobotics/piper_ros/abc1234/src/piper_description/urdf/piper.urdf',
    };

    const urls = buildCandidateMeshUrls('package://piper_description/meshes/base_link.STL', source);
    expect(urls[0]).toBe(
      'https://raw.githubusercontent.com/agilexrobotics/piper_ros/abc1234/src/piper_description/meshes/base_link.STL',
    );
    expect(urls).toContain(
      'https://raw.githubusercontent.com/agilexrobotics/piper_ros/abc1234/piper_description/meshes/base_link.STL',
    );
    expect(urls).toContain(
      'https://raw.githubusercontent.com/agilexrobotics/piper_ros/abc1234/meshes/base_link.STL',
    );
  });

  it('resolves package:// paths when rel already includes package_dir (example-robot-data style)', () => {
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'Gepetto/example-robot-data',
      commit: 'deadbeef',
      package_dir: 'robots/panda_description',
      urdf_path: 'robots/panda_description/urdf/panda.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/Gepetto/example-robot-data/deadbeef',
      urdf_url:
        'https://raw.githubusercontent.com/Gepetto/example-robot-data/deadbeef/robots/panda_description/urdf/panda.urdf',
    };

    const urls = buildCandidateMeshUrls(
      'package://example-robot-data/robots/panda_description/meshes/visual/link0.dae',
      source,
    );
    expect(urls[0]).toBe(
      'https://raw.githubusercontent.com/Gepetto/example-robot-data/deadbeef/robots/panda_description/meshes/visual/link0.dae',
    );
  });

  it('resolves package:// and relative paths against Codeberg raw base URL with empty package_dir', () => {
    const source: CatalogUrdfSource = {
      host: 'codeberg.org',
      repo: 'acme/bot_desc',
      commit: '0123456789abcdef',
      package_dir: '',
      urdf_path: 'robots/bot_desc/urdf/bot.urdf',
      raw_base_url: 'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef',
      urdf_url:
        'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef/robots/bot_desc/urdf/bot.urdf',
    };

    const pkgUrls = buildCandidateMeshUrls('package://bot_desc/meshes/chassis.obj', source);
    expect(pkgUrls[0]).toBe(
      'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef/robots/bot_desc/meshes/chassis.obj',
    );
    expect(pkgUrls).toContain(
      'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef/meshes/chassis.obj',
    );

    const parentRelUrls = buildCandidateMeshUrls('../meshes/wheel.stl', source);
    expect(parentRelUrls).toEqual([
      'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef/robots/bot_desc/meshes/wheel.stl',
    ]);

    const siblingRelUrls = buildCandidateMeshUrls('meshes/sensor.dae', source);
    expect(siblingRelUrls).toEqual([
      'https://codeberg.org/acme/bot_desc/raw/commit/0123456789abcdef/robots/bot_desc/urdf/meshes/sensor.dae',
    ]);
  });

  it('rejects paths escaping repository root and file:// URIs', () => {
    const source = {
      package_dir: '',
      urdf_path: 'urdf/bot.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/org/repo/sha',
    };
    expect(resolveCandidateRepoPathsForMesh('../../../etc/passwd', source)).toEqual([]);
    expect(buildCandidateMeshUrls('file:///local/secret.stl', source)).toEqual([]);
    expect(buildCandidateMeshUrls('/abs/path.stl', source)).toEqual([]);
  });
});

// ==================== 2. MESH FORMATS, COLLADA UP_AXIS & PRIMITIVES ====================

describe('browserUrdfLoader mesh parsing (STL/DAE/OBJ) & Collada up_axis normalization', () => {
  it('normalizes Collada Z_UP and Y_UP (with mm units & broken texture) into identical ROS Z-up height', () => {
    // Z_UP DAE: vertical triangle from Z=0 to Z=1500 mm (unit=0.001 => Z=1.5m)
    const zUpBuf = makeColladaDae({
      upAxis: 'Z_UP',
      unitMeter: 0.001,
      positions: [0, 0, 0, 100, 0, 0, 0, 0, 1500],
      withBrokenTexture: true,
    });
    const zUpObj = parseMeshPayloadToRosZUp(zUpBuf, 'https://example.com/tower_z.dae');
    zUpObj.updateMatrixWorld(true);
    const zUpBox = new THREE.Box3().setFromObject(zUpObj);
    expect(zUpBox.min.z).toBeCloseTo(0, 4);
    expect(zUpBox.max.z).toBeCloseTo(1.5, 4);
    expect(zUpBox.max.x).toBeCloseTo(0.1, 4);

    // Y_UP DAE: vertical triangle along +Y from Y=0 to Y=1.5m => normalized to ROS +Z=1.5m
    const yUpBuf = makeColladaDae({
      upAxis: 'Y_UP',
      unitMeter: 1,
      positions: [0, 0, 0, 0.1, 0, 0, 0, 1.5, 0],
      withBrokenTexture: true,
    });
    const yUpObj = parseMeshPayloadToRosZUp(yUpBuf, 'https://example.com/tower_y.dae');
    yUpObj.updateMatrixWorld(true);
    const yUpBox = new THREE.Box3().setFromObject(yUpObj);
    expect(yUpBox.min.z).toBeCloseTo(0, 4);
    expect(yUpBox.max.z).toBeCloseTo(1.5, 4);
    expect(yUpBox.max.x).toBeCloseTo(0.1, 4);
  });

  it('parses binary STL, ASCII STL, and OBJ cleanly in ROS Z-up', () => {
    const binStl = makeBinaryStlBox([0, 0, 0], [0.2, 0.3, 0.4]);
    const binObj = parseMeshPayloadToRosZUp(binStl, 'box.stl');
    const binBox = new THREE.Box3().setFromObject(binObj);
    expect(binBox.max.x).toBeCloseTo(0.2, 4);
    expect(binBox.max.y).toBeCloseTo(0.3, 4);
    expect(binBox.max.z).toBeCloseTo(0.4, 4);

    const asciiStl = makeAsciiStlTriangle([0, 0, 0], [0.5, 0, 0], [0, 0, 0.8]);
    const asciiObj = parseMeshPayloadToRosZUp(asciiStl, 'tri.STL');
    const asciiBox = new THREE.Box3().setFromObject(asciiObj);
    expect(asciiBox.max.x).toBeCloseTo(0.5, 4);
    expect(asciiBox.max.z).toBeCloseTo(0.8, 4);

    const objBuf = makeObjTriangle([0, 0, 0], [0, 0.4, 0], [0, 0, 0.9]);
    const objMesh = parseMeshPayloadToRosZUp(objBuf, 'part.obj');
    const objBox = new THREE.Box3().setFromObject(objMesh);
    expect(objBox.max.y).toBeCloseTo(0.4, 4);
    expect(objBox.max.z).toBeCloseTo(0.9, 4);
  });
});

// ==================== 3. END-TO-END ASSEMBLY, UPRIGHTNESS & FK ====================

describe('loadRemoteUrdfRig end-to-end assembly, uprightness, TF tree, and line-art rendering', () => {
  const source: CatalogUrdfSource = {
    host: 'github.com',
    repo: 'acme/tall_bot',
    commit: '1111222233334444',
    package_dir: 'tall_bot_description',
    urdf_path: 'tall_bot_description/urdf/tall_bot.urdf',
    raw_base_url: 'https://raw.githubusercontent.com/acme/tall_bot/1111222233334444',
    urdf_url:
      'https://raw.githubusercontent.com/acme/tall_bot/1111222233334444/tall_bot_description/urdf/tall_bot.urdf',
  };

  // Tall ROS Z-up robot spanning Z=0..1.5m using binary STL, ASCII STL, Z_UP DAE, Y_UP DAE, OBJ, and primitives
  const tallRobotUrdf = `<?xml version="1.0"?>
<robot name="tall_bot">
  <link name="base_link">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://tall_bot_description/meshes/base_bin.stl" scale="1 1 1"/>
      </geometry>
    </visual>
  </link>
  <link name="torso_link">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="../meshes/torso_zup.dae" scale="1 1 1"/>
      </geometry>
    </visual>
  </link>
  <link name="neck_link">
    <visual>
      <origin xyz="0 0 0.25" rpy="0 0 0"/>
      <geometry>
        <cylinder radius="0.05" length="0.5"/>
      </geometry>
    </visual>
  </link>
  <link name="head_link">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="package://tall_bot_description/meshes/head_yup.dae" scale="0.5 0.5 0.5"/>
      </geometry>
    </visual>
  </link>
  <link name="left_arm">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="../meshes/arm_ascii.stl"/>
      </geometry>
    </visual>
  </link>
  <link name="right_arm">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <mesh filename="../meshes/arm.obj"/>
      </geometry>
    </visual>
    <visual>
      <origin xyz="0 -0.1 0" rpy="0 0 0"/>
      <geometry>
        <box size="0.1 0.1 0.1"/>
      </geometry>
    </visual>
    <visual>
      <origin xyz="0 -0.2 0" rpy="0 0 0"/>
      <geometry>
        <sphere radius="0.04"/>
      </geometry>
    </visual>
  </link>

  <joint name="base_to_torso" type="fixed">
    <parent link="base_link"/>
    <child link="torso_link"/>
    <origin xyz="0 0 0.5" rpy="0 0 0"/>
  </joint>
  <joint name="torso_to_neck" type="revolute">
    <parent link="torso_link"/>
    <child link="neck_link"/>
    <origin xyz="0 0 0.5" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-1.5" upper="1.5" effort="10" velocity="2"/>
  </joint>
  <joint name="neck_to_head" type="fixed">
    <parent link="neck_link"/>
    <child link="head_link"/>
    <origin xyz="0 0 0.4" rpy="0 0 0"/>
  </joint>
  <joint name="torso_to_left_arm" type="revolute">
    <parent link="torso_link"/>
    <child link="left_arm"/>
    <origin xyz="0 0.2 0.3" rpy="0 0 1.57079632679"/>
    <axis xyz="0 1 0"/>
    <limit lower="-2" upper="2" effort="5" velocity="1"/>
  </joint>
  <joint name="torso_to_right_arm" type="revolute">
    <parent link="torso_link"/>
    <child link="right_arm"/>
    <origin xyz="0 -0.2 0.3" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-2" upper="2" effort="5" velocity="1"/>
  </joint>
</robot>`;

  function makeTallBotFetchMock(): typeof fetch {
    const base = source.raw_base_url;
    const fixtures: Record<string, string | ArrayBuffer> = {
      [source.urdf_url]: tallRobotUrdf,
      // Put base_bin.stl at fallback repo root `meshes/base_bin.stl` to test candidate fallback!
      [`${base}/meshes/base_bin.stl`]: makeBinaryStlBox([-0.15, -0.15, 0], [0.15, 0.15, 0.5]),
      [`${base}/tall_bot_description/meshes/torso_zup.dae`]: makeColladaDae({
        upAxis: 'Z_UP',
        positions: [-0.1, -0.1, 0, 0.1, -0.1, 0, 0, 0.1, 0.5],
        withBrokenTexture: true,
      }),
      // head_yup.dae: Y from 0..0.2 -> scaled 0.5 => Z from 0..0.1 on top of neck_link Z=1.4 => total height 1.5m!
      [`${base}/tall_bot_description/meshes/head_yup.dae`]: makeColladaDae({
        upAxis: 'Y_UP',
        positions: [-0.1, 0, 0, 0.1, 0, 0, 0, 0.2, 0],
      }),
      [`${base}/tall_bot_description/meshes/arm_ascii.stl`]: makeAsciiStlTriangle(
        [0, 0, 0],
        [0.2, 0, 0],
        [0, 0, 0.1],
      ),
      [`${base}/tall_bot_description/meshes/arm.obj`]: makeObjTriangle(
        [0, 0, 0],
        [0.2, 0, 0],
        [0, 0, 0.1],
      ),
    };

    return vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      const payload = fixtures[url];
      if (payload !== undefined) {
        return makeMockResponse(payload, url, 200);
      }
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;
  }

  it('assembles a tall ROS Z-up robot upright along +Y (height ~1.5m), populates RigSpec, TF tree, Python codegen, and fallback URLs', async () => {
    const fetchMock = makeTallBotFetchMock();
    const progressCalls: Array<[number, number, string]> = [];

    const result = await loadRemoteUrdfRig({
      source,
      entry: { id: 'tall_bot', python_attr: 'TALL_BOT', source_hash: 'deadbeef' },
      fetchImpl: fetchMock,
      onProgress: (loaded, total, label) => {
        progressCalls.push([loaded, total, label]);
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.spec.schema_version).toBe('rig.spec.v1');
    expect(result.spec.root_link).toBe('base_link');
    expect(result.spec.base).toEqual({ kind: 'catalog', robot: 'TALL_BOT' });
    expect(result.spec.assets?.glb).toBe(makeInMemoryGlbUri('tall_bot'));
    expect(result.spec.assets?.coordinate_system).toBe('gltf_y_up');
    expect(result.spec.assets?.urdf).toBe(source.urdf_url);

    // Verify fallback candidate resolution recorded the winning URL
    expect(result.spec.assets?.urdf_meshes?.['package://tall_bot_description/meshes/base_bin.stl']).toBe(
      `${source.raw_base_url}/meshes/base_bin.stl`,
    );

    // Verify uprightness in Three.js Y-up: Z=[0, 1.5] in ROS => Y=[0, 1.5] in Three.js!
    const modelBox = new THREE.Box3().setFromObject(result.model);
    expect(modelBox.min.y).toBeCloseTo(0, 3);
    expect(modelBox.max.y).toBeCloseTo(1.5, 3);
    expect(modelBox.max.y - modelBox.min.y).toBeCloseTo(1.5, 3);
    expect(result.spec.assets?.bounds?.min[1]).toBeCloseTo(0, 3);
    expect(result.spec.assets?.bounds?.max[1]).toBeCloseTo(1.5, 3);

    // Verify progress callback fired for all 5 unique meshes
    expect(progressCalls.length).toBe(5);
    expect(progressCalls[progressCalls.length - 1]![0]).toBe(5);
    expect(progressCalls[progressCalls.length - 1]![1]).toBe(5);

    // Verify extracted GLB link transforms & parents match exact ROS FK
    const knownLinks = new Set(result.spec.links ?? []);
    const linkTransforms = extractGlbLinkTransforms(result.model, 'gltf_y_up');
    const linkParents = extractGlbLinkParents(result.model, knownLinks);

    expect(linkParents.get('torso_link')).toBe('base_link');
    expect(linkParents.get('neck_link')).toBe('torso_link');
    expect(linkParents.get('head_link')).toBe('neck_link');
    expect(linkParents.get('left_arm')).toBe('torso_link');
    expect(linkParents.get('right_arm')).toBe('torso_link');

    const headPos = new THREE.Vector3().setFromMatrixPosition(linkTransforms.get('head_link')!);
    // ROS head_link is at (0, 0, 1.4) => Three.js Y-up (0, 1.4, 0)
    expect(headPos.x).toBeCloseTo(0, 4);
    expect(headPos.y).toBeCloseTo(1.4, 4);
    expect(headPos.z).toBeCloseTo(0, 4);

    // Left arm is at ROS (0, 0.2, 0.8) with yaw 90 deg => Three.js (0, 0.8, -0.2)
    const expectedLeftArm = rosTransformToThreeMatrix([0, 0.2, 0.8], [0, 0, 90]);
    const actualLeftArm = linkTransforms.get('left_arm')!;
    for (let i = 0; i < 16; i++) {
      expect(actualLeftArm.elements[i]).toBeCloseTo(expectedLeftArm.elements[i]!, 4);
    }

    // Verify TF tree graph & Python codegen
    const tfGraph = buildTfTreeGraph(
      result.spec,
      new Map([
        [
          '',
          {
            worldMatrix: new THREE.Matrix4().identity(),
            linkTransforms,
            linkParents,
          },
        ],
      ]),
    );
    expect(tfGraph.nodes.some((n) => n.frameName === 'head_link' && n.parentFrameName === 'neck_link')).toBe(
      true,
    );

    const pyCode = generateRigPythonCode(result.spec);
    expect(pyCode).toContain('from ribcage import robots');
    expect(pyCode).toContain('robots.TALL_BOT');
  });

  it('renders seamlessly across all 5 CAD styles, ghosting, prewarm, and safe clone disposal', async () => {
    const fetchMock = makeTallBotFetchMock();
    const { spec } = await loadRemoteUrdfRig({
      source,
      entry: { id: 'tall_bot_vis' },
      fetchImpl: fetchMock,
    });

    const glbCache = new Map<string, Promise<THREE.Object3D>>();
    await expect(prewarmGlbAsset(spec.assets!.glb!, glbCache)).resolves.toBeUndefined();

    const palette = getThemePalette('dark');
    const visual1 = await buildLineArtRigVisual(spec, 'rig:1', false, palette, { glbCache });
    const visual2 = await buildLineArtRigVisual(spec, 'rig:2', false, palette, { glbCache });

    expect(visual1.pickMeshes.length).toBeGreaterThan(0);
    expect(visual1.linkTransforms.has('head_link')).toBe(true);
    expect(visual1.linkParents.get('head_link')).toBe('neck_link');

    // Visual 1 uprightness check in Three.js scene
    const visBox = new THREE.Box3().setFromObject(visual1.group);
    expect(visBox.min.y).toBeCloseTo(0, 3);
    expect(visBox.max.y).toBeCloseTo(1.5, 3);

    // Cycle all 5 CAD styles + hover/ghost states
    for (const style of RIG_RENDER_STYLES) {
      visual1.setRenderStyle(style);
      expect(visual1.getRenderStyle()).toBe(style);
      visual1.applyStyle(palette, 'ghosted', style);
      visual1.applyStyle(palette, 'highlighted', style);
      visual1.applyStyle(palette, 'dimmed', style);
      visual1.applyStyle(palette, 'normal', style);
    }

    // Disposing visual1 (e.g. a drag preview) must NOT corrupt master model or visual2
    const expectedPickCount = visual1.pickMeshes.length;
    visual1.dispose();

    const master = getInMemoryRigModel(spec.assets!.glb!);
    expect(master).toBeDefined();

    const visual3 = await buildLineArtRigVisual(spec, 'rig:3', false, palette, { glbCache });
    expect(visual3.pickMeshes.length).toBe(expectedPickCount);
    expect(visual2.pickMeshes.length).toBe(expectedPickCount);

    visual2.dispose();
    visual3.dispose();
  });
});

// ==================== 4. BOUNDED CONCURRENCY & PARTIAL-MESH RESILIENCE ====================

describe('browserUrdfLoader concurrency cap & partial-mesh error resilience', () => {
  it('enforces bounded concurrency when fetching many unique meshes', async () => {
    const meshCount = 10;
    const linksXml = Array.from(
      { length: meshCount },
      (_, i) => `
      <link name="link_${i}">
        <visual>
          <geometry><mesh filename="meshes/m_${i}.stl"/></geometry>
        </visual>
      </link>`,
    ).join('\n');
    const jointsXml = Array.from(
      { length: meshCount - 1 },
      (_, i) => `
      <joint name="j_${i}" type="fixed">
        <parent link="link_${i}"/>
        <child link="link_${i + 1}"/>
        <origin xyz="0 0 0.1" rpy="0 0 0"/>
      </joint>`,
    ).join('\n');
    const urdf = `<robot name="many_meshes">${linksXml}${jointsXml}</robot>`;
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'acme/many',
      commit: '1234',
      package_dir: '',
      urdf_path: 'many.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/acme/many/1234',
      urdf_url: 'https://raw.githubusercontent.com/acme/many/1234/many.urdf',
    };

    const stlPayload = makeBinaryStlBox([0, 0, 0], [0.05, 0.05, 0.05]);
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === source.urdf_url) {
        return makeMockResponse(urdf, url, 200);
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return makeMockResponse(stlPayload, url, 200);
    }) as unknown as typeof fetch;

    const progressSeq: number[] = [];
    const result = await loadRemoteUrdfRig({
      source,
      concurrency: 3,
      fetchImpl: fetchMock,
      onProgress: (loaded, total) => {
        expect(total).toBe(meshCount);
        progressSeq.push(loaded);
      },
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(progressSeq).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(Object.keys(result.urdfMeshes)).toHaveLength(meshCount);
  });

  it('survives a 404 visual mesh by warning and falling back to collision geometry', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const urdf = `<?xml version="1.0"?>
<robot name="resilient_bot">
  <link name="base_link">
    <visual>
      <geometry><mesh filename="meshes/good_base.stl"/></geometry>
    </visual>
  </link>
  <link name="broken_vis_link">
    <visual>
      <geometry><mesh filename="meshes/missing_404.stl"/></geometry>
    </visual>
    <collision>
      <origin xyz="0 0 0.25" rpy="0 0 0"/>
      <geometry><box size="0.2 0.2 0.5"/></geometry>
    </collision>
  </link>
  <joint name="j0" type="fixed">
    <parent link="base_link"/>
    <child link="broken_vis_link"/>
    <origin xyz="0 0 0.5" rpy="0 0 0"/>
  </joint>
</robot>`;
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'acme/resilient',
      commit: '9999',
      package_dir: '',
      urdf_path: 'resilient.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/acme/resilient/9999',
      urdf_url: 'https://raw.githubusercontent.com/acme/resilient/9999/resilient.urdf',
    };

    const goodBase = makeBinaryStlBox([-0.1, -0.1, 0], [0.1, 0.1, 0.5]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === source.urdf_url) return makeMockResponse(urdf, url, 200);
      if (url.endsWith('/meshes/good_base.stl')) return makeMockResponse(goodBase, url, 200);
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const result = await loadRemoteUrdfRig({ source, fetchImpl: fetchMock });

    expect(warnSpy).toHaveBeenCalled();
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('missing_404.stl');

    // Fallback collision box on broken_vis_link (Z=0.5..1.0 in ROS => Y=0.5..1.0 in Three.js) should be present!
    const box = new THREE.Box3().setFromObject(result.model);
    expect(box.min.y).toBeCloseTo(0, 3);
    expect(box.max.y).toBeCloseTo(1.0, 3);
  });
});

// ==================== 5. IN-MEMORY URDF CACHE + JOINED URDF EXPORT + CATALOG ====================

describe('urdfJoin cache reuse & catalog urdf_source loading', () => {
  it('composeJoinedUrdfForSpec reuses cached remote URDF XML with zero extra fetch and preserves CDN urdf_meshes', async () => {
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'acme/arm_bot',
      commit: 'cafebabe',
      package_dir: 'arm_description',
      urdf_path: 'arm_description/urdf/arm.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/acme/arm_bot/cafebabe',
      urdf_url:
        'https://raw.githubusercontent.com/acme/arm_bot/cafebabe/arm_description/urdf/arm.urdf',
    };
    const armUrdf = `<?xml version="1.0"?>
<robot name="arm_bot">
  <link name="base_link">
    <visual>
      <geometry><mesh filename="package://arm_description/meshes/base.stl"/></geometry>
    </visual>
  </link>
  <link name="ee_link">
    <visual>
      <geometry><box size="0.06 0.06 0.06"/></geometry>
    </visual>
  </link>
  <joint name="base_to_ee" type="fixed">
    <parent link="base_link"/>
    <child link="ee_link"/>
    <origin xyz="0 0 0.6" rpy="0 0 0"/>
  </joint>
</robot>`;

    const baseStl = makeBinaryStlBox([-0.1, -0.1, 0], [0.1, 0.1, 0.6]);
    const loadFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === source.urdf_url) return makeMockResponse(armUrdf, url, 200);
      if (url.endsWith('/arm_description/meshes/base.stl')) {
        return makeMockResponse(baseStl, url, 200);
      }
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const { spec } = await loadRemoteUrdfRig({
      source,
      entry: { id: 'arm_bot', python_attr: 'ARM_BOT' },
      fetchImpl: loadFetch,
    });

    expect(getInMemoryUrdfXml(source.urdf_url)).toBe(armUrdf);

    // Mount a primitive camera rig onto ee_link
    const sensorRig: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'wrist_cam',
      root_link: 'cam_body',
      base: {
        kind: 'primitives',
        bodies: [
          {
            link: 'cam_body',
            shape: { kind: 'box', size: [0.04, 0.08, 0.03] },
          },
        ],
      },
      frames: [],
      mounts: [],
    };
    const composedSpec: RigSpec = {
      ...spec,
      mounts: [
        {
          name: 'wrist_cam',
          parent: 'ee_link',
          xyz: [0.05, 0, 0.02],
          rpy_deg: [0, 0, 0],
          rig: sensorRig,
        },
      ],
    };

    const joinFetchSpy = vi.fn(async () => {
      throw new Error('composeJoinedUrdfForSpec should hit in-memory URDF XML cache without fetching');
    }) as unknown as typeof fetch;

    const joined = await composeJoinedUrdfForSpec(composedSpec, {
      fetchImpl: joinFetchSpy,
    });

    expect(joinFetchSpy).not.toHaveBeenCalled();
    const parsedJoined = parseUrdfXml(joined.urdfXml);
    expect(parsedJoined.tag).toBe('robot');
    const linkNames = parsedJoined.children
      .filter((c) => c.tag === 'link')
      .map((c) => c.attrs.name);
    expect(linkNames).toContain('base_link');
    expect(linkNames).toContain('ee_link');
    expect(linkNames).toContain('wrist_cam__cam_body');

    const baseMeshRef = joined.meshes.find((m) => m.originalFilename.includes('base.stl'));
    expect(baseMeshRef?.url).toBe(
      `${source.raw_base_url}/arm_description/meshes/base.stl`,
    );
    expect(baseMeshRef?.glbUrl).toBeUndefined();
  });

  it('loads a remote-only CatalogEntry via loadCatalogEntrySpec when spec is empty and urdf_source is set', async () => {
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'acme/mini',
      commit: 'abcd1234',
      package_dir: '',
      urdf_path: 'mini.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/acme/mini/abcd1234',
      urdf_url: 'https://raw.githubusercontent.com/acme/mini/abcd1234/mini.urdf',
    };
    const urdf = `<robot name="mini">
      <link name="root"><visual><geometry><box size="0.2 0.2 0.2"/></geometry></visual></link>
    </robot>`;
    const entry: CatalogEntry = {
      id: 'mini_bot',
      title: 'Mini Bot',
      category: 'mobile',
      description: 'Remote-only browser URDF entry',
      spec: '',
      glb: '',
      glb_bytes: 0,
      source_hash: 'abcd1234',
      link_count: 1,
      mount_count: 0,
      python_attr: 'MINI_BOT',
      urdf_source: source,
    };
    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'https://studio.example.com/catalog/catalog.json',
      entries: [entry],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === source.urdf_url) return makeMockResponse(urdf, url, 200);
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const spec = await loadCatalogEntrySpec(catalog, entry, { fetchImpl: fetchMock });
    expect(spec.name).toBe('mini_bot');
    expect(spec.root_link).toBe('root');
    expect(spec.base).toEqual({ kind: 'catalog', robot: 'MINI_BOT' });
    expect(spec.assets?.glb).toBe('urdf-mem://mini_bot');
  });

  it('handles cyclic or unusual URDF link graphs deterministically without crashing', () => {
    const cyclicUrdf = `<robot name="cyclic">
      <link name="a"/>
      <link name="b"/>
      <joint name="j1" type="fixed"><parent link="a"/><child link="b"/><origin xyz="0 0 1"/></joint>
      <joint name="j2" type="fixed"><parent link="b"/><child link="a"/><origin xyz="0 0 1"/></joint>
    </robot>`;
    const parsed = parseBrowserUrdfXml(cyclicUrdf);
    expect(parsed.rootLink).toBe('a');
    expect(parsed.orderedLinks).toEqual(['a', 'b']);
    expect(parsed.linkTransformsRos.has('a')).toBe(true);
    expect(parsed.linkTransformsRos.has('b')).toBe(true);
  });

  it('parses top-level and inline URDF <material><color rgba>, preserves Collada materials, applies URDF color fallbacks, and isolates cloned materials', async () => {
    const source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'acme/color_bot',
      commit: '11223344',
      package_dir: '',
      urdf_path: 'color_bot.urdf',
      raw_base_url: 'https://raw.githubusercontent.com/acme/color_bot/11223344',
      urdf_url: 'https://raw.githubusercontent.com/acme/color_bot/11223344/color_bot.urdf',
    };

    const urdf = `<?xml version="1.0"?>
<robot name="color_bot">
  <material name="chassis_red"><color rgba="0.9 0.15 0.1 1.0"/></material>
  <material name="arm_blue"><color rgba="0.1 0.35 0.92 1.0"/></material>
  <link name="base_link">
    <visual>
      <geometry><mesh filename="meshes/base.stl"/></geometry>
      <material name="chassis_red"/>
    </visual>
  </link>
  <link name="arm_link">
    <visual>
      <geometry><mesh filename="meshes/arm.obj"/></geometry>
      <material name="arm_blue"/>
    </visual>
  </link>
  <link name="prim_link">
    <visual>
      <geometry><box size="0.2 0.2 0.2"/></geometry>
      <material name="inline_green"><color rgba="0.12 0.85 0.22 1.0"/></material>
    </visual>
  </link>
  <link name="dae_colored_link">
    <visual>
      <geometry><mesh filename="meshes/colored.dae"/></geometry>
      <material name="chassis_red"/>
    </visual>
  </link>
  <link name="dae_plain_link">
    <visual>
      <geometry><mesh filename="meshes/plain.dae"/></geometry>
      <material name="arm_blue"/>
    </visual>
  </link>
  <joint name="j1" type="fixed"><parent link="base_link"/><child link="arm_link"/></joint>
  <joint name="j2" type="fixed"><parent link="base_link"/><child link="prim_link"/></joint>
  <joint name="j3" type="fixed"><parent link="base_link"/><child link="dae_colored_link"/></joint>
  <joint name="j4" type="fixed"><parent link="base_link"/><child link="dae_plain_link"/></joint>
</robot>`;

    const stlAscii = `solid tri
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 0.2 0 0
      vertex 0 0.2 0
    endloop
  endfacet
endsolid tri`;

    const objText = `v 0 0 0\nv 0.2 0 0\nv 0 0.2 0\nf 1 2 3\n`;

    const coloredDae = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><up_axis>Z_UP</up_axis></asset>
  <library_effects>
    <effect id="yellow_fx">
      <profile_COMMON>
        <technique sid="common">
          <lambert>
            <diffuse><color>0.95 0.85 0.05 1</color></diffuse>
          </lambert>
        </technique>
      </profile_COMMON>
    </effect>
  </library_effects>
  <library_materials>
    <material id="yellow_mat" name="YellowMat">
      <instance_effect url="#yellow_fx"/>
    </material>
  </library_materials>
  <library_geometries>
    <geometry id="g1">
      <mesh>
        <source id="p1">
          <float_array id="p1-arr" count="9">0 0 0 0.2 0 0 0 0.2 0</float_array>
          <technique_common><accessor source="#p1-arr" count="3" stride="3">
            <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
          </accessor></technique_common>
        </source>
        <vertices id="v1"><input semantic="POSITION" source="#p1"/></vertices>
        <triangles count="1" material="matSym">
          <input semantic="VERTEX" source="#v1" offset="0"/>
          <p>0 1 2</p>
        </triangles>
      </mesh>
    </geometry>
  </library_geometries>
  <library_visual_scenes>
    <visual_scene id="Scene">
      <node id="n1">
        <instance_geometry url="#g1">
          <bind_material><technique_common>
            <instance_material symbol="matSym" target="#yellow_mat"/>
          </technique_common></bind_material>
        </instance_geometry>
      </node>
    </visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#Scene"/></scene>
</COLLADA>`;

    const plainDae = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><up_axis>Z_UP</up_axis></asset>
  <library_geometries>
    <geometry id="g2">
      <mesh>
        <source id="p2">
          <float_array id="p2-arr" count="9">0 0 0 0.2 0 0 0 0.2 0</float_array>
          <technique_common><accessor source="#p2-arr" count="3" stride="3">
            <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
          </accessor></technique_common>
        </source>
        <vertices id="v2"><input semantic="POSITION" source="#p2"/></vertices>
        <triangles count="1">
          <input semantic="VERTEX" source="#v2" offset="0"/>
          <p>0 1 2</p>
        </triangles>
      </mesh>
    </geometry>
  </library_geometries>
  <library_visual_scenes>
    <visual_scene id="Scene">
      <node id="n2"><instance_geometry url="#g2"/></node>
    </visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#Scene"/></scene>
</COLLADA>`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === source.urdf_url) return makeMockResponse(urdf, url, 200);
      if (url.endsWith('/meshes/base.stl')) return makeMockResponse(stlAscii, url, 200);
      if (url.endsWith('/meshes/arm.obj')) return makeMockResponse(objText, url, 200);
      if (url.endsWith('/meshes/colored.dae')) return makeMockResponse(coloredDae, url, 200);
      if (url.endsWith('/meshes/plain.dae')) return makeMockResponse(plainDae, url, 200);
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const { spec, warnings } = await loadRemoteUrdfRig({
      source,
      entry: { id: 'color_bot_materials' },
      fetchImpl: fetchMock,
    });
    expect(warnings).toEqual([]);

    const palette = getThemePalette('dark');
    const visual = await buildLineArtRigVisual(spec, 'root:color_bot', false, palette);
    const byLink = new Map<string, THREE.MeshStandardMaterial>();
    for (const m of visual.pickMeshes) {
      const linkName = m.userData.linkName as string;
      byLink.set(linkName, m.material as THREE.MeshStandardMaterial);
    }
    expect([...byLink.keys()].sort()).toEqual([
      'arm_link',
      'base_link',
      'dae_colored_link',
      'dae_plain_link',
      'prim_link',
    ]);

    // STL got top-level chassis_red
    const stlColor = byLink.get('base_link')!.color;
    expect(stlColor.r).toBeGreaterThan(stlColor.g * 3);
    expect(stlColor.r).toBeGreaterThan(stlColor.b * 3);

    // OBJ got top-level arm_blue
    const objColor = byLink.get('arm_link')!.color;
    expect(objColor.b).toBeGreaterThan(objColor.r * 3);

    // Primitive got inline_green
    const primColor = byLink.get('prim_link')!.color;
    expect(primColor.g).toBeGreaterThan(primColor.r * 3);
    expect(primColor.g).toBeGreaterThan(primColor.b * 3);

    // Colored DAE kept its embedded yellow material instead of being overwritten by chassis_red
    const daeColored = byLink.get('dae_colored_link')!.color;
    expect(daeColored.r).toBeGreaterThan(0.5);
    expect(daeColored.g).toBeGreaterThan(0.5);
    expect(daeColored.b).toBeLessThan(0.1);

    // Plain DAE (no embedded material) received URDF arm_blue fallback
    const daePlain = byLink.get('dae_plain_link')!.color;
    expect(daePlain.b).toBeGreaterThan(daePlain.r * 3);

    // cloneInMemoryRigModel isolates cloned materials from master model
    const clone1 = cloneInMemoryRigModel(spec.assets!.glb!)!;
    const clone2 = cloneInMemoryRigModel(spec.assets!.glb!)!;
    const meshes1: THREE.Mesh[] = [];
    const meshes2: THREE.Mesh[] = [];
    clone1.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes1.push(o as THREE.Mesh); });
    clone2.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes2.push(o as THREE.Mesh); });
    expect(meshes1.length).toBeGreaterThan(0);
    expect(meshes1[0]!.material).not.toBe(meshes2[0]!.material);
    const origColor = (meshes2[0]!.material as THREE.MeshStandardMaterial).color.clone();
    (meshes1[0]!.material as THREE.MeshStandardMaterial).color.setRGB(0, 0, 0);
    const afterColor = (meshes2[0]!.material as THREE.MeshStandardMaterial).color;
    expect(afterColor.r).toBeCloseTo(origColor.r, 6);
    expect(afterColor.g).toBeCloseTo(origColor.g, 6);
    expect(afterColor.b).toBeCloseTo(origColor.b, 6);

    visual.dispose();
  });
});

describe('Issue #422: GitHub LFS fallback, package:/// & package://../ paths, and relative urdf_url + extra_raw_bases', () => {
  afterEach(() => {
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
  });

  function makeSingleTriangleBinaryStl(): ArrayBuffer {
    // 80-byte header + 4-byte triangle count + 1*50-byte triangle = 134 bytes (< 512 bytes!)
    const buf = new ArrayBuffer(134);
    const view = new DataView(buf);
    view.setUint32(80, 1, true);
    view.setFloat32(84, 0, true);
    view.setFloat32(88, 0, true);
    view.setFloat32(92, 1, true);
    view.setFloat32(96, 0, true);
    view.setFloat32(100, 0, true);
    view.setFloat32(104, 0, true);
    view.setFloat32(108, 0.25, true);
    view.setFloat32(112, 0, true);
    view.setFloat32(116, 0, true);
    view.setFloat32(120, 0, true);
    view.setFloat32(124, 0.25, true);
    view.setFloat32(128, 0.2, true);
    return buf;
  }

  it('detects GitHub LFS pointers (< 512 bytes) and retries ONCE against media.githubusercontent.com without retrying non-LFS small meshes', async () => {
    const lfsPointer =
      'version https://git-lfs.github.com/spec/v1\n' +
      'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\n' +
      'size 12345\n';
    const lfsPointerBytes = new TextEncoder().encode(lfsPointer);
    expect(lfsPointerBytes.byteLength).toBeLessThan(512);
    expect(isGitHubLfsPointerBytes(lfsPointerBytes)).toBe(true);

    // Exactly 512 bytes must NOT be treated as an LFS pointer
    const oversizedPointer = new TextEncoder().encode(
      `${lfsPointer}${'#'.repeat(512 - lfsPointerBytes.byteLength)}`,
    );
    expect(oversizedPointer.byteLength).toBe(512);
    expect(isGitHubLfsPointerBytes(oversizedPointer)).toBe(false);

    // Real small binary STL (134 bytes < 512) must NOT be treated as an LFS pointer
    const tinyStl = makeSingleTriangleBinaryStl();
    expect(tinyStl.byteLength).toBe(134);
    expect(isGitHubLfsPointerBytes(tinyStl)).toBe(false);

    // URL conversion checks
    expect(
      resolveGitHubLfsUrl(
        'https://raw.githubusercontent.com/org/repo/abc123def/meshes/my%20part.stl',
      ),
    ).toBe('https://media.githubusercontent.com/media/org/repo/abc123def/meshes/my%20part.stl');
    expect(
      resolveGitHubLfsUrl('https://codeberg.org/org/repo/raw/commit/abc/meshes/part.stl'),
    ).toBeNull();
    expect(resolveGitHubLfsUrl('https://raw.githubusercontent.com/org/repo')).toBeNull();

    const rawBase =
      'https://raw.githubusercontent.com/acme/lfs_bot/1111111111111111111111111111111111111111';
    const mediaBase =
      'https://media.githubusercontent.com/media/acme/lfs_bot/1111111111111111111111111111111111111111';
    const urdfUrl = `${rawBase}/urdf/lfs_bot.urdf`;
    const bodyRawUrl = `${rawBase}/meshes/body_lfs.stl`;
    const bodyMediaUrl = `${mediaBase}/meshes/body_lfs.stl`;
    const capRawUrl = `${rawBase}/meshes/tiny_cap.stl`;
    const capMediaUrl = `${mediaBase}/meshes/tiny_cap.stl`;

    const realBoxStl = makeBinaryStlBox([-0.1, -0.1, 0], [0.1, 0.1, 0.4]);
    const urdfXml = `<?xml version="1.0"?>
<robot name="lfs_bot">
  <link name="base_link">
    <visual><geometry><mesh filename="package://lfs_bot/meshes/body_lfs.stl"/></geometry></visual>
  </link>
  <link name="cap_link">
    <visual><geometry><mesh filename="package://lfs_bot/meshes/tiny_cap.stl"/></geometry></visual>
  </link>
  <joint name="cap_joint" type="fixed">
    <parent link="base_link"/>
    <child link="cap_link"/>
    <origin xyz="0 0 0.4" rpy="0 0 0"/>
  </joint>
</robot>`;

    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchedUrls.push(url);
      if (url === urdfUrl) return makeMockResponse(urdfXml, url, 200);
      if (url === bodyRawUrl) return makeMockResponse(lfsPointer, url, 200);
      if (url === bodyMediaUrl) return makeMockResponse(realBoxStl, url, 200);
      if (url === capRawUrl) return makeMockResponse(tinyStl, url, 200);
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const result = await loadRemoteUrdfRig({
      source: {
        host: 'github.com',
        repo: 'acme/lfs_bot',
        commit: '1111111111111111111111111111111111111111',
        package_dir: '',
        urdf_path: 'urdf/lfs_bot.urdf',
        raw_base_url: rawBase,
        urdf_url: urdfUrl,
      },
      entry: { id: 'robot_lfs_bot', python_attr: 'lfs_bot' },
      fetchImpl: fetchMock,
    });

    expect(result.warnings).toEqual([]);
    // LFS mesh was fetched from raw, detected as pointer, retried ONCE against media, and recorded media URL
    expect(fetchedUrls.filter((u) => u === bodyRawUrl)).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u === bodyMediaUrl)).toHaveLength(1);
    expect(result.urdfMeshes['package://lfs_bot/meshes/body_lfs.stl']).toBe(bodyMediaUrl);
    expect(result.spec.assets?.urdf_meshes?.['package://lfs_bot/meshes/body_lfs.stl']).toBe(
      bodyMediaUrl,
    );

    // Small non-LFS mesh (< 512 bytes) did NOT retry media.githubusercontent.com
    expect(fetchedUrls.filter((u) => u === capRawUrl)).toHaveLength(1);
    expect(fetchedUrls).not.toContain(capMediaUrl);
    expect(result.urdfMeshes['package://lfs_bot/meshes/tiny_cap.stl']).toBe(capRawUrl);

    // Direct helper check: retry happens at most ONCE even if media endpoint also returns pointer-like payload
    const singleRetryCalls: string[] = [];
    const singleRetryFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      singleRetryCalls.push(url);
      return makeMockResponse(lfsPointer, url, 200);
    }) as unknown as typeof fetch;
    const directRes = await fetchWithGitHubLfsFallback(bodyRawUrl, singleRetryFetch);
    expect(directRes.ok).toBe(true);
    expect(directRes.usedLfsFallback).toBe(true);
    expect(singleRetryCalls).toEqual([bodyRawUrl, bodyMediaUrl]);
  });

  it('normalizes package:///<rel> and package://../<rel> mesh paths while strictly rejecting repo-root escapes', async () => {
    // 1. Empty package name: `package:///<rel>` (e.g. onshape-to-robot / Open Duck Mini v2)
    const duckSource = {
      package_dir: 'open_duck_mini_v2',
      urdf_path: 'open_duck_mini_v2/urdf/robot.urdf',
    };
    expect(resolveCandidateRepoPathsForMesh('package:///assets/foot.stl', duckSource)).toEqual([
      'open_duck_mini_v2/urdf/assets/foot.stl',
      'open_duck_mini_v2/assets/foot.stl',
      'assets/foot.stl',
    ]);

    // 2. Relative parent package prefix: `package://../<rel>` (e.g. Berkeley Humanoid Lite)
    const bhlSource = {
      package_dir: 'berkeley_humanoid_lite_description',
      urdf_path: 'berkeley_humanoid_lite_description/urdf/berkeley_humanoid_lite.urdf',
    };
    expect(resolveCandidateRepoPathsForMesh('package://../meshes/pelvis.stl', bhlSource)).toEqual([
      'berkeley_humanoid_lite_description/meshes/pelvis.stl',
      'meshes/pelvis.stl',
    ]);
    expect(resolveCandidateRepoPathsForMesh('package://./meshes/pelvis.stl', bhlSource)).toEqual([
      'berkeley_humanoid_lite_description/urdf/meshes/pelvis.stl',
      'berkeley_humanoid_lite_description/meshes/pelvis.stl',
      'meshes/pelvis.stl',
    ]);

    // 3. Strict repo-root traversal rejection
    expect(
      resolveCandidateRepoPathsForMesh('package://../../../../etc/passwd', bhlSource),
    ).toEqual([]);
    expect(
      resolveCandidateRepoPathsForMesh('package:///../../../../etc/passwd', bhlSource),
    ).toEqual([]);
    expect(
      resolveCandidateRepoPathsForMesh('package://../meshes/pelvis.stl', {
        package_dir: '',
        urdf_path: 'robot.urdf',
      }),
    ).toEqual([]);
    expect(resolveCandidateRepoPathsForMesh('package://../', bhlSource)).toEqual([]);
    expect(resolveCandidateRepoPathsForMesh('package://../../', bhlSource)).toEqual([]);
    expect(
      resolveCandidateRepoPathsForMesh('package://some_pkg/../../etc/passwd', bhlSource),
    ).toEqual([]);

    // 4. End-to-end load with both `package:///` and `package://../` on Codeberg raw base
    const codebergBase =
      'https://codeberg.org/open-robotics/duck_bhl/raw/commit/2222222222222222222222222222222222222222';
    const urdfUrl = `${codebergBase}/robots/bhl/urdf/robot.urdf`;
    const footUrl = `${codebergBase}/robots/bhl/assets/foot.stl`;
    const pelvisUrl = `${codebergBase}/robots/bhl/meshes/pelvis.stl`;
    const stlBox = makeBinaryStlBox([-0.05, -0.05, 0], [0.05, 0.05, 0.2]);

    const urdfXml = `<?xml version="1.0"?>
<robot name="duck_bhl">
  <link name="pelvis">
    <visual><geometry><mesh filename="package://../meshes/pelvis.stl"/></geometry></visual>
  </link>
  <link name="foot">
    <visual><geometry><mesh filename="package:///assets/foot.stl"/></geometry></visual>
  </link>
  <joint name="ankle" type="fixed">
    <parent link="pelvis"/>
    <child link="foot"/>
    <origin xyz="0 0 -0.2" rpy="0 0 0"/>
  </joint>
</robot>`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === urdfUrl) return makeMockResponse(urdfXml, url, 200);
      if (url === footUrl || url === pelvisUrl) return makeMockResponse(stlBox, url, 200);
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    const loaded = await loadRemoteUrdfRig({
      source: {
        host: 'codeberg.org',
        repo: 'open-robotics/duck_bhl',
        commit: '2222222222222222222222222222222222222222',
        package_dir: 'robots/bhl',
        urdf_path: 'robots/bhl/urdf/robot.urdf',
        raw_base_url: codebergBase,
        urdf_url: urdfUrl,
      },
      entry: { id: 'duck_bhl' },
      fetchImpl: fetchMock,
    });

    expect(loaded.warnings).toEqual([]);
    expect(loaded.urdfMeshes['package://../meshes/pelvis.stl']).toBe(pelvisUrl);
    expect(loaded.urdfMeshes['package:///assets/foot.stl']).toBe(footUrl);
  });

  it('resolves relative baked urdf_url against baseUrl while resolving meshes against remote raw_base_url and extra_raw_bases', async () => {
    const primaryBase =
      'https://raw.githubusercontent.com/turtlebot/turtlebot4/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const create3Base =
      'https://raw.githubusercontent.com/iRobotEducation/create3_sim/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/irobot_create_common/irobot_create_description';
    const xarmBase =
      'https://raw.githubusercontent.com/xArm-Developer/xarm_ros2/cccccccccccccccccccccccccccccccccccccccc';

    // Unit checks for resolveUrdfUrl avoiding double /catalog/catalog/
    expect(
      resolveUrdfUrl('./catalog/urdf/xarm6.urdf', 'https://studio.ribcage.dev/catalog/catalog.json'),
    ).toBe('https://studio.ribcage.dev/catalog/urdf/xarm6.urdf');
    expect(
      resolveUrdfUrl('urdf/turtlebot4.urdf', 'https://studio.ribcage.dev/catalog/catalog.json'),
    ).toBe('https://studio.ribcage.dev/catalog/urdf/turtlebot4.urdf');
    expect(
      resolveUrdfUrl('/api/urdf/xarm6.urdf', 'https://studio.ribcage.dev/api/catalog/'),
    ).toBe('/api/urdf/xarm6.urdf');

    // Candidate URL ordering puts extra_raw_bases FIRST for secondary packages
    const tb4Source: CatalogUrdfSource = {
      host: 'github.com',
      repo: 'turtlebot/turtlebot4',
      commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      package_dir: 'turtlebot4_description',
      urdf_path: 'turtlebot4_description/urdf/standard/turtlebot4.urdf.xacro',
      raw_base_url: primaryBase,
      urdf_url: 'urdf/turtlebot4.urdf',
      extra_raw_bases: {
        irobot_create_description: create3Base,
      },
    };
    const create3Candidates = buildCandidateMeshUrls(
      'package://irobot_create_description/meshes/body_visual.stl',
      tb4Source,
    );
    expect(create3Candidates[0]).toBe(`${create3Base}/meshes/body_visual.stl`);
    expect(
      buildCandidateMeshUrls('package://irobot_create_description/../../etc/passwd', tb4Source),
    ).toEqual([]);

    const stlBox = makeBinaryStlBox([-0.1, -0.1, 0], [0.1, 0.1, 0.15]);
    const tb4Urdf = `<?xml version="1.0"?>
<robot name="turtlebot4">
  <link name="base_link">
    <visual><geometry><mesh filename="package://irobot_create_description/meshes/body_visual.stl"/></geometry></visual>
  </link>
  <link name="shell_link">
    <visual><geometry><mesh filename="package://turtlebot4_description/meshes/shell.stl"/></geometry></visual>
  </link>
  <joint name="shell_joint" type="fixed">
    <parent link="base_link"/>
    <child link="shell_link"/>
    <origin xyz="0 0 0.1" rpy="0 0 0"/>
  </joint>
</robot>`;

    const xarmUrdf = `<?xml version="1.0"?>
<robot name="xarm6">
  <link name="link_base">
    <visual><geometry><mesh filename="package://xarm_description/meshes/xarm6/visual/link_base.stl"/></geometry></visual>
  </link>
</robot>`;

    const fetched: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetched.push(url);
      if (url === 'https://studio.ribcage.dev/catalog/urdf/turtlebot4.urdf') {
        return makeMockResponse(tb4Urdf, url, 200);
      }
      if (
        url === 'https://studio.ribcage.dev/catalog/urdf/xarm6.urdf' ||
        url === '/api/urdf/xarm6.urdf'
      ) {
        return makeMockResponse(xarmUrdf, url, 200);
      }
      if (
        url === `${create3Base}/meshes/body_visual.stl` ||
        url === `${primaryBase}/turtlebot4_description/meshes/shell.stl` ||
        url === `${xarmBase}/xarm_description/meshes/xarm6/visual/link_base.stl`
      ) {
        return makeMockResponse(stlBox, url, 200);
      }
      return makeMockResponse('Not Found', url, 404);
    }) as unknown as typeof fetch;

    // 1. Load TurtleBot4 via loadCatalogEntrySpec (catalog-relative `urdf/turtlebot4.urdf` + `extra_raw_bases`)
    const tb4Entry: CatalogEntry = {
      id: 'robot_turtlebot4',
      title: 'TurtleBot 4',
      category: 'mobile',
      description: 'Baked xacro URDF with Create3 secondary package',
      spec: '',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      lazy: true,
      cached: false,
      python_attr: 'turtlebot4',
      urdf_source: tb4Source,
    };
    const staticCatalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'https://studio.ribcage.dev/catalog/catalog.json',
      entries: [tb4Entry],
    };

    const tb4Spec = await loadCatalogEntrySpec(staticCatalog, tb4Entry, { fetchImpl: fetchMock });
    expect(tb4Spec.assets?.urdf).toBe('https://studio.ribcage.dev/catalog/urdf/turtlebot4.urdf');
    expect(
      tb4Spec.assets?.urdf_meshes?.['package://irobot_create_description/meshes/body_visual.stl'],
    ).toBe(`${create3Base}/meshes/body_visual.stl`);
    expect(
      tb4Spec.assets?.urdf_meshes?.['package://turtlebot4_description/meshes/shell.stl'],
    ).toBe(`${primaryBase}/turtlebot4_description/meshes/shell.stl`);
    expect(tb4Spec.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });

    // 2. Load xArm6 with `./catalog/urdf/xarm6.urdf` relative path
    const xarmRelRes = await loadRemoteUrdfRig({
      source: {
        host: 'github.com',
        repo: 'xArm-Developer/xarm_ros2',
        commit: 'cccccccccccccccccccccccccccccccccccccccc',
        package_dir: 'xarm_description',
        urdf_path: 'xarm_description/urdf/xarm6/xarm6.urdf.xacro',
        raw_base_url: xarmBase,
        urdf_url: './catalog/urdf/xarm6.urdf',
      },
      baseUrl: 'https://studio.ribcage.dev/catalog/catalog.json',
      entry: { id: 'robot_xarm6', python_attr: 'xarm6' },
      fetchImpl: fetchMock,
    });
    expect(xarmRelRes.warnings).toEqual([]);
    expect(xarmRelRes.spec.assets?.urdf).toBe('https://studio.ribcage.dev/catalog/urdf/xarm6.urdf');
    expect(
      xarmRelRes.urdfMeshes['package://xarm_description/meshes/xarm6/visual/link_base.stl'],
    ).toBe(`${xarmBase}/xarm_description/meshes/xarm6/visual/link_base.stl`);

    // 3. Load xArm6 with `/api/urdf/xarm6.urdf` root-relative path
    clearInMemoryUrdfXml();
    const xarmApiRes = await loadRemoteUrdfRig({
      source: {
        host: 'github.com',
        repo: 'xArm-Developer/xarm_ros2',
        commit: 'cccccccccccccccccccccccccccccccccccccccc',
        package_dir: 'xarm_description',
        urdf_path: 'xarm_description/urdf/xarm6/xarm6.urdf.xacro',
        raw_base_url: xarmBase,
        urdf_url: '/api/urdf/xarm6.urdf',
      },
      baseUrl: 'https://studio.ribcage.dev/api/catalog/',
      entry: { id: 'robot_xarm6_api', python_attr: 'xarm6' },
      fetchImpl: fetchMock,
    });
    expect(xarmApiRes.warnings).toEqual([]);
    expect(xarmApiRes.spec.assets?.urdf).toBe('/api/urdf/xarm6.urdf');
    expect(fetched).toContain('/api/urdf/xarm6.urdf');
    expect(
      xarmApiRes.urdfMeshes['package://xarm_description/meshes/xarm6/visual/link_base.stl'],
    ).toBe(`${xarmBase}/xarm_description/meshes/xarm6/visual/link_base.stl`);
  });
});
