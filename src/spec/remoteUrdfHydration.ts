import {
  extractEphemeralGlbSlug,
  getInMemoryRigModel,
  IN_MEMORY_GLB_SCHEME,
  isEphemeralInMemoryGlbUri,
  LEGACY_IN_MEMORY_GLB_SCHEME,
  makeInMemoryGlbUri,
} from './inMemoryRigRegistry';
import type { CatalogUrdfSource, RigAssets, RigSpec } from './types';
import { cloneUrdfSource, resolveUrdfUrl } from './urdfUrlUtils';

export type RemoteUrdfHydrationProgressCallback = (
  rigName: string,
  loaded: number,
  total: number,
  label: string,
) => void;

export function synthesizeUrdfSourceFromUrl(urdfUrl: string): CatalogUrdfSource {
  const trimmed = urdfUrl.trim();
  const baseHref = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
  try {
    const parsed = new URL(trimmed, baseHref);
    const slashIdx = parsed.pathname.lastIndexOf('/');
    const dirPath = slashIdx >= 0 ? parsed.pathname.slice(0, slashIdx) : '';
    const fileName = slashIdx >= 0 ? parsed.pathname.slice(slashIdx + 1) : parsed.pathname;
    return {
      host: parsed.host,
      repo: '',
      commit: '',
      package_dir: '',
      urdf_path: fileName || 'robot.urdf',
      raw_base_url: `${parsed.origin}${dirPath}`,
      urdf_url: parsed.toString(),
    };
  } catch {
    const slashIdx = trimmed.lastIndexOf('/');
    return {
      host: '',
      repo: '',
      commit: '',
      package_dir: '',
      urdf_path: (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed) || 'robot.urdf',
      raw_base_url: slashIdx >= 0 ? trimmed.slice(0, slashIdx) : '',
      urdf_url: trimmed,
    };
  }
}

export function resolveRemoteUrdfSourceForSpec(spec: RigSpec): CatalogUrdfSource | null {
  if (spec.urdf_source?.urdf_url) {
    return spec.urdf_source;
  }
  if (spec.assets?.urdf_source?.urdf_url) {
    return spec.assets.urdf_source;
  }
  const rawUrdfUrl = spec.assets?.urdf?.trim();
  if (rawUrdfUrl) {
    return synthesizeUrdfSourceFromUrl(rawUrdfUrl);
  }
  return null;
}

export function resolveRegisteredInMemoryGlbUri(uri: string | null | undefined): string | null {
  if (!uri || !isEphemeralInMemoryGlbUri(uri)) return null;
  if (getInMemoryRigModel(uri)) return uri;
  const slug = extractEphemeralGlbSlug(uri);
  if (slug) {
    const canonical = makeInMemoryGlbUri(slug);
    if (getInMemoryRigModel(canonical)) {
      return canonical;
    }
  }
  return null;
}

export function specNeedsRemoteUrdfHydration(spec: RigSpec): boolean {
  const glb = spec.assets?.glb?.trim() ?? '';
  if (glb) {
    if (isEphemeralInMemoryGlbUri(glb)) {
      if (resolveRegisteredInMemoryGlbUri(glb)) {
        return false;
      }
      return resolveRemoteUrdfSourceForSpec(spec) !== null;
    }
    return false;
  }

  if (spec.base.kind === 'primitives' || spec.base.kind === 'fiducial') {
    return false;
  }

  return resolveRemoteUrdfSourceForSpec(spec) !== null;
}

export function mergeHydratedUrdfSpec(original: RigSpec, fresh: RigSpec): RigSpec {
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

export async function loadRemoteUrdfForSpec(
  spec: RigSpec,
  options?: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    onProgress?: (loaded: number, total: number, label: string) => void;
  },
): Promise<RigSpec | null> {
  const source = resolveRemoteUrdfSourceForSpec(spec);
  if (!source) return null;

  const { loadRemoteUrdfRig } = await import('./browserUrdfLoader');
  const slug = extractEphemeralGlbSlug(spec.assets?.glb ?? '');
  const entryId = slug || spec.python_attr?.trim() || spec.name;
  const res = await loadRemoteUrdfRig({
    source,
    baseUrl: options?.baseUrl,
    entry: {
      id: entryId,
      python_attr: spec.python_attr ?? undefined,
      source_hash: spec.assets?.source_hash ?? '',
    },
    fetchImpl: options?.fetchImpl,
    onProgress: options?.onProgress,
  });
  return res.spec;
}

