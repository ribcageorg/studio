import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearInMemoryRigModel,
  clearInMemoryUrdfXml,
  getInMemoryRigModel,
  getInMemoryUrdfXml,
} from '../src/spec/inMemoryRigRegistry';
import { parseRigSpecJson } from '../src/spec/loader';
import type { CatalogUrdfSource, RigSpec } from '../src/spec/types';
import {
  BuildPersistenceController,
  clearPersistedRigBuild,
  DEFAULT_PERSIST_DEBOUNCE_MS,
  LAST_BUILD_STORAGE_KEY,
  LAST_BUILD_STORAGE_VERSION,
  loadPersistedRigBuild,
  prepareRigSpecForPersistence,
  rehydratePersistedRigSpec,
  resolveApiTargetEntry,
  savePersistedRigBuild,
} from '../src/studio/buildPersistence';
import { CatalogSpecLoader, type LoadedCatalog } from '../src/studio/catalog';
import { RibcageStudioApp } from '../src/studio/StudioApp';

function makeBoxUrdf(robotName: string, rootLink = 'base_link'): string {
  return `<?xml version="1.0"?>
<robot name="${robotName}">
  <link name="${rootLink}">
    <visual>
      <origin xyz="0 0 0.25" rpy="0 0 0"/>
      <geometry><box size="0.3 0.2 0.5"/></geometry>
    </visual>
  </link>
  <link name="tip_link">
    <visual>
      <origin xyz="0 0 0.1" rpy="0 0 0"/>
      <geometry><cylinder radius="0.04" length="0.2"/></geometry>
    </visual>
  </link>
  <joint name="base_to_tip" type="fixed">
    <parent link="${rootLink}"/>
    <child link="tip_link"/>
    <origin xyz="0 0 0.5" rpy="0 0 0"/>
  </joint>
</robot>`;
}

