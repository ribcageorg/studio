import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRigSpecJson, validateRigSpec } from '../src/spec/loader';
import type { RigSpec } from '../src/spec/types';
import { composeJoinedUrdfForSpec, parseUrdfXml } from '../src/spec/urdfJoin';
import {
  fetchStudioCatalog,
  loadCatalogEntrySpec,
  matchesCatalogSearch,
  type CatalogEntry,
} from '../src/studio/catalog';
import { aggregateComposedContract } from '../src/studio/contract';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import { attachSubRigAtPath, resolveMountTargetAcrossRigs } from '../src/studio/state';
import { buildTfTreeGraph } from '../src/studio/tfTree';

const CATALOG_DIR = path.resolve(process.cwd(), 'public/catalog');
const CATALOG_ORIGIN = 'http://studio.local';

const EXPECTED_REALSENSE_LINKS = [
  'bottom_screw_frame',
  'camera_link',
  'depth_frame',
  'depth_optical_frame',
  'infra1_frame',
  'infra1_optical_frame',
  'infra2_frame',
  'infra2_optical_frame',
  'color_frame',
  'color_optical_frame',
  'accel_frame',
  'accel_optical_frame',
  'gyro_frame',
  'gyro_optical_frame',
  'imu_optical_frame',
] as const;

