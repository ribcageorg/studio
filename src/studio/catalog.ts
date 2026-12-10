import { extractResponseErrorMessage, loadRigSpec, resolveAssetUrl } from '../spec/loader';
import type { RigSpec } from '../spec/types';

export interface CatalogEntry {
  id: string;
  title: string;
  category: string;
  description: string;
  spec: string;
  specUrl?: string;
  glb: string;
  glb_bytes: number;
  source_hash: string;
  link_count: number;
  mount_count: number;
  maker?: string | null;
  dof?: number | null;
  tags?: string[];
  attachable?: boolean;
  lazy?: boolean;
  cached?: boolean;
}

export interface CatalogDocument {
  schema_version: string;
  entries: CatalogEntry[];
}

export interface LoadedCatalog {
  source: 'api' | 'static';
  baseUrl: string;
  entries: CatalogEntry[];
}

export type CoreCatalogCategory =
  | 'all'
  | 'quadruped'
  | 'humanoid'
  | 'arm'
  | 'hand'
  | 'sensor'
  | 'drone'
  | 'mobile'
  | 'other';

export interface CatalogCategoryPill {
  key: string;
  label: string;
  count: number;
}

const CORE_CATEGORY_PILLS: ReadonlyArray<{ key: CoreCatalogCategory; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'quadruped', label: 'Quadruped' },
  { key: 'humanoid', label: 'Humanoid' },
  { key: 'arm', label: 'Arm' },
  { key: 'hand', label: 'Hand' },
  { key: 'sensor', label: 'Sensor' },
  { key: 'drone', label: 'Drone' },
  { key: 'mobile', label: 'Mobile' },
  { key: 'other', label: 'Other' },
];

const EXTRA_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  composed: 'Composed',
};

const ATTACHABLE_CATEGORIES = new Set([
  'sensor',
  'payload',
  'lidar',
  'camera',
  'arm',
  'hand',
  'gripper',
  'end_effector',
]);

const ATTACHABLE_TAGS = new Set([
  'end_effector',
  'gripper',
  'hand',
  'arm',
  'dual_arm',
  'sensor',
  'compute',
  'accessory',
  'bracket',
]);

function isValidCatalogDoc(raw: unknown): raw is CatalogDocument {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    Array.isArray((raw as CatalogDocument).entries) &&
    (raw as CatalogDocument).entries.every(
      (e) =>
        typeof e === 'object' &&
        e !== null &&
        typeof e.id === 'string' &&
        (typeof e.spec === 'string' || typeof e.specUrl === 'string'),
    )
  );
}

/**
 * Resolves the relative or absolute spec path for a catalog entry, supporting
 * both canonical `spec` and defensive `specUrl` aliases.
 */
export function resolveCatalogEntrySpecPath(entry: Pick<CatalogEntry, 'spec' | 'specUrl'>): string {
  const path = (entry.spec || entry.specUrl || '').trim();
  return path;
}

/**
 * Fetches the Ribcage Studio hardware catalog.
 * Attempts local `ribcage studio` server (`/api/catalog`) first, then gracefully
 * falls back to the static bundled starter catalog (`./catalog/catalog.json`).
 */
export async function fetchStudioCatalog(options?: {
  fetchImpl?: typeof fetch;
  apiUrl?: string;
  staticUrl?: string;
}): Promise<LoadedCatalog> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const apiUrl = options?.apiUrl ?? '/api/catalog';
  const staticUrl = options?.staticUrl ?? './catalog/catalog.json';

  if (!fetchFn) {
    throw new Error('fetch is not available to load studio catalog');
  }

  // 1. Try local `ribcage studio` API first
  try {
    const apiRes = await fetchFn(apiUrl, { headers: { Accept: 'application/json' } });
    const contentType = apiRes.headers?.get?.('content-type') ?? '';
    if (apiRes.ok && (!contentType || contentType.includes('json'))) {
      const data: unknown = await apiRes.json();
      if (isValidCatalogDoc(data) && data.entries.length > 0) {
        const base = apiRes.url || apiUrl;
        const normalizedBase = base.endsWith('/') ? base : `${base}/`;
        return {
          source: 'api',
          baseUrl: normalizedBase,
          entries: data.entries,
        };
      }
    }
  } catch {
    // Expected when hosted statically without `ribcage studio` backend
  }

  // 2. Fallback to static bundled starter catalog
  const staticRes = await fetchFn(staticUrl, { headers: { Accept: 'application/json' } });
  if (!staticRes.ok) {
    const detail = await extractResponseErrorMessage(staticRes);
    throw new Error(
      detail ?? `Failed to load starter catalog "${staticUrl}": HTTP ${staticRes.status}`,
    );
  }
  const staticData: unknown = await staticRes.json();
  if (!isValidCatalogDoc(staticData)) {
    throw new Error(`Invalid starter catalog format at "${staticUrl}"`);
  }
  return {
    source: 'static',
    baseUrl: staticRes.url || staticUrl,
    entries: staticData.entries,
  };
}

