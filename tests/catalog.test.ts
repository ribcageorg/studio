import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import { resolveAssetUrl } from '../src/spec/loader';
import {
  BUILT_IN_FIDUCIAL_ENTRIES,
  CatalogSpecLoader,
  computeCatalogCategoryPills,
  fetchStudioCatalog,
  filterCatalogEntries,
  formatCatalogEntryStats,
  formatCatalogEntryTierBadge,
  formatCatalogMakerDof,
  isAttachableCatalogEntry,
  isBundledCatalogEntry,
  isSensorOrPayloadCategory,
  loadCatalogEntrySpec,
  markCatalogEntryReady,
  matchesCatalogSearch,
  normalizeCatalogCategory,
  normalizeCatalogTargetUrl,
  resolveCatalogEntryUrdfAssets,
  resolveConfiguredCatalogUrl,
  sortCatalogEntries,
  type CatalogEntry,
  type LoadedCatalog,
} from '../src/studio/catalog';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { STUDIO_CATALOG_MIME } from '../src/studio/StudioViewport';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadStarterCatalogEntries(): CatalogEntry[] {
  const doc = JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
  ) as { entries: CatalogEntry[] };
  return doc.entries;
}

function makeMinimalRigSpec(name: string, rootLink = 'base', linkCount = 4): RigSpec {
  const links = Array.from({ length: linkCount }, (_, i) => (i === 0 ? rootLink : `link_${i}`));
  return {
    schema_version: 'rig.spec.v1',
    name,
    base: { kind: 'catalog', robot: name },
    root_link: rootLink,
    links,
    frames: [],
    mounts: [],
    assets: {
      glb: `/api/meshes/${name}.glb`,
      coordinate_system: 'gltf_y_up',
      link_nodes: links,
      source_hash: 'a'.repeat(64),
    },
  };
}

function flushAsync(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Catalog search, category taxonomy, attachable rules, and metadata formatting', () => {
  const starterEntries = loadStarterCatalogEntries();

  it('matches single and multi-token AND queries across title, id, maker, tags, category, dof, and description', () => {
    const go2 = starterEntries.find((e) => e.id === 'go2_webrtc')!;
    const gripper = starterEntries.find((e) => e.id === 'robotiq_2f85')!;
    const piper = starterEntries.find((e) => e.id === 'piper')!;
    const cf2 = starterEntries.find((e) => e.id === 'cf2')!;

    expect(matchesCatalogSearch(go2, '')).toBe(true);
    expect(matchesCatalogSearch(go2, '   ')).toBe(true);
    expect(matchesCatalogSearch(go2, 'unitree')).toBe(true);
    expect(matchesCatalogSearch(go2, 'UNITREE webrtc 12')).toBe(true);
    expect(matchesCatalogSearch(go2, 'unitree dds')).toBe(false);
    expect(matchesCatalogSearch(go2, 'go2_webrtc')).toBe(true);

    expect(matchesCatalogSearch(gripper, 'robotiq gripper')).toBe(true);
    expect(matchesCatalogSearch(gripper, 'end_effector hand')).toBe(true);
    expect(matchesCatalogSearch(gripper, 'robotiq quadruped')).toBe(false);

    expect(matchesCatalogSearch(piper, 'agilex 6-dof')).toBe(true);
    expect(matchesCatalogSearch(cf2, 'bitcraze quadrotor')).toBe(true);
  });

  it('computes category pills and live match counts across the full 115+ catalog and current search query', () => {
    const bundledEntries = starterEntries.filter((e) => !e.lazy);
    const lazyEntries = starterEntries.filter((e) => Boolean(e.lazy));
    expect(starterEntries.length).toBeGreaterThanOrEqual(110);
    expect(bundledEntries.length).toBe(19);
    expect(lazyEntries.length).toBeGreaterThanOrEqual(95);

    const allPills = computeCatalogCategoryPills(starterEntries, '');
    const byKey = new Map(allPills.map((p) => [p.key, p]));

    expect(allPills.map((p) => p.key)).toEqual([
      'all',
      'quadruped',
      'humanoid',
      'arm',
      'hand',
      'sensor',
      'drone',
      'mobile',
      'other',
      'composed',
    ]);
    expect(byKey.get('all')?.count).toBe(starterEntries.length);
    const summedCategories = allPills
      .filter((p) => p.key !== 'all')
      .reduce((acc, p) => acc + p.count, 0);
    expect(summedCategories).toBe(starterEntries.length);
    expect(byKey.get('quadruped')!.count).toBeGreaterThanOrEqual(10);
    expect(byKey.get('humanoid')!.count).toBeGreaterThanOrEqual(30);
    expect(byKey.get('arm')!.count).toBeGreaterThanOrEqual(20);
    expect(byKey.get('hand')!.count).toBeGreaterThanOrEqual(5);
    expect(byKey.get('sensor')!.count).toBe(7);
    expect(byKey.get('drone')!.count).toBeGreaterThanOrEqual(2);
    expect(byKey.get('mobile')!.count).toBeGreaterThanOrEqual(10);
    expect(byKey.get('other')!.count).toBe(1);
    expect(byKey.get('composed')!.count).toBe(1);

    // Search "unitree" narrows live counts across categories
    const unitreePills = computeCatalogCategoryPills(starterEntries, 'unitree');
    const uByKey = new Map(unitreePills.map((p) => [p.key, p]));
    expect(uByKey.get('all')!.count).toBeGreaterThanOrEqual(5);
    expect(uByKey.get('quadruped')!.count).toBeGreaterThanOrEqual(2);
    expect(uByKey.get('humanoid')!.count).toBeGreaterThanOrEqual(1);
    expect(uByKey.get('arm')!.count).toBeGreaterThanOrEqual(1);
    expect(uByKey.get('composed')!.count).toBe(1);
    expect(uByKey.get('sensor')!.count).toBe(0);
    expect(uByKey.get('other')!.count).toBe(0);

    // Multi-token search across title, maker, tags, category, python_attr, and DoF
    expect(filterCatalogEntries(starterEntries, { query: 'anymal' }).length).toBeGreaterThanOrEqual(3);
    expect(filterCatalogEntries(starterEntries, { query: 'allegro' }).length).toBeGreaterThanOrEqual(1);
    expect(filterCatalogEntries(starterEntries, { query: 'boston' }).length).toBeGreaterThanOrEqual(1);
    expect(filterCatalogEntries(starterEntries, { query: 'h1' }).length).toBeGreaterThanOrEqual(1);
    expect(
      filterCatalogEntries(starterEntries, { query: 'robots.anymal_c' }).map((e) => e.python_attr),
    ).toContain('anymal_c');
    expect(
      filterCatalogEntries(starterEntries, { query: 'humanoid' }).length,
    ).toBeGreaterThanOrEqual(30);

    // Filtering keeps bundled starters cleanly sorted above on-demand library robots
    const allFiltered = filterCatalogEntries(starterEntries);
    const firstLazyIdx = allFiltered.findIndex((e) => !isBundledCatalogEntry(e));
    expect(firstLazyIdx).toBe(19);
    expect(allFiltered.slice(0, firstLazyIdx).every((e) => isBundledCatalogEntry(e))).toBe(true);
    expect(allFiltered.slice(firstLazyIdx).every((e) => !isBundledCatalogEntry(e))).toBe(true);

    // Filtering by category + search returns exact subset with bundled starters first
    expect(
      filterCatalogEntries(starterEntries, { query: 'unitree', category: 'arm' }).map((e) => e.id),
    ).toContain('z1');
    expect(
      filterCatalogEntries(starterEntries, { category: 'hand' })[0]?.id,
    ).toBe('robotiq_2f85');
    expect(filterCatalogEntries(starterEntries, { category: 'other' }).map((e) => e.id)).toEqual([
      'go2_compute',
    ]);
    expect(
      filterCatalogEntries(starterEntries, { category: 'composed' }).map((e) => e.id),
    ).toEqual(['go2_webrtc_mid360']);

    // Go2 Compute is bundled with category "other", attachable: true, and lidar_mount TF frame
    const go2Compute = starterEntries.find((e) => e.id === 'go2_compute')!;
    expect(go2Compute).toBeDefined();
    expect(go2Compute.category).toBe('other');
    expect(go2Compute.attachable).toBe(true);
    expect(isAttachableCatalogEntry(go2Compute)).toBe(true);
    const go2ComputeSpec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'go2_compute.rig.json'), 'utf-8'),
    ) as RigSpec;
    expect(go2ComputeSpec.root_link).toBe('go2_compute_base');
    expect(go2ComputeSpec.links).toContain('lidar_mount');
  });

  it('normalizes category aliases and omits Composed pill when no composed entries exist', () => {
    expect(normalizeCatalogCategory('gripper')).toBe('hand');
    expect(normalizeCatalogCategory('end_effector')).toBe('hand');
    expect(normalizeCatalogCategory('lidar')).toBe('sensor');
    expect(normalizeCatalogCategory('camera')).toBe('sensor');
    expect(normalizeCatalogCategory('quadrotor')).toBe('drone');
    expect(normalizeCatalogCategory('wheeled')).toBe('mobile');
    expect(normalizeCatalogCategory('accessory')).toBe('other');
    expect(normalizeCatalogCategory('compute')).toBe('other');
    expect(normalizeCatalogCategory('bracket')).toBe('other');
    expect(normalizeCatalogCategory('cage')).toBe('other');

    const subset = starterEntries.filter((e) => e.category !== 'composed');
    const pills = computeCatalogCategoryPills(subset);
    expect(pills.some((p) => p.key === 'composed')).toBe(false);
    expect(pills.map((p) => p.key)).toEqual([
      'all',
      'quadruped',
      'humanoid',
      'arm',
      'hand',
      'sensor',
      'drone',
      'mobile',
      'other',
    ]);
  });

  it('respects explicit attachable flags first and classifies hand/gripper/sensor/arm as attachable', () => {
    expect(isSensorOrPayloadCategory('hand')).toBe(true);
    expect(isSensorOrPayloadCategory('gripper')).toBe(true);
    expect(isSensorOrPayloadCategory('sensor')).toBe(true);
    expect(isSensorOrPayloadCategory('arm')).toBe(true);
    expect(isSensorOrPayloadCategory('quadruped')).toBe(false);

    const baseEntry: CatalogEntry = {
      id: 'custom_arm',
      title: 'Custom Arm',
      category: 'arm',
      description: 'Test',
      spec: 'custom_arm.rig.json',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
    };
    expect(isAttachableCatalogEntry(baseEntry)).toBe(true);
    // Explicit attachable: false overrides category heuristic
    expect(isAttachableCatalogEntry({ ...baseEntry, attachable: false })).toBe(false);
    // Explicit attachable: true overrides non-attachable category
    expect(
      isAttachableCatalogEntry({ ...baseEntry, category: 'quadruped', attachable: true }),
    ).toBe(true);
    // Tag fallback detects end_effector
    expect(
      isAttachableCatalogEntry({
        ...baseEntry,
        category: 'other',
        tags: ['end_effector'],
      }),
    ).toBe(true);
  });

  it('formats maker/DoF badges (omitting 0 DoF and null) and ON-DEMAND stats for lazy entries', () => {
    expect(formatCatalogMakerDof({ maker: 'UNITREE Robotics', dof: 12 })).toEqual({
      maker: 'UNITREE Robotics',
      dofLabel: '12 DoF',
    });
    expect(formatCatalogMakerDof({ maker: 'Bitcraze', dof: 0 })).toEqual({
      maker: 'Bitcraze',
      dofLabel: null,
    });
    expect(formatCatalogMakerDof({ maker: 'Robotiq', dof: null })).toEqual({
      maker: 'Robotiq',
      dofLabel: null,
    });

    expect(
      formatCatalogEntryStats({ glb_bytes: 0, link_count: 0, lazy: true, cached: false }),
    ).toEqual({ text: 'ON-DEMAND', isOnDemand: true });
    expect(
      formatCatalogEntryStats({ glb_bytes: 0, link_count: 0, lazy: true, cached: true }),
    ).toEqual({ text: 'ON-DEMAND · CACHED', isOnDemand: true });
    expect(
      formatCatalogEntryStats({ glb_bytes: 0, link_count: 14, lazy: false, cached: true }),
    ).toEqual({ text: 'READY · 14L', isOnDemand: false });
    expect(
      formatCatalogEntryStats({ glb_bytes: 91708, link_count: 2, lazy: false, cached: true }),
    ).toEqual({ text: '89.6 KiB · 2L', isOnDemand: false });
  });
});

