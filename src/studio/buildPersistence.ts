import {
  extractEphemeralGlbSlug,
  getInMemoryRigModel,
  IN_MEMORY_GLB_SCHEME,
  isEphemeralInMemoryGlbUri,
  LEGACY_IN_MEMORY_GLB_SCHEME,
} from '../spec/inMemoryRigRegistry';
import { prepareRigSpecForExport, resolveAssetUrl, validateRigSpec } from '../spec/loader';
import { synthesizeUrdfSourceFromUrl } from '../spec/remoteUrdfHydration';
import type { CatalogUrdfSource, RigAssets, RigSpec } from '../spec/types';
import { cloneUrdfSource, resolveUrdfUrl } from '../spec/urdfUrlUtils';
import {
  type CatalogEntry,
  type CatalogLoadProgressCallback,
  type CatalogSpecLoader,
  isLazyCatalogEntry,
  isRemoteUrdfCatalogEntry,
  type LoadedCatalog,
  markCatalogEntryReady,
} from './catalog';

export const LAST_BUILD_STORAGE_KEY = 'ribcage.studio.lastBuild.v1';
export const LAST_BUILD_STORAGE_VERSION = 1 as const;
export const DEFAULT_PERSIST_DEBOUNCE_MS = 250;

export { isEphemeralInMemoryGlbUri };

const LEGACY_IN_MEMORY_SCHEME = LEGACY_IN_MEMORY_GLB_SCHEME;

export interface PersistedRigBuildV1 {
  version: typeof LAST_BUILD_STORAGE_VERSION;
  savedAt: number;
  spec: RigSpec;
  activeSavedRigId?: string | null;
}

export type LoadPersistedBuildResult =
  | { status: 'empty' }
  | { status: 'ok'; build: PersistedRigBuildV1 }
  | { status: 'corrupt'; reason: string };

export interface RehydrationWarning {
  rigName: string;
  mountPath: string[];
  reason: string;
}

export interface RehydratePersistedRigResult {
  spec: RigSpec;
  rehydratedCount: number;
  warnings: RehydrationWarning[];
}

