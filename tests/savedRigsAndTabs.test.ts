import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import {
  clearPersistedRigBuild,
  loadPersistedRigBuild,
  savePersistedRigBuild,
} from '../src/studio/buildPersistence';
import { CatalogSpecLoader, type LoadedCatalog } from '../src/studio/catalog';
import {
  createSavedRig,
  deleteSavedRig,
  duplicateSavedRig,
  getSavedRig,
  listSavedRigs,
  rehydrateSavedRig,
  renameSavedRig,
  SAVED_RIGS_STORAGE_KEY,
  suggestSaveAsName,
  updateSavedRig,
} from '../src/studio/savedRigs';
import { parseStudioTabs, RibcageStudioApp } from '../src/studio/StudioApp';

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeGo2Spec(baseUrl = 'http://localhost:5173/catalog/'): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    links: ['base', 'trunk', 'front_camera'],
    python_attr: 'go2',
    base: { kind: 'preset', ref: 'hardware.go2.rig:Go2Base', catalog_id: 'go2' },
    assets: {
      glb: `${baseUrl}go2.glb`,
      urdf: `${baseUrl}urdf/go2.urdf`,
      coordinate_system: 'gltf_y_up',
      source_hash: 'sha256:go2hash',
      link_nodes: ['base', 'trunk', 'front_camera'],
      urdf_source: {
        host: 'github.com',
        repo: 'unitreerobotics/unitree_ros',
        commit: 'main',
        raw_base_url: 'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/main/',
        urdf_url: `${baseUrl}urdf/go2.urdf`,
        package_dir: 'go2_description',
        urdf_path: 'urdf/go2.urdf',
      },
    },
    frames: [
      { name: 'head_mount', parent: 'trunk', xyz: [0.18, 0, 0.08], rpy_deg: [0, 0, 0] },
    ],
    mounts: [],
    contract: {
      name: 'Go2Contract',
      inputs: [{ port: 'cmd_vel', type: 'Twist' }],
      outputs: [{ port: 'imu', type: 'Imu' }],
    },
    drivers: {
      mujoco: 'ribcage.drivers.go2:Go2MuJoCoDriver',
      real: 'ribcage.drivers.go2_webrtc:Go2WebRTCDriver',
    },
  };
}

function makeMid360Spec(baseUrl = 'http://localhost:5173/catalog/'): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'mid360',
    root_link: 'mid360_base',
    links: ['mid360_base', 'mid360_laser'],
    python_attr: 'mid360',
    base: { kind: 'preset', ref: 'hardware.livox.rig:Mid360', catalog_id: 'mid360' },
    assets: {
      glb: `${baseUrl}mid360.glb`,
      coordinate_system: 'gltf_y_up',
      source_hash: 'sha256:mid360hash',
    },
    frames: [],
    mounts: [],
    contract: {
      name: 'Mid360Contract',
      inputs: [],
      outputs: [{ port: 'points', type: 'PointCloud2' }],
    },
    drivers: {
      mujoco: 'ribcage.drivers.mid360:Mid360SimDriver',
      real: 'ribcage.drivers.mid360:Mid360RealDriver',
    },
  };
}

