import { isInMemoryGlbUri } from '../spec/inMemoryRigRegistry';
import {
  extractResponseErrorMessage,
  loadRigSpec,
  registerResolvedAssetOriginalPath,
  resolveAssetUrl,
} from '../spec/loader';
import type { BuiltinMountSpec, CatalogUrdfSource, MountHintSpec, RigSpec } from '../spec/types';
import { cloneUrdfSource, resolveUrdfUrl } from '../spec/urdfUrlUtils';

export type { CatalogUrdfSource };

export type CatalogLoadProgressCallback = (loaded: number, total: number, label: string) => void;

export interface CatalogEntryTierBadge {
  label: 'BUNDLED' | 'URDF · ON DEMAND' | 'CACHED';
  kind: 'bundled' | 'on-demand' | 'cached';
}

export interface CatalogEntry {
  id: string;
  title: string;
  category: string;
  description: string;
  spec: string;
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
  urdf?: string;
  urdf_meshes?: Record<string, string>;
  urdf_manifest?: string;
  python_attr?: string;
  urdf_source?: CatalogUrdfSource;
  is_target?: boolean;
  default_name?: string | null;
  accepts_name?: boolean;
  builtin_mounts?: BuiltinMountSpec[];
  default_mount_name?: string | null;
  mount_hints?: MountHintSpec[];
  python_preset?: string | null;
  python_import?: string | null;
}

export interface CatalogDocument {
  schema_version: string;
  entries: CatalogEntry[];
  target_rig?: string | null;
}

export interface LoadedCatalog {
  source: 'api' | 'remote' | 'static';
  baseUrl: string;
  entries: CatalogEntry[];
  target_rig?: string | null;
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
        (typeof e.spec === 'string' ||
          (typeof e.urdf_source === 'object' && e.urdf_source !== null)),
    )
  );
}

/**
 * Resolves the canonical relative or absolute `spec` path for a catalog entry.
 */
export function resolveCatalogEntrySpecPath(entry: Pick<CatalogEntry, 'spec'>): string {
  return (entry.spec || '').trim();
}

/**
 * Normalizes a user-supplied or env-configured catalog URL so both directory URLs
 * (`https://cdn.example.com/catalog`, `https://cdn.example.com/catalog/`) and full
 * JSON document URLs (`https://cdn.example.com/catalog/catalog.json`) work cleanly.
 */
export function normalizeCatalogTargetUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';

  if (/\.json$/i.test(pathPart) || /\/api\/catalog\/?$/i.test(pathPart)) {
    return trimmed;
  }
  const basePath = pathPart.endsWith('/') ? pathPart : `${pathPart}/`;
  return `${basePath}catalog.json${queryPart}${hashPart}`;
}

/**
 * Resolves a configured remote/static catalog URL using canonical precedence:
 *   1. Explicit `catalogUrl` option / `?catalog=<url>` URL query parameter
 *   2. `envCatalogUrl` option / `import.meta.env.VITE_CATALOG_URL` build env var
 *   3. `null` (caller proceeds to live `/api/catalog` probe -> `./catalog/catalog.json`)
 */
export function resolveConfiguredCatalogUrl(options?: {
  catalogUrl?: string | null;
  envCatalogUrl?: string | null;
  locationSearch?: string;
}): string | null {
  const explicit = options?.catalogUrl?.trim();
  if (explicit) {
    return normalizeCatalogTargetUrl(explicit);
  }

  const search =
    options?.locationSearch ??
    (typeof window !== 'undefined' ? window.location.search : '');
  if (search) {
    const fromQuery = new URLSearchParams(search).get('catalog')?.trim();
    if (fromQuery) {
      return normalizeCatalogTargetUrl(fromQuery);
    }
  }

  const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
  const envVal = (
    options?.envCatalogUrl !== undefined ? options.envCatalogUrl : metaEnv?.VITE_CATALOG_URL
  )?.trim();
  if (envVal) {
    return normalizeCatalogTargetUrl(envVal);
  }

  return null;
}

/**
 * Resolves relative `urdf`, `urdf_meshes`, and `urdf_manifest` URLs on a catalog
 * entry against the active catalog base URL.
 */