function treeNeedsAnyRemoteUrdfHydration(spec: RigSpec): boolean {
  if (specNeedsRemoteUrdfHydration(spec)) return true;
  if (spec.assets?.glb && spec.assets.glb.startsWith(LEGACY_IN_MEMORY_GLB_SCHEME)) {
    return true;
  }
  return spec.mounts.some((m) => treeNeedsAnyRemoteUrdfHydration(m.rig));
}

/**
 * Recursively walks a `RigSpec` (root + all nested `mounts`) for standalone viewers and
 * re-hydrates any omitted-GLB or unregistered ephemeral `urdf-mem://` / `in-memory://`
 * remote URDF nodes on demand via `loadRemoteUrdfRig`.
 * Failures are non-fatal per node so offline viewers fall back cleanly without `urdf-mem://` errors.
 */
export async function rehydrateRemoteUrdfSpecTree(
  spec: RigSpec,
  options?: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    onProgress?: RemoteUrdfHydrationProgressCallback;
  },
): Promise<RigSpec> {
  if (!treeNeedsAnyRemoteUrdfHydration(spec)) {
    return spec;
  }

  const inflightCache = new Map<string, Promise<RigSpec | null>>();

  const loadDeduplicated = (node: RigSpec): Promise<RigSpec | null> => {
    const source = resolveRemoteUrdfSourceForSpec(node);
    if (!source) return Promise.resolve(null);
    const slug = extractEphemeralGlbSlug(node.assets?.glb ?? '') || node.python_attr?.trim() || node.name;
    const resolvedUrdfUrl = resolveUrdfUrl(source.urdf_url, options?.baseUrl);
    const cacheKey = `${slug}:${resolvedUrdfUrl}`;
    const existing = inflightCache.get(cacheKey);
    if (existing) {
      return existing.then((res) => (res ? structuredClone(res) : null));
    }

    const promise = loadRemoteUrdfForSpec(node, {
      baseUrl: options?.baseUrl,
      fetchImpl: options?.fetchImpl,
      onProgress: options?.onProgress
        ? (loaded, total, label) => options.onProgress?.(node.name, loaded, total, label)
        : undefined,
    });
    inflightCache.set(cacheKey, promise);
    promise.catch(() => {
      inflightCache.delete(cacheKey);
    });
    return promise.then((res) => (res ? structuredClone(res) : null));
  };

  const visit = async (node: RigSpec): Promise<RigSpec> => {
    let current = structuredClone(node);

    const registeredUri = resolveRegisteredInMemoryGlbUri(current.assets?.glb);
    if (registeredUri && current.assets && current.assets.glb !== registeredUri) {
      current = {
        ...current,
        assets: {
          ...current.assets,
          glb: registeredUri,
        },
      };
    } else if (specNeedsRemoteUrdfHydration(current)) {
      try {
        const freshSpec = await loadDeduplicated(current);
        if (freshSpec) {
          current = mergeHydratedUrdfSpec(current, freshSpec);
        }
      } catch {
        // Non-fatal offline/network fallback: normalize legacy in-memory:// URI so GLTFLoader never fetches it.
        if (current.assets?.glb && current.assets.glb.startsWith(LEGACY_IN_MEMORY_GLB_SCHEME)) {
          current = {
            ...current,
            assets: {
              ...current.assets,
              glb: `${IN_MEMORY_GLB_SCHEME}${extractEphemeralGlbSlug(current.assets.glb) || current.name}`,
            },
          };
        }
      }
    }

    if (current.mounts.length > 0) {
      const nextMounts = [];
      for (const mount of current.mounts) {
        nextMounts.push({
          ...mount,
          rig: await visit(mount.rig),
        });
      }
      current = {
        ...current,
        mounts: nextMounts,
      };
    }

    return current;
  };

  return visit(spec);
}