function makeMockCatalogFetch() {
  const baseUrl = 'http://localhost:5173/catalog/';
  const go2 = makeGo2Spec(baseUrl);
  const mid360 = makeMid360Spec(baseUrl);
  const catalogDoc = {
    schema_version: 'ribcage.studio.catalog.v1',
    entries: [
      {
        id: 'go2',
        title: 'Unitree Go2',
        category: 'robots',
        description: 'Unitree Go2 quadruped base',
        spec: 'go2.rig.json',
        glb: 'go2.glb',
        glb_bytes: 120000,
        link_count: 3,
        mount_count: 0,
        python_attr: 'go2',
        source_hash: 'sha256:go2hash',
      },
      {
        id: 'mid360',
        title: 'Livox Mid-360',
        category: 'sensors',
        description: 'Livox Mid-360 3D LiDAR',
        spec: 'mid360.rig.json',
        glb: 'mid360.glb',
        glb_bytes: 24000,
        link_count: 2,
        mount_count: 0,
        python_attr: 'mid360',
        source_hash: 'sha256:mid360hash',
      },
    ],
  };

  return vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/api/catalog')) {
      return new Response('Not found', { status: 404 });
    }
    if (url.endsWith('catalog.json')) {
      const res = new Response(JSON.stringify(catalogDoc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      Object.defineProperty(res, 'url', { value: `${baseUrl}catalog.json` });
      return res;
    }
    if (url.endsWith('go2.rig.json')) {
      return new Response(JSON.stringify(go2), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('mid360.rig.json')) {
      return new Response(JSON.stringify(mid360), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  }) as unknown as typeof fetch;
}

describe('Saved rigs localStorage CRUD, lightweight serialization, rehydration, and quota resilience (#584)', () => {
  it('supports CRUD lifecycle and stores lightweight catalog-URL JSON without raw GLB duplication', () => {
    const storage = makeMemoryStorage();
    const baseUrl = 'http://localhost:5173/catalog/catalog.json';
    const go2 = makeGo2Spec('http://localhost:5173/catalog/');

    // Create
    const created = createSavedRig(
      { name: '  Go2 Field Rig  ', spec: go2, now: 1_700_000_000_000 },
      { storage, baseUrl },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.name).toBe('Go2 Field Rig');
    expect(created.value.spec.assets?.glb).toBe('http://localhost:5173/catalog/go2.glb');

    // Verify stored payload is lightweight rig.spec.v1 JSON with relativized catalog URLs & preserved urdf_source
    const rawStored = storage.getItem(SAVED_RIGS_STORAGE_KEY)!;
    expect(rawStored.length).toBeLessThan(4096);
    expect(rawStored).not.toContain('data:model/gltf-binary');
    expect(rawStored).not.toContain('data:application/octet-stream');
    const parsedStore = JSON.parse(rawStored);
    expect(parsedStore.version).toBe(1);
    expect(parsedStore.rigs[0].spec.assets.glb).toBe('go2.glb');
    expect(parsedStore.rigs[0].spec.assets.urdf).toBe('urdf/go2.urdf');
    expect(parsedStore.rigs[0].spec.assets.urdf_source.urdf_url).toBe('urdf/go2.urdf');

    // Reloading on another origin/port resolves relative catalog URLs cleanly
    const listedOnOtherPort = listSavedRigs({
      storage,
      baseUrl: 'http://127.0.0.1:4173/catalog/catalog.json',
    });
    expect(listedOnOtherPort.ok).toBe(true);
    if (!listedOnOtherPort.ok) return;
    expect(listedOnOtherPort.value).toHaveLength(1);
    expect(listedOnOtherPort.value[0]!.spec.assets?.glb).toBe(
      'http://127.0.0.1:4173/catalog/go2.glb',
    );

    // Update in place
    const modified = structuredClone(go2);
    modified.frames.push({
      name: 'lidar_bracket',
      parent: 'head_mount',
      xyz: [0, 0, 0.05],
      rpy_deg: [0, 0, 0],
    });
    const updated = updateSavedRig(
      created.value.id,
      { spec: modified, now: 1_700_000_005_000 },
      { storage, baseUrl },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.value.spec.frames.map((f) => f.name)).toContain('lidar_bracket');

    // Rename
    const renamed = renameSavedRig(created.value.id, 'Go2 Patrol v2', {
      storage,
      baseUrl,
      now: 1_700_000_010_000,
    });
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.value.name).toBe('Go2 Patrol v2');
    expect(getSavedRig(created.value.id, { storage, baseUrl }).ok).toBe(true);

    // Reject empty rename
    const badRename = renameSavedRig(created.value.id, '   ', { storage, baseUrl });
    expect(badRename.ok).toBe(false);
    if (!badRename.ok) {
      expect(badRename.code).toBe('invalid_name');
    }

    // Duplicate
    const dup = duplicateSavedRig(created.value.id, {
      storage,
      baseUrl,
      now: 1_700_000_020_000,
    });
    expect(dup.ok).toBe(true);
    if (!dup.ok) return;
    expect(dup.value.id).not.toBe(created.value.id);
    expect(dup.value.name).toBe('Go2 Patrol v2 (Copy)');
    expect(dup.value.spec.frames.map((f) => f.name)).toContain('lidar_bracket');

    // Delete
    const deleted = deleteSavedRig(created.value.id, { storage, baseUrl });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;
    expect(deleted.value.remaining.map((r) => r.id)).toEqual([dup.value.id]);
  });

  it('handles QuotaExceededError, unavailable storage, and corrupt entries without corrupting valid rigs', () => {
    const baseUrl = 'http://localhost:5173/catalog/catalog.json';
    const go2 = makeGo2Spec('http://localhost:5173/catalog/');

    // Unavailable storage
    const noStorageRes = listSavedRigs({ storage: null, baseUrl });
    expect(noStorageRes.ok).toBe(false);
    if (!noStorageRes.ok) {
      expect(noStorageRes.code).toBe('storage_unavailable');
    }

    // QuotaExceededError leaves existing saved rigs intact
    const backing = makeMemoryStorage();
    const first = createSavedRig({ name: 'Existing Rig', spec: go2, now: 100 }, { storage: backing, baseUrl });
    expect(first.ok).toBe(true);
    const snapshotBefore = backing.getItem(SAVED_RIGS_STORAGE_KEY);

    const quotaStorage: Storage = {
      ...backing,
      get length() {
        return backing.length;
      },
      getItem: (k) => backing.getItem(k),
      removeItem: (k) => backing.removeItem(k),
      key: (i) => backing.key(i),
      clear: () => backing.clear(),
      setItem() {
        const err = new DOMException('Quota exceeded', 'QuotaExceededError');
        throw err;
      },
    };
    const quotaFail = createSavedRig(
      { name: 'Second Rig', spec: go2, now: 200 },
      { storage: quotaStorage, baseUrl },
    );
    expect(quotaFail.ok).toBe(false);
    if (!quotaFail.ok) {
      expect(quotaFail.code).toBe('quota_exceeded');
      expect(quotaFail.message.toLowerCase()).toContain('quota');
    }
    expect(backing.getItem(SAVED_RIGS_STORAGE_KEY)).toBe(snapshotBefore);

    // Corrupt individual entry is skipped while valid saved rigs survive
    const parsed = JSON.parse(snapshotBefore!);
    parsed.rigs.push({ id: 'bad_entry', name: 'Broken', spec: { broken: true } });
    backing.setItem(SAVED_RIGS_STORAGE_KEY, JSON.stringify(parsed));

    const listed = listSavedRigs({ storage: backing, baseUrl });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value).toHaveLength(1);
      expect(listed.value[0]!.name).toBe('Existing Rig');
      expect(listed.skippedCorruptCount).toBe(1);
    }

    // Completely corrupt JSON store does not throw
    backing.setItem(SAVED_RIGS_STORAGE_KEY, '{not-json');
    const corrupt = listSavedRigs({ storage: backing, baseUrl });
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) {
      expect(corrupt.code).toBe('corrupt_store');
    }
  });

  it('rehydrates a saved rig with ephemeral urdf-mem:// references against the active catalog without mutating the record', async () => {
    const baseUrl = 'http://localhost:5173/catalog/catalog.json';
    const hydratedSpec = makeMid360Spec('http://localhost:5173/catalog/');
    const ephemeralSpec: RigSpec = {
      ...structuredClone(hydratedSpec),
      assets: {
        ...hydratedSpec.assets,
        glb: 'urdf-mem://mid360',
      },
    };

    const storage = makeMemoryStorage();
    const created = createSavedRig(
      { name: 'Saved Mid360 Pod', spec: ephemeralSpec, now: 1000 },
      { storage, baseUrl },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const mockFetch = makeMockCatalogFetch();
    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl,
      entries: [
        {
          id: 'mid360',
          title: 'Livox Mid-360',
          category: 'sensors',
          description: 'Livox Mid-360 3D LiDAR',
          spec: 'mid360.rig.json',
          glb: 'mid360.glb',
          glb_bytes: 24000,
          link_count: 2,
          mount_count: 0,
          python_attr: 'mid360',
          source_hash: 'sha256:mid360hash',
        },
      ],
    };
    const loader = new CatalogSpecLoader({ fetchImpl: mockFetch });
    const rehydrated = await rehydrateSavedRig(created.value, {
      catalog,
      catalogLoader: loader,
      fetchImpl: mockFetch,
    });

    expect(rehydrated.warnings).toEqual([]);
    expect(rehydrated.rehydratedCount).toBe(1);
    expect(rehydrated.spec.assets?.glb).toBe('http://localhost:5173/catalog/mid360.glb');
    // Original stored record spec was NOT mutated
    expect(created.value.spec.assets?.glb).toBe('urdf-mem://mid360');
  });

  it('parses URL tabs (?tab=catalog|saved, ?rightTab=tf_edit|tf_tree|contract, and legacy ?tab=hierarchy)', () => {
    expect(parseStudioTabs(new URLSearchParams(''))).toEqual({
      leftTab: 'catalog',
      rightTab: 'tf_edit',
    });
    expect(parseStudioTabs(new URLSearchParams('tab=saved&rightTab=contract'))).toEqual({
      leftTab: 'saved',
      rightTab: 'contract',
    });
    expect(parseStudioTabs(new URLSearchParams('tab=hierarchy'))).toEqual({
      leftTab: 'catalog',
      rightTab: 'tf_tree',
    });
    expect(parseStudioTabs(new URLSearchParams('tab=hierarchy&rightTab=contract'))).toEqual({
      leftTab: 'catalog',
      rightTab: 'contract',
    });
    expect(suggestSaveAsName({ activeSavedRigName: 'Go2 Patrol', existingNames: ['Go2 Patrol'] })).toBe(
      'Go2 Patrol (Copy)',
    );
  });
});