export function resolveCatalogEntryUrdfAssets(
  entry: CatalogEntry,
  baseUrl?: string,
): CatalogEntry {
  const resolved: CatalogEntry = { ...entry };
  if (entry.urdf) {
    const resolvedUrdf = resolveUrdfUrl(entry.urdf, baseUrl);
    if (resolvedUrdf !== entry.urdf) {
      registerResolvedAssetOriginalPath(resolvedUrdf, entry.urdf);
    }
    resolved.urdf = resolvedUrdf;
  }
  if (entry.urdf_meshes) {
    const meshes: Record<string, string> = {};
    for (const [k, v] of Object.entries(entry.urdf_meshes)) {
      const resolvedMesh = resolveAssetUrl(v, baseUrl);
      if (resolvedMesh !== v) {
        registerResolvedAssetOriginalPath(resolvedMesh, v);
      }
      meshes[k] = resolvedMesh;
    }
    resolved.urdf_meshes = meshes;
  }
  if (entry.urdf_manifest) {
    const resolvedManifest = resolveAssetUrl(entry.urdf_manifest, baseUrl);
    if (resolvedManifest !== entry.urdf_manifest) {
      registerResolvedAssetOriginalPath(resolvedManifest, entry.urdf_manifest);
    }
    resolved.urdf_manifest = resolvedManifest;
  }
  if (entry.urdf_source) {
    const clonedSource = cloneUrdfSource(entry.urdf_source);
    const resolvedUrdfUrl = resolveUrdfUrl(clonedSource.urdf_url, baseUrl);
    if (resolvedUrdfUrl !== clonedSource.urdf_url) {
      registerResolvedAssetOriginalPath(resolvedUrdfUrl, clonedSource.urdf_url);
    }
    clonedSource.urdf_url = resolvedUrdfUrl;
    resolved.urdf_source = clonedSource;
  }
  return resolved;
}

/**
 * Fetches the Ribcage Studio hardware catalog.
 * Precedence:
 *   1. Configured remote/custom catalog (`?catalog=<url>` or `VITE_CATALOG_URL`)
 *   2. Local `ribcage studio` server (`/api/catalog`)
 *   3. Static bundled starter catalog (`./catalog/catalog.json`)
 */
export async function fetchStudioCatalog(options?: {
  fetchImpl?: typeof fetch;
  catalogUrl?: string | null;
  envCatalogUrl?: string | null;
  locationSearch?: string;
  apiUrl?: string;
  staticUrl?: string;
}): Promise<LoadedCatalog> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const apiUrl = options?.apiUrl ?? '/api/catalog';
  const staticUrl = options?.staticUrl ?? './catalog/catalog.json';

  if (!fetchFn) {
    throw new Error('fetch is not available to load studio catalog');
  }

  // 1. Configured remote/custom catalog URL (?catalog=<url> or VITE_CATALOG_URL)
  const configuredUrl = resolveConfiguredCatalogUrl({
    catalogUrl: options?.catalogUrl,
    envCatalogUrl: options?.envCatalogUrl,
    locationSearch: options?.locationSearch,
  });
  if (configuredUrl) {
    const remoteRes = await fetchFn(configuredUrl, { headers: { Accept: 'application/json' } });
    if (!remoteRes.ok) {
      const detail = await extractResponseErrorMessage(remoteRes);
      throw new Error(
        detail ?? `Failed to load catalog "${configuredUrl}": HTTP ${remoteRes.status}`,
      );
    }
    const remoteData: unknown = await remoteRes.json();
    if (!isValidCatalogDoc(remoteData)) {
      throw new Error(`Invalid catalog format at "${configuredUrl}"`);
    }
    const baseUrl = remoteRes.url || configuredUrl;
    return {
      source: 'remote',
      baseUrl,
      entries: remoteData.entries.map((entry) => resolveCatalogEntryUrdfAssets(entry, baseUrl)),
    };
  }

  // 2. Try local `ribcage studio` API first
  try {
    const apiRes = await fetchFn(apiUrl, { headers: { Accept: 'application/json' } });
    const contentType = apiRes.headers?.get?.('content-type') ?? '';
    if (apiRes.ok && (!contentType || contentType.includes('json'))) {
      const data: unknown = await apiRes.json();
      if (isValidCatalogDoc(data) && data.entries.length > 0) {
        const base = apiRes.url || apiUrl;
        const normalizedBase = base.endsWith('/') ? base : `${base}/`;
        const target_rig =
          typeof data.target_rig === 'string' && data.target_rig.trim().length > 0
            ? data.target_rig.trim()
            : null;
        return {
          source: 'api',
          baseUrl: normalizedBase,
          entries: data.entries.map((entry) =>
            resolveCatalogEntryUrdfAssets(entry, normalizedBase),
          ),
          ...(target_rig ? { target_rig } : {}),
        };
      }
    }
  } catch {
    // Expected when hosted statically without `ribcage studio` backend
  }

  // 3. Fallback to static bundled starter catalog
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
  const staticBase = staticRes.url || staticUrl;
  return {
    source: 'static',
    baseUrl: staticBase,
    entries: staticData.entries.map((entry) => resolveCatalogEntryUrdfAssets(entry, staticBase)),
  };
}