function makeMockCatalogData() {
  const go2UrdfSource: CatalogUrdfSource = {
    host: 'github.com',
    repo: 'unitreerobotics/unitree_ros',
    commit: 'abc123',
    package_dir: 'robots/go2_description',
    urdf_path: 'robots/go2_description/urdf/go2.urdf',
    raw_base_url: 'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/abc123',
    urdf_url:
      'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/abc123/robots/go2_description/urdf/go2.urdf',
  };

  const remoteA1Source: CatalogUrdfSource = {
    host: 'github.com',
    repo: 'unitreerobotics/unitree_ros',
    commit: 'def456',
    package_dir: 'robots/a1_description',
    urdf_path: 'robots/a1_description/urdf/a1.urdf',
    raw_base_url: 'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/def456',
    urdf_url:
      'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/def456/robots/a1_description/urdf/a1.urdf',
  };

  const remoteHandSource: CatalogUrdfSource = {
    host: 'github.com',
    repo: 'psyonicinc/ability-hand-api',
    commit: '789abc',
    package_dir: 'URDF',
    urdf_path: 'URDF/ability_hand.urdf',
    raw_base_url: 'https://raw.githubusercontent.com/psyonicinc/ability-hand-api/789abc',
    urdf_url:
      'https://raw.githubusercontent.com/psyonicinc/ability-hand-api/789abc/URDF/ability_hand.urdf',
  };

  const go2Spec: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base', 'front_camera'],
      bodies: [
        { link: 'base', shape: { kind: 'box', size: [0.5, 0.25, 0.14] } },
        {
          link: 'front_camera',
          xyz: [0.28, 0, 0.04],
          shape: { kind: 'box', size: [0.05, 0.08, 0.04] },
        },
      ],
    },
    links: ['base', 'front_camera'],
    frames: [],
    mounts: [],
    python_attr: 'go2',
    urdf_source: go2UrdfSource,
    assets: {
      glb: 'go2_webrtc.glb',
      coordinate_system: 'gltf_y_up',
      center: [0, 0, 0],
      bounds: { min: [-0.3, -0.2, -0.1], max: [0.3, 0.2, 0.1] },
      urdf: 'urdf/go2_webrtc.urdf',
      urdf_source: go2UrdfSource,
    },
  };

  const mid360Spec: RigSpec = {
    schema_version: 'rig.spec.v1',
    name: 'mid360',
    root_link: 'mid360_base',
    base: {
      kind: 'primitives',
      links: ['mid360_base'],
      bodies: [{ link: 'mid360_base', shape: { kind: 'cylinder', radius: 0.035, height: 0.06 } }],
    },
    links: ['mid360_base'],
    frames: [],
    mounts: [],
    assets: {
      glb: 'mid360.glb',
      coordinate_system: 'gltf_y_up',
      center: [0, 0.03, 0],
      bounds: { min: [-0.04, 0, -0.04], max: [0.04, 0.06, 0.04] },
      urdf: 'urdf/mid360.urdf',
    },
  };

  const go2MidSpec: RigSpec = {
    ...structuredClone(go2Spec),
    name: 'go2_mid360',
    mounts: [
      {
        name: 'lidar',
        parent: 'front_camera',
        xyz: [-0.05, 0, 0.09],
        rpy_deg: [0, 45, 0],
        rig: structuredClone(mid360Spec),
      },
    ],
  };

  const catalog = {
    schema_version: 'rig.spec.v1',
    entries: [
      {
        id: 'go2_webrtc_mid360',
        title: 'Unitree Go2 + Mid-360',
        category: 'composed',
        description: 'Default starter',
        spec: 'go2_webrtc_mid360.rig.json',
        glb: 'go2_webrtc_mid360.glb',
        glb_bytes: 5000,
        source_hash: 'a'.repeat(64),
        link_count: 2,
        mount_count: 1,
        python_attr: 'go2',
      },
      {
        id: 'go2_webrtc',
        title: 'Unitree Go2 (WebRTC)',
        category: 'quadruped',
        description: 'Stock Go2',
        spec: 'go2_webrtc.rig.json',
        glb: 'go2_webrtc.glb',
        glb_bytes: 4000,
        source_hash: 'b'.repeat(64),
        link_count: 2,
        mount_count: 0,
        python_attr: 'go2',
        urdf: 'urdf/go2_webrtc.urdf',
        urdf_source: go2UrdfSource,
      },
      {
        id: 'mid360',
        title: 'Livox Mid-360 LiDAR',
        category: 'sensor',
        description: 'LiDAR',
        spec: 'mid360.rig.json',
        glb: 'mid360.glb',
        glb_bytes: 1000,
        source_hash: 'c'.repeat(64),
        link_count: 1,
        mount_count: 0,
        attachable: true,
        default_mount_name: 'lidar',
        mount_hints: [
          {
            parent: 'front_camera',
            mount_name: 'lidar',
            root_only: true,
            xyz: [-0.072, 0, 0.095] as [number, number, number],
            rpy_deg: [0, 60, 0] as [number, number, number],
          },
        ],
        urdf: 'urdf/mid360.urdf',
      },
      {
        id: 'robot_a1',
        title: 'UNITREE A1',
        category: 'quadruped',
        description: 'On-demand URDF robot',
        spec: '',
        glb: '',
        glb_bytes: 0,
        source_hash: 'd'.repeat(64),
        link_count: 0,
        mount_count: 0,
        lazy: true,
        cached: false,
        python_attr: 'a1',
        urdf: remoteA1Source.urdf_url,
        urdf_source: remoteA1Source,
      },
      {
        id: 'robot_ability_hand',
        title: 'Ability Hand',
        category: 'hand',
        description: 'On-demand URDF hand',
        spec: '',
        glb: '',
        glb_bytes: 0,
        source_hash: 'e'.repeat(64),
        link_count: 0,
        mount_count: 0,
        attachable: true,
        lazy: true,
        cached: false,
        python_attr: 'ability_hand',
        urdf: remoteHandSource.urdf_url,
        urdf_source: remoteHandSource,
      },
    ],
  };

  return {
    catalog,
    specs: {
      'go2_webrtc_mid360.rig.json': go2MidSpec,
      'go2_webrtc.rig.json': go2Spec,
      'mid360.rig.json': mid360Spec,
    } as Record<string, RigSpec>,
    remoteA1Source,
    remoteHandSource,
  };
}