const EXPECTED_MOUNT_HINTS = [
  { parent: 'camera_mount', mount_name: 'realsense', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
  { parent: 'front_camera', mount_name: 'realsense', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
  { parent: 'head', mount_name: 'realsense', xyz: [0.06, 0, 0.03], rpy_deg: [0, 0, 0] },
];

function createDiskFetch(): typeof fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`${CATALOG_ORIGIN}/catalog/`)) {
      const rel = url.slice(`${CATALOG_ORIGIN}/catalog/`.length);
      const diskPath = path.join(CATALOG_DIR, rel);
      if (!fs.existsSync(diskPath)) {
        return new Response('not found', { status: 404 });
      }
      const bytes = fs.readFileSync(diskPath);
      return new Response(new Uint8Array(bytes), { status: 200 });
    }
    if (url.startsWith('https://raw.githubusercontent.com/')) {
      return new Response(new Uint8Array([0x53, 0x54, 0x4c, 0x00]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('RealSense D435i & D455 catalog entries, Python export, auto-mount, TF tree & Joined URDF (#486)', () => {
  const catalogDoc = JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
  ) as { entries: CatalogEntry[] };

  const loadDiskSpec = (id: string): RigSpec =>
    parseRigSpecJson(
      fs.readFileSync(path.join(CATALOG_DIR, `${id}.rig.json`), 'utf-8'),
      `${CATALOG_ORIGIN}/catalog/${id}.rig.json`,
    );

  const CASES = [
    {
      id: 'realsense_d435i',
      title: 'Intel RealSense D435i',
      className: 'RealSenseD435i',
      modelName: 'd435i',
      meshFile: 'd435i.glb',
      colorFovyDeg: 42.5,
      minDepthM: 0.28,
      modelTag: 'd435i',
    },
    {
      id: 'realsense_d455',
      title: 'Intel RealSense D455',
      className: 'RealSenseD455',
      modelName: 'd455',
      meshFile: 'd455.glb',
      colorFovyDeg: 65.0,
      minDepthM: 0.4,
      modelTag: 'd455',
    },
  ] as const;

  for (const tc of CASES) {
    it(`registers ${tc.id} in catalog.json with valid schema, RealSenseContract, MujocoRealSenseSensor, mount_hints, and all 15 frames`, () => {
      const entry = catalogDoc.entries.find((e) => e.id === tc.id);
      expect(entry, `missing catalog entry ${tc.id}`).toBeDefined();
      expect(entry!.title).toBe(tc.title);
      expect(entry!.category).toBe('sensor');
      expect(entry!.attachable).toBe(true);
      expect(entry!.maker).toBe('Intel');
      expect(entry!.description).toContain('RealSenseContract');
      expect(entry!.description).toContain('IMU');
      expect(entry!.tags).toEqual(
        expect.arrayContaining(['sensor', 'camera', 'rgbd', 'depth', 'imu', 'realsense']),
      );
      expect(entry!.link_count).toBe(15);
      expect(entry!.mount_count).toBe(0);
      expect(entry!.default_name).toBe(tc.id);
      expect(entry!.accepts_name).toBe(true);
      expect(entry!.default_mount_name).toBe('realsense');
      expect(entry!.mount_hints).toEqual(EXPECTED_MOUNT_HINTS);
      expect(entry!.python_preset).toBe(`hardware.realsense.rig:${tc.className}`);
      expect(entry!.python_import).toBe(`from hardware.realsense.rig import ${tc.className}`);
      expect(entry!.urdf).toBe(`urdf/${tc.id}.urdf`);
      expect(entry!.urdf_meshes).toEqual({
        [`meshes/${tc.meshFile}`]: `urdf_meshes/${tc.id}/meshes/${tc.meshFile}`,
      });

      // Catalog search matching
      expect(matchesCatalogSearch(entry!, `intel realsense ${tc.modelTag}`)).toBe(true);
      expect(matchesCatalogSearch(entry!, 'rgbd depth imu')).toBe(true);

      // Asset existence & undecimated GLB sizing on disk
      expect(fs.existsSync(path.join(CATALOG_DIR, entry!.spec))).toBe(true);
      expect(fs.existsSync(path.join(CATALOG_DIR, entry!.glb))).toBe(true);
      expect(fs.existsSync(path.join(CATALOG_DIR, entry!.urdf!))).toBe(true);
      const urdfMeshDiskPath = path.join(
        CATALOG_DIR,
        `urdf_meshes/${tc.id}/meshes/${tc.meshFile}`,
      );
      expect(fs.existsSync(urdfMeshDiskPath)).toBe(true);
      const minUndecimatedBytes = tc.id === 'realsense_d435i' ? 1 * 1024 * 1024 : 500 * 1024;
      expect(fs.statSync(path.join(CATALOG_DIR, entry!.glb)).size).toBeGreaterThan(
        minUndecimatedBytes,
      );
      expect(fs.statSync(urdfMeshDiskPath).size).toBeGreaterThan(minUndecimatedBytes);

      // Parse & validate .rig.json
      const rawJson = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, entry!.spec), 'utf-8'));
      const spec = validateRigSpec(rawJson, tc.id, `${CATALOG_ORIGIN}/catalog/${entry!.spec}`);
      expect(spec.name).toBe(tc.id);
      expect(spec.root_link).toBe('bottom_screw_frame');
      expect(spec.links).toEqual([...EXPECTED_REALSENSE_LINKS]);
      expect(spec.assets?.link_nodes).toEqual([...EXPECTED_REALSENSE_LINKS]);

      // Contract ports
      expect(spec.contract?.name).toBe('RealSenseContract');
      expect(spec.contract?.ref).toBe('hardware.realsense.contract:RealSenseContract');
      expect(spec.contract?.inputs).toEqual([]);
      expect(spec.contract?.outputs).toEqual([
        { port: 'color', type: 'Image' },
        { port: 'depth', type: 'Image' },
        { port: 'imu', type: 'Imu' },
      ]);

      // MujocoRealSenseSensor driver
      const mjDriver = spec.drivers?.mujoco;
      expect(mjDriver).toBeDefined();
      expect(typeof mjDriver).toBe('object');
      if (mjDriver && typeof mjDriver === 'object') {
        expect(mjDriver.target).toBe('hardware.realsense.mujoco:MujocoRealSenseSensor');
        expect(mjDriver.kwargs?.model_name).toBe(tc.modelName);
        expect(mjDriver.kwargs?.color_fovy_deg).toBe(tc.colorFovyDeg);
        expect(mjDriver.kwargs?.depth_fovy_deg).toBe(58.0);
        expect(mjDriver.kwargs?.min_depth_m).toBe(tc.minDepthM);
        expect(mjDriver.kwargs?.max_depth_m).toBe(10.0);
        expect(mjDriver.kwargs?.width).toBe(640);
        expect(mjDriver.kwargs?.height).toBe(480);
      }

      // TF tree prominence classification preserves root + camera_link + all optical & IMU frames as primary
      const tf = buildTfTreeGraph(spec);
      expect(tf.nodes).toHaveLength(15);
      const byName = new Map(tf.nodes.map((n) => [n.frameName, n]));
      expect(byName.get('bottom_screw_frame')?.kind).toBe('root');
      expect(byName.get('bottom_screw_frame')?.prominence).toBe('primary');
      expect(byName.get('camera_link')?.prominence).toBe('primary');
      for (const optFrame of [
        'depth_optical_frame',
        'color_optical_frame',
        'infra1_optical_frame',
        'infra2_optical_frame',
        'accel_optical_frame',
        'gyro_optical_frame',
        'imu_optical_frame',
      ]) {
        expect(byName.get(optFrame)?.prominence, `${tc.id}:${optFrame}`).toBe('primary');
      }
    });

    it(`emits idiomatic Python for standalone ${tc.className} (default & renamed) and mounted on Go2WebRtc`, () => {
      const sensor = loadDiskSpec(tc.id);
      const go2 = loadDiskSpec('go2_webrtc');

      // Standalone default
      const standaloneCode = generateRigPythonCode(sensor, 'rig', { catalog: catalogDoc.entries });
      expect(standaloneCode).toBe(
        `from hardware.realsense.rig import ${tc.className}\n\nrig = ${tc.className}()\n`,
      );

      // Standalone renamed
      const renamedCode = generateRigPythonCode(
        { ...sensor, name: 'front_rgbd' },
        'rig',
        { catalog: catalogDoc.entries },
      );
      expect(renamedCode).toBe(
        `from hardware.realsense.rig import ${tc.className}\n\nrig = ${tc.className}(name="front_rgbd")\n`,
      );

      // Auto-mounted onto Go2WebRtc via front_camera hint
      const target = resolveMountTargetAcrossRigs(go2, sensor);
      expect(target.targetRigPath).toEqual([]);
      expect(target.placement.parent).toBe('front_camera');
      expect(target.placement.mountName).toBe('realsense');
      expect(target.placement.xyz).toEqual([0, 0, 0]);
      expect(target.placement.rpy_deg).toEqual([0, 0, 0]);

      const attached = attachSubRigAtPath(go2, target.targetRigPath, sensor, {
        parent: target.placement.parent,
        name: target.placement.mountName,
        xyz: target.placement.xyz,
        rpy_deg: target.placement.rpy_deg,
      }).spec;

      const attachedCode = generateRigPythonCode(attached, 'rig', { catalog: catalogDoc.entries });
      expect(attachedCode).toBe(
        [
          `from hardware.realsense.rig import ${tc.className}`,
          'from rigs.go2 import Go2WebRtc',
          '',
          'rig = Go2WebRtc()',
          `rig.attach(${tc.className}(), parent="front_camera", name="realsense")`,
          '',
        ].join('\n'),
      );

      // Aggregated contract surfaces RealSenseContract outputs alongside Go2WebRtcContract
      const composedContract = aggregateComposedContract(attached);
      const rsContract = composedContract.rigs.find((r) => r.mountPath.join('.') === 'realsense');
      expect(rsContract?.contractName).toBe('RealSenseContract');
      expect(rsContract?.outputs.map((o) => `${o.port}:${o.type}`)).toEqual([
        'color:Image',
        'depth:Image',
        'imu:Imu',
      ]);
    });
  }

  it('prioritizes mount_hints across camera_mount, front_camera, and head (including nested sub-rig camera_mount)', () => {
    const d435i = loadDiskSpec('realsense_d435i');
    const go2 = loadDiskSpec('go2_webrtc');

    // 1. Go2 has front_camera (no camera_mount) -> targets front_camera
    const onGo2 = resolveMountTargetAcrossRigs(go2, d435i);
    expect(onGo2.targetRigPath).toEqual([]);
    expect(onGo2.placement.parent).toBe('front_camera');
    expect(onGo2.placement.mountName).toBe('realsense');

    // 2. Robot with a nested sub-rig exposing `camera_mount` -> prioritizes camera_mount over root front_camera
    const bracket: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'mast',
      root_link: 'mast_base',
      base: { kind: 'primitives', links: ['mast_base', 'camera_mount'], bodies: [] },
      links: ['mast_base', 'camera_mount'],
      frames: [],
      mounts: [],
    };
    const go2WithMast = attachSubRigAtPath(go2, [], bracket, {
      parent: 'base',
      name: 'mast',
    }).spec;
    const onGo2Mast = resolveMountTargetAcrossRigs(go2WithMast, d435i);
    expect(onGo2Mast.targetRigPath).toEqual(['mast']);
    expect(onGo2Mast.placement.parent).toBe('camera_mount');
    expect(onGo2Mast.placement.mountName).toBe('realsense');
    expect(onGo2Mast.placement.xyz).toEqual([0, 0, 0]);

    // 3. Robot with only `head` -> targets head with [0.06, 0, 0.03] offset
    const humanoidStub: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'humanoid_stub',
      root_link: 'pelvis',
      base: { kind: 'primitives', links: ['pelvis', 'head'], bodies: [] },
      links: ['pelvis', 'head'],
      frames: [],
      mounts: [],
    };
    const onHead = resolveMountTargetAcrossRigs(humanoidStub, d435i);
    expect(onHead.targetRigPath).toEqual([]);
    expect(onHead.placement.parent).toBe('head');
    expect(onHead.placement.mountName).toBe('realsense');
    expect(onHead.placement.xyz).toEqual([0.06, 0, 0.03]);
  });

  it('produces clean Joined URDF when Go2WebRtc mounts RealSenseD435i or RealSenseD455', async () => {
    const fetchImpl = createDiskFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl,
      apiUrl: `${CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const go2Entry = catalog.entries.find((e) => e.id === 'go2_webrtc')!;
    const go2 = await loadCatalogEntrySpec(catalog, go2Entry, { fetchImpl });

    for (const tc of CASES) {
      const rsEntry = catalog.entries.find((e) => e.id === tc.id)!;
      const rsSpec = await loadCatalogEntrySpec(catalog, rsEntry, { fetchImpl });
      const target = resolveMountTargetAcrossRigs(go2, rsSpec, {
        catalogMountHints: rsEntry.mount_hints,
        catalogDefaultMountName: rsEntry.default_mount_name,
      });
      const composed = attachSubRigAtPath(go2, target.targetRigPath, rsSpec, {
        parent: target.placement.parent,
        name: target.placement.mountName,
        xyz: target.placement.xyz,
        rpy_deg: target.placement.rpy_deg,
      }).spec;

      const joined = await composeJoinedUrdfForSpec(composed, { catalog, fetchImpl });
      expect(joined.summary.synthesizedRigs).toEqual([]);
      expect(joined.summary.actuatedJointCount).toBe(12);
      expect(joined.summary.linkCount).toBeGreaterThanOrEqual(57);

      const robot = parseUrdfXml(joined.urdfXml);
      const linkNames = new Set(
        robot.children.filter((c) => c.tag === 'link').map((c) => c.attrs.name),
      );
      for (const link of EXPECTED_REALSENSE_LINKS) {
        expect(linkNames.has(`realsense__${link}`), `${tc.id}: missing joined link ${link}`).toBe(
          true,
        );
      }

      // Mount joint connects Go2 front_camera -> realsense__bottom_screw_frame
      const mountJoint = robot.children.find(
        (c) =>
          c.tag === 'joint' &&
          c.children.some((ch) => ch.tag === 'parent' && ch.attrs.link === 'front_camera') &&
          c.children.some(
            (ch) => ch.tag === 'child' && ch.attrs.link === 'realsense__bottom_screw_frame',
          ),
      );
      expect(mountJoint, `${tc.id}: expected fixed mount joint to realsense__bottom_screw_frame`).toBeDefined();
      expect(mountJoint!.attrs.type).toBe('fixed');

      // Local RealSense GLB mesh included cleanly in joined.meshes
      const rsMeshRef = joined.meshes.find(
        (m) => m.archivePath === `meshes/realsense__${tc.meshFile}`,
      );
      expect(rsMeshRef?.url).toBe(
        `${CATALOG_ORIGIN}/catalog/urdf_meshes/${tc.id}/meshes/${tc.meshFile}`,
      );
    }
  });
});