export async function loadCatalogEntrySpec(
  catalog: LoadedCatalog,
  entry: CatalogEntry,
  options?: { fetchImpl?: typeof fetch },
): Promise<RigSpec> {
  const specPath = resolveCatalogEntrySpecPath(entry);
  if (!specPath) {
    throw new Error(`Catalog entry "${entry.id}" is missing a spec URL`);
  }
  const specUrl = resolveAssetUrl(specPath, catalog.baseUrl);
  const { spec } = await loadRigSpec(specUrl, {
    baseUrl: specUrl,
    fetchImpl: options?.fetchImpl,
  });
  return spec;
}

/**
 * Updates a catalog entry in-place after its spec has been fetched and decimated
 * on demand so subsequent renders mark it ready/cached with live link counts.
 */
export function markCatalogEntryReady(entry: CatalogEntry, spec: RigSpec): CatalogEntry {
  entry.lazy = false;
  entry.cached = true;
  const linkCount = spec.assets?.link_nodes?.length ?? spec.links?.length ?? 0;
  if (linkCount > 0) {
    entry.link_count = linkCount;
  }
  if (Array.isArray(spec.mounts)) {
    entry.mount_count = spec.mounts.length;
  }
  if (!entry.glb && spec.assets?.glb) {
    entry.glb = spec.assets.glb;
  }
  return entry;
}

/**
 * Client-side cache + in-flight request deduplicator for catalog RigSpecs.
 * Prevents duplicate on-demand URDF fetch/decimation calls on double-clicks
 * or concurrent drag-and-drop actions.
 */
export class CatalogSpecLoader {
  private readonly cache = new Map<string, RigSpec>();
  private readonly inflight = new Map<string, Promise<RigSpec>>();
  private readonly fetchImpl?: typeof fetch;

  constructor(options?: { fetchImpl?: typeof fetch }) {
    this.fetchImpl = options?.fetchImpl;
  }

  getCached(id: string): RigSpec | null {
    return this.cache.get(id) ?? null;
  }

  hasCached(id: string): boolean {
    return this.cache.has(id);
  }

  isLoading(id: string): boolean {
    return this.inflight.has(id);
  }

  async load(catalog: LoadedCatalog, entry: CatalogEntry): Promise<RigSpec> {
    const cached = this.cache.get(entry.id);
    if (cached) {
      return structuredClone(cached);
    }

    const existing = this.inflight.get(entry.id);
    if (existing) {
      return existing.then((spec) => structuredClone(spec));
    }

    const promise = loadCatalogEntrySpec(catalog, entry, {
      fetchImpl: this.fetchImpl,
    })
      .then((spec) => {
        this.cache.set(entry.id, spec);
        markCatalogEntryReady(entry, spec);
        return spec;
      })
      .finally(() => {
        this.inflight.delete(entry.id);
      });

    this.inflight.set(entry.id, promise);
    return promise.then((spec) => structuredClone(spec));
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }
}

export function isSensorOrPayloadCategory(category: string): boolean {
  return ATTACHABLE_CATEGORIES.has(category.trim().toLowerCase());
}

/**
 * Determines whether a catalog entry should be treated as attachable hardware
 * (sensors, payloads, arms, hands/grippers). Respects explicit `entry.attachable`
 * from `ribcage studio` first, then falls back to category & tags.
 */
export function isAttachableCatalogEntry(entry: CatalogEntry): boolean {
  if (typeof entry.attachable === 'boolean') {
    return entry.attachable;
  }
  if (isSensorOrPayloadCategory(entry.category)) {
    return true;
  }
  if (Array.isArray(entry.tags)) {
    return entry.tags.some((tag) => ATTACHABLE_TAGS.has(tag.trim().toLowerCase()));
  }
  return false;
}

export function isLazyCatalogEntry(entry: CatalogEntry): boolean {
  return Boolean(entry.lazy);
}

/**
 * Normalizes a raw catalog category string onto a canonical filter pill key.
 */
export function normalizeCatalogCategory(category: string): string {
  const c = category.trim().toLowerCase();
  if (!c) return 'other';
  if (c === 'lidar' || c === 'camera' || c === 'payload') return 'sensor';
  if (c === 'gripper' || c === 'end_effector') return 'hand';
  if (c === 'wheeled' || c === 'rover' || c === 'mobile_manipulator') return 'mobile';
  if (c === 'quadrotor' || c === 'uav') return 'drone';
  if (c === 'biped') return 'humanoid';
  if (c === 'dual_arm' || c === 'manipulator') return 'arm';
  if (c === 'accessory' || c === 'compute' || c === 'bracket' || c === 'cage') return 'other';
  return c;
}

