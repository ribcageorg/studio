import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import { resolveAssetUrl } from '../src/spec/loader';
import {
  CatalogSpecLoader,
  computeCatalogCategoryPills,
  fetchStudioCatalog,
  filterCatalogEntries,
  formatCatalogEntryStats,
  formatCatalogMakerDof,
  isAttachableCatalogEntry,
  isSensorOrPayloadCategory,
  loadCatalogEntrySpec,
  markCatalogEntryReady,
  matchesCatalogSearch,
  normalizeCatalogCategory,
  normalizeCatalogTargetUrl,
  resolveCatalogEntryUrdfAssets,
  resolveConfiguredCatalogUrl,
  type CatalogEntry,
  type LoadedCatalog,
} from '../src/studio/catalog';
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

  it('computes category pills and live match counts against the current search query', () => {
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
    expect(byKey.get('all')?.count).toBe(15);
    expect(byKey.get('quadruped')?.count).toBe(2);
    expect(byKey.get('humanoid')?.count).toBe(1);
    expect(byKey.get('arm')?.count).toBe(4);
    expect(byKey.get('hand')?.count).toBe(1);
    expect(byKey.get('sensor')?.count).toBe(3);
    expect(byKey.get('drone')?.count).toBe(1);
    expect(byKey.get('mobile')?.count).toBe(1);
    expect(byKey.get('other')?.count).toBe(1);
    expect(byKey.get('composed')?.count).toBe(1);

    // Search "unitree" narrows live counts across categories
    const unitreePills = computeCatalogCategoryPills(starterEntries, 'unitree');
    const uByKey = new Map(unitreePills.map((p) => [p.key, p]));
    expect(uByKey.get('all')?.count).toBe(5);
    expect(uByKey.get('quadruped')?.count).toBe(2);
    expect(uByKey.get('humanoid')?.count).toBe(1);
    expect(uByKey.get('arm')?.count).toBe(1);
    expect(uByKey.get('composed')?.count).toBe(1);
    expect(uByKey.get('sensor')?.count).toBe(0);
    expect(uByKey.get('hand')?.count).toBe(0);
    expect(uByKey.get('other')?.count).toBe(0);

    // Filtering by category + search returns exact subset
    expect(
      filterCatalogEntries(starterEntries, { query: 'unitree', category: 'arm' }).map((e) => e.id),
    ).toEqual(['z1']);
    expect(filterCatalogEntries(starterEntries, { category: 'hand' }).map((e) => e.id)).toEqual([
      'robotiq_2f85',
    ]);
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
  it('deduplicates concurrent in-flight loads, caches client-side, marks ready, and supports specUrl alias', async () => {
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
      spec: '',
      specUrl: '/api/specs/spot.rig.json',
      glb: '',
      glb_bytes: 0,
      source_hash: '',
      link_count: 0,
      mount_count: 0,
      maker: 'Boston Dynamics',
      dof: 12,
      lazy: true,
      cached: false,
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
    await flushAsync(10);

    expect(spotFetches).toBe(1);
    expect(app.getSpec()?.name).toBe('go2'); // scene not wiped while fetching
    const banner = root.querySelector<HTMLElement>('[data-loading-banner]')!;
    expect(banner.classList.contains('is-visible')).toBe(true);
    expect(banner.textContent).toContain('Fetching & decimating Boston Dynamics Spot');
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
    expect(root.querySelectorAll('.studio-catalog-card').length).toBe(4);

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
    expect(root.querySelectorAll('.studio-catalog-card').length).toBe(4);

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
