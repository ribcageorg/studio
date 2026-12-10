import { loadRigSpec, resolveAssetUrl } from '../spec/loader';
import type { RigSpec } from '../spec/types';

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
        typeof e.spec === 'string',
    )
  );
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
    throw new Error(`Failed to load starter catalog "${staticUrl}": HTTP ${staticRes.status}`);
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
  const specUrl = resolveAssetUrl(entry.spec, catalog.baseUrl);
  const { spec } = await loadRigSpec(specUrl, {
    baseUrl: specUrl,
    fetchImpl: options?.fetchImpl,
  });
  return spec;
}

export function isSensorOrPayloadCategory(category: string): boolean {
  const c = category.toLowerCase();
  return c === 'sensor' || c === 'payload' || c === 'lidar' || c === 'camera' || c === 'arm';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  return `${(kib / 1024).toFixed(2)} MiB`;
}
