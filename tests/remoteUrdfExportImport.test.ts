// @vitest-environment jsdom
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRemoteUrdfRig } from '../src/spec/browserUrdfLoader';
import {
  clearInMemoryRigModel,
  clearInMemoryUrdfXml,
  getInMemoryRigModel,
} from '../src/spec/inMemoryRigRegistry';
import {
  parseRigSpecJson,
  prepareRigSpecForExport,
  serializeRigSpecJson,
} from '../src/spec/loader';
import type { CatalogUrdfSource, RigSpec } from '../src/spec/types';
import { getThemePalette } from '../src/shared/theme';
import {
  loadPersistedRigBuild,
  rehydratePersistedRigSpec,
  savePersistedRigBuild,
} from '../src/studio/buildPersistence';
import { loadCatalogEntrySpec, type CatalogEntry, type LoadedCatalog } from '../src/studio/catalog';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { buildLineArtRigVisual } from '../src/viewer/lineArt';
import { RibcageRigViewer } from '../src/viewer/RigViewer';

const REMOTE_A1_SOURCE: CatalogUrdfSource = {
  host: 'github.com',
  repo: 'robot-descriptions/unitree_a1_description',
  commit: 'deadbeef11112222333344445555666677778888',
  package_dir: 'a1_description',
  urdf_path: 'urdf/a1.urdf',
  raw_base_url:
    'https://raw.githubusercontent.com/robot-descriptions/unitree_a1_description/deadbeef11112222333344445555666677778888',
  urdf_url:
    'https://raw.githubusercontent.com/robot-descriptions/unitree_a1_description/deadbeef11112222333344445555666677778888/urdf/a1.urdf',
};

const REMOTE_HAND_SOURCE: CatalogUrdfSource = {
  host: 'github.com',
  repo: 'robot-descriptions/ability_hand_description',
  commit: 'cafebabe11112222333344445555666677778888',
  package_dir: 'ability_hand_description',
  urdf_path: 'urdf/ability_hand.urdf',
  raw_base_url:
    'https://raw.githubusercontent.com/robot-descriptions/ability_hand_description/cafebabe11112222333344445555666677778888',
  urdf_url:
    'https://raw.githubusercontent.com/robot-descriptions/ability_hand_description/cafebabe11112222333344445555666677778888/urdf/ability_hand.urdf',
};

const A1_URDF_XML = `<?xml version="1.0"?>
<robot name="a1">
  <link name="trunk">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><box size="0.5 0.24 0.14"/></geometry>
      <material name="body"><color rgba="0.3 0.35 0.42 1"/></material>
    </visual>
  </link>
  <link name="head_link">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><cylinder radius="0.06" length="0.08"/></geometry>
      <material name="head"><color rgba="0.2 0.6 0.8 1"/></material>
    </visual>
  </link>
  <joint name="head_joint" type="fixed">
    <parent link="trunk"/>
    <child link="head_link"/>
    <origin xyz="0.24 0 0.05" rpy="0 0 0"/>
  </joint>
</robot>`;

const HAND_URDF_XML = `<?xml version="1.0"?>
<robot name="ability_hand">
  <link name="palm">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><box size="0.08 0.09 0.03"/></geometry>
      <material name="palm_mat"><color rgba="0.7 0.72 0.76 1"/></material>
    </visual>
  </link>
  <link name="index_finger">
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry><box size="0.02 0.02 0.07"/></geometry>
      <material name="finger_mat"><color rgba="0.4 0.42 0.48 1"/></material>
    </visual>
  </link>
  <joint name="index_joint" type="revolute">
    <parent link="palm"/>
    <child link="index_finger"/>
    <origin xyz="0.02 0.02 0.04" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="0" upper="1.5" effort="10" velocity="2"/>
  </joint>
</robot>`;

const BASE_PRIMITIVE_SPEC: RigSpec = {
  schema_version: 'rig.spec.v1',
  name: 'go2',
  root_link: 'base',
  base: {
    kind: 'primitives',
    links: ['base'],
    bodies: [{ link: 'base', shape: { kind: 'box', size: [0.6, 0.3, 0.2] } }],
  },
  frames: [],
  mounts: [],
};