describe('CatalogSpecLoader lazy fetch, deduplication, caching & error extraction', () => {
  it('deduplicates concurrent in-flight loads, caches client-side, marks ready, and uses canonical spec', async () => {
    const spotSpec = makeMinimalRigSpec('spot', 'body', 19);
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const entry: CatalogEntry = {
      id: 'spot',
      title: 'Boston Dynamics Spot',
      category: 'quadruped',
      description: 'Spot quadruped',
      spec: '/api/specs/spot.rig.json',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      maker: 'Boston Dynamics',
      dof: 12,
      lazy: true,
      cached: false,
      default_name: 'spot',
      accepts_name: true,
      python_preset: 'robots.spot:Spot',
      python_import: 'from robots.spot import Spot',
    };

    const catalog: LoadedCatalog = {
      source: 'api',
      baseUrl: 'http://localhost:8765/api/catalog/',
      entries: [entry],
    };

    const loader = new CatalogSpecLoader({ fetchImpl: fetchMock as unknown as typeof fetch });

    // Launch two concurrent loads (e.g. double-click) -> only ONE network request
    const p1 = loader.load(catalog, entry);
    const p2 = loader.load(catalog, entry);
    expect(loader.isLoading('spot')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(
      new Response(JSON.stringify(spotSpec), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.name).toBe('spot');
    expect(r2.name).toBe('spot');
    expect(r1).not.toBe(r2); // isolated clones
    expect(loader.isLoading('spot')).toBe(false);
    expect(loader.hasCached('spot')).toBe(true);

    // Entry was transitioned to ready/cached with live link count
    expect(entry.lazy).toBe(false);
    expect(entry.cached).toBe(true);
    expect(entry.link_count).toBe(19);

    // Third load hits client-side cache with zero additional fetches
    const r3 = await loader.load(catalog, entry);
    expect(r3.name).toBe('spot');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('extracts clean server JSON { error } payloads on HTTP 502 without corrupting cache or entry state', async () => {
    let shouldFail = true;
    const spotSpec = makeMinimalRigSpec('spot', 'body', 12);
    const fetchMock = vi.fn(async () => {
      if (shouldFail) {
        return new Response(
          JSON.stringify({
            error: 'Failed to load Boston Dynamics Spot (spot): network offline',
          }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(spotSpec), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const entry: CatalogEntry = {
      id: 'spot',
      title: 'Boston Dynamics Spot',
      category: 'quadruped',
      description: 'Spot quadruped',
      spec: '/api/specs/spot.rig.json',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      lazy: true,
      cached: false,
    };

    const catalog: LoadedCatalog = {
      source: 'api',
      baseUrl: 'http://localhost:8765/api/catalog/',
      entries: [entry],
    };

    await expect(
      loadCatalogEntrySpec(catalog, entry, { fetchImpl: fetchMock as unknown as typeof fetch }),
    ).rejects.toThrow('Failed to load Boston Dynamics Spot (spot): network offline');

    const loader = new CatalogSpecLoader({ fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(loader.load(catalog, entry)).rejects.toThrow(
      'Failed to load Boston Dynamics Spot (spot): network offline',
    );
    expect(loader.hasCached('spot')).toBe(false);
    expect(loader.isLoading('spot')).toBe(false);
    expect(entry.lazy).toBe(true);
    expect(entry.cached).toBe(false);

    // Subsequent retry succeeds cleanly
    shouldFail = false;
    const loaded = await loader.load(catalog, entry);
    expect(loaded.name).toBe('spot');
    expect(entry.lazy).toBe(false);
    expect(entry.cached).toBe(true);
    expect(markCatalogEntryReady(entry, loaded).link_count).toBe(12);
  });
});

describe('RibcageStudioApp searchable/filterable Catalog sidebar & lazy fetch UX', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps search input mounted and focused across typing, pill clicks, lazy fetch, and handles 502 errors cleanly', async () => {
    const go2Spec = makeMinimalRigSpec('go2', 'base', 6);
    const lazySpotSpec = makeMinimalRigSpec('spot', 'body', 16);
    const gripperSpec = makeMinimalRigSpec('robotiq_2f85', 'base_link', 9);

    const mockCatalog = {
      schema_version: 'rig.spec.v1',
      entries: [
        {
          id: 'go2_webrtc',
          title: 'Unitree Go2 (WebRTC)',
          category: 'quadruped',
          description: 'Stock Go2 quadruped',
          spec: '/api/specs/go2_webrtc.rig.json',
          glb: '/api/meshes/go2.glb',
          glb_bytes: 623832,
          source_hash: 'a'.repeat(64),
          link_count: 6,
          mount_count: 0,
          maker: 'UNITREE Robotics',
          dof: 12,
          tags: ['quadruped', 'webrtc'],
          attachable: false,
          lazy: false,
          cached: true,
        },
        {
          id: 'robotiq_2f85',
          title: 'Robotiq 2F-85',
          category: 'hand',
          description: '2-finger adaptive gripper',
          spec: '/api/specs/robotiq_2f85.rig.json',
          glb: '/api/meshes/robotiq_2f85.glb',
          glb_bytes: 245232,
          source_hash: 'b'.repeat(64),
          link_count: 9,
          mount_count: 0,
          maker: 'Robotiq',
          dof: null,
          tags: ['end_effector', 'gripper'],
          attachable: true,
          lazy: false,
          cached: true,
        },
        {
          id: 'spot',
          title: 'Boston Dynamics Spot',
          category: 'quadruped',
          description: 'Lazy quadruped robot',
          spec: '/api/specs/spot.rig.json',
          glb: '',
          glb_bytes: 0,
          source_hash: '',
          link_count: 0,
          mount_count: 0,
          maker: 'Boston Dynamics',
          dof: 12,
          tags: ['quadruped'],
          attachable: false,
          lazy: true,
          cached: false,
        },
        {
          id: 'broken_bot',
          title: 'Offline Humanoid',
          category: 'humanoid',
          description: 'Fails with HTTP 502',
          spec: '/api/specs/broken_bot.rig.json',
          glb: '',
          glb_bytes: 0,
          source_hash: '',
          link_count: 0,
          mount_count: 0,
          maker: 'Acme Robotics',
          dof: 24,
          tags: ['humanoid'],
          attachable: false,
          lazy: true,
          cached: false,
        },
      ],
    };

    let resolveSpot!: (res: Response) => void;
    let markSpotStarted!: () => void;
    const spotStarted = new Promise<void>((r) => {
      markSpotStarted = r;
    });
    let spotFetches = 0;
    let brokenFetches = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/catalog') || url.endsWith('catalog.json')) {
          return new Response(JSON.stringify(mockCatalog), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('go2_webrtc.rig.json')) {
          return new Response(JSON.stringify(go2Spec), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('robotiq_2f85.rig.json')) {
          return new Response(JSON.stringify(gripperSpec), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('spot.rig.json')) {
          spotFetches += 1;
          return new Promise<Response>((resolve) => {
            resolveSpot = resolve;
            markSpotStarted();
          });
        }
        if (url.endsWith('broken_bot.rig.json')) {
          brokenFetches += 1;
          return new Response(
            JSON.stringify({
              error: 'Failed to load Offline Humanoid (broken_bot): GitHub unreachable',
            }),
            { status: 502, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, { initialRigId: 'go2_webrtc' });
    await flushAsync(40);

    expect(app.getSpec()?.name).toBe('go2');

    // Search input exists and stays identical DOM node + focused across typing
    const searchInput = root.querySelector<HTMLInputElement>('[data-catalog-search]')!;
    expect(searchInput).not.toBeNull();
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    searchInput.value = 'spot';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelector<HTMLInputElement>('[data-catalog-search]')).toBe(searchInput);
    expect(document.activeElement).toBe(searchInput);

    const visibleCards = root.querySelectorAll('.studio-catalog-card');
    expect(visibleCards.length).toBe(1);
    expect(visibleCards[0]!.getAttribute('data-catalog-id')).toBe('spot');
    expect(visibleCards[0]!.textContent).toContain('ON-DEMAND');
    expect(visibleCards[0]!.textContent).toContain('Boston Dynamics');
    expect(visibleCards[0]!.textContent).toContain('12 DoF');

    // Dragstart on a lazy entry must NOT prematurely fire a fetch
    const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dragEvent, 'dataTransfer', {
      value: { setData: vi.fn(), effectAllowed: '' },
    });
    visibleCards[0]!.dispatchEvent(dragEvent);
    expect(spotFetches).toBe(0);

    // Click Load Base on lazy Spot -> shows non-blocking loading banner & card loading state,
    // keeps existing Go2 scene intact until resolution, and keeps searchInput focused!
    const loadBtn = visibleCards[0]!.querySelector<HTMLButtonElement>('button')!;
    loadBtn.click();
    await spotStarted;

    expect(spotFetches).toBe(1);
    expect(app.getSpec()?.name).toBe('go2'); // scene not wiped while fetching
    const banner = root.querySelector<HTMLElement>('[data-loading-banner]')!;
    expect(banner.classList.contains('is-visible')).toBe(true);
    expect(banner.textContent).toContain('Fetching Boston Dynamics Spot');
    expect(banner.textContent).not.toContain('decimating');
    expect(
      root.querySelector('[data-catalog-id="spot"]')?.classList.contains('is-loading'),
    ).toBe(true);
    expect(root.querySelector<HTMLInputElement>('[data-catalog-search]')).toBe(searchInput);

    // Resolve lazy Spot fetch -> scene updates, banner hides, card transitions to READY · 16L
    resolveSpot(
      new Response(JSON.stringify(lazySpotSpec), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await flushAsync(40);

    expect(app.getSpec()?.name).toBe('spot');
    expect(banner.classList.contains('is-visible')).toBe(false);
    const updatedSpotCard = root.querySelector('[data-catalog-id="spot"]')!;
    expect(updatedSpotCard.textContent).toContain('READY · 16L');
    expect(updatedSpotCard.textContent).not.toContain('ON-DEMAND');
    expect(root.querySelector<HTMLInputElement>('[data-catalog-search]')).toBe(searchInput);

    // Clear search button resets query and keeps focus
    const clearBtn = root.querySelector<HTMLButtonElement>('[data-catalog-search-clear]')!;
    clearBtn.click();
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);
    expect(root.querySelectorAll('.studio-catalog-card').length).toBe(
      4 + BUILT_IN_FIDUCIAL_ENTRIES.length,
    );

    // Click Hand category pill -> filters to Robotiq 2F-85
    const handPill = root.querySelector<HTMLButtonElement>('[data-catalog-category="hand"]')!;
    expect(handPill.textContent).toContain('1');
    handPill.click();
    expect(root.querySelectorAll('.studio-catalog-card').length).toBe(1);
    expect(root.querySelector('.studio-catalog-card')?.getAttribute('data-catalog-id')).toBe(
      'robotiq_2f85',
    );

    // Search with zero matches -> shows empty state + Reset filters button
    searchInput.value = 'nonexistent-xyz';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelector('[data-catalog-empty]')).not.toBeNull();
    const resetBtn = root.querySelector<HTMLButtonElement>(
      '[data-action="reset-catalog-filters"]',
    )!;
    resetBtn.click();
    expect(searchInput.value).toBe('');
    expect(root.querySelectorAll('.studio-catalog-card').length).toBe(
      4 + BUILT_IN_FIDUCIAL_ENTRIES.length,
    );

    // Loading a failing lazy robot (HTTP 502) surfaces server error in toast & leaves Spot intact!
    const brokenCard = root.querySelector('[data-catalog-id="broken_bot"]')!;
    const brokenLoadBtn = brokenCard.querySelector<HTMLButtonElement>('button')!;
    brokenLoadBtn.click();
    await flushAsync(40);

    expect(brokenFetches).toBe(1);
    expect(app.getSpec()?.name).toBe('spot'); // existing 3D scene completely intact!
    const toast = root.querySelector<HTMLElement>('.studio-toast')!;
    expect(toast.classList.contains('is-visible')).toBe(true);
    expect(toast.classList.contains('is-error')).toBe(true);
    expect(toast.textContent).toContain('GitHub unreachable');

    // Dropping a lazy robot onto viewport triggers attach cleanly
    const viewportStage = root.querySelector<HTMLElement>('.studio-viewport-stage')!;
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        getData: (mime: string) => (mime === STUDIO_CATALOG_MIME ? 'robotiq_2f85' : ''),
        types: [STUDIO_CATALOG_MIME],
      },
    });
    viewportStage.dispatchEvent(dropEvent);
    await flushAsync(40);
    expect(app.getSpec()?.mounts.length).toBe(1);

    app.destroy();
  });

  it('resolves ?catalog=<url>, VITE_CATALOG_URL, and relative urdf / urdf_meshes / urdf_manifest URLs cleanly', async () => {
    expect(normalizeCatalogTargetUrl('https://cdn.example.com/catalog')).toBe(
      'https://cdn.example.com/catalog/catalog.json',
    );
    expect(normalizeCatalogTargetUrl('https://cdn.example.com/catalog/')).toBe(
      'https://cdn.example.com/catalog/catalog.json',
    );
    expect(normalizeCatalogTargetUrl('https://cdn.example.com/catalog/catalog.json')).toBe(
      'https://cdn.example.com/catalog/catalog.json',
    );
    expect(normalizeCatalogTargetUrl('https://cdn.example.com/catalog?v=2')).toBe(
      'https://cdn.example.com/catalog/catalog.json?v=2',
    );

    // Precedence: ?catalog= overrides envCatalogUrl
    expect(
      resolveConfiguredCatalogUrl({
        locationSearch: '?theme=dark&catalog=https://r2.example.com/v1',
        envCatalogUrl: 'https://env.example.com/catalog/',
      }),
    ).toBe('https://r2.example.com/v1/catalog.json');

    expect(
      resolveConfiguredCatalogUrl({
        locationSearch: '?theme=dark',
        envCatalogUrl: 'https://env.example.com/catalog/',
      }),
    ).toBe('https://env.example.com/catalog/catalog.json');

    expect(
      resolveConfiguredCatalogUrl({
        locationSearch: '',
        envCatalogUrl: '',
      }),
    ).toBeNull();

    const requestedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === 'https://cdn.example.com/studio-assets/catalog.json') {
        return new Response(
          JSON.stringify({
            schema_version: 'rig.spec.v1',
            entries: [
              {
                id: 'go2',
                title: 'Unitree Go2',
                category: 'quadruped',
                description: 'Go2 remote entry',
                spec: 'specs/go2.rig.json',
                glb: 'glb/go2.glb',
                glb_bytes: 512000,
                source_hash: 'a'.repeat(64),
                link_count: 12,
                mount_count: 0,
                urdf: 'urdf/go2.urdf',
                urdf_meshes: {
                  'package://go2/meshes/base.dae': 'meshes/go2/base.dae',
                },
                urdf_manifest: 'manifests/go2.json',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'https://cdn.example.com/studio-assets/specs/go2.rig.json') {
        return new Response(JSON.stringify(makeMinimalRigSpec('go2', 'base', 3)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const loaded = await fetchStudioCatalog({
      fetchImpl: mockFetch as unknown as typeof fetch,
      locationSearch: '?catalog=https://cdn.example.com/studio-assets',
      envCatalogUrl: 'https://ignored.example.com/catalog/',
    });

    expect(loaded.source).toBe('remote');
    expect(requestedUrls).toEqual(['https://cdn.example.com/studio-assets/catalog.json']);
    expect(loaded.entries[0]?.urdf).toBe('https://cdn.example.com/studio-assets/urdf/go2.urdf');
    expect(loaded.entries[0]?.urdf_meshes).toEqual({
      'package://go2/meshes/base.dae':
        'https://cdn.example.com/studio-assets/meshes/go2/base.dae',
    });
    expect(loaded.entries[0]?.urdf_manifest).toBe(
      'https://cdn.example.com/studio-assets/manifests/go2.json',
    );

    const spec = await loadCatalogEntrySpec(loaded, loaded.entries[0]!, {
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(spec.assets?.urdf).toBe('https://cdn.example.com/studio-assets/urdf/go2.urdf');
    expect(spec.assets?.urdf_meshes).toEqual({
      'package://go2/meshes/base.dae':
        'https://cdn.example.com/studio-assets/meshes/go2/base.dae',
    });
    expect(spec.assets?.urdf_manifest).toBe(
      'https://cdn.example.com/studio-assets/manifests/go2.json',
    );
  });

  it('preserves absolute HTTPS/HTTP CDN urdf_meshes URLs verbatim while resolving relative and /api paths (#382)', async () => {
    const cdnBaseDae =
      'https://raw.githubusercontent.com/unitreerobotics/unitree_ros/0123456789abcdef0123456789abcdef01234567/robots/go2_description/dae/base.dae';
    const httpMirrorStl = 'http://meshes.example.org/robots/go2/hip.STL?raw=1';
    const apiMesh = '/api/urdf-meshes/custom/bracket.stl';
    const relMesh = 'urdf_meshes/go2_compute/meshes/go2_compute.glb';

    for (const baseUrl of [
      './catalog/catalog.json',
      'http://localhost:5173/catalog/catalog.json',
      'https://studio.ribcage.dev/app/catalog/catalog.json',
    ]) {
      expect(resolveAssetUrl(cdnBaseDae, baseUrl)).toBe(cdnBaseDae);
      expect(resolveAssetUrl(httpMirrorStl, baseUrl)).toBe(httpMirrorStl);
      expect(resolveAssetUrl(apiMesh, baseUrl)).toBe(apiMesh);
    }

    expect(resolveAssetUrl(relMesh, 'https://studio.ribcage.dev/app/catalog/catalog.json')).toBe(
      'https://studio.ribcage.dev/app/catalog/urdf_meshes/go2_compute/meshes/go2_compute.glb',
    );

    const rawEntry: CatalogEntry = {
      id: 'go2_hybrid',
      title: 'Hybrid Go2',
      category: 'quadruped',
      description: 'Mix of CDN, HTTP, API, and catalog-relative meshes',
      spec: 'go2_hybrid.rig.json',
      glb: 'go2_hybrid.glb',
      glb_bytes: 2048,
      source_hash: 'b'.repeat(64),
      link_count: 12,
      mount_count: 0,
      urdf: 'urdf/go2_hybrid.urdf',
      urdf_meshes: {
        'package://go2_description/dae/base.dae': cdnBaseDae,
        'meshes/hip.STL': httpMirrorStl,
        'meshes/bracket.stl': apiMesh,
        'meshes/go2_compute.glb': relMesh,
      },
    };

    const resolved = resolveCatalogEntryUrdfAssets(
      rawEntry,
      'https://studio.ribcage.dev/app/catalog/catalog.json',
    );
    expect(resolved.urdf).toBe('https://studio.ribcage.dev/app/catalog/urdf/go2_hybrid.urdf');
    expect(resolved.urdf_meshes).toEqual({
      'package://go2_description/dae/base.dae': cdnBaseDae,
      'meshes/hip.STL': httpMirrorStl,
      'meshes/bracket.stl': apiMesh,
      'meshes/go2_compute.glb':
        'https://studio.ribcage.dev/app/catalog/urdf_meshes/go2_compute/meshes/go2_compute.glb',
    });

    // Also verify bundled starter catalog entries on disk carry valid immutable CDN URLs for upstream robots
    // and relative urdf_meshes/ paths for custom Ribcage hardware.
    const starterEntries = loadStarterCatalogEntries();
    const immutableGitHubRawRe =
      /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\/.+$/;

    for (const id of [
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
    ]) {
      const entry = starterEntries.find((e) => e.id === id);
      expect(entry, `missing starter entry ${id}`).toBeDefined();
      const meshUrls = Object.values(entry!.urdf_meshes ?? {});
      expect(meshUrls.length, `${id} should have urdf_meshes`).toBeGreaterThan(0);
      for (const u of meshUrls) {
        expect(u, `${id}: expected immutable GitHub raw CDN URL, got ${u}`).toMatch(
          immutableGitHubRawRe,
        );
        expect(resolveAssetUrl(u, './catalog/catalog.json')).toBe(u);
      }
      const resolvedEntry = resolveCatalogEntryUrdfAssets(
        entry!,
        'http://localhost:5173/catalog/catalog.json',
      );
      expect(resolvedEntry.urdf_meshes).toEqual(entry!.urdf_meshes);
    }

    for (const id of ['go2_compute', 'mid360']) {
      const entry = starterEntries.find((e) => e.id === id);
      expect(entry, `missing custom entry ${id}`).toBeDefined();
      const meshUrls = Object.values(entry!.urdf_meshes ?? {});
      expect(meshUrls.length).toBeGreaterThan(0);
      for (const u of meshUrls) {
        expect(u.startsWith('urdf_meshes/'), `${id}: expected relative urdf_meshes/ path, got ${u}`).toBe(
          true,
        );
        expect(fs.existsSync(path.join(CATALOG_DIR, u)), `${id}: missing local file ${u}`).toBe(
          true,
        );
      }
    }
  });
});

function dirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, item.name);
    if (item.isDirectory()) {
      total += dirSizeBytes(full);
    } else if (item.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function makeBinaryStlBuffer(dx = 0.2, dy = 0.2, dz = 0.3): ArrayBuffer {
  const buf = new ArrayBuffer(84 + 50);
  const view = new DataView(buf);
  view.setUint32(80, 1, true);
  view.setFloat32(92, 1, true);
  view.setFloat32(108, dx, true);
  view.setFloat32(124, dy, true);
  view.setFloat32(128, dz, true);
  return buf;
}

describe('Full 115+ ribcage.robots static catalog, on-demand loader, progress UX & Copy as Python (#386)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('validates >= 145 unique catalog entries, baked relative URDFs, zero mesh binaries under urdf/, and bounded undecimated disk footprint', () => {
    const entries = loadStarterCatalogEntries();
    expect(entries.length).toBeGreaterThanOrEqual(145);

    const ids = new Set<string>();
    const pythonAttrs = new Set<string>();
    const bundled: CatalogEntry[] = [];
    const lazy: CatalogEntry[] = [];
    const bakedLazy: CatalogEntry[] = [];

    for (const entry of entries) {
      expect(ids.has(entry.id), `duplicate entry id "${entry.id}"`).toBe(false);
      ids.add(entry.id);
      if (entry.python_attr) {
        expect(entry.python_attr).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
        pythonAttrs.add(entry.python_attr);
      }
      if (entry.lazy) {
        lazy.push(entry);
        expect(entry.urdf_source).toBeDefined();
        const urdfUrl = entry.urdf_source?.urdf_url ?? '';
        if (/^https:\/\//.test(urdfUrl)) {
          expect(urdfUrl).toMatch(/^https:\/\//);
        } else {
          bakedLazy.push(entry);
          expect(urdfUrl).toMatch(/^(?:\.\/catalog\/|catalog\/)?urdf\/[A-Za-z0-9_.-]+\.urdf$/);
          const relUnderCatalog = urdfUrl.replace(/^(?:\.\/)?catalog\//, '').replace(/^\.\//, '');
          const urdfFilePath = path.join(CATALOG_DIR, relUnderCatalog);
          expect(
            fs.existsSync(urdfFilePath),
            `baked urdf_url for ${entry.id} missing on disk: ${urdfFilePath}`,
          ).toBe(true);
          const xml = fs.readFileSync(urdfFilePath, 'utf-8');
          expect(xml).toContain('<robot');
        }
        expect(entry.urdf_source?.raw_base_url).toMatch(/^https:\/\//);
        expect(entry.python_attr).toBeTruthy();
        expect(formatCatalogEntryTierBadge(entry)).toEqual({
          label: 'URDF · ON DEMAND',
          kind: 'on-demand',
        });
      } else {
        bundled.push(entry);
        expect(formatCatalogEntryTierBadge(entry)).toEqual({
          label: 'BUNDLED',
          kind: 'bundled',
        });
      }
    }

    expect(bundled.length).toBe(19);
    expect(lazy.length).toBeGreaterThanOrEqual(130);
    expect(bakedLazy.length).toBeGreaterThanOrEqual(7);
    expect(pythonAttrs.size).toBeGreaterThanOrEqual(140);

    // Zero bundled upstream mesh binaries under public/catalog/urdf/
    const urdfDir = path.join(CATALOG_DIR, 'urdf');
    const meshBinaryExts = new Set(['.stl', '.dae', '.obj', '.glb', '.gltf', '.ply', '.fbx']);
    const walkFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
      }
      return out;
    };
    const urdfDirFiles = walkFiles(urdfDir);
    expect(urdfDirFiles.length).toBeGreaterThanOrEqual(20);
    for (const f of urdfDirFiles) {
      const ext = path.extname(f).toLowerCase();
      expect(meshBinaryExts.has(ext), `unexpected mesh binary under public/catalog/urdf/: ${f}`).toBe(
        false,
      );
      expect(ext, `expected .urdf file under public/catalog/urdf/: ${f}`).toBe('.urdf');
    }

    // Verify sorting puts bundled starters first even when input is mixed
    const mixed = [lazy[0]!, bundled[0]!, lazy[1]!, bundled[1]!];
    const sorted = sortCatalogEntries(mixed);
    expect(sorted.map((e) => e.id)).toEqual([
      bundled[0]!.id,
      bundled[1]!.id,
      lazy[0]!.id,
      lazy[1]!.id,
    ]);

    // Verify disk footprint constraints (undecimated starter GLBs + custom hardware urdf_meshes)
    const totalCatalogBytes = dirSizeBytes(CATALOG_DIR);
    const urdfDirBytes = dirSizeBytes(urdfDir);
    const urdfMeshesBytes = dirSizeBytes(path.join(CATALOG_DIR, 'urdf_meshes'));
    expect(totalCatalogBytes).toBeLessThan(120 * 1024 * 1024);
    expect(urdfDirBytes).toBeLessThan(1 * 1024 * 1024);
    expect(urdfMeshesBytes).toBeLessThan(8 * 1024 * 1024);
  });

  it('covers all 5 URDF loading mechanisms in public/catalog/catalog.json and emits clean Python snippets across every batch (#423)', () => {
    const entries = loadStarterCatalogEntries();
    const byId = new Map(entries.map((e) => [e.id, e]));

    // Representative entries across all 5 URDF loading mechanisms + updated starters
    const expectedRemoteCases: Array<{
      id: string;
      attr: string;
      mechanism: string;
      expectBaked?: boolean;
      expectExtraRawBase?: string;
    }> = [
      // 1. OEM static
      { id: 'robot_unitree_r1', attr: 'unitree_r1', mechanism: 'oem-static' },
      { id: 'robot_lekiwi', attr: 'lekiwi', mechanism: 'oem-static' },
      { id: 'robot_microduck', attr: 'microduck', mechanism: 'oem-static' },
      // 2. Static mirror
      { id: 'robot_ur5e', attr: 'ur5e', mechanism: 'static-mirror' },
      { id: 'robot_fr3', attr: 'fr3', mechanism: 'static-mirror' },
      // 3. GitHub LFS
      { id: 'robot_reachy_mini', attr: 'reachy_mini', mechanism: 'github-lfs' },
      // 4. package:///
      { id: 'robot_open_duck_mini_v2', attr: 'open_duck_mini_v2', mechanism: 'package-triple-slash' },
      // 5. Xacro-baked OEM
      { id: 'robot_xarm6', attr: 'xarm6', mechanism: 'xacro-baked', expectBaked: true },
      { id: 'robot_reachy2', attr: 'reachy2', mechanism: 'xacro-baked', expectBaked: true },
      { id: 'robot_husky', attr: 'husky', mechanism: 'xacro-baked', expectBaked: true },
      {
        id: 'robot_turtlebot4',
        attr: 'turtlebot4',
        mechanism: 'xacro-baked',
        expectBaked: true,
        expectExtraRawBase: 'irobot_create_description',
      },
      { id: 'robot_lite6', attr: 'lite6', mechanism: 'xacro-baked', expectBaked: true },
      { id: 'robot_koch_v1_1', attr: 'koch_v1_1', mechanism: 'xacro-baked', expectBaked: true },
      { id: 'robot_openarm_v2', attr: 'openarm_v2', mechanism: 'xacro-baked', expectBaked: true },
    ];

    for (const tc of expectedRemoteCases) {
      const entry = byId.get(tc.id);
      expect(entry, `missing catalog entry ${tc.id} (${tc.mechanism})`).toBeDefined();
      expect(entry!.python_attr).toBe(tc.attr);
      expect(entry!.urdf_source).toBeDefined();
      expect(entry!.urdf_source!.raw_base_url).toMatch(/^https:\/\//);

      if (tc.expectBaked) {
        expect(entry!.urdf_source!.urdf_url).toBe(`./catalog/urdf/${tc.attr}.urdf`);
        const bakedPath = path.join(CATALOG_DIR, 'urdf', `${tc.attr}.urdf`);
        expect(fs.existsSync(bakedPath), `missing baked file ${bakedPath}`).toBe(true);
      } else {
        expect(entry!.urdf_source!.urdf_url).toMatch(/^https:\/\//);
      }

      if (tc.expectExtraRawBase) {
        expect(entry!.urdf_source!.extra_raw_bases?.[tc.expectExtraRawBase]).toMatch(/^https:\/\//);
      }

      // Direct python_attr on RigSpec emits clean `rc.Rig.from_urdf(robots.<attr>)`
      const directSpec: RigSpec = {
        schema_version: 'rig.spec.v1',
        name: tc.attr,
        root_link: 'base_link',
        base: { kind: 'urdf', path: entry!.urdf_source!.urdf_url },
        python_attr: entry!.python_attr,
        urdf_source: entry!.urdf_source,
        links: ['base_link'],
        frames: [],
        mounts: [],
      };
      const pyDirect = generateRigPythonCode(directSpec, 'rig', { catalog: entries });
      expect(pyDirect).toContain('import ribcage as rc');
      expect(pyDirect).toContain('from ribcage import robots');
      expect(pyDirect).toContain(`rig = rc.Rig.from_urdf(robots.${tc.attr})`);
      expect(pyDirect).not.toContain('http://');
      expect(pyDirect).not.toContain('https://');
      expect(pyDirect).not.toContain('./catalog/urdf/');

      // Fallback catalog lookup without python_attr (including resolved baked URL) also resolves cleanly
      const resolvedUrl = tc.expectBaked
        ? `https://studio.ribcage.dev/catalog/urdf/${tc.attr}.urdf`
        : entry!.urdf_source!.urdf_url;
      const fallbackSpec: RigSpec = {
        schema_version: 'rig.spec.v1',
        name: tc.attr,
        root_link: 'base_link',
        base: { kind: 'urdf', path: resolvedUrl },
        urdf_source: { ...entry!.urdf_source!, urdf_url: resolvedUrl },
        links: ['base_link'],
        frames: [],
        mounts: [],
      };
      const pyFallback = generateRigPythonCode(fallbackSpec, 'rig', { catalog: entries });
      expect(pyFallback).toContain(`rig = rc.Rig.from_urdf(robots.${tc.attr})`);
    }

    // Updated starter hardware rigs: go2_compute & respeaker
    const go2ComputeSpec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'go2_compute.rig.json'), 'utf-8'),
    ) as RigSpec;
    const respeakerSpec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'respeaker.rig.json'), 'utf-8'),
    ) as RigSpec;
    expect(byId.get('go2_compute')).toBeDefined();
    expect(byId.get('respeaker')).toBeDefined();

    const pyGo2ComputeDefault = generateRigPythonCode(go2ComputeSpec);
    expect(pyGo2ComputeDefault).toContain('from hardware.go2_compute.rig import Go2Compute');
    expect(pyGo2ComputeDefault).toContain('rig = Go2Compute()');

    const pyGo2ComputeRenamed = generateRigPythonCode({ ...go2ComputeSpec, name: 'compute' });
    expect(pyGo2ComputeRenamed).toContain('rig = Go2Compute(name="compute")');

    const pyReSpeakerDefault = generateRigPythonCode(respeakerSpec);
    expect(pyReSpeakerDefault).toContain('from hardware.respeaker.rig import ReSpeaker');
    expect(pyReSpeakerDefault).toContain('rig = ReSpeaker()');

    const pyReSpeakerRenamed = generateRigPythonCode({ ...respeakerSpec, name: 'mic_array' });
    expect(pyReSpeakerRenamed).toContain('rig = ReSpeaker(name="mic_array")');
  });

  it('threads onProgress across concurrent listeners, caches remote URDF rigs, and recovers cleanly from fetch errors', async () => {
    const rawBase =
      'https://raw.githubusercontent.com/example/anymal_c_simple_description/f160b8f7fed840c47a6febe8e2bc78b32bf43a68';
    const urdfUrl = `${rawBase}/urdf/anymal.urdf`;
    const mesh1Url = `${rawBase}/meshes/base.stl`;
    const mesh2Url = `${rawBase}/meshes/hip.stl`;
    const urdfXml = `<?xml version="1.0"?>
<robot name="anymal_c">
  <link name="base">
    <visual><geometry><mesh filename="package://anymal_c_simple_description/meshes/base.stl"/></geometry></visual>
  </link>
  <link name="LF_HIP">
    <visual><geometry><mesh filename="package://anymal_c_simple_description/meshes/hip.stl"/></geometry></visual>
  </link>
  <joint name="LF_HAA" type="revolute">
    <parent link="base"/><child link="LF_HIP"/>
    <origin xyz="0.3 0.1 0" rpy="0 0 0"/>
  </joint>
</robot>`;

    const stlBuf = makeBinaryStlBuffer();
    let resolveMesh2!: (res: Response) => void;
    let markMesh2Started!: () => void;
    const mesh2Started = new Promise<void>((r) => {
      markMesh2Started = r;
    });
    let urdfFetches = 0;
    let meshFetches = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === urdfUrl) {
        urdfFetches += 1;
        return new Response(urdfXml, { status: 200 });
      }
      if (url === mesh1Url) {
        meshFetches += 1;
        return new Response(stlBuf.slice(0), { status: 200 });
      }
      if (url === mesh2Url) {
        meshFetches += 1;
        return await new Promise<Response>((resolve) => {
          resolveMesh2 = resolve;
          markMesh2Started();
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const entry: CatalogEntry = {
      id: 'robot_anymal_c',
      title: 'ANYbotics ANYmal C',
      category: 'quadruped',
      description: 'ANYmal C quadruped from ribcage.robots.anymal_c.',
      spec: '',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      maker: 'ANYbotics',
      dof: 12,
      lazy: true,
      cached: false,
      python_attr: 'anymal_c',
      urdf: urdfUrl,
      urdf_source: {
        host: 'github.com',
        repo: 'example/anymal_c_simple_description',
        commit: 'f160b8f7fed840c47a6febe8e2bc78b32bf43a68',
        package_dir: '',
        urdf_path: 'urdf/anymal.urdf',
        raw_base_url: rawBase,
        urdf_url: urdfUrl,
      },
    };

    const catalog: LoadedCatalog = {
      source: 'static',
      baseUrl: 'https://studio.example.com/catalog/catalog.json',
      entries: [entry],
    };

    const loader = new CatalogSpecLoader({ fetchImpl: fetchMock });
    const progressA: Array<[number, number, string]> = [];
    const progressB: Array<[number, number, string]> = [];

    let markMesh1Done!: () => void;
    const mesh1Done = new Promise<void>((r) => {
      markMesh1Done = r;
    });

    const p1 = loader.load(catalog, entry, {
      onProgress: (l, t, label) => {
        progressA.push([l, t, label]);
        if (l === 1 && t === 2) {
          markMesh1Done();
        }
      },
    });
    // Wait until mesh1 finishes and mesh2 is pending
    await Promise.all([mesh1Done, mesh2Started]);

    // Second concurrent listener joins the in-flight load (no duplicate fetch!)
    const p2 = loader.load(catalog, entry, {
      onProgress: (l, t, label) => progressB.push([l, t, label]),
    });

    resolveMesh2(new Response(stlBuf.slice(0), { status: 200 }));
    const [specA, specB] = await Promise.all([p1, p2]);

    expect(urdfFetches).toBe(1);
    expect(meshFetches).toBe(2);
    expect(specA.name).toBe('anymal_c');
    expect(specA.base).toEqual({ kind: 'catalog', robot: 'anymal_c' });
    expect(specA.python_attr).toBe('anymal_c');
    expect(specA).toEqual(specB);
    expect(specA).not.toBe(specB);

    // Progress fired FETCHING URDF… then mesh 1/2 and 2/2
    expect(progressA[0]).toEqual([0, 0, 'FETCHING URDF…']);
    expect(progressA.some(([l, t]) => l === 1 && t === 2)).toBe(true);
    expect(progressA.some(([l, t]) => l === 2 && t === 2)).toBe(true);
    // Late listener also received replayed + final progress
    expect(progressB.some(([l, t]) => l === 2 && t === 2)).toBe(true);

    // Entry transitioned from URDF · ON DEMAND to CACHED
    expect(entry.lazy).toBe(false);
    expect(entry.cached).toBe(true);
    expect(formatCatalogEntryTierBadge(entry)).toEqual({ label: 'CACHED', kind: 'cached' });

    // Second load hits cache immediately with zero extra network calls
    const specC = await loader.load(catalog, entry);
    expect(urdfFetches).toBe(1);
    expect(meshFetches).toBe(2);
    expect(specC.name).toBe('anymal_c');

    // Python codegen emits clean from ribcage import robots + rc.Rig.from_urdf(robots.anymal_c)
    expect(generateRigPythonCode(specC)).toBe(
      'from ribcage import robots\nimport ribcage as rc\n\nrig = rc.Rig.from_urdf(robots.anymal_c)\n',
    );

    // Failing remote URDF does NOT poison cache or flip entry.lazy
    const brokenEntry: CatalogEntry = {
      ...entry,
      id: 'robot_broken_urdf',
      lazy: true,
      cached: false,
      python_attr: 'broken_urdf',
      urdf: `${rawBase}/urdf/missing.urdf`,
      urdf_source: { ...entry.urdf_source!, urdf_url: `${rawBase}/urdf/missing.urdf` },
    };
    await expect(loader.load(catalog, brokenEntry)).rejects.toThrow(/HTTP 404/);
    expect(loader.hasCached('robot_broken_urdf')).toBe(false);
    expect(loader.isLoading('robot_broken_urdf')).toBe(false);
    expect(brokenEntry.lazy).toBe(true);
  });

  it('static-mode StudioApp skips hover fetch on lazy remote robots, shows live URDF/mesh progress, attaches sensors, and recovers from errors', async () => {
    const rawBase =
      'https://raw.githubusercontent.com/example/ur5_description/abcdef0123456789abcdef0123456789abcdef01';
    const ur5UrdfUrl = `${rawBase}/urdf/ur5.urdf`;
    const ur5Mesh1Url = `${rawBase}/meshes/base.stl`;
    const ur5Mesh2Url = `${rawBase}/meshes/shoulder.stl`;
    const brokenUrdfUrl = `${rawBase}/urdf/broken.urdf`;

    const ur5UrdfXml = `<?xml version="1.0"?>
<robot name="ur5">
  <link name="base_link">
    <visual><geometry><mesh filename="package://ur5_description/meshes/base.stl"/></geometry></visual>
  </link>
  <link name="shoulder_link">
    <visual><geometry><mesh filename="package://ur5_description/meshes/shoulder.stl"/></geometry></visual>
  </link>
  <joint name="shoulder_pan_joint" type="revolute">
    <parent link="base_link"/><child link="shoulder_link"/>
    <origin xyz="0 0 0.089" rpy="0 0 0"/>
  </joint>
</robot>`;

    const go2Spec = makeMinimalRigSpec('go2', 'base', 6);
    const midSpec = makeMinimalRigSpec('mid360', 'mid360', 2);
    midSpec.base = { kind: 'preset', ref: 'hardware.mid360.rig:Mid360' };
    const stlBuf = makeBinaryStlBuffer();

    const staticCatalogDoc = {
      schema_version: 'ribcage.studio.catalog.v1',
      entries: [
        {
          id: 'go2_webrtc',
          title: 'Unitree Go2',
          category: 'quadruped',
          description: 'Bundled starter quadruped',
          spec: 'go2_webrtc.rig.json',
          glb: 'go2_webrtc.glb',
          glb_bytes: 120_000,
          source_hash: 'a'.repeat(64),
          link_count: 6,
          mount_count: 0,
          maker: 'UNITREE Robotics',
          dof: 12,
          attachable: false,
        },
        {
          id: 'mid360',
          title: 'Livox Mid-360',
          category: 'sensor',
          description: '3D LiDAR sensor',
          spec: 'mid360.rig.json',
          glb: 'mid360.glb',
          glb_bytes: 91_708,
          source_hash: 'b'.repeat(64),
          link_count: 2,
          mount_count: 0,
          maker: 'Livox',
          dof: 0,
          attachable: true,
        },
        {
          id: 'robot_ur5',
          title: 'Universal Robots UR5',
          category: 'arm',
          description: 'Universal Robots UR5 (6 DoF) from ribcage.robots.ur5.',
          spec: '',
          glb: '',
          glb_bytes: 0,
          source_hash: '',
          link_count: 0,
          mount_count: 0,
          maker: 'Universal Robots',
          dof: 6,
          tags: ['arm'],
          attachable: true,
          lazy: true,
          cached: false,
          python_attr: 'ur5',
          urdf: ur5UrdfUrl,
          urdf_source: {
            host: 'github.com',
            repo: 'example/ur5_description',
            commit: 'abcdef0123456789abcdef0123456789abcdef01',
            package_dir: '',
            urdf_path: 'urdf/ur5.urdf',
            raw_base_url: rawBase,
            urdf_url: ur5UrdfUrl,
          },
        },
        {
          id: 'robot_offline_arm',
          title: 'Offline Arm',
          category: 'arm',
          description: 'Failing remote arm',
          spec: '',
          glb: '',
          glb_bytes: 0,
          source_hash: '',
          link_count: 0,
          mount_count: 0,
          maker: 'Offline',
          dof: 6,
          tags: ['arm'],
          attachable: true,
          lazy: true,
          cached: false,
          python_attr: 'offline_arm',
          urdf: brokenUrdfUrl,
          urdf_source: {
            host: 'github.com',
            repo: 'example/ur5_description',
            commit: 'abcdef0123456789abcdef0123456789abcdef01',
            package_dir: '',
            urdf_path: 'urdf/broken.urdf',
            raw_base_url: rawBase,
            urdf_url: brokenUrdfUrl,
          },
        },
      ],
    };

    let ur5UrdfFetches = 0;
    let resolveUr5Urdf!: (res: Response) => void;
    let markUr5UrdfStarted!: () => void;
    const ur5UrdfStarted = new Promise<void>((r) => {
      markUr5UrdfStarted = r;
    });
    let resolveUr5Mesh2!: (res: Response) => void;
    let markUr5Mesh2Started!: () => void;
    const ur5Mesh2Started = new Promise<void>((r) => {
      markUr5Mesh2Started = r;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/catalog') {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('catalog.json')) {
        return new Response(JSON.stringify(staticCatalogDoc), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('go2_webrtc.rig.json')) {
        return new Response(JSON.stringify(go2Spec), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('mid360.rig.json')) {
        return new Response(JSON.stringify(midSpec), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === ur5UrdfUrl) {
        ur5UrdfFetches += 1;
        return await new Promise<Response>((resolve) => {
          resolveUr5Urdf = resolve;
          markUr5UrdfStarted();
        });
      }
      if (url === ur5Mesh1Url) {
        return new Response(stlBuf.slice(0), { status: 200 });
      }
      if (url === ur5Mesh2Url) {
        return await new Promise<Response>((resolve) => {
          resolveUr5Mesh2 = resolve;
          markUr5Mesh2Started();
        });
      }
      if (url === brokenUrdfUrl) {
        return new Response('Upstream GitHub 503', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = new RibcageStudioApp(root, {
      initialRigId: 'go2_webrtc',
      fetchImpl: fetchMock,
    });
    await flushAsync(40);

    // Bundled card displays BUNDLED badge; lazy remote card displays URDF · ON DEMAND badge
    const go2Card = root.querySelector<HTMLElement>('[data-catalog-id="go2_webrtc"]')!;
    const ur5Card = root.querySelector<HTMLElement>('[data-catalog-id="robot_ur5"]')!;
    expect(go2Card.getAttribute('data-catalog-tier')).toBe('bundled');
    expect(go2Card.textContent).toContain('BUNDLED');
    expect(ur5Card.getAttribute('data-catalog-tier')).toBe('on-demand');
    expect(ur5Card.textContent).toContain('URDF · ON DEMAND');

    // Hovering lazy remote robot MUST NOT trigger any network fetch
    ur5Card.dispatchEvent(new Event('pointerenter', { bubbles: true }));
    await flushAsync(20);
    expect(ur5UrdfFetches).toBe(0);

    // Clicking Load Base starts fetch & shows inline FETCHING URDF… progress
    const loadUr5Btn = ur5Card.querySelector<HTMLButtonElement>('button')!;
    loadUr5Btn.click();
    await ur5UrdfStarted;

    expect(ur5UrdfFetches).toBe(1);
    const loadingCard = root.querySelector<HTMLElement>('[data-catalog-id="robot_ur5"]')!;
    expect(loadingCard.classList.contains('is-loading')).toBe(true);
    expect(loadingCard.textContent).toContain('FETCHING URDF…');

    // Resolve URDF XML -> mesh 1 completes immediately, card shows MESHES 1/2…
    resolveUr5Urdf(new Response(ur5UrdfXml, { status: 200 }));
    await ur5Mesh2Started;
    await vi.waitFor(() => {
      expect(
        root.querySelector<HTMLElement>('[data-catalog-id="robot_ur5"]')?.textContent,
      ).toContain('MESHES 1/2…');
    });

    // Resolve mesh 2 -> UR5 loads cleanly, card transitions to CACHED & READY · 2L
    resolveUr5Mesh2(new Response(stlBuf.slice(0), { status: 200 }));
    await flushAsync(40);

    expect(app.getSpec()?.name).toBe('ur5');
    const cachedCard = root.querySelector<HTMLElement>('[data-catalog-id="robot_ur5"]')!;
    expect(cachedCard.classList.contains('is-loading')).toBe(false);
    expect(cachedCard.getAttribute('data-catalog-tier')).toBe('cached');
    expect(cachedCard.textContent).toContain('CACHED');
    expect(cachedCard.textContent).toContain('READY · 2L');

    // Attach Mid-360 onto loaded UR5 and verify Copy as Python
    const midCard = root.querySelector<HTMLElement>('[data-catalog-id="mid360"]')!;
    const attachMidBtn = midCard.querySelectorAll<HTMLButtonElement>('button')[1]!;
    attachMidBtn.click();
    await flushAsync(40);

    expect(app.getSpec()?.mounts.length).toBe(1);
    const pyCode = generateRigPythonCode(app.getSpec()!);
    expect(pyCode).toContain('from ribcage import robots');
    expect(pyCode).toContain('rig = rc.Rig.from_urdf(robots.ur5)');
    expect(pyCode).toContain('Mid360()');

    // Clicking Load Base on failing remote robot clears loading state cleanly & surfaces error
    const brokenCard = root.querySelector<HTMLElement>('[data-catalog-id="robot_offline_arm"]')!;
    brokenCard.querySelector<HTMLButtonElement>('button')!.click();
    await flushAsync(40);

    const updatedBrokenCard = root.querySelector<HTMLElement>(
      '[data-catalog-id="robot_offline_arm"]',
    )!;
    expect(updatedBrokenCard.classList.contains('is-loading')).toBe(false);
    expect(updatedBrokenCard.getAttribute('data-catalog-error')).toBe('true');
    expect(updatedBrokenCard.querySelector('.studio-catalog-error')?.textContent).toContain('503');
    expect(updatedBrokenCard.querySelector<HTMLButtonElement>('button')?.disabled).toBe(false);
    expect(app.getSpec()?.name).toBe('ur5'); // existing scene preserved!

    app.destroy();
  });
});

describe('Canonical catalog schema & synced #432 declarative metadata integrity', () => {
  it('parses only canonical target_rig and spec (ignoring legacy aliases) in fetchStudioCatalog', async () => {
    // 1. Canonical target_rig is parsed cleanly
    const canonicalFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/catalog')) {
        return new Response(
          JSON.stringify({
            schema_version: 'ribcage.studio.catalog.v1',
            target_rig: 'custom_bot',
            entries: [
              {
                id: 'custom_bot',
                title: 'Custom Bot',
                category: 'custom',
                description: 'Local target rig',
                spec: '/api/specs/custom_bot.rig.json',
                glb: '',
                glb_bytes: 0,
                source_hash: '',
                link_count: 2,
                mount_count: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const loaded = await fetchStudioCatalog({
      fetchImpl: canonicalFetch as unknown as typeof fetch,
      apiUrl: 'http://localhost:8765/api/catalog',
    });
    expect(loaded.source).toBe('api');
    expect(loaded.target_rig).toBe('custom_bot');

    // 2. Legacy targetRigId / default_rig / defaultRigId aliases are ignored
    const aliasOnlyFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/catalog')) {
        return new Response(
          JSON.stringify({
            schema_version: 'ribcage.studio.catalog.v1',
            targetRigId: 'custom_bot',
            default_rig: 'custom_bot',
            defaultRigId: 'custom_bot',
            entries: [
              {
                id: 'custom_bot',
                title: 'Custom Bot',
                category: 'custom',
                description: 'Local target rig',
                spec: '/api/specs/custom_bot.rig.json',
                glb: '',
                glb_bytes: 0,
                source_hash: '',
                link_count: 2,
                mount_count: 0,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const loadedAliasOnly = await fetchStudioCatalog({
      fetchImpl: aliasOnlyFetch as unknown as typeof fetch,
      apiUrl: 'http://localhost:8765/api/catalog',
    });
    expect(loadedAliasOnly.source).toBe('api');
    expect(loadedAliasOnly.target_rig).toBeUndefined();

    // 3. Entry missing canonical `spec` and `urdf_source` (only legacy `specUrl`) is rejected
    const legacySpecUrlFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          schema_version: 'ribcage.studio.catalog.v1',
          entries: [
            {
              id: 'legacy_only',
              title: 'Legacy Entry',
              category: 'other',
              description: 'Missing canonical spec',
              specUrl: '/api/specs/legacy.rig.json',
              glb: '',
              glb_bytes: 0,
              source_hash: '',
              link_count: 1,
              mount_count: 0,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    await expect(
      fetchStudioCatalog({
        fetchImpl: legacySpecUrlFetch as unknown as typeof fetch,
        catalogUrl: 'https://cdn.example.com/catalog/catalog.json',
      }),
    ).rejects.toThrow(/Invalid catalog format/i);
  });

  it('verifies synced catalog declarative metadata, deduplicated piper/panda, categories, and lightweight baked URDFs', () => {
    const rawCatalog = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
    ) as { entries: CatalogEntry[] };
    const entries = rawCatalog.entries;

    // Deduplicated piper & panda: each exists exactly once (no robot_piper / robot_panda duplicates)
    expect(entries.filter((e) => e.id === 'piper' || e.id === 'robot_piper')).toHaveLength(1);
    expect(entries.filter((e) => e.id === 'panda' || e.id === 'robot_panda')).toHaveLength(1);
    expect(entries.find((e) => e.id === 'piper')?.python_attr).toBe('piper');
    expect(entries.find((e) => e.id === 'panda')?.python_attr).toBe('panda');

    // go2_compute: category 'other', default_mount_name 'compute', declarative mount_hints on 'base'
    const go2Compute = entries.find((e) => e.id === 'go2_compute')!;
    expect(go2Compute.category).toBe('other');
    expect(go2Compute.default_name).toBe('go2_compute');
    expect(go2Compute.accepts_name).toBe(true);
    expect(go2Compute.default_mount_name).toBe('compute');
    expect(go2Compute.python_preset).toBe('hardware.go2_compute.rig:Go2Compute');
    expect(go2Compute.python_import).toBe('from hardware.go2_compute.rig import Go2Compute');
    expect(go2Compute.mount_hints).toEqual([
      { parent: 'base', mount_name: 'compute', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
    ]);

    // go2_webrtc_mid360: category 'composed', declarative builtin_mounts & preset metadata
    const go2Mid = entries.find((e) => e.id === 'go2_webrtc_mid360')!;
    expect(go2Mid.category).toBe('composed');
    expect(go2Mid.default_name).toBe('go2');
    expect(go2Mid.accepts_name).toBe(true);
    expect(go2Mid.python_preset).toBe('rigs.go2_mid360:Go2WebRtcMid360');
    expect(go2Mid.python_import).toBe('from rigs.go2_mid360 import Go2WebRtcMid360');
    expect(go2Mid.builtin_mounts).toHaveLength(1);
    expect(go2Mid.builtin_mounts![0]).toMatchObject({
      name: 'mid360',
      parent: 'front_camera',
      child_name: 'mid360',
      child_ref: 'hardware.mid360.rig:Mid360',
    });

    // mid360, respeaker, rplidar_a1, rplidar_a2, realsense, go2, rover declarative metadata
    const mid360 = entries.find((e) => e.id === 'mid360')!;
    expect(mid360.default_mount_name).toBe('lidar');
    expect(mid360.mount_hints?.map((h) => h.parent)).toEqual(['lidar_mount', 'front_camera']);
    expect(mid360.mount_hints?.[1]?.root_only).toBe(true);

    // Stale lidar_2d & go2_webrtc_mid360_lidar removed; Slamtec RPLIDAR A1 & A2 bundled
    expect(entries.some((e) => e.id === 'lidar_2d')).toBe(false);
    expect(fs.existsSync(path.join(CATALOG_DIR, 'lidar_2d.rig.json'))).toBe(false);
    expect(fs.existsSync(path.join(CATALOG_DIR, 'lidar_2d.glb'))).toBe(false);
    expect(fs.existsSync(path.join(CATALOG_DIR, 'go2_webrtc_mid360_lidar.glb'))).toBe(false);

    for (const rp of [
      { id: 'rplidar_a1', title: 'Slamtec RPLIDAR A1', preset: 'hardware.rplidar.rig:RplidarA1', hz: 5.5, rays: 360 },
      { id: 'rplidar_a2', title: 'Slamtec RPLIDAR A2', preset: 'hardware.rplidar.rig:RplidarA2', hz: 10.0, rays: 720 },
    ]) {
      const entry = entries.find((e) => e.id === rp.id)!;
      expect(entry, `missing ${rp.id}`).toBeDefined();
      expect(entry.title).toBe(rp.title);
      expect(entry.maker).toBe('Slamtec');
      expect(entry.category).toBe('sensor');
      expect(entry.attachable).toBe(true);
      expect(entry.default_mount_name).toBe('lidar');
      expect(entry.mount_hints?.map((h) => h.parent)).toEqual(['lidar_mount', 'top_mount', 'base_link']);
      expect(entry.python_preset).toBe(rp.preset);
      expect(fs.existsSync(path.join(CATALOG_DIR, entry.glb))).toBe(true);
      expect(fs.statSync(path.join(CATALOG_DIR, entry.glb)).size).toBeGreaterThan(50 * 1024);
      const spec = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, entry.spec), 'utf8'));
      expect(spec.contract?.name).toBe('Lidar2DContract');
      expect(spec.contract?.outputs).toEqual([{ port: 'scan', type: 'PointCloud' }]);
      expect(spec.drivers?.mujoco?.kwargs?.hz).toBe(rp.hz);
      expect(spec.drivers?.mujoco?.kwargs?.rays).toBe(rp.rays);
    }

    // Undecimated RealSense D435i & D455 GLBs
    expect(fs.statSync(path.join(CATALOG_DIR, 'realsense_d435i.glb')).size).toBeGreaterThan(
      1 * 1024 * 1024,
    );
    expect(fs.statSync(path.join(CATALOG_DIR, 'realsense_d455.glb')).size).toBeGreaterThan(
      500 * 1024,
    );

    // Refreshed Go2 specs: odom typed as Odometry, front_camera required, no stale go2.front_camera.optical
    for (const file of ['go2_webrtc.rig.json', 'go2_dds.rig.json', 'go2_webrtc_mid360.rig.json']) {
      const go2Spec = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, file), 'utf8'));
      expect(go2Spec.links).not.toContain('go2.front_camera.optical');
      expect(go2Spec.assets?.link_nodes).not.toContain('go2.front_camera.optical');
      const frontCam = go2Spec.contract?.outputs?.find(
        (o: { port: string }) => o.port === 'front_camera',
      );
      expect(frontCam).toEqual({ port: 'front_camera', type: 'Image' });
      if (file !== 'go2_dds.rig.json') {
        const odom = go2Spec.contract?.outputs?.find((o: { port: string }) => o.port === 'odom');
        expect(odom).toEqual({ port: 'odom', type: 'Odometry' });
      }
    }

    const respeaker = entries.find((e) => e.id === 'respeaker')!;
    expect(respeaker.default_mount_name).toBe('respeaker');
    expect(respeaker.mount_hints?.[0]?.parent).toBe('top_mount');

    const go2ComputeSpec = JSON.parse(
      fs.readFileSync(path.join(CATALOG_DIR, 'go2_compute.rig.json'), 'utf8'),
    );
    expect(go2ComputeSpec.links).toContain('top_mount');
    expect(go2ComputeSpec.links).not.toContain('respeaker_mount');
    expect(go2ComputeSpec.assets?.link_nodes).toContain('top_mount');
    expect(go2ComputeSpec.assets?.link_nodes).not.toContain('respeaker_mount');

    const rover = entries.find((e) => e.id === 'rover')!;
    expect(rover.accepts_name).toBe(false);
    expect(rover.builtin_mounts?.[0]?.name).toBe('lidar');

    // Baked URDFs remain intact and lightweight (< 2 MiB total for urdf/)
    const urdfDir = path.join(CATALOG_DIR, 'urdf');
    expect(fs.existsSync(urdfDir)).toBe(true);
    const urdfFiles = fs.readdirSync(urdfDir).filter((f) => f.endsWith('.urdf'));
    expect(urdfFiles.length).toBeGreaterThanOrEqual(10);
    const totalUrdfBytes = urdfFiles.reduce(
      (sum, f) => sum + fs.statSync(path.join(urdfDir, f)).size,
      0,
    );
    expect(totalUrdfBytes).toBeLessThan(2 * 1024 * 1024);
  });
});
