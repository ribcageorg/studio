import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rosTransformToThreeMatrix } from '../src/spec/coords';
import type { RigSpec } from '../src/spec/types';
import {
  composeJoinedUrdfForSpec,
  parseUrdfXml,
  type XmlElement,
} from '../src/spec/urdfJoin';
import {
  LAST_BUILD_STORAGE_KEY,
  savePersistedRigBuild,
} from '../src/studio/buildPersistence';
import type { CatalogDocument, LoadedCatalog } from '../src/studio/catalog';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import {
  composeDefaultGo2StartupRig,
  DEFAULT_STARTUP_RIG_ENTRY_IDS,
  removeMountAtPath,
  updateMountAtPath,
} from '../src/studio/state';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { computeExplodeOffset } from '../src/viewer/explode';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');
const CATALOG_ORIGIN = 'http://localhost:4173';

function readCatalogJson(): CatalogDocument {
  return JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
  ) as CatalogDocument;
}

function makeCatalogDiskFetch(opts?: {
  filterEntries?: (entry: CatalogDocument['entries'][number]) => boolean;
  failSpecFiles?: ReadonlySet<string>;
}) {
  const fullDoc = readCatalogJson();
  const doc: CatalogDocument = opts?.filterEntries
    ? { ...fullDoc, entries: fullDoc.entries.filter(opts.filterEntries) }
    : fullDoc;

  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url === '/api/catalog' || url.endsWith('/api/catalog')) {
      return new Response('not found', { status: 404 });
    }

    if (url.endsWith('catalog.json')) {
      const res = new Response(JSON.stringify(doc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      Object.defineProperty(res, 'url', {
        value: `${CATALOG_ORIGIN}/catalog/catalog.json`,
      });
      return res;
    }

    const parsedPath = url.startsWith('http')
      ? new URL(url).pathname
      : url.replace(/^\.\//, '/');
    const relFromCatalog = parsedPath.replace(/^\/?catalog\//, '').replace(/^\/+/, '');

    if (opts?.failSpecFiles?.has(relFromCatalog)) {
      return new Response('server error', { status: 500 });
    }

    const diskPath = path.join(CATALOG_DIR, relFromCatalog);
    if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) {
      const content = fs.readFileSync(diskPath);
      const isJson = relFromCatalog.endsWith('.json');
      const isXml = relFromCatalog.endsWith('.urdf') || relFromCatalog.endsWith('.xml');
      return new Response(content, {
        status: 200,
        headers: {
          'content-type': isJson
            ? 'application/json'
            : isXml
              ? 'application/xml'
              : 'application/octet-stream',
        },
      });
    }

    return new Response(`not found: ${url}`, { status: 404 });
  });
}