function makeRemoteFetch(opts?: {
  failRemoteUrdf?: boolean;
  onRemoteFetch?: (url: string) => void;
}): typeof fetch {
  const catalogJson = {
    schema_version: 'rig.catalog.v1',
    entries: [
      {
        id: 'go2_webrtc',
        title: 'Unitree Go2',
        subtitle: 'Quadruped robot',
        description: 'Unitree Go2 quadruped base',
        category: 'robot',
        role: 'base',
        spec: 'go2_webrtc.rig.json',
      },
      {
        id: 'robot_a1',
        title: 'Unitree A1',
        subtitle: 'Remote URDF quadruped',
        description: 'Unitree A1 remote URDF robot',
        category: 'robot',
        role: 'base',
        python_attr: 'a1',
        urdf: REMOTE_A1_SOURCE.urdf_url,
        urdf_source: REMOTE_A1_SOURCE,
      },
      {
        id: 'robot_ability_hand',
        title: 'Ability Hand',
        subtitle: 'Remote URDF hand',
        description: 'PSYONIC Ability Hand remote URDF',
        category: 'gripper',
        role: 'mount',
        python_attr: 'ability_hand',
        urdf: REMOTE_HAND_SOURCE.urdf_url,
        urdf_source: REMOTE_HAND_SOURCE,
      },
    ],
  };

  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/catalog')) {
      return new Response('Not found', { status: 404 });
    }
    if (url.endsWith('/catalog/catalog.json') || url.endsWith('catalog.json')) {
      return new Response(JSON.stringify(catalogJson), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('go2_webrtc.rig.json')) {
      return new Response(JSON.stringify(BASE_PRIMITIVE_SPEC), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === REMOTE_A1_SOURCE.urdf_url) {
      opts?.onRemoteFetch?.(url);
      if (opts?.failRemoteUrdf) {
        throw new TypeError('Failed to fetch remote A1 URDF (offline)');
      }
      return new Response(A1_URDF_XML, {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
      });
    }
    if (url === REMOTE_HAND_SOURCE.urdf_url) {
      opts?.onRemoteFetch?.(url);
      if (opts?.failRemoteUrdf) {
        throw new TypeError('Failed to fetch remote Ability Hand URDF (offline)');
      }
      return new Response(HAND_URDF_XML, {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
      });
    }
    return new Response(`Unexpected fetch URL: ${url}`, { status: 404 });
  }) as typeof fetch;
}