describe('Rig Studio reorganized tabs, Save/Save As dirty tracking, and composable Saved rigs (#584)', () => {
  let rootEl: HTMLDivElement;
  let activeApp: RibcageStudioApp | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    clearPersistedRigBuild();
    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);
  });

  afterEach(() => {
    activeApp?.destroy();
    activeApp = null;
    rootEl.remove();
    window.localStorage.clear();
  });

  it('wires Save, Save As, Ctrl/Cmd+S, dirty state, reload restore, and Graph Viewer toolbar hiding', async () => {
    const mockFetch = makeMockCatalogFetch();
    activeApp = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialRigId: 'go2',
      syncUrl: false,
      fetchImpl: mockFetch,
    });
    await vi.waitFor(() => {
      expect(
        rootEl.querySelector('.studio-inspector-stack button[data-action="add-optical-frame"]'),
      ).not.toBeNull();
    });

    // Verify left tabs (Catalog | Saved) and right tabs (TF Edit | TF Tree | Contract)
    expect(rootEl.querySelector('[data-left-tab="catalog"]')?.textContent?.trim()).toBe('Catalog');
    expect(rootEl.querySelector('[data-left-tab="saved"]')?.textContent?.trim()).toContain('Saved');
    expect(rootEl.querySelector('[data-right-tab="tf_edit"]')?.textContent?.trim()).toBe('TF Edit');
    expect(rootEl.querySelector('[data-right-tab="tf_tree"]')?.textContent?.trim()).toBe('TF Tree');
    expect(rootEl.querySelector('[data-right-tab="contract"]')?.textContent?.trim()).toBe('Contract');

    // Save & Save As sit next to Export ▾ inside rig right controls
    const saveBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="save-rig"]')!;
    const saveAsBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="save-as-rig"]')!;
    const exportBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!;
    expect(saveBtn).not.toBeNull();
    expect(saveAsBtn).not.toBeNull();
    expect(exportBtn).not.toBeNull();
    expect(activeApp.getActiveSavedRig()).toBeNull();
    expect(activeApp.isDirty()).toBe(false);

    // Stock rig: clicking Save (or Ctrl+S) opens Save As modal
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
    const modal = rootEl.querySelector<HTMLElement>('[data-modal="save_as"]');
    expect(modal).not.toBeNull();

    const nameInput = modal!.querySelector<HTMLInputElement>('[data-save-as-input="true"]')!;
    expect(nameInput.value.length).toBeGreaterThan(0);

    // Validation rejects empty name without closing modal
    nameInput.value = '   ';
    modal!.querySelector<HTMLButtonElement>('[data-action="save-as-confirm"]')!.click();
    expect(rootEl.querySelector('[data-modal="save_as"]')).not.toBeNull();
    expect(modal!.querySelector<HTMLElement>('[data-save-as-error="true"]')?.hidden).toBe(false);

    // Submit valid name -> saves rig, sets active, clears dirty, closes modal
    nameInput.value = 'Go2 Custom Base';
    modal!.querySelector<HTMLButtonElement>('[data-action="save-as-confirm"]')!.click();
    expect(rootEl.querySelector('[data-modal="save_as"]')).toBeNull();
    expect(activeApp.getActiveSavedRig()?.name).toBe('Go2 Custom Base');
    expect(activeApp.isDirty()).toBe(false);
    expect(saveBtn.getAttribute('data-dirty')).toBe('false');
    expect(rootEl.querySelector('.studio-rig-badge')?.textContent).toBe('Go2 Custom Base');
    expect(rootEl.querySelector('.studio-tab-count')?.textContent).toBe('1');

    // Edit rig (add an optical TF frame via default TF Edit tab) -> marks dirty
    const addOpticalBtn = rootEl.querySelector<HTMLButtonElement>(
      '.studio-inspector-stack button[data-action="add-optical-frame"]',
    )!;
    addOpticalBtn.click();
    expect(activeApp.isDirty()).toBe(true);
    expect(saveBtn.getAttribute('data-dirty')).toBe('true');
    expect(saveBtn.classList.contains('is-dirty')).toBe(true);
    expect(rootEl.querySelector('.studio-rig-badge')?.textContent).toBe('Go2 Custom Base •');

    // Verify autosave captured activeSavedRigId so a reload keeps active + dirty state
    const persistedBeforeSave = loadPersistedRigBuild({
      baseUrl: 'http://localhost:5173/catalog/catalog.json',
    });
    expect(persistedBeforeSave.status).toBe('ok');
    if (persistedBeforeSave.status === 'ok') {
      expect(persistedBeforeSave.build.activeSavedRigId).toBe(activeApp.getActiveSavedRig()?.id);
    }

    // Press Ctrl+S -> updates active saved rig in place (does NOT open Save As modal) and clears dirty
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
    expect(rootEl.querySelector('[data-modal="save_as"]')).toBeNull();
    expect(activeApp.isDirty()).toBe(false);
    expect(saveBtn.getAttribute('data-dirty')).toBe('false');
    expect(rootEl.querySelector('.studio-rig-badge')?.textContent).toBe('Go2 Custom Base');
    expect(activeApp.getSavedRigs()).toHaveLength(1);
    expect(activeApp.getSavedRigs()[0]!.spec.frames.some((f) => f.name.endsWith('.optical'))).toBe(
      true,
    );

    // Switching to Graph Viewer hides Save, Save As, and Export together
    rootEl.querySelector<HTMLButtonElement>('[data-workspace-view="graph"]')!.click();
    expect(rootEl.querySelector<HTMLElement>('.studio-toolbar-right [data-toolbar-mode="rig"]')?.hidden).toBe(
      true,
    );
    rootEl.querySelector<HTMLButtonElement>('[data-workspace-view="rig"]')!.click();
  });

  it('supports Saved tab actions (Load Base, + Attach composable sub-rig, drag-to-attach, Rename, Duplicate, Delete)', async () => {
    const mockFetch = makeMockCatalogFetch();
    const baseUrl = 'http://localhost:5173/catalog/catalog.json';

    // Pre-save a custom sensor pod (mid360 + custom optical frame)
    const sensorPod = makeMid360Spec('http://localhost:5173/catalog/');
    sensorPod.frames.push({
      name: 'lidar_optical',
      parent: 'mid360_base',
      xyz: [0, 0, 0.04],
      rpy_deg: [-90, 0, -90],
    });
    const savedPod = createSavedRig({ name: 'Custom Lidar Pod', spec: sensorPod, now: 1000 }, { baseUrl });
    expect(savedPod.ok).toBe(true);
    if (!savedPod.ok) return;

    activeApp = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialRigId: 'go2',
      initialTab: 'saved',
      syncUrl: false,
      fetchImpl: mockFetch,
    });
    await flushAsync();

    // Saved tab renders card with metadata & actions
    const savedCard = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    expect(savedCard).not.toBeNull();
    expect(savedCard.textContent).toContain('Custom Lidar Pod');
    expect(savedCard.textContent).toMatch(/\d+ links/);
    expect(savedCard.textContent).toContain('1 TF');

    // + Attach saved rig onto Go2 -> mounts as composable sub-rig with preserved custom frame
    savedCard.querySelector<HTMLButtonElement>('[data-action="saved-attach"]')!.click();
    await flushAsync();
    expect(activeApp.getSpec()?.mounts).toHaveLength(1);
    const attached = activeApp.getSpec()!.mounts[0]!;
    expect(attached.name).toBe('custom_lidar_pod');
    expect(attached.rig.frames.map((f) => f.name)).toContain('lidar_optical');

    // Load Base loads the saved rig cleanly without dirty flag
    const cardBeforeLoad = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    cardBeforeLoad.querySelector<HTMLButtonElement>('[data-action="saved-load-base"]')!.click();
    await flushAsync();
    expect(activeApp.getSpec()?.name).toBe('mid360');
    expect(activeApp.getActiveSavedRig()?.id).toBe(savedPod.value.id);
    expect(activeApp.isDirty()).toBe(false);

    // Attach the active saved rig onto ITSELF via + Attach (must deep-clone with zero shared-reference mutation!)
    const cardForSelfAttach = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    cardForSelfAttach.querySelector<HTMLButtonElement>('[data-action="saved-attach"]')!.click();
    await flushAsync();
    expect(activeApp.getSpec()?.mounts).toHaveLength(1);
    expect(activeApp.getSpec()!.mounts[0]!.rig.mounts).toHaveLength(0);
    expect(activeApp.isDirty()).toBe(true);

    // Inline Rename
    const cardForRename = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    cardForRename.querySelector<HTMLButtonElement>('[data-action="saved-rename"]')!.click();
    const renameInput = rootEl.querySelector<HTMLInputElement>(
      `[data-saved-rename-input="${savedPod.value.id}"]`,
    )!;
    expect(renameInput).not.toBeNull();
    renameInput.value = 'Lidar Pod Prime';
    rootEl.querySelector<HTMLButtonElement>('[data-action="saved-rename-confirm"]')!.click();
    expect(activeApp.getActiveSavedRig()?.name).toBe('Lidar Pod Prime');

    // Duplicate
    const cardForDup = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    cardForDup.querySelector<HTMLButtonElement>('[data-action="saved-duplicate"]')!.click();
    expect(activeApp.getSavedRigs()).toHaveLength(2);

    // Drag-to-attach callback path (`saved:<id>`) works through viewport drop handler
    const dupRecord = activeApp.getSavedRigs().find((r) => r.id !== savedPod.value.id)!;
    const vpInternal = activeApp.getViewport() as unknown as {
      callbacks: {
        onDropCatalogItem?: (id: string, parent: string, opts?: { targetRigPath?: string[] }) => void;
      };
    };
    vpInternal.callbacks.onDropCatalogItem?.(`saved:${dupRecord.id}`, 'mid360_base', {
      targetRigPath: [],
    });
    await flushAsync();
    expect(activeApp.getSpec()?.mounts).toHaveLength(2);

    // Delete active saved rig -> clears activeSavedRigId cleanly
    const cardForDelete = rootEl.querySelector<HTMLElement>(
      `.studio-saved-card[data-saved-rig-id="${savedPod.value.id}"]`,
    )!;
    cardForDelete.querySelector<HTMLButtonElement>('[data-action="saved-delete"]')!.click();
    expect(activeApp.getActiveSavedRig()).toBeNull();
    expect(activeApp.isDirty()).toBe(false);
    expect(activeApp.getSavedRigs()).toHaveLength(1);
  });

  it('switches right-side tabs (TF Edit | TF Tree | Contract) and jumps from TF Tree to TF Edit via Edit button and double-click', async () => {
    const mockFetch = makeMockCatalogFetch();
    activeApp = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialRigId: 'go2',
      syncUrl: false,
      fetchImpl: mockFetch,
    });
    await vi.waitFor(() => {
      expect(
        rootEl.querySelector('.studio-inspector-stack button[data-action="add-optical-frame"]'),
      ).not.toBeNull();
    });

    // Default right tab is TF Edit (shows Transform Inspector, NOT Composed Contract)
    expect(activeApp.getRightTab()).toBe('tf_edit');
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).toContain('Transform Inspector');
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).not.toContain(
      'Composed Contract & Drivers',
    );

    // Switch to Contract tab -> renders composed streams & world driver tabs in isolation
    rootEl.querySelector<HTMLButtonElement>('[data-right-tab="contract"]')!.click();
    expect(activeApp.getRightTab()).toBe('contract');
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).toContain(
      'Composed Contract & Drivers',
    );
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).toContain('cmd_vel');
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).toContain('Go2MuJoCoDriver');
    rootEl.querySelector<HTMLButtonElement>('[data-studio-world="real"]')!.click();
    expect(rootEl.querySelector('.studio-pane-right')?.textContent).toContain('Go2WebRTCDriver');

    // Switch to TF Tree tab -> shows hierarchy inside right pane
    rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_tree"]')!.click();
    expect(activeApp.getRightTab()).toBe('tf_tree');
    const frameRow = rootEl.querySelector<HTMLElement>(
      '.studio-pane-right .studio-tree-row[data-tree-kind="frame"][data-tree-name="head_mount"]',
    )!;
    expect(frameRow).not.toBeNull();

    // Single click selects in 3D and stays on TF Tree
    frameRow.click();
    expect(activeApp.getSelection()).toEqual({ kind: 'frame', name: 'head_mount' });
    expect(activeApp.getRightTab()).toBe('tf_tree');

    // Inline Edit button jumps straight to TF Edit for that frame
    const editBtn = rootEl.querySelector<HTMLButtonElement>(
      '.studio-tree-row[data-tree-name="head_mount"] [data-tree-edit="true"]',
    )!;
    expect(editBtn).not.toBeNull();
    editBtn.click();
    expect(activeApp.getRightTab()).toBe('tf_edit');
    expect(activeApp.getSelection()).toEqual({ kind: 'frame', name: 'head_mount' });
    expect(rootEl.querySelector('.studio-pane-right input[type="number"]')).not.toBeNull();

    // Back to TF Tree -> double-clicking a row also jumps to TF Edit
    rootEl.querySelector<HTMLButtonElement>('[data-right-tab="tf_tree"]')!.click();
    const trunkRow = rootEl.querySelector<HTMLElement>(
      '.studio-tree-row[data-tree-kind="link"][data-tree-name="trunk"]',
    )!;
    trunkRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(activeApp.getRightTab()).toBe('tf_edit');
    expect(activeApp.getSelection()).toEqual({ kind: 'link', name: 'trunk' });

    // Reloading with autosaved activeSavedRigId restores active saved rig cleanly
    const saved = createSavedRig(
      { name: 'Restored Go2', spec: activeApp.getSpec()!, now: 5000 },
      { baseUrl: 'http://localhost:5173/catalog/catalog.json' },
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const edited = structuredClone(activeApp.getSpec()!);
    edited.frames.push({ name: 'extra_tf', parent: 'base', xyz: [0.1, 0, 0], rpy_deg: [0, 0, 0] });
    savePersistedRigBuild(edited, {
      baseUrl: 'http://localhost:5173/catalog/catalog.json',
      activeSavedRigId: saved.value.id,
    });

    activeApp.destroy();
    activeApp = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      syncUrl: false,
      fetchImpl: mockFetch,
    });
    await flushAsync();
    expect(activeApp.getActiveSavedRig()?.id).toBe(saved.value.id);
    expect(activeApp.isDirty()).toBe(true);
  });
});