function formatExtraCategoryLabel(key: string): string {
  if (EXTRA_CATEGORY_LABELS[key]) {
    return EXTRA_CATEGORY_LABELS[key];
  }
  return key
    .split(/[_-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Case-insensitive multi-token AND search across title, id, maker, category,
 * tags, DoF, and description.
 */
export function matchesCatalogSearch(entry: CatalogEntry, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const normalizedCat = normalizeCatalogCategory(entry.category);
  const dofText =
    typeof entry.dof === 'number' && entry.dof > 0 ? `${entry.dof} dof ${entry.dof}-dof` : '';
  const haystack = [
    entry.title,
    entry.id,
    entry.maker ?? '',
    entry.category,
    normalizedCat,
    ...(entry.tags ?? []),
    dofText,
    entry.description,
  ]
    .join(' ')
    .toLowerCase();

  return tokens.every((token) => haystack.includes(token));
}

/**
 * Filters catalog entries by both search query and active category pill.
 */
export function filterCatalogEntries(
  entries: readonly CatalogEntry[],
  options: { query?: string; category?: string } = {},
): CatalogEntry[] {
  const query = options.query ?? '';
  const activeCategory = (options.category ?? 'all').trim().toLowerCase() || 'all';

  return entries.filter((entry) => {
    if (!matchesCatalogSearch(entry, query)) {
      return false;
    }
    if (activeCategory === 'all') {
      return true;
    }
    return normalizeCatalogCategory(entry.category) === activeCategory;
  });
}

/**
 * Computes category filter pills with live match counts evaluated against
 * the current search query. Always includes the core taxonomy (`All`,
 * `Quadruped`, `Humanoid`, `Arm`, `Hand`, `Sensor`, `Drone`, `Mobile`, `Other`)
 * plus `Composed` and any extra categories present in the catalog.
 */
export function computeCatalogCategoryPills(
  entries: readonly CatalogEntry[],
  searchQuery = '',
): CatalogCategoryPill[] {
  const allCategoriesPresent = new Set<string>();
  for (const entry of entries) {
    allCategoriesPresent.add(normalizeCatalogCategory(entry.category));
  }

  const searchMatches = entries.filter((entry) => matchesCatalogSearch(entry, searchQuery));
  const counts = new Map<string, number>();
  for (const entry of searchMatches) {
    const key = normalizeCatalogCategory(entry.category);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const pills: CatalogCategoryPill[] = [];
  const seenKeys = new Set<string>();

  for (const core of CORE_CATEGORY_PILLS) {
    seenKeys.add(core.key);
    pills.push({
      key: core.key,
      label: core.label,
      count: core.key === 'all' ? searchMatches.length : (counts.get(core.key) ?? 0),
    });
  }

  if (allCategoriesPresent.has('composed')) {
    seenKeys.add('composed');
    pills.push({
      key: 'composed',
      label: 'Composed',
      count: counts.get('composed') ?? 0,
    });
  }

  const extraKeys = [...allCategoriesPresent]
    .filter((k) => !seenKeys.has(k))
    .sort((a, b) => a.localeCompare(b));
  for (const key of extraKeys) {
    pills.push({
      key,
      label: formatExtraCategoryLabel(key),
      count: counts.get(key) ?? 0,
    });
  }

  return pills;
}

/**
 * Formats maker and DoF metadata for catalog cards (omitting `0 DoF` or null DoF).
 */
export function formatCatalogMakerDof(entry: Pick<CatalogEntry, 'maker' | 'dof'>): {
  maker: string | null;
  dofLabel: string | null;
} {
  const rawMaker = typeof entry.maker === 'string' ? entry.maker.trim() : '';
  const maker = rawMaker.length > 0 ? rawMaker : null;
  const dofLabel =
    typeof entry.dof === 'number' && Number.isFinite(entry.dof) && entry.dof > 0
      ? `${entry.dof} DoF`
      : null;
  return { maker, dofLabel };
}

/**
 * Formats compact footer stats for a catalog card, displaying `ON-DEMAND` for
 * unmaterialized lazy entries rather than `0 B · 0L`.
 */
export function formatCatalogEntryStats(
  entry: Pick<CatalogEntry, 'glb_bytes' | 'link_count' | 'lazy' | 'cached'>,
): { text: string; isOnDemand: boolean } {
  if (entry.lazy && entry.glb_bytes === 0 && entry.link_count === 0) {
    return {
      text: entry.cached ? 'ON-DEMAND · CACHED' : 'ON-DEMAND',
      isOnDemand: true,
    };
  }
  if (entry.glb_bytes > 0) {
    return {
      text: `${formatBytes(entry.glb_bytes)} · ${entry.link_count}L`,
      isOnDemand: false,
    };
  }
  if (entry.link_count > 0) {
    return {
      text: `READY · ${entry.link_count}L`,
      isOnDemand: false,
    };
  }
  return {
    text: entry.lazy ? 'ON-DEMAND' : 'READY',
    isOnDemand: Boolean(entry.lazy),
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  return `${(kib / 1024).toFixed(2)} MiB`;
}