function synthesizeUrdfSourceFromUrl(urdfUrl: string): CatalogUrdfSource {
  const trimmed = urdfUrl.trim();
  const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
  try {
    const parsed = new URL(trimmed, baseHref);
    const slashIdx = parsed.pathname.lastIndexOf('/');
    const dirPath = slashIdx >= 0 ? parsed.pathname.slice(0, slashIdx) : '';
    const fileName = slashIdx >= 0 ? parsed.pathname.slice(slashIdx + 1) : parsed.pathname;
    const rawBaseUrl = `${parsed.origin}${dirPath}`;
    return {
      host: parsed.host,
      repo: '',
      commit: '',
      package_dir: '',
      urdf_path: fileName || 'robot.urdf',
      raw_base_url: rawBaseUrl,
      urdf_url: parsed.toString(),
    };
  } catch {
    const slashIdx = trimmed.lastIndexOf('/');
    const rawBaseUrl = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : '';
    const fileName = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
    return {
      host: '',
      repo: '',
      commit: '',
      package_dir: '',
      urdf_path: fileName || 'robot.urdf',
      raw_base_url: rawBaseUrl,
      urdf_url: trimmed,
    };
  }
}

/**
 * Returns true if this catalog entry is a pre-built bundled starter (local `.rig.json` + `.glb`)
 * rather than an on-demand library robot. Remains stable after an on-demand robot is cached.
 */
export function isBundledCatalogEntry(
  entry: Pick<CatalogEntry, 'spec' | 'glb' | 'glb_bytes' | 'lazy'>,
): boolean {
  if (entry.lazy) return false;
  if (entry.glb_bytes > 0) return true;
  const specPath = resolveCatalogEntrySpecPath(entry);
  return (
    specPath.length > 0 &&
    !specPath.startsWith('/api/robots/') &&
    !isInMemoryGlbUri(entry.glb)
  );
}

/**
 * Returns true if loading this catalog entry should fetch and parse its upstream URDF
 * directly in the browser via `loadRemoteUrdfRig` instead of fetching a `.rig.json` spec.
 * In `api` mode, lazy entries with a `/api/robots/...` spec path stay on the backend API.
 */
export function isRemoteUrdfCatalogEntry(
  catalog: Pick<LoadedCatalog, 'source'>,
  entry: Pick<CatalogEntry, 'spec' | 'lazy' | 'urdf_source' | 'urdf'>,
): boolean {
  const hasRemoteSource = Boolean(entry.urdf_source || entry.urdf?.trim());
  if (!hasRemoteSource) return false;
  const specPath = resolveCatalogEntrySpecPath(entry);
  if (catalog.source === 'api' && specPath.length > 0) {
    return false;
  }
  if (!specPath) {
    return true;
  }
  return Boolean(entry.lazy && (catalog.source === 'static' || catalog.source === 'remote'));
}

function mergeDeclarativeCatalogMetadata(spec: RigSpec, entry: CatalogEntry): void {
  if (!spec.category && entry.category) {
    spec.category = entry.category;
  }
  if (!spec.default_name && entry.default_name) {
    spec.default_name = entry.default_name;
  }
  if (spec.accepts_name === undefined && entry.accepts_name !== undefined) {
    spec.accepts_name = entry.accepts_name;
  }
  if ((!spec.builtin_mounts || spec.builtin_mounts.length === 0) && entry.builtin_mounts?.length) {
    spec.builtin_mounts = structuredClone(entry.builtin_mounts);
  }
  if (!spec.default_mount_name && entry.default_mount_name) {
    spec.default_mount_name = entry.default_mount_name;
  }
  if ((!spec.mount_hints || spec.mount_hints.length === 0) && entry.mount_hints?.length) {
    spec.mount_hints = structuredClone(entry.mount_hints);
  }
  if (!spec.python_preset && entry.python_preset) {
    spec.python_preset = entry.python_preset;
  }
  if (!spec.python_import && entry.python_import) {
    spec.python_import = entry.python_import;
  }
}