async function flushAsync(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function getChildrenByTag(el: XmlElement, tag: string): XmlElement[] {
  return el.children.filter((c) => c.tag === tag);
}

const EXPECTED_STARTUP_PYTHON = [
  'from hardware.go2_compute.rig import Go2Compute',
  'from hardware.mid360.rig import Mid360',
  'from hardware.respeaker.rig import ReSpeaker',
  'from rigs.go2 import Go2WebRtc',
  '',
  'rig = Go2WebRtc()',
  'compute_1 = Go2Compute()',
  'lidar_2 = Mid360()',
  'compute_1.attach(lidar_2, parent="lidar_mount", name="lidar")',
  'respeaker_3 = ReSpeaker()',
  'compute_1.attach(respeaker_3, parent="top_mount", name="respeaker")',
  'rig.attach(compute_1, parent="base", name="compute")',
  '',
].join('\n');

describe('Default composed Go2 + Go2Compute + Mid360 + ReSpeaker startup rig (#473)', () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('boots a fresh Studio session with the composed go2_webrtc -> compute -> (lidar, respeaker) rig, clean history, and persist: false', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const root = document.createElement('div');
    document.body.appendChild(root);

    const app = new RibcageStudioApp(root, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await flushAsync();

    const spec = app.getSpec();
    expect(spec).not.toBeNull();
    expect(spec!.name).toBe('go2');
    expect(spec!.root_link).toBe('base');
    expect(spec!.python_preset).toBe('rigs.go2:Go2WebRtc');

    // Top-level mount: compute on base
    expect(spec!.mounts).toHaveLength(1);
    const computeMount = spec!.mounts[0]!;
    expect(computeMount.name).toBe('compute');
    expect(computeMount.parent).toBe('base');
    expect(computeMount.xyz).toEqual([0, 0, 0]);
    expect(computeMount.rpy_deg).toEqual([0, 0, 0]);
    expect(computeMount.rig.name).toBe('go2_compute');
    expect(computeMount.rig.root_link).toBe('go2_compute_base');

    // Nested mounts under compute: lidar on lidar_mount, respeaker on top_mount
    expect(computeMount.rig.mounts).toHaveLength(2);
    const lidarMount = computeMount.rig.mounts.find((m) => m.name === 'lidar')!;
    const respeakerMount = computeMount.rig.mounts.find((m) => m.name === 'respeaker')!;
    expect(lidarMount).toBeDefined();
    expect(lidarMount.parent).toBe('lidar_mount');
    expect(lidarMount.xyz).toEqual([0, 0, 0]);
    expect(lidarMount.rpy_deg).toEqual([0, 0, 0]);
    expect(lidarMount.rig.name).toBe('mid360');

    expect(respeakerMount).toBeDefined();
    expect(respeakerMount.parent).toBe('top_mount');
    expect(respeakerMount.xyz).toEqual([0, 0, 0]);
    expect(respeakerMount.rpy_deg).toEqual([0, 0, 0]);
    expect(respeakerMount.rig.name).toBe('respeaker');

    // Clean undo/redo baseline and untouched localStorage (persist: false)
    expect(app.canUndo()).toBe(false);
    expect(app.canRedo()).toBe(false);
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();

    // Switch to Hierarchy tab and verify compute, lidar, and respeaker appear nested and selectable
    const hierarchyTabBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('.studio-tab')).find(
      (btn) => btn.textContent?.trim() === 'Hierarchy',
    );
    expect(hierarchyTabBtn).toBeDefined();
    hierarchyTabBtn!.click();

    const computeRow = root.querySelector<HTMLElement>(
      '[data-tree-kind="mount"][data-tree-name="compute"]',
    );
    const lidarRow = root.querySelector<HTMLElement>(
      '[data-tree-kind="mount"][data-tree-name="lidar"]',
    );
    const respeakerRow = root.querySelector<HTMLElement>(
      '[data-tree-kind="mount"][data-tree-name="respeaker"]',
    );
    expect(computeRow).not.toBeNull();
    expect(lidarRow).not.toBeNull();
    expect(respeakerRow).not.toBeNull();

    // lidar and respeaker sit deeper in the hierarchy tree than compute
    const computeDepth = Number(computeRow!.getAttribute('data-tree-depth'));
    const lidarDepth = Number(lidarRow!.getAttribute('data-tree-depth'));
    const respeakerDepth = Number(respeakerRow!.getAttribute('data-tree-depth'));
    expect(lidarDepth).toBeGreaterThan(computeDepth);
    expect(respeakerDepth).toBeGreaterThan(computeDepth);

    // Selecting nested mounts in the tree works cleanly
    lidarRow!.click();
    expect(
      root
        .querySelector('[data-tree-kind="mount"][data-tree-name="lidar"]')
        ?.classList.contains('is-selected'),
    ).toBe(true);
    respeakerRow!.click();
    expect(
      root
        .querySelector('[data-tree-kind="mount"][data-tree-name="respeaker"]')
        ?.classList.contains('is-selected'),
    ).toBe(true);

    // Nested mounts are movable and detachable via pure state operations
    const moved = updateMountAtPath(spec!, ['compute', 'lidar'], {
      xyz: [0.01, 0, 0.02],
      rpy_deg: [0, 5, 0],
    });
    expect(moved.mount.xyz).toEqual([0.01, 0, 0.02]);
    expect(moved.mount.rpy_deg).toEqual([0, 5, 0]);

    const detached = removeMountAtPath(spec!, ['compute', 'respeaker']);
    expect(detached.mounts[0]!.rig.mounts.map((m) => m.name)).toEqual(['lidar']);

    app.destroy();
  });

  it('emits the exact expected composable Python code from generateRigPythonCode', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const root = document.createElement('div');
    document.body.appendChild(root);

    const app = new RibcageStudioApp(root, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await flushAsync();

    const spec = app.getSpec()!;
    expect(generateRigPythonCode(spec)).toBe(EXPECTED_STARTUP_PYTHON);

    const catalogEntries = readCatalogJson().entries;
    expect(generateRigPythonCode(spec, 'rig', { catalog: catalogEntries })).toBe(
      EXPECTED_STARTUP_PYTHON,
    );

    app.destroy();
  });

  it('joins all four URDFs cleanly via composeJoinedUrdfForSpec with expected links and fixed mount joints', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const fullDoc = readCatalogJson();
    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: `${CATALOG_ORIGIN}/catalog/`,
      entries: fullDoc.entries,
    };

    const loadDiskSpec = (file: string): RigSpec =>
      JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, file), 'utf-8')) as RigSpec;

    const composed = composeDefaultGo2StartupRig({
      go2: loadDiskSpec('go2_webrtc.rig.json'),
      compute: loadDiskSpec('go2_compute.rig.json'),
      lidar: loadDiskSpec('mid360.rig.json'),
      respeaker: loadDiskSpec('respeaker.rig.json'),
    });

    const joined = await composeJoinedUrdfForSpec(composed, {
      catalog,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      robotName: 'go2_compute_mid360_respeaker',
    });

    expect(joined.summary.synthesizedRigs).toEqual([]);
    expect(joined.summary.actuatedJointCount).toBe(12);
    // 42 Go2 + 3 Go2Compute + 2 Mid360 + 2 ReSpeaker = 49 links
    expect(joined.summary.linkCount).toBe(49);
    // 41 Go2 + 2 compute + 1 (base->compute) + 1 mid360 + 1 (lidar_mount->lidar) + 1 respeaker + 1 (top_mount->respeaker) = 48 joints
    expect(joined.summary.jointCount).toBe(48);

    const robot = parseUrdfXml(joined.urdfXml);
    const links = getChildrenByTag(robot, 'link');
    const joints = getChildrenByTag(robot, 'joint');
    expect(new Set(links.map((l) => l.attrs.name)).size).toBe(links.length);
    expect(new Set(joints.map((j) => j.attrs.name)).size).toBe(joints.length);

    const findFixedJoint = (parentLink: string, childLink: string) =>
      joints.find((j) => {
        if (j.attrs.type !== 'fixed') return false;
        const p = getChildrenByTag(j, 'parent')[0]?.attrs.link;
        const c = getChildrenByTag(j, 'child')[0]?.attrs.link;
        return p === parentLink && c === childLink;
      });

    expect(findFixedJoint('base', 'compute__go2_compute_base')).toBeDefined();
    expect(findFixedJoint('compute__lidar_mount', 'compute__lidar__mid360_base')).toBeDefined();
    expect(
      findFixedJoint('compute__top_mount', 'compute__respeaker__respeaker_base'),
    ).toBeDefined();
  });

  it('produces clean cumulative explode separation across Go2, Go2Compute, Mid360, and ReSpeaker', () => {
    const go2Spec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'go2_webrtc.rig.json'), 'utf-8'),
    ) as RigSpec;
    const rootCenter = new THREE.Vector3(...(go2Spec.assets?.center ?? [0, 0, 0]));
    const boundsMin = new THREE.Vector3(...(go2Spec.assets?.bounds?.min ?? [-0.4, -0.3, -0.16]));
    const boundsMax = new THREE.Vector3(...(go2Spec.assets?.bounds?.max ?? [0.33, 0.09, 0.16]));
    const rootRadius = boundsMax.clone().sub(boundsMin).length() * 0.5;

    // World positions of mount origins from go2_compute.urdf (ROS Z-up -> Three.js Y-up)
    const computeWorldPos = new THREE.Vector3(0, 0, 0);
    const lidarWorldPos = new THREE.Vector3().setFromMatrixPosition(
      rosTransformToThreeMatrix([0.26583, -0.0002, 0.13015], [0, 45, 0]),
    );
    const respeakerWorldPos = new THREE.Vector3().setFromMatrixPosition(
      rosTransformToThreeMatrix([0.002905, -0.0002, 0.15025], [0, 0, -90]),
    );

    const computeOffset = computeExplodeOffset(computeWorldPos, rootCenter, rootRadius, 1);
    const lidarTotalOffset = computeOffset
      .clone()
      .add(computeExplodeOffset(lidarWorldPos, rootCenter, rootRadius, 1));
    const respeakerTotalOffset = computeOffset
      .clone()
      .add(computeExplodeOffset(respeakerWorldPos, rootCenter, rootRadius, 1));

    // All three sub-rigs lift upward (+Y in Three.js) away from Go2
    expect(computeOffset.y).toBeGreaterThan(0.15);
    expect(lidarTotalOffset.y).toBeGreaterThan(computeOffset.y + 0.05);
    expect(respeakerTotalOffset.y).toBeGreaterThan(computeOffset.y + 0.15);

    // Mid-360 and ReSpeaker remain distinctly separated in exploded state
    const lidarExploded = lidarWorldPos.clone().add(lidarTotalOffset);
    const respeakerExploded = respeakerWorldPos.clone().add(respeakerTotalOffset);
    expect(lidarExploded.distanceTo(respeakerExploded)).toBeGreaterThan(0.25);
  });

  it('falls back gracefully to go2_webrtc_mid360 -> first catalog entry when any component is missing or fails to load', async () => {
    // 1. Missing `respeaker` -> falls back to `go2_webrtc_mid360`
    const missingRespeakerFetch = makeCatalogDiskFetch({
      filterEntries: (e) => e.id !== DEFAULT_STARTUP_RIG_ENTRY_IDS.respeaker,
    });
    const root1 = document.createElement('div');
    document.body.appendChild(root1);
    const app1 = new RibcageStudioApp(root1, {
      fetchImpl: missingRespeakerFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(app1.getSpec()?.python_preset).toBe('rigs.go2_mid360:Go2WebRtcMid360');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();
    app1.destroy();

    // 2. Missing both `go2_compute` and `go2_webrtc_mid360` -> falls back to first catalog entry
    const minimalFetch = makeCatalogDiskFetch({
      filterEntries: (e) => e.id === 'mid360' || e.id === 'respeaker',
    });
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const app2 = new RibcageStudioApp(root2, {
      fetchImpl: minimalFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(app2.getSpec()?.name).toBe('mid360');
    app2.destroy();

    // 3. All 4 entries listed, but `respeaker.rig.json` fails with 500 -> falls back to `go2_webrtc_mid360`
    const failingComponentFetch = makeCatalogDiskFetch({
      failSpecFiles: new Set(['respeaker.rig.json']),
    });
    const root3 = document.createElement('div');
    document.body.appendChild(root3);
    const app3 = new RibcageStudioApp(root3, {
      fetchImpl: failingComponentFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(app3.getSpec()?.python_preset).toBe('rigs.go2_mid360:Go2WebRtcMid360');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();
    app3.destroy();
  });

  it('preserves precedence of initialRigId, initialSpec, and saved localStorage builds over the composed default startup rig', async () => {
    const fetchImpl = makeCatalogDiskFetch();

    // 1. Explicit `initialRigId`
    const root1 = document.createElement('div');
    document.body.appendChild(root1);
    const app1 = new RibcageStudioApp(root1, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initialRigId: 'mid360',
    });
    await flushAsync();
    expect(app1.getSpec()?.name).toBe('mid360');
    expect(app1.getSpec()?.mounts).toEqual([]);
    app1.destroy();

    // 2. Explicit `initialSpec`
    const customSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'custom_override_rig',
      root_link: 'custom_base',
      base: {
        kind: 'primitives',
        links: ['custom_base'],
        joints: [],
        bodies: [
          {
            name: 'body',
            link: 'custom_base',
            shape: { kind: 'box', size: [0.3, 0.2, 0.1] },
            xyz: [0, 0, 0],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['custom_base'],
    };
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const app2 = new RibcageStudioApp(root2, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initialSpec: customSpec,
    });
    await flushAsync();
    expect(app2.getSpec()?.name).toBe('custom_override_rig');
    app2.destroy();

    // 3. Saved localStorage build
    const savedSpec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'respeaker.rig.json'), 'utf-8'),
    ) as RigSpec;
    savePersistedRigBuild(savedSpec, { baseUrl: `${CATALOG_ORIGIN}/catalog/` });

    const root3 = document.createElement('div');
    document.body.appendChild(root3);
    const app3 = new RibcageStudioApp(root3, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await flushAsync();
    expect(app3.getSpec()?.name).toBe('respeaker');
    expect(app3.getSpec()?.mounts).toEqual([]);
    app3.destroy();
  });
});
