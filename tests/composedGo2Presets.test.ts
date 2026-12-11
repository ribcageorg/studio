import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import { composeJoinedUrdfForSpec, parseUrdfXml } from '../src/spec/urdfJoin';
import {
  augmentCatalogWithComposedPresets,
  BUILT_IN_COMPOSED_PRESETS,
  CatalogSpecLoader,
  computeCatalogCategoryPills,
  fetchStudioCatalog,
  filterCatalogEntries,
  formatCatalogEntryTierBadge,
  isAttachableCatalogEntry,
  isBundledCatalogEntry,
  isComposedCatalogEntry,
  loadCatalogEntrySpec,
  matchesCatalogSearch,
  type CatalogDocument,
} from '../src/studio/catalog';
import { aggregateComposedContract } from '../src/studio/contract';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import { composeDefaultGo2StartupRig, composeGo2RealSenseRig } from '../src/studio/state';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { buildTfTreeGraph } from '../src/studio/tfTree';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');
const CATALOG_ORIGIN = 'http://localhost:4173';

function readCatalogJson(): CatalogDocument {
  return JSON.parse(
    fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf-8'),
  ) as CatalogDocument;
}

function makeCatalogDiskFetch(opts?: {
  filterEntries?: (entry: CatalogDocument['entries'][number]) => boolean;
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

describe('Composed Go2 catalog presets (#535)', () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('discovers both composed presets under the Composed category with bundled metadata and searchability', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiUrl: `${CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const composedEntries = filterCatalogEntries(catalog.entries, { category: 'composed' });
    const composedIds = composedEntries.map((e) => e.id);
    expect(composedIds).toEqual(
      expect.arrayContaining([
        'go2_webrtc_mid360',
        'go2_compute_mid360_respeaker',
        'go2_realsense_d435i',
      ]),
    );
    expect(composedEntries).toHaveLength(3);

    const pills = computeCatalogCategoryPills(catalog.entries, '');
    const composedPill = pills.find((p) => p.key === 'composed');
    expect(composedPill).toEqual({ key: 'composed', label: 'Composed', count: 3 });

    const computePreset = catalog.entries.find((e) => e.id === 'go2_compute_mid360_respeaker')!;
    expect(computePreset).toBeDefined();
    expect(computePreset.title).toBe('Go2 + Compute + Mid360 + ReSpeaker');
    expect(computePreset.category).toBe('composed');
    expect(isComposedCatalogEntry(computePreset)).toBe(true);
    expect(isBundledCatalogEntry(computePreset)).toBe(true);
    expect(isAttachableCatalogEntry(computePreset)).toBe(false);
    expect(formatCatalogEntryTierBadge(computePreset)).toEqual({
      label: 'BUNDLED',
      kind: 'bundled',
    });
    expect(computePreset.mount_count).toBe(3);
    expect(computePreset.link_count).toBeGreaterThanOrEqual(49);
    expect(computePreset.dof).toBe(12);
    expect(matchesCatalogSearch(computePreset, 'go2 compute mid360 respeaker')).toBe(true);
    expect(matchesCatalogSearch(computePreset, 'composed lidar')).toBe(true);

    const realsensePreset = catalog.entries.find((e) => e.id === 'go2_realsense_d435i')!;
    expect(realsensePreset).toBeDefined();
    expect(realsensePreset.title).toBe('Go2 + RealSense D435i');
    expect(realsensePreset.category).toBe('composed');
    expect(isComposedCatalogEntry(realsensePreset)).toBe(true);
    expect(isBundledCatalogEntry(realsensePreset)).toBe(true);
    expect(isAttachableCatalogEntry(realsensePreset)).toBe(false);
    expect(formatCatalogEntryTierBadge(realsensePreset)).toEqual({
      label: 'BUNDLED',
      kind: 'bundled',
    });
    expect(realsensePreset.mount_count).toBe(1);
    expect(realsensePreset.link_count).toBeGreaterThanOrEqual(57);
    expect(realsensePreset.dof).toBe(12);
    expect(matchesCatalogSearch(realsensePreset, 'go2 realsense d435i')).toBe(true);
    expect(matchesCatalogSearch(realsensePreset, 'rgbd depth imu')).toBe(true);

    // Omits composed presets gracefully when any required stock component is missing
    const rawEntries = readCatalogJson().entries;
    const withoutRealsense = augmentCatalogWithComposedPresets(
      rawEntries.filter((e) => e.id !== 'realsense_d435i'),
    );
    expect(withoutRealsense.some((e) => e.id === 'go2_compute_mid360_respeaker')).toBe(true);
    expect(withoutRealsense.some((e) => e.id === 'go2_realsense_d435i')).toBe(false);

    const withoutGo2 = augmentCatalogWithComposedPresets(
      rawEntries.filter((e) => e.id !== 'go2_webrtc'),
    );
    for (const def of BUILT_IN_COMPOSED_PRESETS) {
      expect(withoutGo2.some((e) => e.id === def.id)).toBe(false);
    }
  });

  it('loads and composes Go2 + Compute + Mid360 + ReSpeaker with startup parity, TF tree, contract, and shared cache', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiUrl: `${CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const loader = new CatalogSpecLoader({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const entry = catalog.entries.find((e) => e.id === 'go2_compute_mid360_respeaker')!;
    const spec = await loader.load(catalog, entry);

    // Constituent entries are cached by CatalogSpecLoader
    expect(loader.hasCached('go2_webrtc')).toBe(true);
    expect(loader.hasCached('go2_compute')).toBe(true);
    expect(loader.hasCached('mid360')).toBe(true);
    expect(loader.hasCached('respeaker')).toBe(true);

    // Exact structural parity with composeDefaultGo2StartupRig
    const [go2, compute, lidar, respeaker] = await Promise.all([
      loadCatalogEntrySpec(catalog, catalog.entries.find((e) => e.id === 'go2_webrtc')!, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      loadCatalogEntrySpec(catalog, catalog.entries.find((e) => e.id === 'go2_compute')!, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      loadCatalogEntrySpec(catalog, catalog.entries.find((e) => e.id === 'mid360')!, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      loadCatalogEntrySpec(catalog, catalog.entries.find((e) => e.id === 'respeaker')!, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ]);
    const startupSpec = composeDefaultGo2StartupRig({ go2, compute, lidar, respeaker });
    expect(spec).toEqual(startupSpec);

    // Verify hierarchy, parent frames, and transforms
    expect(spec.name).toBe('go2');
    expect(spec.root_link).toBe('base');
    expect(spec.mounts).toHaveLength(1);
    const computeMount = spec.mounts[0]!;
    expect(computeMount.name).toBe('compute');
    expect(computeMount.parent).toBe('base');
    expect(computeMount.xyz).toEqual([0, 0, 0]);
    expect(computeMount.rpy_deg).toEqual([0, 0, 0]);
    expect(computeMount.rig.mounts.map((m) => [m.name, m.parent, m.xyz, m.rpy_deg])).toEqual([
      ['lidar', 'lidar_mount', [0, 0, 0], [0, 0, 0]],
      ['respeaker', 'top_mount', [0, 0, 0], [0, 0, 0]],
    ]);

    // TF tree includes root + compute + mid360 + respeaker frames
    const tf = buildTfTreeGraph(spec);
    const frameNames = new Set(tf.nodes.map((n) => n.frameName));
    expect(frameNames.has('base')).toBe(true);
    expect(frameNames.has('go2_compute_base')).toBe(true);
    expect(frameNames.has('lidar_mount')).toBe(true);
    expect(frameNames.has('top_mount')).toBe(true);
    expect(frameNames.has('mid360_base')).toBe(true);
    expect(frameNames.has('mid360_link')).toBe(true);
    expect(frameNames.has('respeaker_base')).toBe(true);
    expect(frameNames.has('respeaker_mic_array')).toBe(true);

    // Contract aggregation includes Go2WebRtcContract + Mid360Contract
    const contract = aggregateComposedContract(spec);
    const contractNames = contract.rigs.map((r) => r.contractName).filter(Boolean);
    expect(contractNames).toEqual(expect.arrayContaining(['Go2WebRtcContract', 'Mid360Contract']));
  });

  it('loads and composes Go2 + RealSense D435i with accurate front_camera mount, TF tree, contract, and Joined URDF', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiUrl: `${CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const loader = new CatalogSpecLoader({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const entry = catalog.entries.find((e) => e.id === 'go2_realsense_d435i')!;
    const spec = await loader.load(catalog, entry);

    expect(loader.hasCached('go2_webrtc')).toBe(true);
    expect(loader.hasCached('realsense_d435i')).toBe(true);

    // Matches composeGo2RealSenseRig helper
    const [go2, realsense] = await Promise.all([
      loader.load(catalog, catalog.entries.find((e) => e.id === 'go2_webrtc')!),
      loader.load(catalog, catalog.entries.find((e) => e.id === 'realsense_d435i')!),
    ]);
    const helperSpec = composeGo2RealSenseRig({ go2, realsense }, {
      xyz: entry.composition!.mounts[0]!.xyz,
      rpy_deg: entry.composition!.mounts[0]!.rpy_deg,
    });
    expect(spec).toEqual(helperSpec);

    // Hierarchy & mount target (non-clipping brow clearance above Go2's front_camera lens)
    expect(spec.name).toBe('go2');
    expect(spec.root_link).toBe('base');
    expect(spec.mounts).toHaveLength(1);
    const rsMount = spec.mounts[0]!;
    expect(rsMount.name).toBe('realsense');
    expect(rsMount.parent).toBe('front_camera');
    expect(rsMount.xyz).toEqual([0, 0, 0.025]);
    expect(rsMount.rpy_deg).toEqual([0, 0, 0]);
    expect(rsMount.rig.name).toBe('realsense_d435i');
    expect(rsMount.rig.root_link).toBe('bottom_screw_frame');

    // TF tree includes Go2 front_camera + all 15 RealSense frames
    const tf = buildTfTreeGraph(spec);
    const frameNames = new Set(tf.nodes.map((n) => n.frameName));
    expect(frameNames.has('base')).toBe(true);
    expect(frameNames.has('front_camera')).toBe(true);
    expect(frameNames.has('bottom_screw_frame')).toBe(true);
    expect(frameNames.has('camera_link')).toBe(true);
    expect(frameNames.has('depth_optical_frame')).toBe(true);
    expect(frameNames.has('color_optical_frame')).toBe(true);
    expect(frameNames.has('imu_optical_frame')).toBe(true);

    // Contract aggregation includes Go2WebRtcContract + RealSenseContract
    const contract = aggregateComposedContract(spec);
    const rsContract = contract.rigs.find((r) => r.mountPath.join('.') === 'realsense');
    expect(rsContract?.contractName).toBe('RealSenseContract');
    expect(rsContract?.outputs.map((o) => `${o.port}:${o.type}`)).toEqual([
      'color:Image',
      'depth:Image',
      'imu:Imu',
    ]);

    // Joined URDF composes cleanly without synthesis
    const joined = await composeJoinedUrdfForSpec(spec, {
      catalog,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      robotName: 'go2_realsense_d435i',
    });
    expect(joined.summary.synthesizedRigs).toEqual([]);
    expect(joined.summary.actuatedJointCount).toBe(12);
    const robot = parseUrdfXml(joined.urdfXml);
    expect(robot.tag).toBe('robot');
  });

  it('emits clean idiomatic @rc.rig class and script Python code with stock imports and zero temporary numbered names', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const catalog = await fetchStudioCatalog({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiUrl: `${CATALOG_ORIGIN}/api/catalog`,
      staticUrl: `${CATALOG_ORIGIN}/catalog/catalog.json`,
    });

    const computeEntry = catalog.entries.find((e) => e.id === 'go2_compute_mid360_respeaker')!;
    const realsenseEntry = catalog.entries.find((e) => e.id === 'go2_realsense_d435i')!;

    const computeSpec: RigSpec = await loadCatalogEntrySpec(catalog, computeEntry, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const realsenseSpec: RigSpec = await loadCatalogEntrySpec(catalog, realsenseEntry, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const expectedComputeClass = [
      'import ribcage as rc',
      '',
      'from hardware.go2_compute.rig import Go2Compute',
      'from hardware.mid360.rig import Mid360',
      'from hardware.respeaker.rig import ReSpeaker',
      'from rigs.go2 import Go2WebRtc',
      '',
      '',
      '@rc.rig(category="composed")',
      'class Go2WebRtcRig(Go2WebRtc):',
      '    def build(self) -> None:',
      '        super().build()',
      '        compute = Go2Compute()',
      '        compute.attach(Mid360(), parent="lidar_mount", name="lidar")',
      '        compute.attach(ReSpeaker(), parent="top_mount", name="respeaker")',
      '        self.attach(compute, parent="base", name="compute")',
      '',
    ].join('\n');

    const expectedComputeScript = [
      'from hardware.go2_compute.rig import Go2Compute',
      'from hardware.mid360.rig import Mid360',
      'from hardware.respeaker.rig import ReSpeaker',
      'from rigs.go2 import Go2WebRtc',
      '',
      'rig = Go2WebRtc()',
      'compute = Go2Compute()',
      'compute.attach(Mid360(), parent="lidar_mount", name="lidar")',
      'compute.attach(ReSpeaker(), parent="top_mount", name="respeaker")',
      'rig.attach(compute, parent="base", name="compute")',
      '',
    ].join('\n');

    expect(
      generateRigPythonCode(computeSpec, 'rig', { catalog: catalog.entries, mode: 'class' }),
    ).toBe(expectedComputeClass);
    expect(
      generateRigPythonCode(computeSpec, 'rig', { catalog: catalog.entries, mode: 'script' }),
    ).toBe(expectedComputeScript);

    const rsClass = generateRigPythonCode(realsenseSpec, 'rig', {
      catalog: catalog.entries,
      mode: 'class',
    });
    const rsScript = generateRigPythonCode(realsenseSpec, 'rig', {
      catalog: catalog.entries,
      mode: 'script',
    });

    const expectedRsClass = [
      'from ribcage.msgs import Transform',
      'import ribcage as rc',
      '',
      'from hardware.realsense.rig import RealSenseD435i',
      'from rigs.go2 import Go2WebRtc',
      '',
      '',
      '@rc.rig(category="composed")',
      'class Go2WebRtcRig(Go2WebRtc):',
      '    def build(self) -> None:',
      '        super().build()',
      '        self.attach(RealSenseD435i(), parent="front_camera", name="realsense", transform=Transform.from_xyz(z=0.025))',
      '',
    ].join('\n');

    const expectedRsScript = [
      'from ribcage.msgs import Transform',
      '',
      'from hardware.realsense.rig import RealSenseD435i',
      'from rigs.go2 import Go2WebRtc',
      '',
      'rig = Go2WebRtc()',
      'rig.attach(RealSenseD435i(), parent="front_camera", name="realsense", transform=Transform.from_xyz(z=0.025))',
      '',
    ].join('\n');

    expect(rsClass).toBe(expectedRsClass);
    expect(rsScript).toBe(expectedRsScript);

    // Zero temporary numbered names (_1, _2, etc.) across both presets & modes
    for (const code of [expectedComputeClass, expectedComputeScript, rsClass, rsScript]) {
      expect(code).not.toMatch(/\b[a-zA-Z]+_[0-9]+\s*=/);
    }
  });

  it('loads both composed presets via one-click catalog picker and ?preset= startup option in RibcageStudioApp', async () => {
    const fetchImpl = makeCatalogDiskFetch();
    const root = document.createElement('div');
    document.body.appendChild(root);

    const app = new RibcageStudioApp(root, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      initialPreset: 'go2_realsense_d435i',
    });
    await flushAsync();

    // Started directly into Go2 + RealSense D435i via ?preset=
    expect(app.getSpec()?.name).toBe('go2');
    expect(app.getSpec()?.mounts.map((m) => m.name)).toEqual(['realsense']);
    expect(app.getSpec()?.mounts[0]?.parent).toBe('front_camera');

    // Click the Composed category pill in the catalog picker
    const composedPill = Array.from(root.querySelectorAll<HTMLButtonElement>('.studio-cat-pill')).find(
      (btn) => btn.textContent?.includes('Composed'),
    );
    expect(composedPill).toBeDefined();
    composedPill!.click();
    await flushAsync(4);

    const cards = Array.from(root.querySelectorAll<HTMLElement>('.studio-catalog-card'));
    const cardTitles = cards.map(
      (c) => c.querySelector('.studio-catalog-title')?.textContent?.trim() ?? '',
    );
    expect(cardTitles).toEqual(
      expect.arrayContaining([
        'Unitree Go2 + Mid-360',
        'Go2 + Compute + Mid360 + ReSpeaker',
        'Go2 + RealSense D435i',
      ]),
    );

    // One-click Load Base on Go2 + Compute + Mid360 + ReSpeaker
    const computeCard = cards.find(
      (c) =>
        c.querySelector('.studio-catalog-title')?.textContent?.trim() ===
        'Go2 + Compute + Mid360 + ReSpeaker',
    )!;
    const loadComputeBtn = Array.from(computeCard.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Load Base'),
    )!;
    loadComputeBtn.click();
    await flushAsync();

    expect(app.getSpec()?.mounts.map((m) => m.name)).toEqual(['compute']);
    expect(app.getSpec()?.mounts[0]?.rig.mounts.map((m) => m.name)).toEqual([
      'lidar',
      'respeaker',
    ]);

    app.destroy();
  });
});