export interface PersistenceStorageOptions {
  storage?: Storage | null;
  storageKey?: string;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(options?: PersistenceStorageOptions): Storage | null {
  if (options && 'storage' in options) {
    return options.storage ?? null;
  }
  return getDefaultStorage();
}

function resolveBaseDirectoryUrl(baseUrl?: string): URL | null {
  if (!baseUrl) return null;
  try {
    const href = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
    const resolved = /^https?:/i.test(baseUrl) ? new URL(baseUrl) : new URL(baseUrl, href);
    const dirPath = resolved.pathname.endsWith('/')
      ? resolved.pathname
      : resolved.pathname.slice(0, resolved.pathname.lastIndexOf('/') + 1);
    return new URL(`${resolved.origin}${dirPath}`);
  } catch {
    return null;
  }
}

function relativizeAssetPathAgainstBase(assetPath: string, baseDir: URL | null): string {
  if (!baseDir) return assetPath;
  if (!assetPath || isEphemeralInMemoryGlbUri(assetPath) || /^(data:|blob:|\/)/i.test(assetPath)) {
    return assetPath;
  }
  if (!/^https?:/i.test(assetPath)) {
    return assetPath;
  }
  const basePrefix = baseDir.toString();
  if (assetPath.startsWith(basePrefix) && assetPath.length > basePrefix.length) {
    return assetPath.slice(basePrefix.length);
  }
  return assetPath;
}

function normalizeRelativeAssetForBase(assetPath: string, baseDir: URL | null): string {
  if (!baseDir || !assetPath) return assetPath;
  if (isEphemeralInMemoryGlbUri(assetPath) || /^(https?:|data:|blob:|\/)/i.test(assetPath)) {
    return assetPath;
  }
  const trimmed = assetPath.replace(/^\.\//, '');
  const segments = baseDir.pathname.split('/').filter(Boolean);
  const lastDir = segments[segments.length - 1];
  if (lastDir && trimmed.startsWith(`${lastDir}/`) && trimmed.length > lastDir.length + 1) {
    return trimmed.slice(lastDir.length + 1);
  }
  return assetPath;
}

function cloneAndRelativizeAssets(
  preparedAssets: RigAssets | null | undefined,
  originalAssets: RigAssets | null | undefined,
  baseDir: URL | null,
): RigAssets | undefined {
  const source = preparedAssets ?? originalAssets;
  if (!source) return undefined;

  const out: RigAssets = {};
  const glb = source.glb ?? originalAssets?.glb;
  if (glb) out.glb = relativizeAssetPathAgainstBase(glb, baseDir);

  const coord = source.coordinate_system ?? originalAssets?.coordinate_system;
  if (coord) out.coordinate_system = coord;

  const sourceHash = source.source_hash ?? originalAssets?.source_hash;
  if (sourceHash) out.source_hash = sourceHash;

  const linkNodes = source.link_nodes ?? originalAssets?.link_nodes;
  if (linkNodes) out.link_nodes = [...linkNodes];

  const center = source.center ?? originalAssets?.center;
  if (center) out.center = [...center];

  const bounds = source.bounds ?? originalAssets?.bounds;
  if (bounds) {
    out.bounds = {
      min: [...bounds.min],
      max: [...bounds.max],
    };
  }

  const urdf = source.urdf ?? originalAssets?.urdf;
  if (urdf) out.urdf = relativizeAssetPathAgainstBase(urdf, baseDir);

  const urdfMeshes = source.urdf_meshes ?? originalAssets?.urdf_meshes;
  if (urdfMeshes) {
    const mapped: Record<string, string> = {};
    for (const [k, v] of Object.entries(urdfMeshes)) {
      mapped[k] = relativizeAssetPathAgainstBase(v, baseDir);
    }
    out.urdf_meshes = mapped;
  }

  const urdfManifest = source.urdf_manifest ?? originalAssets?.urdf_manifest;
  if (urdfManifest) out.urdf_manifest = relativizeAssetPathAgainstBase(urdfManifest, baseDir);

  const urdfSource = source.urdf_source ?? originalAssets?.urdf_source;
  if (urdfSource) {
    const cloned = cloneUrdfSource(urdfSource);
    cloned.urdf_url = relativizeAssetPathAgainstBase(cloned.urdf_url, baseDir);
    out.urdf_source = cloned;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function mergePreparedSpecForPersistence(
  prepared: RigSpec,
  original: RigSpec,
  baseDir: URL | null,
): RigSpec {
  const mergedAssets = cloneAndRelativizeAssets(prepared.assets, original.assets, baseDir);
  const mounts = prepared.mounts.map((mount, i) => {
    const origMount = original.mounts[i];
    return {
      ...mount,
      rig: origMount
        ? mergePreparedSpecForPersistence(mount.rig, origMount.rig, baseDir)
        : mount.rig,
    };
  });

  const next: RigSpec = {
    ...prepared,
    mounts,
  };
  if (mergedAssets) {
    next.assets = mergedAssets;
  }
  if (!next.python_attr && original.python_attr) {
    next.python_attr = original.python_attr;
  }
  const topUrdfSource = next.urdf_source ?? original.urdf_source;
  if (topUrdfSource) {
    const cloned = cloneUrdfSource(topUrdfSource);
    cloned.urdf_url = relativizeAssetPathAgainstBase(cloned.urdf_url, baseDir);
    next.urdf_source = cloned;
  }
  return next;
}

/**
 * Prepares a `RigSpec` for portable `localStorage` persistence.
 * Uses `prepareRigSpecForExport` to clean transforms and restore relative asset paths,
 * while retaining incomplete asset records (e.g. `urdf_source` / `urdf` / `glb` without
 * bounds) and relativizing URLs under `baseUrl` so reloads across origins/ports stay valid.
 */
export function prepareRigSpecForPersistence(spec: RigSpec, baseUrl?: string): RigSpec {
  const prepared = prepareRigSpecForExport(spec);
  const baseDir = resolveBaseDirectoryUrl(baseUrl);
  return mergePreparedSpecForPersistence(prepared, spec, baseDir);
}

/**
 * Deterministic canonical JSON fingerprint of a `RigSpec` for dirty-state detection.
 * Uses `prepareRigSpecForPersistence` so floating-point noise and absolute/relative
 * catalog asset URLs normalize identically before comparison.
 */
export function computeRigSpecFingerprint(spec: RigSpec | null, baseUrl?: string): string {
  if (!spec) return '';
  return JSON.stringify(prepareRigSpecForPersistence(spec, baseUrl));
}

/**
 * Normalizes persisted relative asset paths against `baseUrl` and validates `rawSpec`
 * as a `rig.spec.v1` document. Throws on invalid schema.
 */
export function validatePersistedRigSpec(rawSpec: unknown, baseUrl?: string): RigSpec {
  const baseDir = resolveBaseDirectoryUrl(baseUrl);
  const normalizedRaw = normalizeRawSpecAssetsForBase(rawSpec, baseDir);
  return validateRigSpec(normalizedRaw, 'rig', baseUrl);
}

function normalizeRawSpecAssetsForBase(raw: unknown, baseDir: URL | null): unknown {
  if (!baseDir || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  const cloned: Record<string, unknown> = { ...obj };

  if (typeof obj.assets === 'object' && obj.assets !== null && !Array.isArray(obj.assets)) {
    const assets = { ...(obj.assets as Record<string, unknown>) };
    if (typeof assets.glb === 'string') {
      assets.glb = normalizeRelativeAssetForBase(assets.glb, baseDir);
    }
    if (typeof assets.urdf === 'string') {
      assets.urdf = normalizeRelativeAssetForBase(assets.urdf, baseDir);
    }
    if (typeof assets.urdf_manifest === 'string') {
      assets.urdf_manifest = normalizeRelativeAssetForBase(assets.urdf_manifest, baseDir);
    }
    if (
      typeof assets.urdf_meshes === 'object' &&
      assets.urdf_meshes !== null &&
      !Array.isArray(assets.urdf_meshes)
    ) {
      const nextMeshes: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(assets.urdf_meshes as Record<string, unknown>)) {
        nextMeshes[k] = typeof v === 'string' ? normalizeRelativeAssetForBase(v, baseDir) : v;
      }
      assets.urdf_meshes = nextMeshes;
    }
    if (
      typeof assets.urdf_source === 'object' &&
      assets.urdf_source !== null &&
      !Array.isArray(assets.urdf_source)
    ) {
      const src = { ...(assets.urdf_source as Record<string, unknown>) };
      if (typeof src.urdf_url === 'string') {
        src.urdf_url = normalizeRelativeAssetForBase(src.urdf_url, baseDir);
      }
      assets.urdf_source = src;
    }
    cloned.assets = assets;
  }

  if (
    typeof obj.urdf_source === 'object' &&
    obj.urdf_source !== null &&
    !Array.isArray(obj.urdf_source)
  ) {
    const src = { ...(obj.urdf_source as Record<string, unknown>) };
    if (typeof src.urdf_url === 'string') {
      src.urdf_url = normalizeRelativeAssetForBase(src.urdf_url, baseDir);
    }
    cloned.urdf_source = src;
  }

  if (Array.isArray(obj.mounts)) {
    cloned.mounts = obj.mounts.map((m) => {
      if (typeof m !== 'object' || m === null || Array.isArray(m)) return m;
      const mObj = m as Record<string, unknown>;
      return {
        ...mObj,
        rig: normalizeRawSpecAssetsForBase(mObj.rig, baseDir),
      };
    });
  }

  return cloned;
}

export function clearPersistedRigBuild(options?: PersistenceStorageOptions): boolean {
  const storage = resolveStorage(options);
  if (!storage) return false;
  const key = options?.storageKey ?? LAST_BUILD_STORAGE_KEY;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function savePersistedRigBuild(
  spec: RigSpec,
  options?: PersistenceStorageOptions & {
    baseUrl?: string;
    now?: number;
    activeSavedRigId?: string | null;
  },
): boolean {
  const storage = resolveStorage(options);
  if (!storage) return false;
  const key = options?.storageKey ?? LAST_BUILD_STORAGE_KEY;
  try {
    const payload: PersistedRigBuildV1 = {
      version: LAST_BUILD_STORAGE_VERSION,
      savedAt: options?.now ?? Date.now(),
      spec: prepareRigSpecForPersistence(spec, options?.baseUrl),
      ...(options?.activeSavedRigId ? { activeSavedRigId: options.activeSavedRigId } : {}),
    };
    storage.setItem(key, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function loadPersistedRigBuild(
  options?: PersistenceStorageOptions & { baseUrl?: string },
): LoadPersistedBuildResult {
  const storage = resolveStorage(options);
  if (!storage) return { status: 'empty' };
  const key = options?.storageKey ?? LAST_BUILD_STORAGE_KEY;

  let rawText: string | null = null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return { status: 'empty' };
  }
  if (rawText === null || rawText.trim().length === 0) {
    return { status: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    clearPersistedRigBuild(options);
    return {
      status: 'corrupt',
      reason: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    clearPersistedRigBuild(options);
    return { status: 'corrupt', reason: 'Persisted payload must be an object' };
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== LAST_BUILD_STORAGE_VERSION) {
    clearPersistedRigBuild(options);
    return {
      status: 'corrupt',
      reason: `Unsupported persisted build version: ${String(record.version)}`,
    };
  }

  const savedAt = typeof record.savedAt === 'number' && Number.isFinite(record.savedAt)
    ? record.savedAt
    : 0;

  const activeSavedRigId =
    typeof record.activeSavedRigId === 'string' && record.activeSavedRigId.trim().length > 0
      ? record.activeSavedRigId.trim()
      : null;

  try {
    const validatedSpec = validatePersistedRigSpec(record.spec, options?.baseUrl);
    return {
      status: 'ok',
      build: {
        version: LAST_BUILD_STORAGE_VERSION,
        savedAt,
        spec: validatedSpec,
        ...(activeSavedRigId ? { activeSavedRigId } : {}),
      },
    };
  } catch (err) {
    clearPersistedRigBuild(options);
    return {
      status: 'corrupt',
      reason: err instanceof Error ? err.message : 'Invalid RigSpec schema',
    };
  }
}

/**
 * Detects an explicit local target rig served by `ribcage studio <path>` over `/api/catalog`.
 * Plain `ribcage studio` (full catalog without a target flag) returns `null` so `localStorage`
 * restore still applies.
 */
export function resolveApiTargetEntry(catalog: LoadedCatalog): CatalogEntry | null {
  if (catalog.source !== 'api' || catalog.entries.length === 0) {
    return null;
  }

  const explicitTargetId = catalog.target_rig?.trim();
  if (explicitTargetId) {
    const match =
      catalog.entries.find((e) => e.id === explicitTargetId) ??
      catalog.entries.find((e) => e.python_attr === explicitTargetId);
    if (match) return match;
  }

  const markedTarget = catalog.entries.find(
    (e) =>
      e.is_target === true ||
      e.id === 'target' ||
      e.id === 'local' ||
      e.category === 'local' ||
      e.category === 'custom',
  );
  if (markedTarget) {
    return markedTarget;
  }

  if (catalog.entries.length === 1 && catalog.entries[0]!.id !== 'go2_webrtc_mid360') {
    return catalog.entries[0]!;
  }

  return null;
}

function extractEphemeralSlug(uri: string): string {
  return extractEphemeralGlbSlug(uri);
}

function findMatchingCatalogEntry(
  rig: RigSpec,
  catalog: LoadedCatalog | null,
): CatalogEntry | null {
  if (!catalog || catalog.entries.length === 0) return null;

  const glb = rig.assets?.glb?.trim() ?? '';
  if (isEphemeralInMemoryGlbUri(glb)) {
    const slug = extractEphemeralSlug(glb);
    if (slug) {
      const bySlug =
        catalog.entries.find((e) => e.id === slug) ??
        catalog.entries.find((e) => e.python_attr === slug) ??
        catalog.entries.find((e) => e.id === `robot_${slug}`);
      if (bySlug) return bySlug;
    }
  }

  const urdfUrl =
    rig.urdf_source?.urdf_url?.trim() ||
    rig.assets?.urdf_source?.urdf_url?.trim() ||
    rig.assets?.urdf?.trim() ||
    '';
  if (urdfUrl) {
    const resolvedUrdfUrl = resolveUrdfUrl(urdfUrl, catalog.baseUrl);
    const byUrl = catalog.entries.find(
      (e) =>
        e.urdf_source?.urdf_url === urdfUrl ||
        e.urdf_source?.urdf_url === resolvedUrdfUrl ||
        e.urdf === urdfUrl ||
        e.urdf === resolvedUrdfUrl,
    );
    if (byUrl) return byUrl;
  }

  const pyAttr =
    rig.python_attr?.trim() || (rig.base.kind === 'catalog' ? rig.base.robot.trim() : '');
  if (pyAttr) {
    const preferLazy = isEphemeralInMemoryGlbUri(glb) || !glb;
    const matches = catalog.entries.filter(
      (e) => e.python_attr === pyAttr || e.id === pyAttr || e.id === `robot_${pyAttr}`,
    );
    if (matches.length > 0) {
      if (preferLazy) {
        const remoteMatch = matches.find((e) => isRemoteUrdfCatalogEntry(catalog, e) || isLazyCatalogEntry(e));
        if (remoteMatch) return remoteMatch;
      }
      return matches[0]!;
    }
  }

  const byName =
    catalog.entries.find((e) => e.id === rig.name) ??
    catalog.entries.find((e) => e.python_attr === rig.name) ??
    catalog.entries.find((e) => e.id === `robot_${rig.name}`);
  return byName ?? null;
}

function nodeNeedsRehydration(
  rig: RigSpec,
  matchedEntry: CatalogEntry | null,
  catalog: LoadedCatalog | null,
): boolean {
  const glb = rig.assets?.glb?.trim() ?? '';
  if (glb) {
    if (isEphemeralInMemoryGlbUri(glb)) {
      return !getInMemoryRigModel(glb);
    }
    return false;
  }

  if (rig.base.kind === 'primitives' || rig.base.kind === 'fiducial') {
    return false;
  }

  const hasUrdfSource = Boolean(
    rig.urdf_source?.urdf_url || rig.assets?.urdf_source?.urdf_url || rig.assets?.urdf?.trim(),
  );
  if (hasUrdfSource) {
    return true;
  }

  if (matchedEntry && catalog && (isLazyCatalogEntry(matchedEntry) || isRemoteUrdfCatalogEntry(catalog, matchedEntry))) {
    return true;
  }

  return false;
}

function mergeRehydratedNode(original: RigSpec, fresh: RigSpec): RigSpec {
  const mergedAssets: RigAssets = {
    ...(original.assets ? { ...original.assets } : {}),
    ...(fresh.assets ? { ...fresh.assets } : {}),
  };
  if (fresh.assets?.glb) {
    mergedAssets.glb = fresh.assets.glb;
  }
  if (original.assets?.urdf_source || original.urdf_source) {
    mergedAssets.urdf_source = cloneUrdfSource(
      (original.assets?.urdf_source ?? original.urdf_source)!,
    );
  } else if (fresh.assets?.urdf_source || fresh.urdf_source) {
    mergedAssets.urdf_source = cloneUrdfSource((fresh.assets?.urdf_source ?? fresh.urdf_source)!);
  }

  return {
    ...original,
    root_link: original.root_link || fresh.root_link,
    links: original.links && original.links.length > 0 ? original.links : fresh.links,
    python_attr: original.python_attr ?? fresh.python_attr,
    urdf_source: original.urdf_source
      ? cloneUrdfSource(original.urdf_source)
      : fresh.urdf_source
        ? cloneUrdfSource(fresh.urdf_source)
        : undefined,
    assets: Object.keys(mergedAssets).length > 0 ? mergedAssets : original.assets,
  };
}

/**
 * Recursively walks a restored `RigSpec` (root + all nested `mounts`) and re-hydrates
 * any ephemeral `urdf-mem://` / `in-memory://` or missing-GLB remote URDF rigs via
 * `CatalogSpecLoader` / `loadRemoteUrdfRig`, preserving all user frames, mounts,
 * transforms, names, and drivers. Failures are non-fatal and returned in `warnings`.
 */
export async function rehydratePersistedRigSpec(
  spec: RigSpec,
  options: {
    catalog: LoadedCatalog | null;
    catalogLoader?: CatalogSpecLoader;
    fetchImpl?: typeof fetch;
    onProgress?: (rigName: string, loaded: number, total: number, label: string) => void;
  },
): Promise<RehydratePersistedRigResult> {
  const warnings: RehydrationWarning[] = [];
  let rehydratedCount = 0;
  const directCache = new Map<string, Promise<RigSpec>>();

  const loadViaRemoteUrdf = async (
    rig: RigSpec,
    source: CatalogUrdfSource,
    matchedEntry: CatalogEntry | null,
    onProgress?: CatalogLoadProgressCallback,
  ): Promise<RigSpec> => {
    const resolvedSourceUrl = resolveUrdfUrl(source.urdf_url, options.catalog?.baseUrl);
    const cacheKey = `${matchedEntry?.id ?? extractEphemeralSlug(rig.assets?.glb ?? '')}:${resolvedSourceUrl}`;
    const existing = directCache.get(cacheKey);
    if (existing) {
      return existing.then((s) => structuredClone(s));
    }

    const promise = (async () => {
      const { loadRemoteUrdfRig } = await import('../spec/browserUrdfLoader');
      const slug = extractEphemeralSlug(rig.assets?.glb ?? '');
      const entryHint: Pick<CatalogEntry, 'id' | 'python_attr' | 'source_hash'> | undefined =
        matchedEntry ??
        (slug || rig.python_attr
          ? {
              id: slug || rig.name,
              python_attr: rig.python_attr ?? undefined,
              source_hash: rig.assets?.source_hash ?? '',
            }
          : undefined);
      const res = await loadRemoteUrdfRig({
        source,
        baseUrl: options.catalog?.baseUrl,
        entry: entryHint,
        fetchImpl: options.fetchImpl,
        onProgress,
      });
      if (matchedEntry) {
        markCatalogEntryReady(matchedEntry, res.spec);
      }
      return res.spec;
    })();

    directCache.set(cacheKey, promise);
    try {
      const loaded = await promise;
      return structuredClone(loaded);
    } catch (err) {
      directCache.delete(cacheKey);
      throw err;
    }
  };

  const rehydrateNode = async (rig: RigSpec, mountPath: string[]): Promise<RigSpec> => {
    let current = structuredClone(rig);
    const matchedEntry = findMatchingCatalogEntry(current, options.catalog);

    if (nodeNeedsRehydration(current, matchedEntry, options.catalog)) {
      const progressCb: CatalogLoadProgressCallback = (loaded, total, label) => {
        options.onProgress?.(current.name, loaded, total, label);
      };
      try {
        let freshSpec: RigSpec | null = null;
        if (matchedEntry && options.catalog && options.catalogLoader) {
          freshSpec = await options.catalogLoader.load(options.catalog, matchedEntry, {
            onProgress: progressCb,
          });
          // Guard against a stale loader cache whose in-memory Three.js model was cleared
          if (
            freshSpec.assets?.glb &&
            isEphemeralInMemoryGlbUri(freshSpec.assets.glb) &&
            !getInMemoryRigModel(freshSpec.assets.glb)
          ) {
            freshSpec = null;
          }
        }

        if (!freshSpec) {
          const rawUrdfUrl =
            current.assets?.urdf?.trim() ||
            (matchedEntry?.urdf
              ? resolveAssetUrl(matchedEntry.urdf, options.catalog?.baseUrl)
              : '');
          const source =
            current.urdf_source ??
            current.assets?.urdf_source ??
            matchedEntry?.urdf_source ??
            (rawUrdfUrl ? synthesizeUrdfSourceFromUrl(rawUrdfUrl) : null);

          if (!source) {
            throw new Error(`No URDF source metadata available to re-hydrate "${current.name}"`);
          }
          freshSpec = await loadViaRemoteUrdf(current, source, matchedEntry, progressCb);
        }

        current = mergeRehydratedNode(current, freshSpec);
        rehydratedCount += 1;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push({
          rigName: current.name,
          mountPath: [...mountPath],
          reason,
        });
        // Rewrite legacy `in-memory://` to `urdf-mem://` on failure so GLTFLoader never attempts a network fetch
        if (current.assets?.glb && current.assets.glb.startsWith(LEGACY_IN_MEMORY_SCHEME)) {
          current = {
            ...current,
            assets: {
              ...current.assets,
              glb: `${IN_MEMORY_GLB_SCHEME}${extractEphemeralSlug(current.assets.glb) || current.name}`,
            },
          };
        }
      }
    }

    if (current.mounts.length > 0) {
      const nextMounts = [];
      for (const mount of current.mounts) {
        const nextRig = await rehydrateNode(mount.rig, [...mountPath, mount.name]);
        nextMounts.push({
          ...mount,
          rig: nextRig,
        });
      }
      current = {
        ...current,
        mounts: nextMounts,
      };
    }

    return current;
  };

  const rehydratedSpec = await rehydrateNode(spec, []);
  return {
    spec: rehydratedSpec,
    rehydratedCount,
    warnings,
  };
}

export interface BuildPersistenceControllerOptions extends PersistenceStorageOptions {
  debounceMs?: number;
  getBaseUrl?: () => string | undefined;
  getActiveSavedRigId?: () => string | null;
}

/**
 * Manages debounced & immediate persistence of the active rig build, flushing pending
 * writes on `pagehide` and cleaning up timers & listeners on `dispose()`.
 */
export class BuildPersistenceController {
  private readonly storageOptions: PersistenceStorageOptions;
  private readonly debounceMs: number;
  private readonly getBaseUrl?: () => string | undefined;
  private readonly getActiveSavedRigId?: () => string | null;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: { hasPending: true; spec: RigSpec | null } | { hasPending: false } = {
    hasPending: false,
  };
  private pagehideHandler: (() => void) | null = null;
  private disposed = false;

  constructor(options: BuildPersistenceControllerOptions = {}) {
    this.storageOptions = {
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.storageKey !== undefined ? { storageKey: options.storageKey } : {}),
    };
    this.debounceMs = options.debounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
    this.getBaseUrl = options.getBaseUrl;
    this.getActiveSavedRigId = options.getActiveSavedRigId;

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.pagehideHandler = () => {
        this.flush();
      };
      window.addEventListener('pagehide', this.pagehideHandler);
    }
  }

  public scheduleSave(spec: RigSpec): void {
    if (this.disposed) return;
    this.pending = { hasPending: true, spec };
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
  }

  public saveNow(spec: RigSpec | null): void {
    if (this.disposed) return;
    this.clearTimer();
    this.pending = { hasPending: false };
    if (spec === null) {
      clearPersistedRigBuild(this.storageOptions);
    } else {
      savePersistedRigBuild(spec, {
        ...this.storageOptions,
        baseUrl: this.getBaseUrl?.(),
        activeSavedRigId: this.getActiveSavedRigId?.(),
      });
    }
  }

  public clear(): void {
    this.saveNow(null);
  }

  public flush(): void {
    if (this.disposed || !this.pending.hasPending) return;
    const specToWrite = this.pending.spec;
    this.clearTimer();
    this.pending = { hasPending: false };
    if (specToWrite === null) {
      clearPersistedRigBuild(this.storageOptions);
    } else {
      savePersistedRigBuild(specToWrite, {
        ...this.storageOptions,
        baseUrl: this.getBaseUrl?.(),
        activeSavedRigId: this.getActiveSavedRigId?.(),
      });
    }
  }

  public hasPendingSave(): boolean {
    return this.pending.hasPending;
  }

  public dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.pending = { hasPending: false };
    if (
      this.pagehideHandler &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('pagehide', this.pagehideHandler);
      this.pagehideHandler = null;
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
