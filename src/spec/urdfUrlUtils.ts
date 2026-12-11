import type { CatalogUrdfSource } from './types';

export const GITHUB_LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';
export const GITHUB_LFS_POINTER_MAX_BYTES = 512;

export function posixDirname(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx < 0 ? '' : trimmed.slice(0, idx);
}

export function posixBasename(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx < 0 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Deep-clones a `CatalogUrdfSource`, preserving optional `extra_raw_bases` without aliasing.
 */
export function cloneUrdfSource(source: CatalogUrdfSource): CatalogUrdfSource {
  const cloned: CatalogUrdfSource = {
    host: source.host,
    repo: source.repo,
    commit: source.commit,
    package_dir: source.package_dir,
    urdf_path: source.urdf_path,
    raw_base_url: source.raw_base_url,
    urdf_url: source.urdf_url,
  };
  if (source.extra_raw_bases && Object.keys(source.extra_raw_bases).length > 0) {
    cloned.extra_raw_bases = { ...source.extra_raw_bases };
  }
  return cloned;
}

/**
 * Resolves a URDF URL against an optional catalog/app `baseUrl` while avoiding double
 * directory prefixing (e.g. `./catalog/urdf/xarm6.urdf` against `.../catalog/catalog.json`)
 * and preserving absolute URLs as well as root-relative `/catalog/...` and `/api/...` paths.
 */
export function resolveUrdfUrl(urdfUrl: string, baseUrl?: string): string {
  const trimmed = urdfUrl.trim();
  if (!trimmed) return '';
  if (!baseUrl) return trimmed;
  if (/^(https?:|data:|blob:|urdf-mem:|in-memory:|\/)/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const baseHref =
      typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://localhost/';
    const base = /^https?:/i.test(baseUrl) ? new URL(baseUrl) : new URL(baseUrl, baseHref);
    const dirPath = base.pathname.endsWith('/')
      ? base.pathname
      : base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
    const dirSegments = dirPath.split('/').filter(Boolean);
    const lastDir = dirSegments[dirSegments.length - 1];
    let normalizedRel = trimmed;
    const strippedDotSlash = trimmed.replace(/^\.\//, '');
    if (
      lastDir &&
      strippedDotSlash.startsWith(`${lastDir}/`) &&
      strippedDotSlash.length > lastDir.length + 1
    ) {
      normalizedRel = strippedDotSlash.slice(lastDir.length + 1);
    }
    return new URL(normalizedRel, base).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Normalizes a repository-relative POSIX path, rejecting paths that escape repo root.
 * Mirrors `ribcage.urdf_fetch._normalize_posix_rel`.
 */
export function normalizePosixRel(pathStr: string): string {
  const cleaned = pathStr.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === '.') return '';

  const parts = cleaned.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) {
        throw new Error(`Refusing path escaping repository root: ${JSON.stringify(pathStr)}`);
      }
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

/**
 * Joins a repository-relative path onto a raw base URL (GitHub/Codeberg),
 * URI-encoding each path segment safely. Mirrors `ribcage.urdf_fetch._join_raw_url`.
 */
export function joinRawUrl(rawBaseUrl: string, relPath: string): string {
  const trimmedBase = rawBaseUrl.replace(/\/+$/, '');
  const trimmedRel = relPath.replace(/^\/+/, '');
  if (!trimmedRel) return trimmedBase;
  const encoded = trimmedRel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${trimmedBase}/${encoded}`;
}

/**
 * Converts a `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>` URL
 * to its GitHub LFS media endpoint `https://media.githubusercontent.com/media/<owner>/<repo>/<ref>/<path>`.
 * Returns `null` for non-GitHub-raw URLs or malformed paths.
 */
export function resolveGitHubLfsUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com'
    ) {
      return null;
    }
    const trimmedPath = parsed.pathname.replace(/^\/+/, '');
    const segments = trimmedPath.split('/').filter(Boolean);
    if (segments.length < 4) {
      return null;
    }
    return `https://media.githubusercontent.com/media/${trimmedPath}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `data` is a Git LFS pointer file (`< 512` bytes beginning with
 * `version https://git-lfs.github.com/spec/v1`).
 */
export function isGitHubLfsPointerBytes(data: Uint8Array | ArrayBuffer): boolean {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (
    bytes.byteLength < GITHUB_LFS_POINTER_PREFIX.length ||
    bytes.byteLength >= GITHUB_LFS_POINTER_MAX_BYTES
  ) {
    return false;
  }
  for (let i = 0; i < GITHUB_LFS_POINTER_PREFIX.length; i += 1) {
    if (bytes[i] !== GITHUB_LFS_POINTER_PREFIX.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

export interface FetchMeshBytesResult {
  ok: boolean;
  status: number;
  url: string;
  bytes?: Uint8Array;
  usedLfsFallback: boolean;
}

/**
 * Fetches binary mesh bytes from `url`. If `url` points to `raw.githubusercontent.com`
 * and the successful response body is a `< 512`-byte Git LFS pointer, automatically
 * retries ONCE against `https://media.githubusercontent.com/media/<owner>/<repo>/<ref>/<path>`.
 */
export async function fetchWithGitHubLfsFallback(
  url: string,
  fetchFn: typeof fetch,
): Promise<FetchMeshBytesResult> {
  const res = await fetchFn(url);
  const effectiveUrl = res.url || url;
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      url: effectiveUrl,
      usedLfsFallback: false,
    };
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (isGitHubLfsPointerBytes(bytes)) {
    const lfsUrl = resolveGitHubLfsUrl(effectiveUrl) ?? resolveGitHubLfsUrl(url);
    if (lfsUrl) {
      const lfsRes = await fetchFn(lfsUrl);
      const effectiveLfsUrl = lfsRes.url || lfsUrl;
      if (!lfsRes.ok) {
        return {
          ok: false,
          status: lfsRes.status,
          url: effectiveLfsUrl,
          usedLfsFallback: true,
        };
      }
      const lfsBytes = new Uint8Array(await lfsRes.arrayBuffer());
      return {
        ok: true,
        status: lfsRes.status,
        url: effectiveLfsUrl,
        bytes: lfsBytes,
        usedLfsFallback: true,
      };
    }
  }

  return {
    ok: true,
    status: res.status,
    url: effectiveUrl,
    bytes,
    usedLfsFallback: false,
  };
}

export type MeshPathResolutionSource = Pick<
  CatalogUrdfSource,
  'raw_base_url' | 'package_dir' | 'urdf_path' | 'extra_raw_bases'
>;

/**
 * Resolves ordered candidate repository-relative paths for a URDF `<mesh filename="..."/>`.
 * Mirrors `ribcage.urdf_fetch._candidate_repo_paths_for_mesh`, including `package:///<rel>`
 * (empty package name, e.g. onshape-to-robot) and `package://../<rel>` / `package://./<rel>`
 * relative URIs while strictly rejecting any normalized path escaping repository root.
 */
export function resolveCandidateRepoPathsForMesh(
  rawFilename: string,
  source: Pick<CatalogUrdfSource, 'package_dir' | 'urdf_path'>,
): string[] {
  const trimmed = rawFilename.trim();
  if (!trimmed) return [];

  let urdfRel = '';
  try {
    urdfRel = normalizePosixRel(source.urdf_path || '');
  } catch {
    urdfRel = '';
  }
  const urdfDir = posixDirname(urdfRel);

  let packageDir = '';
  try {
    packageDir = normalizePosixRel(source.package_dir || '');
  } catch {
    packageDir = '';
  }

  const candidates: string[] = [];
  const addCandidate = (repoRel: string): void => {
    try {
      const norm = normalizePosixRel(repoRel);
      if (norm && !candidates.includes(norm)) {
        candidates.push(norm);
      }
    } catch {
      // Ignore candidates that escape repo root
    }
  };

  if (trimmed.startsWith('package://')) {
    const rest = trimmed.slice('package://'.length);
    if (!rest || rest.endsWith('/')) {
      return [];
    }
    const lastSeg = posixBasename(rest);
    if (!lastSeg || lastSeg === '.' || lastSeg === '..') {
      return [];
    }

    // Empty package name: `package:///<rel>` (e.g. onshape-to-robot / Open Duck Mini v2)
    if (rest.startsWith('/')) {
      const relRaw = rest.replace(/^\/+/, '');
      if (!relRaw) return [];
      if (urdfDir) {
        addCandidate(`${urdfDir}/${relRaw}`);
      }
      if (packageDir) {
        addCandidate(`${packageDir}/${relRaw}`);
      }
      addCandidate(relRaw);
      return candidates;
    }

    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0 || slashIdx === rest.length - 1) {
      return [];
    }
    const pkg = rest.slice(0, slashIdx);

    // Relative package prefix: `package://../<rel>` or `package://./<rel>` (e.g. Berkeley Humanoid Lite)
    if (pkg === '..' || pkg === '.') {
      if (urdfDir) {
        addCandidate(`${urdfDir}/${rest}`);
      }
      if (packageDir) {
        addCandidate(`${packageDir}/${rest}`);
      }
      addCandidate(rest);
      return candidates;
    }

    const relRaw = rest.slice(slashIdx + 1);
    let rel: string;
    try {
      rel = normalizePosixRel(relRaw);
    } catch {
      return [];
    }
    if (!rel) return [];

    if (packageDir) {
      // Case A: `<rel>` already includes `package_dir` (e.g. example-robot-data).
      if (rel === packageDir || rel.startsWith(`${packageDir}/`)) {
        addCandidate(rel);
      }
      // Case B: `<pkg>` matches basename of `package_dir`.
      if (posixBasename(packageDir) === pkg) {
        addCandidate(`${packageDir}/${rel}`);
      }
      // Case C: `<pkg>` matches an ancestor component of `package_dir`.
      let cur = packageDir;
      while (cur) {
        if (posixBasename(cur) === pkg) {
          addCandidate(`${cur}/${rel}`);
        }
        const parent = posixDirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      // Case D: Fallback inside `package_dir`, sibling of `package_dir`, `<pkg>/`, repo root.
      addCandidate(`${packageDir}/${rel}`);
      const pkgParent = posixDirname(packageDir);
      if (pkgParent) {
        addCandidate(`${pkgParent}/${pkg}/${rel}`);
      }
      addCandidate(`${pkg}/${rel}`);
      addCandidate(rel);
    } else {
      // Walk ancestors of `urdf_dir` to find matching `<pkg>` directory.
      let cur = urdfDir;
      while (cur) {
        if (posixBasename(cur) === pkg) {
          addCandidate(`${cur}/${rel}`);
        }
        const parent = posixDirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      // Repo root itself, then `<pkg>/`, then parent of `urdf_dir`, then `urdf_dir`.
      addCandidate(rel);
      addCandidate(`${pkg}/${rel}`);
      if (urdfDir) {
        const urdfParent = posixDirname(urdfDir);
        if (urdfParent) {
          addCandidate(`${urdfParent}/${rel}`);
          addCandidate(`${urdfParent}/${pkg}/${rel}`);
        }
        addCandidate(`${urdfDir}/${rel}`);
      }
    }

    return candidates;
  }

  if (/^(file:\/\/|https?:\/\/|\/)/i.test(trimmed)) {
    return [];
  }

  const joined = urdfDir ? `${urdfDir}/${trimmed}` : trimmed;
  addCandidate(joined);
  // Secondary fallback when `package_dir` is set and relative path doesn't traverse upwards
  if (packageDir && !trimmed.startsWith('..')) {
    addCandidate(`${packageDir}/${trimmed}`);
  }
  return candidates;
}

/**
 * Returns ordered candidate HTTPS URLs for a URDF `<mesh filename="..."/>`.
 * When `rawFilename` is `package://<pkg>/<rel>` and `<pkg>` is present in
 * `source.extra_raw_bases`, resolves against that secondary package's raw base URL first.
 */
export function buildCandidateMeshUrls(
  rawFilename: string,
  source: MeshPathResolutionSource,
): string[] {
  const trimmed = rawFilename.trim();
  if (!trimmed) return [];
  if (/^https?:\/\//i.test(trimmed)) {
    return [trimmed];
  }
  if (/^(file:\/\/|\/)/i.test(trimmed)) {
    return [];
  }

  const urls: string[] = [];
  const addUrl = (u: string): void => {
    if (u && !urls.includes(u)) {
      urls.push(u);
    }
  };

  if (trimmed.startsWith('package://') && source.extra_raw_bases) {
    const rest = trimmed.slice('package://'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0 && slashIdx < rest.length - 1 && !rest.endsWith('/')) {
      const pkg = rest.slice(0, slashIdx);
      const relRaw = rest.slice(slashIdx + 1);
      if (pkg !== '.' && pkg !== '..') {
        const extraBase = source.extra_raw_bases[pkg]?.trim();
        if (extraBase) {
          let rel: string;
          try {
            rel = normalizePosixRel(relRaw);
          } catch {
            return [];
          }
          const lastSeg = posixBasename(rel);
          if (rel && lastSeg && lastSeg !== '.' && lastSeg !== '..') {
            addUrl(joinRawUrl(extraBase, rel));
            const trimmedExtraBase = extraBase.replace(/\/+$/, '');
            if (!trimmedExtraBase.endsWith(`/${pkg}`)) {
              addUrl(joinRawUrl(extraBase, `${pkg}/${rel}`));
            }
          }
        }
      }
    }
  }

  const repoPaths = resolveCandidateRepoPathsForMesh(trimmed, source);
  for (const rel of repoPaths) {
    addUrl(joinRawUrl(source.raw_base_url, rel));
  }
  return urls;
}