async function flushAsync(ticks = 16): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function buildComposedRemoteSpec(fetchImpl: typeof fetch): Promise<RigSpec> {
  const a1Res = await loadRemoteUrdfRig({
    source: REMOTE_A1_SOURCE,
    entry: {
      id: 'robot_a1',
      python_attr: 'a1',
      source_hash: REMOTE_A1_SOURCE.commit,
    },
    fetchImpl,
  });
  const handRes = await loadRemoteUrdfRig({
    source: REMOTE_HAND_SOURCE,
    entry: {
      id: 'robot_ability_hand',
      python_attr: 'ability_hand',
      source_hash: REMOTE_HAND_SOURCE.commit,
    },
    fetchImpl,
  });

  return {
    ...a1Res.spec,
    frames: [
      {
        name: 'front_mount',
        parent: 'trunk',
        xyz: [0.22, 0, 0.08],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [
      {
        name: 'right_hand',
        parent: 'front_mount',
        xyz: [0.05, -0.02, 0.04],
        rpy_deg: [0, 0, 15],
        rig: handRes.spec,
      },
    ],
  };
}

describe('Issue #412: strip ephemeral urdf-mem:// on export and re-hydrate on import & RigViewer', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    document.body.innerHTML = '';
  });

  it('strips urdf-mem:// and in-memory:// recursively on export while preserving urdf_source, python_attr, bounds, and link metadata', async () => {
    const fetchImpl = makeRemoteFetch();
    const composed = await buildComposedRemoteSpec(fetchImpl);

    // Live runtime spec holds ephemeral urdf-mem:// handles before export
    expect(composed.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(composed.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');

    // Also test legacy in-memory:// URI defensively
    const withLegacyScheme = structuredClone(composed);
    withLegacyScheme.mounts[0]!.rig.assets!.glb = 'in-memory://robot_ability_hand';

    for (const candidate of [composed, withLegacyScheme]) {
      const exported = prepareRigSpecForExport(candidate);
      const serialized = serializeRigSpecJson(candidate);

      expect(serialized).not.toContain('urdf-mem://');
      expect(serialized).not.toContain('in-memory://');
      expect(exported.assets?.glb).toBeUndefined();
      expect(exported.mounts[0]?.rig.assets?.glb).toBeUndefined();

      // Root metadata preserved
      expect(exported.python_attr).toBe('a1');
      expect(exported.urdf_source).toEqual(REMOTE_A1_SOURCE);
      expect(exported.assets?.urdf_source).toEqual(REMOTE_A1_SOURCE);
      expect(exported.assets?.urdf).toBe(REMOTE_A1_SOURCE.urdf_url);
      expect(exported.assets?.coordinate_system).toBe('gltf_y_up');
      expect(exported.assets?.link_nodes).toEqual(['trunk', 'head_link']);
      expect(exported.assets?.bounds).toBeDefined();
      expect(exported.assets?.center).toBeDefined();

      // Mounted sub-rig metadata preserved
      const mountedExported = exported.mounts[0]!.rig;
      expect(mountedExported.python_attr).toBe('ability_hand');
      expect(mountedExported.urdf_source).toEqual(REMOTE_HAND_SOURCE);
      expect(mountedExported.assets?.urdf_source).toEqual(REMOTE_HAND_SOURCE);
      expect(mountedExported.assets?.urdf).toBe(REMOTE_HAND_SOURCE.urdf_url);
      expect(mountedExported.assets?.coordinate_system).toBe('gltf_y_up');
      expect(mountedExported.assets?.link_nodes).toEqual(['palm', 'index_finger']);
      expect(mountedExported.assets?.bounds).toBeDefined();
      expect(mountedExported.assets?.center).toBeDefined();

      // Re-parsing exported JSON succeeds cleanly with omitted assets.glb
      const reparsed = parseRigSpecJson(serialized);
      expect(reparsed.name).toBe('a1');
      expect(reparsed.assets?.glb).toBeUndefined();
      expect(reparsed.urdf_source).toEqual(REMOTE_A1_SOURCE);
      expect(reparsed.mounts[0]?.rig.assets?.glb).toBeUndefined();
      expect(reparsed.mounts[0]?.rig.urdf_source).toEqual(REMOTE_HAND_SOURCE);
    }
  });

  it('re-hydrates exported .rig.json across fresh session via StudioApp Import modal (pasted + file upload), records undo & persistence, and handles offline gracefully', async () => {
    const fetchImpl = makeRemoteFetch();
    const composed = await buildComposedRemoteSpec(fetchImpl);
    const exportedJson = serializeRigSpecJson(composed);
    expect(exportedJson).not.toContain('urdf-mem://');

    // Simulate fresh browser session: wipe both in-memory registries
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeUndefined();
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeUndefined();

    const fetchedUrls: string[] = [];
    const session2Fetch = makeRemoteFetch({
      onRemoteFetch: (url) => fetchedUrls.push(url),
    });

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { fetchImpl: session2Fetch });
    await flushAsync();
    expect(app.getSpec()?.name).toBe('go2');

    // Open Import .rig.json modal and paste exported JSON
    const importBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Import .rig.json'),
    )!;
    importBtn.click();

    const area = root.querySelector<HTMLTextAreaElement>('textarea.studio-code-area')!;
    area.value = exportedJson;

    const loadBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Validate & Load'),
    )!;
    loadBtn.click();
    await flushAsync(20);

    // Verify re-hydration of root + mounted sub-rig
    expect(fetchedUrls).toContain(REMOTE_A1_SOURCE.urdf_url);
    expect(fetchedUrls).toContain(REMOTE_HAND_SOURCE.urdf_url);
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);

    expect(app.getSpec()?.name).toBe('a1');
    expect(app.getSpec()?.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(app.getSpec()?.frames.some((f) => f.name === 'front_mount')).toBe(true);
    expect(app.getSpec()?.mounts).toHaveLength(1);
    expect(app.getSpec()?.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');
    expect(root.querySelector('.studio-toast')?.textContent).toContain('Imported rig "a1"');

    // Verify localStorage persistence updated
    const persisted = loadPersistedRigBuild();
    expect(persisted.status).toBe('ok');
    if (persisted.status === 'ok') {
      expect(persisted.build.spec.name).toBe('a1');
      expect(persisted.build.spec.mounts).toHaveLength(1);
    }

    // Verify undo history recorded cleanly (Undo reverts to go2, Redo restores a1)
    const undoBtn = root.querySelector<HTMLButtonElement>('button[data-action="undo"]')!;
    const redoBtn = root.querySelector<HTMLButtonElement>('button[data-action="redo"]')!;
    expect(undoBtn.disabled).toBe(false);
    undoBtn.click();
    await flushAsync();
    expect(app.getSpec()?.name).toBe('go2');
    expect(redoBtn.disabled).toBe(false);
    redoBtn.click();
    await flushAsync();
    expect(app.getSpec()?.name).toBe('a1');

    // Verify file upload path populates textarea and imports cleanly after wiping registries
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    importBtn.click();
    const fileInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    const fileArea = root.querySelector<HTMLTextAreaElement>('textarea.studio-code-area')!;
    const mockFile = {
      name: 'a1_composed.rig.json',
      text: async () => exportedJson,
    } as unknown as File;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [mockFile],
    });
    fileInput.dispatchEvent(new Event('change'));
    await flushAsync(4);
    expect(fileArea.value).toBe(exportedJson);
    const loadBtn2 = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Validate & Load'),
    )!;
    loadBtn2.click();
    await flushAsync(20);
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);

    app.destroy();
    root.remove();

    // Verify offline Import .rig.json surfaces clear non-fatal notice
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    window.localStorage.clear();
    const offlineRoot = document.createElement('div');
    document.body.appendChild(offlineRoot);
    const offlineApp = new RibcageStudioApp(offlineRoot, {
      fetchImpl: makeRemoteFetch({ failRemoteUrdf: true }),
    });
    await flushAsync();

    const offlineImportBtn = Array.from(offlineRoot.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Import .rig.json'),
    )!;
    offlineImportBtn.click();
    offlineRoot.querySelector<HTMLTextAreaElement>('textarea.studio-code-area')!.value = exportedJson;
    const offlineLoadBtn = Array.from(offlineRoot.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Validate & Load'),
    )!;
    offlineLoadBtn.click();
    await flushAsync(20);

    expect(offlineApp.getSpec()?.name).toBe('a1');
    expect(offlineRoot.querySelector('.studio-toast')?.textContent).toContain(
      'offline URDF unavailable',
    );

    offlineApp.destroy();
    offlineRoot.remove();
  });

  it('re-hydrates legacy .rig.json containing stale urdf-mem:// and in-memory:// URIs on StudioApp Import after clearing registry', async () => {
    const fetchImpl = makeRemoteFetch();
    const composed = await buildComposedRemoteSpec(fetchImpl);

    // Construct a legacy .rig.json that still embeds stale urdf-mem:// and in-memory:// strings
    const legacySpec = structuredClone(composed);
    legacySpec.assets!.glb = 'urdf-mem://robot_a1';
    legacySpec.mounts[0]!.rig.assets!.glb = 'in-memory://robot_ability_hand';
    const legacyJson = JSON.stringify(legacySpec, null, 2);
    expect(legacyJson).toContain('urdf-mem://robot_a1');
    expect(legacyJson).toContain('in-memory://robot_ability_hand');

    // Fresh session: wipe in-memory registries completely
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeUndefined();
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeUndefined();

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { fetchImpl: makeRemoteFetch() });
    await flushAsync();

    const importBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Import .rig.json'),
    )!;
    importBtn.click();
    root.querySelector<HTMLTextAreaElement>('textarea.studio-code-area')!.value = legacyJson;
    const loadBtn = Array.from(root.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Validate & Load'),
    )!;
    loadBtn.click();
    await flushAsync(20);

    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);
    expect(app.getSpec()?.name).toBe('a1');
    expect(app.getSpec()?.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(app.getSpec()?.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');
    expect(root.querySelector('.studio-toast')?.textContent).toContain('Imported rig "a1"');

    app.destroy();
    root.remove();
  });

  it('re-hydrates exported and stale urdf-mem:// specs in standalone buildLineArtRigVisual and RibcageRigViewer after clearing registry', async () => {
    const fetchImpl = makeRemoteFetch();
    const composed = await buildComposedRemoteSpec(fetchImpl);
    const exportedSpec = prepareRigSpecForExport(composed);
    const exportedJson = serializeRigSpecJson(composed);

    const staleSpec = structuredClone(composed);
    staleSpec.assets!.glb = 'urdf-mem://robot_a1';
    staleSpec.mounts[0]!.rig.assets!.glb = 'in-memory://robot_ability_hand';

    const palette = getThemePalette('dark');

    // 1. Direct buildLineArtRigVisual on exported spec (omitted assets.glb) in fresh session
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const exportedVisual = await buildLineArtRigVisual(exportedSpec, 'root:a1', false, palette, {
      fetchImpl: makeRemoteFetch(),
    });
    expect(exportedVisual.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(exportedVisual.linkTransforms.has('trunk')).toBe(true);
    expect(exportedVisual.linkTransforms.has('head_link')).toBe(true);
    exportedVisual.dispose();

    // 2. Direct buildLineArtRigVisual on stale urdf-mem:// spec in fresh session
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const staleVisual = await buildLineArtRigVisual(staleSpec, 'root:a1', false, palette, {
      fetchImpl: makeRemoteFetch(),
    });
    expect(staleVisual.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(staleVisual.linkTransforms.has('trunk')).toBe(true);
    expect(staleVisual.linkTransforms.has('head_link')).toBe(true);
    staleVisual.dispose();

    // 3. Standalone RibcageRigViewer with exported .rig.json (root + mounted sub-rig)
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const el1 = document.createElement('div');
    document.body.appendChild(el1);
    const viewer1 = new RibcageRigViewer(el1, {
      spec: exportedJson,
      fetchImpl: makeRemoteFetch(),
    });
    await flushAsync(20);

    const v1Internal = viewer1 as unknown as {
      spec: RigSpec | null;
      rootVisual: { pickMeshes: THREE.Mesh[]; linkTransforms: Map<string, THREE.Matrix4> } | null;
      subRigs: Array<{
        mountName: string;
        visual: { pickMeshes: THREE.Mesh[]; linkTransforms: Map<string, THREE.Matrix4> };
      }>;
    };
    expect(v1Internal.spec?.assets?.glb).toBe('urdf-mem://a1');
    expect(v1Internal.spec?.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://ability_hand');
    expect(getInMemoryRigModel('urdf-mem://a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://ability_hand')).toBeInstanceOf(THREE.Object3D);
    expect(v1Internal.rootVisual).not.toBeNull();
    expect(v1Internal.rootVisual!.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(v1Internal.rootVisual!.linkTransforms.has('head_link')).toBe(true);
    expect(v1Internal.subRigs).toHaveLength(1);
    expect(v1Internal.subRigs[0]!.visual.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(v1Internal.subRigs[0]!.visual.linkTransforms.has('index_finger')).toBe(true);
    expect(el1.querySelector('.rc-viewer-status.is-error')).toBeNull();
    viewer1.destroy();
    el1.remove();

    // 4. Standalone RibcageRigViewer with stale urdf-mem:// + in-memory:// spec
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const viewer2 = new RibcageRigViewer(el2, {
      spec: staleSpec,
      fetchImpl: makeRemoteFetch(),
    });
    await flushAsync(20);

    const v2Internal = viewer2 as unknown as {
      spec: RigSpec | null;
      rootVisual: { pickMeshes: THREE.Mesh[]; linkTransforms: Map<string, THREE.Matrix4> } | null;
      subRigs: Array<{
        visual: { pickMeshes: THREE.Mesh[]; linkTransforms: Map<string, THREE.Matrix4> };
      }>;
    };
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);
    expect(v2Internal.rootVisual!.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(v2Internal.subRigs[0]!.visual.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(el2.querySelector('.rc-viewer-status.is-error')).toBeNull();
    viewer2.destroy();
    el2.remove();

    // 5. Standalone RibcageRigViewer offline fallback produces no urdf-mem:// error banner
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const el3 = document.createElement('div');
    document.body.appendChild(el3);
    const viewer3 = new RibcageRigViewer(el3, {
      spec: staleSpec,
      fetchImpl: makeRemoteFetch({ failRemoteUrdf: true }),
    });
    await flushAsync(20);
    expect(el3.querySelector('.rc-viewer-status.is-error')).toBeNull();
    viewer3.destroy();
    el3.remove();
  });

  it('round-trips baked relative urdf_url + extra_raw_bases + GitHub LFS across .rig.json export, localStorage persistence, and RigViewer re-hydration (#422)', async () => {
    const primaryBase =
      'https://raw.githubusercontent.com/turtlebot/turtlebot4/1234567890abcdef1234567890abcdef12345678';
    const mediaBase =
      'https://media.githubusercontent.com/media/turtlebot/turtlebot4/1234567890abcdef1234567890abcdef12345678';
    const create3Base =
      'https://raw.githubusercontent.com/iRobotEducation/create3_sim/fedcba0987654321fedcba0987654321fedcba09/irobot_create_common/irobot_create_description';

    const lfsPointer =
      'version https://git-lfs.github.com/spec/v1\n' +
      'oid sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789\n' +
      'size 134\n';

    const makeTriStl = (): ArrayBuffer => {
      const buf = new ArrayBuffer(134);
      const view = new DataView(buf);
      view.setUint32(80, 1, true);
      view.setFloat32(84, 0, true);
      view.setFloat32(88, 0, true);
      view.setFloat32(92, 1, true);
      view.setFloat32(108, 0.3, true);
      view.setFloat32(124, 0.3, true);
      view.setFloat32(128, 0.2, true);
      return buf;
    };
    const stlBuf = makeTriStl();

    const tb4UrdfXml = `<?xml version="1.0"?>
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
    <origin xyz="0 0 0.12" rpy="0 0 0"/>
  </joint>
</robot>`;

    const fetchedUrls: string[] = [];
    const makeBakedFetch = (): typeof fetch =>
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        fetchedUrls.push(url);
        if (
          url === 'https://studio.ribcage.dev/catalog/urdf/turtlebot4.urdf' ||
          url === 'http://127.0.0.1:4173/catalog/urdf/turtlebot4.urdf' ||
          url === 'http://localhost:5173/catalog/urdf/turtlebot4.urdf'
        ) {
          return new Response(tb4UrdfXml, { status: 200 });
        }
        if (url === `${primaryBase}/turtlebot4_description/meshes/shell.stl`) {
          return new Response(lfsPointer, { status: 200 });
        }
        if (url === `${mediaBase}/turtlebot4_description/meshes/shell.stl`) {
          return new Response(stlBuf, { status: 200 });
        }
        if (url === `${create3Base}/meshes/body_visual.stl`) {
          return new Response(stlBuf, { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

    const entry: CatalogEntry = {
      id: 'robot_turtlebot4',
      title: 'TurtleBot 4',
      category: 'mobile',
      description: 'Baked URDF with extra_raw_bases and GitHub LFS mesh',
      spec: '',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      lazy: true,
      cached: false,
      python_attr: 'turtlebot4',
      urdf_source: {
        host: 'github.com',
        repo: 'turtlebot/turtlebot4',
        commit: '1234567890abcdef1234567890abcdef12345678',
        package_dir: 'turtlebot4_description',
        urdf_path: 'turtlebot4_description/urdf/turtlebot4.urdf.xacro',
        raw_base_url: primaryBase,
        urdf_url: 'urdf/turtlebot4.urdf',
        extra_raw_bases: {
          irobot_create_description: create3Base,
        },
      },
    };
    const originCatalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'https://studio.ribcage.dev/catalog/catalog.json',
      entries: [entry],
    };

    // 1. Load from catalog
    const loadedSpec = await loadCatalogEntrySpec(originCatalog, entry, {
      fetchImpl: makeBakedFetch(),
    });
    expect(loadedSpec.assets?.urdf).toBe('https://studio.ribcage.dev/catalog/urdf/turtlebot4.urdf');
    expect(loadedSpec.assets?.urdf_meshes?.['package://turtlebot4_description/meshes/shell.stl']).toBe(
      `${mediaBase}/turtlebot4_description/meshes/shell.stl`,
    );
    expect(loadedSpec.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });

    // 2. Export `.rig.json` — restores portable relative `urdf_url` and preserves `extra_raw_bases`
    const exportedSpec = prepareRigSpecForExport(loadedSpec);
    const exportedJson = serializeRigSpecJson(loadedSpec);
    expect(exportedSpec.assets?.glb).toBeUndefined();
    expect(exportedSpec.assets?.urdf).toBe('urdf/turtlebot4.urdf');
    expect(exportedSpec.urdf_source?.urdf_url).toBe('urdf/turtlebot4.urdf');
    expect(exportedSpec.assets?.urdf_source?.urdf_url).toBe('urdf/turtlebot4.urdf');
    expect(exportedSpec.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });
    expect(exportedSpec.assets?.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });
    expect(exportedJson).not.toContain('urdf-mem://');
    expect(exportedJson).not.toContain('https://studio.ribcage.dev');

    // Re-parsing exported JSON with a new baseUrl preserves `extra_raw_bases` and resolves `urdf_url`
    const reparsed = parseRigSpecJson(exportedJson, 'http://localhost:5173/catalog/catalog.json');
    expect(reparsed.urdf_source?.urdf_url).toBe('http://localhost:5173/catalog/urdf/turtlebot4.urdf');
    expect(reparsed.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });

    // 3. Persist to localStorage on origin A and restore + re-hydrate on origin B (different port)
    expect(
      savePersistedRigBuild(loadedSpec, {
        baseUrl: 'https://studio.ribcage.dev/catalog/catalog.json',
      }),
    ).toBe(true);
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();

    const restored = loadPersistedRigBuild({
      baseUrl: 'http://127.0.0.1:4173/catalog/catalog.json',
    });
    expect(restored.status).toBe('ok');
    if (restored.status === 'ok') {
      expect(restored.build.spec.urdf_source?.urdf_url).toBe(
        'http://127.0.0.1:4173/catalog/urdf/turtlebot4.urdf',
      );
      expect(restored.build.spec.urdf_source?.extra_raw_bases).toEqual({
        irobot_create_description: create3Base,
      });

      const rehydrated = await rehydratePersistedRigSpec(restored.build.spec, {
        catalog: {
          source: 'static',
          baseUrl: 'http://127.0.0.1:4173/catalog/catalog.json',
          entries: [],
        },
        fetchImpl: makeBakedFetch(),
      });
      expect(rehydrated.warnings).toEqual([]);
      expect(rehydrated.rehydratedCount).toBe(1);
      expect(rehydrated.spec.urdf_source?.extra_raw_bases).toEqual({
        irobot_create_description: create3Base,
      });
      expect(getInMemoryRigModel(rehydrated.spec.assets!.glb!)).toBeInstanceOf(THREE.Object3D);
    }

    // 4. Standalone RibcageRigViewer re-hydrates exported `.rig.json` with relative `urdf_url` + `baseUrl`
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageRigViewer(el, {
      spec: exportedJson,
      baseUrl: 'http://localhost:5173/catalog/catalog.json',
      fetchImpl: makeBakedFetch(),
    });
    await flushAsync(20);

    const vInternal = viewer as unknown as {
      spec: RigSpec | null;
      rootVisual: { pickMeshes: THREE.Mesh[]; linkTransforms: Map<string, THREE.Matrix4> } | null;
    };
    expect(el.querySelector('.rc-viewer-status.is-error')).toBeNull();
    expect(vInternal.rootVisual).not.toBeNull();
    expect(vInternal.rootVisual!.pickMeshes.length).toBeGreaterThanOrEqual(2);
    expect(vInternal.rootVisual!.linkTransforms.has('shell_link')).toBe(true);
    expect(vInternal.spec?.urdf_source?.extra_raw_bases).toEqual({
      irobot_create_description: create3Base,
    });
    expect(fetchedUrls).toContain('http://localhost:5173/catalog/urdf/turtlebot4.urdf');
    expect(fetchedUrls).toContain(`${create3Base}/meshes/body_visual.stl`);
    expect(fetchedUrls).toContain(`${mediaBase}/turtlebot4_description/meshes/shell.stl`);

    viewer.destroy();
    el.remove();
  });
});