export async function loadCatalogEntrySpec(
  catalog: LoadedCatalog,
  entry: CatalogEntry,
  options?: {
    fetchImpl?: typeof fetch;
    onProgress?: CatalogLoadProgressCallback;
  },
): Promise<RigSpec> {
  if (isRemoteUrdfCatalogEntry(catalog, entry)) {
    const resolvedEntry = resolveCatalogEntryUrdfAssets(entry, catalog.baseUrl);
    const resolvedUrdf = resolvedEntry.urdf ?? '';
    const source = resolvedEntry.urdf_source ?? synthesizeUrdfSourceFromUrl(resolvedUrdf);
    options?.onProgress?.(0, 0, 'FETCHING URDF…');
    const { loadRemoteUrdfRig } = await import('../spec/browserUrdfLoader');
    const result = await loadRemoteUrdfRig({
      source,
      baseUrl: catalog.baseUrl,
      entry: resolvedEntry,
      fetchImpl: options?.fetchImpl,
      onProgress: options?.onProgress,
    });
    mergeDeclarativeCatalogMetadata(result.spec, resolvedEntry);
    return result.spec;
  }

  const specPath = resolveCatalogEntrySpecPath(entry);
  if (!specPath) {
    throw new Error(`Catalog entry "${entry.id}" is missing a spec URL`);
  }
  const resolvedSpecUrl = resolveAssetUrl(specPath, catalog.baseUrl);
  const { spec } = await loadRigSpec(resolvedSpecUrl, {
    baseUrl: resolvedSpecUrl,
    fetchImpl: options?.fetchImpl,
  });

  // Merge catalog-level URDF asset URLs & Python robot metadata onto spec if not already present
  const resolvedEntry = resolveCatalogEntryUrdfAssets(entry, catalog.baseUrl);
  if (
    resolvedEntry.urdf ||
    resolvedEntry.urdf_meshes ||
    resolvedEntry.urdf_manifest ||
    resolvedEntry.urdf_source
  ) {
    const assets = spec.assets ? { ...spec.assets } : {};
    if (!assets.urdf && resolvedEntry.urdf) {
      assets.urdf = resolvedEntry.urdf;
    }
    if (!assets.urdf_meshes && resolvedEntry.urdf_meshes) {
      assets.urdf_meshes = { ...resolvedEntry.urdf_meshes };
    }
    if (!assets.urdf_manifest && resolvedEntry.urdf_manifest) {
      assets.urdf_manifest = resolvedEntry.urdf_manifest;
    }
    if (!assets.urdf_source && resolvedEntry.urdf_source) {
      assets.urdf_source = cloneUrdfSource(resolvedEntry.urdf_source);
    }
    spec.assets = assets;
  }
  if (!spec.python_attr && entry.python_attr) {
    spec.python_attr = entry.python_attr;
  }
  if (!spec.urdf_source && resolvedEntry.urdf_source) {
    spec.urdf_source = cloneUrdfSource(resolvedEntry.urdf_source);
  }
  mergeDeclarativeCatalogMetadata(spec, resolvedEntry);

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
  if (!entry.urdf && spec.assets?.urdf) {
    entry.urdf = spec.assets.urdf;
  }
  if (!entry.urdf_meshes && spec.assets?.urdf_meshes) {
    entry.urdf_meshes = { ...spec.assets.urdf_meshes };
  }
  if (!entry.urdf_manifest && spec.assets?.urdf_manifest) {
    entry.urdf_manifest = spec.assets.urdf_manifest;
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
  private readonly progressListeners = new Map<string, Set<CatalogLoadProgressCallback>>();
  private readonly lastProgress = new Map<
    string,
    { loaded: number; total: number; label: string }
  >();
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

  async load(
    catalog: LoadedCatalog,
    entry: CatalogEntry,
    options?: { onProgress?: CatalogLoadProgressCallback },
  ): Promise<RigSpec> {
    const cached = this.cache.get(entry.id);
    if (cached) {
      return structuredClone(cached);
    }

    const existing = this.inflight.get(entry.id);
    if (existing) {
      if (options?.onProgress) {
        let listeners = this.progressListeners.get(entry.id);
        if (!listeners) {
          listeners = new Set();
          this.progressListeners.set(entry.id, listeners);
        }
        listeners.add(options.onProgress);
        const last = this.lastProgress.get(entry.id);
        if (last) {
          try {
            options.onProgress(last.loaded, last.total, last.label);
          } catch {
            // Ignore listener errors so shared load never breaks
          }
        }
      }
      return existing.then((spec) => structuredClone(spec));
    }

    const listeners = new Set<CatalogLoadProgressCallback>();
    if (options?.onProgress) {
      listeners.add(options.onProgress);
    }
    this.progressListeners.set(entry.id, listeners);

    const emitProgress: CatalogLoadProgressCallback = (loaded, total, label) => {
      this.lastProgress.set(entry.id, { loaded, total, label });
      const current = this.progressListeners.get(entry.id);
      if (!current) return;
      for (const listener of current) {
        try {
          listener(loaded, total, label);
        } catch {
          // Ignore listener errors
        }
      }
    };

    const promise = loadCatalogEntrySpec(catalog, entry, {
      fetchImpl: this.fetchImpl,
      onProgress: emitProgress,
    })
      .then((spec) => {
        this.cache.set(entry.id, spec);
        markCatalogEntryReady(entry, spec);
        return spec;
      })
      .finally(() => {
        this.inflight.delete(entry.id);
        this.progressListeners.delete(entry.id);
        this.lastProgress.delete(entry.id);
      });

    this.inflight.set(entry.id, promise);
    return promise.then((spec) => structuredClone(spec));
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
    this.progressListeners.clear();
    this.lastProgress.clear();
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
 * Case-insensitive multi-token AND search across title, id, python_attr, maker, category,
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
  const pyAttr = entry.python_attr?.trim() ?? '';
  const haystack = [
    entry.title,
    entry.id,
    pyAttr,
    pyAttr ? `robots.${pyAttr}` : '',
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
 * Sorts catalog entries so instant bundled starters always appear cleanly at the top
 * of each section, followed by on-demand library robots (preserving relative order in each tier).
 */
export function sortCatalogEntries(entries: readonly CatalogEntry[]): CatalogEntry[] {
  const bundled: CatalogEntry[] = [];
  const onDemand: CatalogEntry[] = [];
  for (const entry of entries) {
    if (isBundledCatalogEntry(entry)) {
      bundled.push(entry);
    } else {
      onDemand.push(entry);
    }
  }
  return [...bundled, ...onDemand];
}

/**
 * Filters catalog entries by both search query and active category pill, keeping bundled
 * starters sorted cleanly above on-demand library robots.
 */
export function filterCatalogEntries(
  entries: readonly CatalogEntry[],
  options: { query?: string; category?: string } = {},
): CatalogEntry[] {
  const query = options.query ?? '';
  const activeCategory = (options.category ?? 'all').trim().toLowerCase() || 'all';

  const matched = entries.filter((entry) => {
    if (!matchesCatalogSearch(entry, query)) {
      return false;
    }
    if (activeCategory === 'all') {
      return true;
    }
    return normalizeCatalogCategory(entry.category) === activeCategory;
  });

  return sortCatalogEntries(matched);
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
 * Returns the source-tier badge for a catalog card:
 * - `BUNDLED` for instant pre-built starter entries
 * - `URDF · ON DEMAND` for unmaterialized lazy library robots
 * - `CACHED` once an on-demand library robot has been fetched and cached in-session
 */
export function formatCatalogEntryTierBadge(
  entry: Pick<CatalogEntry, 'spec' | 'glb' | 'glb_bytes' | 'lazy' | 'cached'>,
): CatalogEntryTierBadge {
  if (isBundledCatalogEntry(entry)) {
    return { label: 'BUNDLED', kind: 'bundled' };
  }
  if (entry.lazy) {
    return { label: 'URDF · ON DEMAND', kind: 'on-demand' };
  }
  return { label: 'CACHED', kind: 'cached' };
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