function makeMockFetch(opts?: {
  catalogData?: ReturnType<typeof makeMockCatalogData>;
  apiCatalogDoc?: Record<string, unknown> | null;
  extraSpecs?: Record<string, RigSpec>;
  failRemoteUrdf?: boolean;
  onRemoteUrdfFetch?: (url: string) => void;
}) {
  const data = opts?.catalogData ?? makeMockCatalogData();
  const a1Urdf = makeBoxUrdf('a1', 'trunk');
  const handUrdf = makeBoxUrdf('ability_hand', 'palm');

  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url === '/api/catalog' || url.endsWith('/api/catalog')) {
      if (opts?.apiCatalogDoc) {
        return new Response(JSON.stringify(opts.apiCatalogDoc), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }

    if (url.endsWith('catalog.json')) {
      const res = new Response(JSON.stringify(data.catalog), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      Object.defineProperty(res, 'url', {
        value: 'http://localhost:4173/catalog/catalog.json',
      });
      return res;
    }

    if (opts?.extraSpecs) {
      for (const [k, v] of Object.entries(opts.extraSpecs)) {
        if (url.endsWith(k)) {
          return new Response(JSON.stringify(v), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
    }

    for (const [k, v] of Object.entries(data.specs)) {
      if (url.endsWith(k)) {
        return new Response(JSON.stringify(v), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    if (url === data.remoteA1Source.urdf_url) {
      opts?.onRemoteUrdfFetch?.(url);
      if (opts?.failRemoteUrdf) {
        return new Response('offline', { status: 503 });
      }
      return new Response(a1Urdf, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    if (url === data.remoteHandSource.urdf_url) {
      opts?.onRemoteUrdfFetch?.(url);
      if (opts?.failRemoteUrdf) {
        return new Response('offline', { status: 503 });
      }
      return new Response(handUrdf, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    return new Response('not found', { status: 404 });
  });
}

async function flushAsync(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
}

describe('buildPersistence helpers, storage resilience, and URL portability (#400)', () => {
  afterEach(() => {
    window.localStorage.clear();
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('saves, loads, and relativizes portable asset URLs while preserving urdf_source, python_attr, frames, and mounts', () => {
    const data = makeMockCatalogData();
    const spec = parseRigSpecJson(
      JSON.stringify(data.specs['go2_webrtc.rig.json']),
      'http://localhost:5173/catalog/go2_webrtc.rig.json',
    );
    spec.frames.push({
      name: 'deck_mount',
      parent: 'base',
      xyz: [0.1, 0, 0.08],
      rpy_deg: [0, 0, 90],
    });

    const saved = savePersistedRigBuild(spec, {
      baseUrl: 'http://localhost:5173/catalog/catalog.json',
      now: 1700000000000,
    });
    expect(saved).toBe(true);

    const raw = JSON.parse(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)!) as {
      version: number;
      savedAt: number;
      spec: RigSpec;
    };
    expect(raw.version).toBe(LAST_BUILD_STORAGE_VERSION);
    expect(raw.savedAt).toBe(1700000000000);
    // Stored asset paths are relative & portable across origins/ports
    expect(raw.spec.assets?.glb).toBe('go2_webrtc.glb');
    expect(raw.spec.assets?.urdf).toBe('urdf/go2_webrtc.urdf');
    expect(raw.spec.python_attr).toBe('go2');
    expect(raw.spec.urdf_source?.urdf_url).toBe(data.specs['go2_webrtc.rig.json']!.urdf_source?.urdf_url);
    expect(raw.spec.assets?.urdf_source?.urdf_url).toBe(
      data.specs['go2_webrtc.rig.json']!.urdf_source?.urdf_url,
    );

    // Reloading on a different port resolves cleanly against the new catalog.baseUrl
    const loaded = loadPersistedRigBuild({
      baseUrl: 'http://127.0.0.1:4173/catalog/catalog.json',
    });
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok') {
      expect(loaded.build.spec.assets?.glb).toBe('http://127.0.0.1:4173/catalog/go2_webrtc.glb');
      expect(loaded.build.spec.assets?.urdf).toBe(
        'http://127.0.0.1:4173/catalog/urdf/go2_webrtc.urdf',
      );
      expect(loaded.build.spec.frames).toEqual([
        { name: 'deck_mount', parent: 'base', xyz: [0.1, 0, 0.08], rpy_deg: [0, 0, 90] },
      ]);
      expect(loaded.build.spec.python_attr).toBe('go2');
    }
  });

  it('normalizes legacy ./catalog/ relative asset paths without double /catalog/catalog/ prefixing', () => {
    const data = makeMockCatalogData();
    const spec = structuredClone(data.specs['go2_webrtc.rig.json']!);
    spec.assets!.glb = './catalog/go2_webrtc.glb';
    spec.assets!.urdf = './catalog/urdf/go2_webrtc.urdf';

    window.localStorage.setItem(
      LAST_BUILD_STORAGE_KEY,
      JSON.stringify({ version: 1, savedAt: Date.now(), spec }),
    );

    const loaded = loadPersistedRigBuild({
      baseUrl: 'http://localhost:4173/catalog/catalog.json',
    });
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok') {
      expect(loaded.build.spec.assets?.glb).toBe('http://localhost:4173/catalog/go2_webrtc.glb');
      expect(loaded.build.spec.assets?.urdf).toBe(
        'http://localhost:4173/catalog/urdf/go2_webrtc.urdf',
      );
    }
  });

  it('retains incomplete assets (e.g. urdf_source or glb without center/bounds) in prepareRigSpecForPersistence', () => {
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'minimal_urdf',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'a1' },
      frames: [],
      mounts: [],
      assets: {
        glb: 'urdf-mem://robot_a1',
        urdf: 'https://example.com/a1.urdf',
      },
    };
    const prepared = prepareRigSpecForPersistence(spec);
    expect(prepared.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(prepared.assets?.urdf).toBe('https://example.com/a1.urdf');
  });

  it('removes corrupted JSON, wrong version, or invalid RigSpec schema and returns corrupt', () => {
    window.localStorage.setItem(LAST_BUILD_STORAGE_KEY, '{bad json');
    expect(loadPersistedRigBuild().status).toBe('corrupt');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      LAST_BUILD_STORAGE_KEY,
      JSON.stringify({ version: 99, savedAt: 1, spec: {} }),
    );
    expect(loadPersistedRigBuild().status).toBe('corrupt');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      LAST_BUILD_STORAGE_KEY,
      JSON.stringify({ version: 1, savedAt: 1, spec: { schema_version: 'wrong', name: '' } }),
    );
    expect(loadPersistedRigBuild().status).toBe('corrupt');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();
  });

  it('never throws when localStorage throws QuotaExceededError or SecurityError', () => {
    const throwingStorage = {
      getItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
      clear: () => {},
      key: () => null,
      length: 0,
    } as Storage;

    const spec = makeMockCatalogData().specs['go2_webrtc.rig.json']!;
    expect(savePersistedRigBuild(spec, { storage: throwingStorage })).toBe(false);
    expect(loadPersistedRigBuild({ storage: throwingStorage })).toEqual({ status: 'empty' });
    expect(clearPersistedRigBuild({ storage: throwingStorage })).toBe(false);
  });

  it('debounces rapid saves, flushes on pagehide, and cleans up timers/listeners on dispose()', () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const data = makeMockCatalogData();
    const spec1 = structuredClone(data.specs['go2_webrtc.rig.json']!);
    const spec2 = structuredClone(spec1);
    spec2.frames.push({ name: 'f1', parent: 'base', xyz: [0.2, 0, 0], rpy_deg: [0, 0, 0] });

    const ctrl = new BuildPersistenceController({ debounceMs: DEFAULT_PERSIST_DEBOUNCE_MS });
    ctrl.scheduleSave(spec1);
    ctrl.scheduleSave(spec2);
    expect(setItemSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DEFAULT_PERSIST_DEBOUNCE_MS - 10);
    expect(setItemSpy).not.toHaveBeenCalled();

    // pagehide flushes immediately
    window.dispatchEvent(new Event('pagehide'));
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(loadPersistedRigBuild().status).toBe('ok');

    // Scheduling and disposing cancels pending write and detaches pagehide listener
    const spec3 = structuredClone(spec2);
    spec3.frames[0]!.xyz = [0.9, 0, 0];
    ctrl.scheduleSave(spec3);
    ctrl.dispose();

    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(1000);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
  });

  it('re-hydrates remote urdf-mem:// and in-memory:// URDF rigs (both root and mounted sub-rig) and handles offline failure gracefully', async () => {
    const data = makeMockCatalogData();
    const fetchedUrls: string[] = [];
    const mockFetch = makeMockFetch({
      catalogData: data,
      onRemoteUrdfFetch: (u) => fetchedUrls.push(u),
    });

    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'http://localhost:4173/catalog/catalog.json',
      entries: data.catalog.entries,
    };
    const loader = new CatalogSpecLoader({ fetchImpl: mockFetch as unknown as typeof fetch });

    // Construct a persisted spec where root is remote A1 (urdf-mem://) and mounted sub-rig is remote Ability Hand (legacy in-memory://)
    const persistedSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'custom_a1_build',
      root_link: 'trunk',
      base: { kind: 'catalog', robot: 'a1' },
      frames: [{ name: 'arm_socket', parent: 'trunk', xyz: [0.12, 0, 0.1], rpy_deg: [0, 0, 15] }],
      mounts: [
        {
          name: 'right_hand',
          parent: 'arm_socket',
          xyz: [0.05, -0.02, 0.03],
          rpy_deg: [10, 20, 30],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'custom_hand',
            root_link: 'palm',
            base: { kind: 'catalog', robot: 'ability_hand' },
            frames: [{ name: 'finger_tip', parent: 'palm', xyz: [0, 0, 0.1], rpy_deg: [0, 0, 0] }],
            mounts: [],
            python_attr: 'ability_hand',
            urdf_source: data.remoteHandSource,
            assets: {
              glb: 'in-memory://robot_ability_hand',
              coordinate_system: 'gltf_y_up',
              urdf: data.remoteHandSource.urdf_url,
              urdf_source: data.remoteHandSource,
            },
          },
        },
      ],
      drivers: { real: 'custom.a1:Driver' },
      python_attr: 'a1',
      urdf_source: data.remoteA1Source,
      assets: {
        glb: 'urdf-mem://robot_a1',
        coordinate_system: 'gltf_y_up',
        urdf: data.remoteA1Source.urdf_url,
        urdf_source: data.remoteA1Source,
      },
    };

    // Registry is empty (simulating fresh page reload)
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeUndefined();
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeUndefined();

    const result = await rehydratePersistedRigSpec(persistedSpec, {
      catalog,
      catalogLoader: loader,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result.warnings).toEqual([]);
    expect(result.rehydratedCount).toBe(2);
    expect(fetchedUrls).toContain(data.remoteA1Source.urdf_url);
    expect(fetchedUrls).toContain(data.remoteHandSource.urdf_url);

    // Models & XML caches are repopulated in memory
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryUrdfXml(data.remoteA1Source.urdf_url)).toContain('<robot name="a1">');
    expect(getInMemoryUrdfXml(data.remoteHandSource.urdf_url)).toContain(
      '<robot name="ability_hand">',
    );

    // All user customizations preserved!
    expect(result.spec.name).toBe('custom_a1_build');
    expect(result.spec.frames).toEqual(persistedSpec.frames);
    expect(result.spec.drivers).toEqual({ real: 'custom.a1:Driver' });
    expect(result.spec.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(result.spec.mounts[0]?.name).toBe('right_hand');
    expect(result.spec.mounts[0]?.parent).toBe('arm_socket');
    expect(result.spec.mounts[0]?.xyz).toEqual([0.05, -0.02, 0.03]);
    expect(result.spec.mounts[0]?.rpy_deg).toEqual([10, 20, 30]);
    expect(result.spec.mounts[0]?.rig.name).toBe('custom_hand');
    expect(result.spec.mounts[0]?.rig.frames).toEqual(persistedSpec.mounts[0]!.rig.frames);
    expect(result.spec.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');

    // Offline failure degrades gracefully without throwing
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const offlineFetch = makeMockFetch({ catalogData: data, failRemoteUrdf: true });
    const offlineLoader = new CatalogSpecLoader({
      fetchImpl: offlineFetch as unknown as typeof fetch,
    });
    const offlineResult = await rehydratePersistedRigSpec(persistedSpec, {
      catalog: { ...catalog, entries: structuredClone(data.catalog.entries) },
      catalogLoader: offlineLoader,
      fetchImpl: offlineFetch as unknown as typeof fetch,
    });
    expect(offlineResult.rehydratedCount).toBe(0);
    expect(offlineResult.warnings).toHaveLength(2);
    expect(offlineResult.spec.name).toBe('custom_a1_build');
    expect(offlineResult.spec.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');
  });

  it('detects explicit local API target rig without interfering with standard API catalog', () => {
    const data = makeMockCatalogData();
    const standardApiCatalog: LoadedCatalog = {
      source: 'api',
      baseUrl: 'http://localhost:8765/api/catalog/',
      entries: data.catalog.entries,
    };
    expect(resolveApiTargetEntry(standardApiCatalog)).toBeNull();

    const explicitTargetCatalog: LoadedCatalog = {
      source: 'api',
      baseUrl: 'http://localhost:8765/api/catalog/',
      target_rig: 'mid360',
      entries: data.catalog.entries,
    };
    expect(resolveApiTargetEntry(explicitTargetCatalog)?.id).toBe('mid360');

    const singleCustomApiCatalog: LoadedCatalog = {
      source: 'api',
      baseUrl: 'http://localhost:8765/api/catalog/',
      entries: [data.catalog.entries[1]!],
    };
    expect(resolveApiTargetEntry(singleCustomApiCatalog)?.id).toBe('go2_webrtc');
  });
});

describe('RibcageStudioApp localStorage persistence, restore precedence, and remote URDF reload (#400)', () => {
  afterEach(() => {
    window.localStorage.clear();
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('persists edits across catalog load, mount/unmount, custom frames, gizmo/inspector transforms, undo/redo, JSON import, and restores on fresh boot', async () => {
    const mockFetch = makeMockFetch();

    const root1 = document.createElement('div');
    document.body.appendChild(root1);
    const app1 = new RibcageStudioApp(root1, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync();

    // Untouched default startup does not write to localStorage
    expect(app1.getSpec()?.name).toBe('go2_mid360');
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();

    const app1Internal = app1 as unknown as {
      loadCatalogEntryAsBase: (entry: unknown) => Promise<void>;
      attachCatalogEntryById: (id: string, parent?: string) => Promise<void>;
      handleAddCustomFrame: (parent?: string) => void;
      handleCommitViewportTransform: (
        sel: { kind: 'mount'; name: string; mountPath: string[] },
        xyz: [number, number, number],
        rpy: [number, number, number],
      ) => void;
      handleLiveViewportTransform: (
        sel: { kind: 'frame'; name: string },
        xyz: [number, number, number],
        rpy: [number, number, number],
      ) => void;
      handleDeleteMount: (name: string, mountPath?: string[]) => Promise<void>;
      select: (sel: unknown) => void;
      catalog: LoadedCatalog;
    };

    // 1. Load Go2 from catalog -> persisted immediately
    const go2Entry = app1Internal.catalog.entries.find((e) => e.id === 'go2_webrtc')!;
    await app1Internal.loadCatalogEntryAsBase(go2Entry);
    await flushAsync();
    expect(loadPersistedRigBuild().status).toBe('ok');
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'go2',
    );

    // 2. Add custom TF frame + attach Mid-360 mount + gizmo commit transform
    app1Internal.handleAddCustomFrame('base');
    const customFrameName = app1.getSpec()!.frames[0]!.name;
    await app1Internal.attachCatalogEntryById('mid360', customFrameName);
    await flushAsync();
    const mountName = app1.getSpec()!.mounts[0]!.name;
    app1Internal.handleCommitViewportTransform(
      { kind: 'mount', name: mountName, mountPath: [mountName] },
      [0.12, -0.03, 0.25],
      [0, 30, 90],
    );

    // 3. Live debounced gizmo transform flushed on pagehide
    app1Internal.handleLiveViewportTransform(
      { kind: 'frame', name: customFrameName },
      [0.08, 0.02, 0.14],
      [0, 0, 45],
    );
    window.dispatchEvent(new Event('pagehide'));

    // 4. Undo & Redo persist immediately
    await app1.handleUndo();
    expect(app1.getSpec()!.mounts[0]!.xyz).not.toEqual([0.12, -0.03, 0.25]);
    const afterUndo = loadPersistedRigBuild();
    expect(afterUndo.status).toBe('ok');
    if (afterUndo.status === 'ok') {
      expect(afterUndo.build.spec.mounts[0]!.xyz).not.toEqual([0.12, -0.03, 0.25]);
    }

    await app1.handleRedo();
    const afterRedo = loadPersistedRigBuild();
    expect(afterRedo.status).toBe('ok');
    if (afterRedo.status === 'ok') {
      expect(afterRedo.build.spec.mounts[0]!.xyz).toEqual([0.12, -0.03, 0.25]);
      expect(afterRedo.build.spec.mounts[0]!.rpy_deg).toEqual([0, 30, 90]);
    }

    // 5. Inspector numeric input edit + blur flush
    app1Internal.select({ kind: 'frame', name: customFrameName });
    const xInput = root1.querySelector<HTMLInputElement>('input[data-axis-input="x"]')!;
    expect(xInput).not.toBeNull();
    xInput.value = '0.33';
    xInput.dispatchEvent(new Event('input', { bubbles: true }));
    xInput.dispatchEvent(new Event('change', { bubbles: true }));

    app1.destroy();
    root1.remove();

    // 6. Fresh StudioApp boots and restores exact saved build with toast
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const app2 = new RibcageStudioApp(root2, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync();

    expect(app2.getSpec()?.name).toBe('go2');
    expect(app2.getSpec()?.frames).toHaveLength(1);
    expect(app2.getSpec()?.frames[0]?.xyz[0]).toBeCloseTo(0.33, 4);
    expect(app2.getSpec()?.mounts).toHaveLength(1);
    expect(app2.getSpec()?.mounts[0]?.xyz).toEqual([0.12, -0.03, 0.25]);
    expect(app2.getSpec()?.mounts[0]?.rpy_deg).toEqual([0, 30, 90]);
    expect(root2.querySelector('.studio-toast')?.textContent).toContain('Restored last build: go2');

    // 7. JSON import persists immediately
    const importBtn = Array.from(root2.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Import .rig.json'),
    )!;
    importBtn.click();
    const area = root2.querySelector<HTMLTextAreaElement>('textarea.studio-code-area')!;
    const importedSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'imported_bot',
      root_link: 'root',
      base: {
        kind: 'primitives',
        links: ['root'],
        bodies: [{ link: 'root', shape: { kind: 'box', size: [0.2, 0.2, 0.2] } }],
      },
      frames: [],
      mounts: [],
    };
    area.value = JSON.stringify(importedSpec);
    const loadImportBtn = Array.from(root2.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Validate & Load'),
    )!;
    loadImportBtn.click();
    await flushAsync();
    expect(app2.getSpec()?.name).toBe('imported_bot');
    const persistedImported = loadPersistedRigBuild();
    expect(persistedImported.status).toBe('ok');
    if (persistedImported.status === 'ok') {
      expect(persistedImported.build.spec.name).toBe('imported_bot');
    }

    // 8. Clearing canvas (deleting root rig) removes localStorage key
    const app2Internal = app2 as unknown as { handleClearRootRig: () => void };
    app2Internal.handleClearRootRig();
    expect(app2.getSpec()).toBeNull();
    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();

    app2.destroy();
    root2.remove();
  });

  it('honors explicit overrides (initialSpec, initialRigUrl, initialRigId, initialPreset, local API target) without clobbering saved build until user edits', async () => {
    const data = makeMockCatalogData();
    const savedSpec = structuredClone(data.specs['go2_webrtc.rig.json']!);
    savedSpec.name = 'saved_user_rig';
    savedSpec.frames.push({
      name: 'keep_me',
      parent: 'base',
      xyz: [0.1, 0.2, 0.3],
      rpy_deg: [0, 0, 0],
    });
    savePersistedRigBuild(savedSpec);

    const overrideSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'override_inline',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [{ link: 'base', shape: { kind: 'box', size: [0.2, 0.2, 0.2] } }],
      },
      frames: [],
      mounts: [],
    };
    const mockFetch = makeMockFetch({
      catalogData: data,
      extraSpecs: { 'custom.rig.json': { ...overrideSpec, name: 'override_url' } },
    });

    // a) initialSpec override
    const r1 = document.createElement('div');
    document.body.appendChild(r1);
    const a1 = new RibcageStudioApp(r1, {
      initialSpec: overrideSpec,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(a1.getSpec()?.name).toBe('override_inline');
    // Saved build is untouched!
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );
    window.dispatchEvent(new Event('pagehide'));
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );
    a1.destroy();
    r1.remove();

    // b) initialRigUrl (?spec=) override
    const r2 = document.createElement('div');
    document.body.appendChild(r2);
    const a2 = new RibcageStudioApp(r2, {
      initialRigUrl: 'custom.rig.json',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(a2.getSpec()?.name).toBe('override_url');
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );
    a2.destroy();
    r2.remove();

    // c) initialRigId (?rig=) override
    const r3 = document.createElement('div');
    document.body.appendChild(r3);
    const a3 = new RibcageStudioApp(r3, {
      initialRigId: 'mid360',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(a3.getSpec()?.name).toBe('mid360');
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );
    a3.destroy();
    r3.remove();

    // d) initialPreset (?preset=go2_demo) override
    const r4 = document.createElement('div');
    document.body.appendChild(r4);
    const a4 = new RibcageStudioApp(r4, {
      initialPreset: 'go2_demo',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(a4.getSpec()?.mounts.some((m) => m.name === 'lidar')).toBe(true);
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );
    a4.destroy();
    r4.remove();

    // e) local API custom target rig (`ribcage studio <path>`) override
    const apiFetch = makeMockFetch({
      catalogData: data,
      apiCatalogDoc: {
        schema_version: 'rig.spec.v1',
        target_rig: 'mid360',
        entries: data.catalog.entries,
      },
    });
    const r5 = document.createElement('div');
    document.body.appendChild(r5);
    const a5 = new RibcageStudioApp(r5, {
      fetchImpl: apiFetch as unknown as typeof fetch,
    });
    await flushAsync();
    expect(a5.getSpec()?.name).toBe('mid360');
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'saved_user_rig',
    );

    // Once user edits the override build, localStorage updates to the edited build
    const a5Internal = a5 as unknown as { handleAddCustomFrame: (p?: string) => void };
    a5Internal.handleAddCustomFrame('mid360_base');
    expect((loadPersistedRigBuild() as { status: 'ok'; build: { spec: RigSpec } }).build.spec.name).toBe(
      'mid360',
    );
    a5.destroy();
    r5.remove();
  });

  it('clears corrupted localStorage on startup and falls back gracefully to default rig', async () => {
    window.localStorage.setItem(LAST_BUILD_STORAGE_KEY, '{not valid json!!!');
    const mockFetch = makeMockFetch();

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync();

    expect(window.localStorage.getItem(LAST_BUILD_STORAGE_KEY)).toBeNull();
    expect(app.getSpec()?.name).toBe('go2_mid360');
    app.destroy();
    root.remove();
  });

  it('re-hydrates remote urdf-mem:// robots (root + mounted sub-rig) end-to-end across StudioApp reload and survives offline failure', async () => {
    const data = makeMockCatalogData();
    const mockFetch = makeMockFetch({ catalogData: data });

    // Session 1: Load remote URDF root (`robot_a1`) and attach remote URDF sub-rig (`robot_ability_hand`)
    const root1 = document.createElement('div');
    document.body.appendChild(root1);
    const app1 = new RibcageStudioApp(root1, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync();

    const app1Internal = app1 as unknown as {
      loadCatalogEntryAsBase: (entry: unknown) => Promise<void>;
      attachCatalogEntryById: (id: string, parent?: string) => Promise<void>;
      handleAddCustomFrame: (parent?: string) => void;
      catalog: LoadedCatalog;
    };
    const a1Entry = app1Internal.catalog.entries.find((e) => e.id === 'robot_a1')!;
    await app1Internal.loadCatalogEntryAsBase(a1Entry);
    await flushAsync();
    app1Internal.handleAddCustomFrame('trunk');
    await app1Internal.attachCatalogEntryById('robot_ability_hand', 'trunk_mount');
    await flushAsync();

    expect(app1.getSpec()?.assets?.glb).toBe('urdf-mem://robot_a1');
    expect(app1.getSpec()?.mounts[0]?.rig.assets?.glb).toBe('urdf-mem://robot_ability_hand');

    app1.destroy();
    root1.remove();

    // Simulate page reload: wipe in-memory Three.js & URDF XML registries completely
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeUndefined();
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeUndefined();

    // Session 2 (online): StudioApp restores build & re-hydrates both remote URDF models
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const app2 = new RibcageStudioApp(root2, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync(20);

    expect(app2.getSpec()?.name).toBe('a1');
    expect(app2.getSpec()?.frames.some((f) => f.name === 'trunk_mount')).toBe(true);
    expect(app2.getSpec()?.mounts).toHaveLength(1);
    expect(app2.getSpec()?.mounts[0]?.parent).toBe('trunk_mount');
    expect(getInMemoryRigModel('urdf-mem://robot_a1')).toBeInstanceOf(THREE.Object3D);
    expect(getInMemoryRigModel('urdf-mem://robot_ability_hand')).toBeInstanceOf(THREE.Object3D);
    expect(root2.querySelector('.studio-toast')?.textContent).toContain('Restored last build: a1');

    app2.destroy();
    root2.remove();

    // Session 3 (offline): Remote URDF fetch fails -> Studio still loads with clear non-fatal notice
    clearInMemoryRigModel();
    clearInMemoryUrdfXml();
    const offlineFetch = makeMockFetch({ catalogData: data, failRemoteUrdf: true });
    const root3 = document.createElement('div');
    document.body.appendChild(root3);
    const app3 = new RibcageStudioApp(root3, {
      fetchImpl: offlineFetch as unknown as typeof fetch,
    });
    await flushAsync(20);

    expect(app3.getSpec()?.name).toBe('a1');
    expect(app3.getSpec()?.mounts).toHaveLength(1);
    expect(root3.querySelector('.studio-toast')?.textContent).toContain('offline URDF unavailable');
    app3.destroy();
    root3.remove();
  });

  it('survives localStorage QuotaExceededError / SecurityError inside StudioApp without crashing', async () => {
    const mockFetch = makeMockFetch();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError');
    });

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { fetchImpl: mockFetch as unknown as typeof fetch });
    await flushAsync();

    expect(app.getSpec()?.name).toBe('go2_mid360');
    const appInternal = app as unknown as {
      handleAddCustomFrame: (p?: string) => void;
      handleClearRootRig: () => void;
    };
    expect(() => appInternal.handleAddCustomFrame('base')).not.toThrow();
    expect(() => appInternal.handleClearRootRig()).not.toThrow();
    expect(app.getSpec()).toBeNull();

    app.destroy();
    root.remove();
  });
});
