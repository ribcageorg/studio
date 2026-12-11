import type { ThemeMode } from '../spec/types';
import { markWidgetMounted, unmarkWidgetMounted } from '../shared/dom';
import { applyWidgetThemeTokens, clearThemeTokens, readMdColorScheme } from '../shared/theme';

export const RERUN_VIEWER_VERSION = '0.46.0-alpha.1+dev';
export const PUBLISHED_RERUN_VIEWER_PACKAGE = '@ribcageorg/rerun-web-viewer@0.46.0-ribcage.1';
export const PUBLISHED_RERUN_VIEWER_FALLBACK_URLS: readonly string[] = Object.freeze([
  `https://cdn.jsdelivr.net/npm/${PUBLISHED_RERUN_VIEWER_PACKAGE}/index.js`,
  `https://unpkg.com/${PUBLISHED_RERUN_VIEWER_PACKAGE}/index.js`,
]);
export const DEFAULT_RERUN_VIEWER_RELATIVE_PATH = 'assets/vendor/rerun-web-viewer/index.js';
export const SCRIPT_RELATIVE_RERUN_VIEWER_PATH = '../vendor/rerun-web-viewer/index.js';
export const VENDOR_SIBLING_RERUN_VIEWER_PATH = '../rerun-web-viewer/index.js';
export const SYNC_RERUN_VENDOR_CMD = 'python tools/sync_rerun_web_viewer.py';
export const DEFAULT_RERUN_HEIGHT = 'clamp(480px, 68vh, 760px)';
export const DEFAULT_RERUN_MEMORY_LIMIT = '512MB';
export const DEFAULT_RERUN_AUTOLOAD: RerunAutoloadMode = 'viewport';
export const DEFAULT_RERUN_LOOP = true;

export type RerunAutoloadMode = 'viewport' | 'eager' | 'click';
export type RerunRenderBackend = 'webgpu' | 'webgl';
export type RerunThemeSetting = ThemeMode | 'auto';
export type RerunViewerState = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';
export type RerunCandidateSource = 'override' | 'local' | 'cdn';

export interface RerunModuleCandidate {
  url: string;
  baseUrl: string | null;
  source: RerunCandidateSource;
}

export interface RerunRecordingOpenEvent {
  applicationId?: string;
  recordingId?: string;
}

export interface RerunBlueprintResult {
  blueprint?: Record<string, unknown> | null;
  blueprintId?: string | null;
  recording?: string | null;
}

export interface RerunViewerStateSnapshot {
  loading?: unknown[];
}

export interface RerunWebViewerInstance {
  start(
    rrdUrl: string | string[],
    parent: HTMLElement,
    options?: Record<string, unknown>,
  ): Promise<void> | void;
  stop?(): void;
  on?(event: string, listener: (ev: RerunRecordingOpenEvent) => void): void;
  getBlueprint?(): Promise<RerunBlueprintResult | null | undefined>;
  setBlueprint?(
    blueprint: Record<string, unknown>,
    target: { kind: 'recording'; recording: string },
  ): Promise<{ blueprintId?: string | null } | null | undefined>;
  getState?(): Promise<RerunViewerStateSnapshot | null | undefined>;
  setTheme?(theme: ThemeMode): void;
}

export interface RerunWebViewerModule {
  WebViewer: new () => RerunWebViewerInstance;
}

export type RerunModuleImporter = (moduleUrl: string) => Promise<unknown>;

export interface LoadedRerunViewerModule {
  mod: RerunWebViewerModule;
  moduleUrl: string;
  baseUrl: string | null;
  source: RerunCandidateSource;
}

export interface GraphicsSupportResult {
  supported: boolean;
  reason: string | null;
}

export interface RibcageRerunViewerOptions {
  rrd?: string;
  title?: string;
  height?: string;
  caption?: string;
  autoload?: RerunAutoloadMode;
  loop?: boolean;
  memoryLimit?: string;
  renderBackend?: RerunRenderBackend;
  viewerUrl?: string;
  baseUrl?: string;
  theme?: RerunThemeSetting;
  /** Optional override for dynamic ESM import (used for deterministic testing). */
  moduleImporter?: RerunModuleImporter;
  /** Optional override for graphics capability detection (used for testing). */
  detectGraphicsSupport?: () => GraphicsSupportResult;
  /** Optional override for base page href (defaults to `window.location.href`). */
  pageHref?: string;
  /** Optional override for script src used to resolve local vendor bundle path. */
  scriptSrc?: string;
  onThemeChange?: (theme: ThemeMode) => void;
}

const VALID_AUTOLOAD_MODES = new Set<string>(['viewport', 'eager', 'click']);
const LOOP_FALSE_VALUES = new Set<string>(['false', '0', 'off', 'no']);
const LOOP_TRUE_VALUES = new Set<string>(['true', '1', 'on', 'yes', 'all']);
const ALLOWED_PROTOCOLS = new Set<string>(['http:', 'https:', 'blob:']);
const EMBED_SCRIPT_NAME_RE = /(?:^|\/)(?:ribcage-widgets|rerun-embed)(?:\.min)?\.js(?:[?#].*)?$/i;
const VENDOR_SUBDIR_SCRIPT_RE = /(?:^|\/)vendor\/[^/]+\/[^/]+$/i;

interface WindowWithRerunGlobals extends Window {
  RIBCAGE_RERUN_VIEWER_URL?: string;
}

interface CodedError extends Error {
  code?: string;
}

const moduleCache = new Map<string, Promise<LoadedRerunViewerModule>>();

/**
 * Clear the shared dynamic module cache (primarily for tests).
 */
export function clearRerunViewerModuleCache(): void {
  moduleCache.clear();
}

/**
 * Detect the URL of the loaded widget bundle script (`ribcage-widgets.js` or legacy
 * `rerun-embed.js`) so the self-hosted Rerun vendor bundle resolves cleanly across
 * `/`, `/ribcage/`, and arbitrarily nested chapter paths.
 */
export function detectRerunEmbedScriptUrl(): string {
  if (typeof document !== 'undefined') {
    const current = document.currentScript;
    if (current && 'src' in current && typeof current.src === 'string' && current.src.trim()) {
      return current.src.trim();
    }
    if (typeof document.querySelectorAll === 'function') {
      const scripts = document.querySelectorAll<HTMLScriptElement>('script[src]');
      for (const script of scripts) {
        const src =
          (typeof script.src === 'string' && script.src) || script.getAttribute('src') || '';
        if (EMBED_SCRIPT_NAME_RE.test(src.trim())) {
          return src.trim();
        }
      }
    }
  }
  return '';
}

const CAPTURED_SCRIPT_SRC = detectRerunEmbedScriptUrl();

function getDefaultPageHref(): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return window.location.href;
  }
  return 'http://localhost/';
}

/**
 * Resolve the default self-hosted `assets/vendor/rerun-web-viewer/index.js` URL.
 *
 * Handles both script layouts transparently:
 * - `assets/vendor/ribcage-widgets/ribcage-widgets.js` -> `../rerun-web-viewer/index.js`
 * - `assets/js/ribcage-widgets.js` or `assets/js/rerun-embed.js` -> `../vendor/rerun-web-viewer/index.js`
 * - Unknown / inline script -> `assets/vendor/rerun-web-viewer/index.js` relative to pageHref
 */
export function resolveDefaultRerunViewerModuleUrl(
  scriptSrc?: string,
  pageHref?: string,
): string {
  const baseHref = pageHref || getDefaultPageHref();
  const rawScript =
    typeof scriptSrc === 'string'
      ? scriptSrc.trim()
      : CAPTURED_SCRIPT_SRC || detectRerunEmbedScriptUrl();
  if (rawScript) {
    const resolvedScript = new URL(rawScript, baseHref);
    const relativePath = VENDOR_SUBDIR_SCRIPT_RE.test(resolvedScript.pathname)
      ? VENDOR_SIBLING_RERUN_VIEWER_PATH
      : SCRIPT_RELATIVE_RERUN_VIEWER_PATH;
    return new URL(relativePath, resolvedScript).href;
  }
  return new URL(DEFAULT_RERUN_VIEWER_RELATIVE_PATH, baseHref).href;
}

/**
 * Resolve a raw `data-rrd` URL relative to `baseHref`, rejecting unsafe protocols.
 */
export function resolveRrdUrl(
  rawUrl: string | null | undefined,
  baseHref?: string,
): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('Missing required `data-rrd` attribute.');
  }
  const base = baseHref || getDefaultPageHref();
  let parsed: URL;
  try {
    parsed = new URL(trimmed, base);
  } catch {
    throw new Error(`Invalid \`data-rrd\` URL: ${trimmed}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol for \`.rrd\` asset: ${parsed.protocol}`);
  }
  return parsed.href;
}

/**
 * Parse an explicit `data-height` override, or return `null` when omitted/invalid
 * so CSS responsive sizing (`--ribcage-rrd-stage-height`) applies.
 */
export function parseRerunExplicitHeight(rawHeight: string | null | undefined): string | null {
  const trimmed = typeof rawHeight === 'string' ? rawHeight.trim() : '';
  if (!trimmed) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return `${trimmed}px`;
  }
  if (/^\d+(\.\d+)?(px|rem|em|vh|dvh|%)$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Normalize `data-height` into a valid CSS height value.
 */
export function normalizeRerunHeight(rawHeight: string | null | undefined): string {
  return parseRerunExplicitHeight(rawHeight) || DEFAULT_RERUN_HEIGHT;
}

/**
 * Parse `data-theme` for `RibcageRerunViewer`.
 */
export function parseRerunThemeAttribute(
  raw: string | null | undefined,
): RerunThemeSetting | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'dark' || normalized === 'light' || normalized === 'auto') {
    return normalized;
  }
  return undefined;
}

/**
 * Parse `data-render-backend` (`"webgpu"` or `"webgl"`).
 */
export function parseRerunRenderBackend(
  raw: string | null | undefined,
): RerunRenderBackend | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'webgpu' || normalized === 'webgl') {
    return normalized;
  }
  return undefined;
}

/**
 * Extract a safe suggested download filename from a resolved URL.
 */
export function filenameFromRrdUrl(resolvedUrl: string): string {
  try {
    const pathname = new URL(resolvedUrl).pathname;
    const segment = pathname.split('/').filter(Boolean).pop();
    if (segment) {
      return decodeURIComponent(segment);
    }
  } catch {
    // Fallback below.
  }
  return 'recording.rrd';
}

/**
 * Resolve the autoload mode from `data-autoload` (precedence) or `data-load`.
 * Defaults to `"viewport"`.
 */
export function resolveRerunAutoloadMode(
  container: Pick<HTMLElement, 'getAttribute'> | null | undefined,
  explicit?: RerunAutoloadMode,
): RerunAutoloadMode {
  if (explicit && VALID_AUTOLOAD_MODES.has(explicit)) {
    return explicit;
  }
  const rawAutoload = container?.getAttribute('data-autoload');
  const rawLoad = container?.getAttribute('data-load');
  const raw = (
    (typeof rawAutoload === 'string' && rawAutoload.trim()) ||
    (typeof rawLoad === 'string' && rawLoad.trim()) ||
    DEFAULT_RERUN_AUTOLOAD
  )
    .trim()
    .toLowerCase();
  if (VALID_AUTOLOAD_MODES.has(raw)) {
    return raw as RerunAutoloadMode;
  }
  return DEFAULT_RERUN_AUTOLOAD;
}

/**
 * Resolve `data-loop` for a container.
 * Defaults to `true` (loop all) unless explicitly disabled with `"false"`, `"0"`, `"off"`, or `"no"`.
 */
export function resolveRerunLoopEnabled(
  container: Pick<HTMLElement, 'getAttribute'> | null | undefined,
  explicit?: boolean,
): boolean {
  if (typeof explicit === 'boolean') {
    return explicit;
  }
  if (!container || typeof container.getAttribute !== 'function') {
    return DEFAULT_RERUN_LOOP;
  }
  const raw = container.getAttribute('data-loop');
  if (typeof raw !== 'string') {
    return DEFAULT_RERUN_LOOP;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return DEFAULT_RERUN_LOOP;
  }
  if (LOOP_FALSE_VALUES.has(normalized)) {
    return false;
  }
  if (LOOP_TRUE_VALUES.has(normalized)) {
    return true;
  }
  return DEFAULT_RERUN_LOOP;
}

/**
 * Return the raw viewer module override (if configured), or `""` to use the self-hosted default.
 */
export function getRerunViewerModuleOverride(
  container?: Pick<HTMLElement, 'getAttribute'> | null,
  explicitOverride?: string,
): string {
  if (typeof explicitOverride === 'string' && explicitOverride.trim()) {
    return explicitOverride.trim();
  }
  const fromUrlAttr =
    container && typeof container.getAttribute === 'function'
      ? (container.getAttribute('data-viewer-url') || '').trim()
      : '';
  if (fromUrlAttr) {
    return fromUrlAttr;
  }
  const fromModuleAttr =
    container && typeof container.getAttribute === 'function'
      ? (container.getAttribute('data-viewer-module') || '').trim()
      : '';
  if (fromModuleAttr) {
    return fromModuleAttr;
  }
  if (typeof window !== 'undefined') {
    const win = window as WindowWithRerunGlobals;
    if (typeof win.RIBCAGE_RERUN_VIEWER_URL === 'string' && win.RIBCAGE_RERUN_VIEWER_URL.trim()) {
      return win.RIBCAGE_RERUN_VIEWER_URL.trim();
    }
  }
  return '';
}

/**
 * Resolve the primary Rerun web-viewer ESM module URL for a given embed container.
 */
export function resolveRerunViewerModuleUrl(
  container?: Pick<HTMLElement, 'getAttribute'> | null,
  pageHref?: string,
  scriptSrc?: string,
  explicitOverride?: string,
): string {
  const baseHref = pageHref || getDefaultPageHref();
  const override = getRerunViewerModuleOverride(container, explicitOverride);
  const raw = override || resolveDefaultRerunViewerModuleUrl(scriptSrc, baseHref);
  const parsed = new URL(raw, baseHref);
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported protocol for viewer module URL: ${parsed.protocol}`);
  }
  return parsed.href;
}

/**
 * Resolve the ordered viewer module candidates for an embed container:
 *   1. Explicit override (if set) — exclusive, no silent fallback.
 *   2. Local self-hosted `assets/vendor/rerun-web-viewer/index.js` ->
 *      published `@ribcageorg/rerun-web-viewer` CDN mirrors (jsDelivr -> unpkg).
 */
export function resolveRerunViewerModuleCandidates(
  container?: Pick<HTMLElement, 'getAttribute'> | null,
  pageHref?: string,
  scriptSrc?: string,
  explicitOverride?: string,
): RerunModuleCandidate[] {
  const override = getRerunViewerModuleOverride(container, explicitOverride);
  const primaryUrl = resolveRerunViewerModuleUrl(container, pageHref, scriptSrc, explicitOverride);
  if (override) {
    return [{ url: primaryUrl, baseUrl: null, source: 'override' }];
  }
  const candidates: RerunModuleCandidate[] = [
    { url: primaryUrl, baseUrl: null, source: 'local' },
  ];
  for (const cdnUrl of PUBLISHED_RERUN_VIEWER_FALLBACK_URLS) {
    candidates.push({
      url: cdnUrl,
      baseUrl: new URL('./', cdnUrl).href,
      source: 'cdn',
    });
  }
  return candidates;
}

/**
 * Detect current host theme ("dark" or "light").
 */
export function detectRerunHostTheme(): ThemeMode {
  const mdTheme = readMdColorScheme();
  if (mdTheme) return mdTheme;

  if (typeof document !== 'undefined') {
    const htmlTheme = document.documentElement?.getAttribute('data-theme')?.trim().toLowerCase();
    if (htmlTheme === 'dark' || htmlTheme === 'light') return htmlTheme;

    const bodyTheme = document.body?.getAttribute('data-theme')?.trim().toLowerCase();
    if (bodyTheme === 'dark' || bodyTheme === 'light') return bodyTheme;
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
    } catch {
      // Ignore environments where matchMedia throws.
    }
  }
  return 'dark';
}

function observeRerunHostTheme(onThemeChange: (theme: ThemeMode) => void): () => void {
  if (typeof document === 'undefined') {
    return () => {};
  }

  let lastEmitted: ThemeMode = detectRerunHostTheme();
  const notifyIfChanged = () => {
    const next = detectRerunHostTheme();
    if (next !== lastEmitted) {
      lastEmitted = next;
      onThemeChange(next);
    }
  };

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(notifyIfChanged);
    const config: MutationObserverInit = {
      attributes: true,
      attributeFilter: ['data-md-color-scheme', 'data-theme'],
    };
    if (document.documentElement) {
      observer.observe(document.documentElement, config);
    }
    if (document.body) {
      observer.observe(document.body, config);
    }
  }

  let mediaQuery: MediaQueryList | null = null;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', notifyIfChanged);
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(notifyIfChanged);
      }
    } catch {
      mediaQuery = null;
    }
  }

  return () => {
    observer?.disconnect();
    observer = null;
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', notifyIfChanged);
      } else if (typeof mediaQuery.removeListener === 'function') {
        mediaQuery.removeListener(notifyIfChanged);
      }
      mediaQuery = null;
    }
  };
}

/**
 * Check whether the browser supports WebAssembly + WebGPU/WebGL for Rerun rendering.
 */
export function detectRerunGraphicsSupport(): GraphicsSupportResult {
  if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') {
    return {
      supported: false,
      reason: 'WebAssembly is unavailable in this browser.',
    };
  }

  if (typeof navigator !== 'undefined' && 'gpu' in navigator && (navigator as { gpu?: unknown }).gpu) {
    return { supported: true, reason: null };
  }

  try {
    const probe = document.createElement('canvas');
    const gl =
      probe.getContext('webgl2') ||
      probe.getContext('webgl') ||
      probe.getContext('experimental-webgl');
    if (gl) {
      return { supported: true, reason: null };
    }
  } catch {
    // Fall through to unsupported result.
  }

  return {
    supported: false,
    reason: 'Neither WebGPU nor WebGL is available in this browser environment.',
  };
}

function logEmbedError(message: string, cause?: unknown): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    if (cause !== undefined) {
      console.error(`[ribcage-rrd-viewer] ${message}`, cause);
    } else {
      console.error(`[ribcage-rrd-viewer] ${message}`);
    }
  }
}

function logEmbedInfo(message: string): void {
  if (typeof console !== 'undefined' && typeof console.info === 'function') {
    console.info(`[ribcage-rrd-viewer] ${message}`);
  }
}

function makeMissingVendorBundleError(
  localUrl: string,
  httpStatus: number | null,
  localCause: unknown,
  fallbackErrors: Array<{ url: string; err: unknown }>,
): CodedError {
  const statusNote = httpStatus ? ` (HTTP ${httpStatus})` : '';
  const detail = localCause instanceof Error ? localCause.message : String(localCause || '');
  const fallbackNote =
    fallbackErrors.length > 0
      ? ` Published fallback ${PUBLISHED_RERUN_VIEWER_PACKAGE} also failed (${fallbackErrors
          .map((entry) => {
            const reason =
              entry.err instanceof Error ? entry.err.message : String(entry.err || 'load failed');
            return `${entry.url}: ${reason}`;
          })
          .join('; ')}).`
      : '';
  const message =
    `Rerun web-viewer bundle could not be loaded from ${localUrl}${statusNote}.${fallbackNote}` +
    ` For offline use or local \`rerun\` iteration, stage it with \`${SYNC_RERUN_VENDOR_CMD}\`` +
    ` (or \`${SYNC_RERUN_VENDOR_CMD} --build-if-missing\`).` +
    (detail ? ` (${detail})` : '');
  logEmbedError(message, localCause);
  const wrapped: CodedError = new Error(message);
  wrapped.code = 'RIBCAGE_VENDOR_BUNDLE_MISSING';
  return wrapped;
}

const defaultDynamicImporter: RerunModuleImporter = (moduleUrl: string) =>
  import(/* @vite-ignore */ moduleUrl);

async function importWebViewerModule(
  moduleUrl: string,
  importer: RerunModuleImporter,
): Promise<RerunWebViewerModule> {
  const mod = (await importer(moduleUrl)) as Partial<RerunWebViewerModule> | null | undefined;
  if (!mod || typeof mod.WebViewer !== 'function') {
    throw new Error(`Loaded module did not export \`WebViewer\`: ${moduleUrl}`);
  }
  return mod as RerunWebViewerModule;
}

/**
 * Dynamically import and cache a Rerun web-viewer ESM module from an ordered candidate list.
 */
export function loadRerunViewerModule(
  candidates: readonly RerunModuleCandidate[],
  importer?: RerunModuleImporter,
): Promise<LoadedRerunViewerModule> {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return Promise.reject(new Error('No viewer module candidates resolved.'));
  }
  const activeImporter = importer ?? defaultDynamicImporter;
  const useCache = !importer;
  const primary = candidates[0]!;

  if (primary.source === 'override') {
    const cacheKey = `override:${primary.url}`;
    let promise = useCache ? moduleCache.get(cacheKey) : undefined;
    if (!promise) {
      promise = importWebViewerModule(primary.url, activeImporter)
        .then((mod): LoadedRerunViewerModule => ({
          mod,
          moduleUrl: primary.url,
          baseUrl: primary.baseUrl,
          source: 'override',
        }))
        .catch((err) => {
          if (useCache) moduleCache.delete(cacheKey);
          throw err;
        });
      if (useCache) moduleCache.set(cacheKey, promise);
    }
    return promise;
  }

  const fallbackCandidates = candidates.slice(1);
  const cacheKey = `default:${primary.url}`;
  let promise = useCache ? moduleCache.get(cacheKey) : undefined;
  if (!promise) {
    promise = (async (): Promise<LoadedRerunViewerModule> => {
      let localErr: unknown = null;
      try {
        const mod = await importWebViewerModule(primary.url, activeImporter);
        return {
          mod,
          moduleUrl: primary.url,
          baseUrl: primary.baseUrl,
          source: 'local',
        };
      } catch (err) {
        localErr = err;
      }

      const fallbackErrors: Array<{ url: string; err: unknown }> = [];
      for (const fallback of fallbackCandidates) {
        try {
          const mod = await importWebViewerModule(fallback.url, activeImporter);
          logEmbedInfo(
            `Local viewer bundle unavailable at ${primary.url}; loaded published ${PUBLISHED_RERUN_VIEWER_PACKAGE} from ${fallback.url}.`,
          );
          return {
            mod,
            moduleUrl: fallback.url,
            baseUrl: fallback.baseUrl,
            source: 'cdn',
          };
        } catch (err) {
          fallbackErrors.push({ url: fallback.url, err });
        }
      }

      let status: number | null = null;
      if (typeof fetch === 'function') {
        try {
          const probe = await fetch(primary.url, { method: 'HEAD' });
          if (probe && !probe.ok) {
            status = probe.status;
          }
        } catch {
          // Keep status null when probe itself fails.
        }
      }
      throw makeMissingVendorBundleError(primary.url, status, localErr, fallbackErrors);
    })().catch((err) => {
      if (useCache) moduleCache.delete(cacheKey);
      throw err;
    });
    if (useCache) moduleCache.set(cacheKey, promise);
  }
  return promise;
}

async function probeRrdReachable(rrdUrl: string): Promise<void> {
  if (typeof fetch !== 'function' || rrdUrl.startsWith('blob:')) {
    return;
  }
  let response: Response;
  try {
    response = await fetch(rrdUrl, { method: 'HEAD' });
  } catch {
    // Cross-origin servers without CORS preflight for HEAD can reject HEAD while still
    // serving GET to the viewer; defer to WebViewer in that case.
    return;
  }
  if (!response.ok && response.status !== 405 && response.status !== 501) {
    throw new Error(
      `Recording file could not be fetched (HTTP ${response.status} ${response.statusText || 'Error'}).`,
    );
  }
}

function createCubeIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ribcage-rrd-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const pathOuter = document.createElementNS(ns, 'path');
  pathOuter.setAttribute('d', 'M12 2.75 20 7.35v9.3L12 21.25 4 16.65v-9.3L12 2.75Z');
  const pathInner = document.createElementNS(ns, 'path');
  pathInner.setAttribute('d', 'M12 21.25V12m0 0 8-4.65M12 12 4 7.35');

  svg.appendChild(pathOuter);
  svg.appendChild(pathInner);
  return svg;
}

/**
 * Return a shallowly-updated blueprint object with `/time_panel.TimePanelBlueprint.loop_mode`
 * set to `"All"` (when `loopEnabled` is true) or `"Off"` (when false), or `null` if the
 * blueprint already matches the desired loop mode.
 */
export function withBlueprintLoopMode(
  blueprint: Record<string, unknown> | null | undefined,
  loopEnabled: boolean,
): Record<string, unknown> | null {
  if (!blueprint || typeof blueprint !== 'object') {
    return null;
  }
  const desiredLoopMode = loopEnabled ? 'All' : 'Off';
  const existingTimePanel =
    blueprint['/time_panel'] && typeof blueprint['/time_panel'] === 'object'
      ? (blueprint['/time_panel'] as Record<string, unknown>)
      : {};
  const existingTimePanelBp =
    existingTimePanel.TimePanelBlueprint &&
    typeof existingTimePanel.TimePanelBlueprint === 'object'
      ? (existingTimePanel.TimePanelBlueprint as Record<string, unknown>)
      : {};
  if (existingTimePanelBp.loop_mode === desiredLoopMode) {
    return null;
  }
  return {
    ...blueprint,
    '/time_panel': {
      ...existingTimePanel,
      TimePanelBlueprint: {
        ...existingTimePanelBp,
        loop_mode: desiredLoopMode,
      },
    },
  };
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setTimeout === 'function') {
      setTimeout(resolve, ms);
    } else {
      resolve();
    }
  });
}

async function applyViewerLoopMode(
  instance: RerunWebViewerInstance,
  loopEnabled: boolean,
  openEvent: RerunRecordingOpenEvent | null | undefined,
  isActive: () => boolean,
): Promise<void> {
  if (
    !instance ||
    typeof instance.getBlueprint !== 'function' ||
    typeof instance.setBlueprint !== 'function'
  ) {
    return;
  }

  const fallbackRecording =
    openEvent?.applicationId && openEvent?.recordingId
      ? `Recording:${openEvent.applicationId}:${openEvent.recordingId}`
      : null;

  async function applyOnce(): Promise<{ blueprintId: string | null; changed: boolean } | null> {
    const retryDelays = [0, 60, 150, 350, 750];
    for (let i = 0; i < retryDelays.length; i += 1) {
      if (!isActive()) return null;
      const wait = retryDelays[i]!;
      if (wait > 0) {
        await delayMs(wait);
        if (!isActive()) return null;
      }
      try {
        const bpResult = await instance.getBlueprint!();
        if (!isActive()) return null;
        if (!bpResult || !bpResult.blueprint || typeof bpResult.blueprint !== 'object') {
          continue;
        }
        const recording = bpResult.recording || fallbackRecording;
        const updated = withBlueprintLoopMode(bpResult.blueprint, loopEnabled);
        if (!updated || !recording) {
          return { blueprintId: bpResult.blueprintId || null, changed: false };
        }
        const setRes = await instance.setBlueprint!(updated, {
          kind: 'recording',
          recording,
        });
        return {
          blueprintId: setRes?.blueprintId || bpResult.blueprintId || null,
          changed: true,
        };
      } catch {
        // Viewer may still be activating the newly opened recording; retry briefly.
      }
    }
    return null;
  }

  const first = await applyOnce();
  if (!first || !isActive() || typeof instance.getState !== 'function') {
    return;
  }

  try {
    const initialState = await instance.getState();
    if (
      !isActive() ||
      !initialState ||
      !Array.isArray(initialState.loading) ||
      initialState.loading.length === 0
    ) {
      return;
    }
    for (let poll = 0; poll < 40; poll += 1) {
      await delayMs(250);
      if (!isActive()) return;
      const st = await instance.getState();
      if (!st || !Array.isArray(st.loading) || st.loading.length === 0) {
        const bpAfter = await instance.getBlueprint();
        if (!isActive() || !bpAfter || !bpAfter.blueprint) {
          return;
        }
        if (
          first.blueprintId &&
          bpAfter.blueprintId &&
          bpAfter.blueprintId === first.blueprintId
        ) {
          return;
        }
        const updatedAfter = withBlueprintLoopMode(bpAfter.blueprint, loopEnabled);
        const recordingAfter = bpAfter.recording || fallbackRecording;
        if (updatedAfter && recordingAfter) {
          await instance.setBlueprint(updatedAfter, {
            kind: 'recording',
            recording: recordingAfter,
          });
        }
        return;
      }
    }
  } catch {
    // Non-fatal: initial loop_mode application already succeeded.
  }
}

const activeRerunViewers = new Set<RibcageRerunViewer>();

export function destroyAllRerunViewers(): void {
  for (const viewer of Array.from(activeRerunViewers)) {
    viewer.destroy();
  }
}

export class RibcageRerunViewer {
  readonly element: HTMLElement;
  readonly resolvedUrl: string | null;
  readonly autoloadMode: RerunAutoloadMode;
  readonly loopEnabled: boolean;

  private readonly memoryLimit: string;
  private readonly renderBackend: RerunRenderBackend | undefined;
  private readonly baseUrlAttr: string;
  private readonly viewerUrlOverride: string | undefined;
  private readonly pageHref: string | undefined;
  private readonly scriptSrc: string | undefined;
  private readonly moduleImporter: RerunModuleImporter | undefined;
  private readonly graphicsDetector: () => GraphicsSupportResult;
  private readonly onThemeChangeCallback: ((theme: ThemeMode) => void) | undefined;

  private urlError: string | null = null;
  private themeSetting: RerunThemeSetting;
  private activeTheme: ThemeMode;
  private state: RerunViewerState = 'idle';
  private viewer: RerunWebViewerInstance | null = null;
  private loading = false;
  private destroyed = false;
  private loadSeq = 0;
  private intersectionObserver: IntersectionObserver | null = null;
  private stopThemeObserver: (() => void) | null = null;

  private readonly statusEl: HTMLSpanElement;
  private readonly fullscreenBtn: HTMLButtonElement;
  private readonly unloadBtn: HTMLButtonElement;
  private readonly canvasHost: HTMLDivElement;
  private readonly overlay: HTMLDivElement;
  private readonly errorBox: HTMLDivElement;
  private readonly loadBtn: HTMLButtonElement;

  private readonly handleFullscreenChange: () => void;

  constructor(container: HTMLElement, options: RibcageRerunViewerOptions = {}) {
    this.element = container;
    this.element.classList.add('ribcage-rrd-viewer');
    this.element.dataset.ribcageRrdInit = '1';
    markWidgetMounted(this.element);

    this.pageHref = options.pageHref;
    this.scriptSrc = options.scriptSrc;
    this.moduleImporter = options.moduleImporter;
    this.graphicsDetector = options.detectGraphicsSupport ?? detectRerunGraphicsSupport;
    this.onThemeChangeCallback = options.onThemeChange;
    this.viewerUrlOverride = options.viewerUrl;

    const rawRrd = options.rrd ?? container.getAttribute('data-rrd');
    const explicitHeightCss = parseRerunExplicitHeight(
      options.height ?? container.getAttribute('data-height'),
    );
    const captionText = (options.caption ?? container.getAttribute('data-caption') ?? '').trim();
    this.autoloadMode = resolveRerunAutoloadMode(container, options.autoload);
    this.loopEnabled = resolveRerunLoopEnabled(container, options.loop);
    this.memoryLimit =
      (options.memoryLimit ?? container.getAttribute('data-memory-limit') ?? '').trim() ||
      DEFAULT_RERUN_MEMORY_LIMIT;
    this.renderBackend =
      options.renderBackend ??
      parseRerunRenderBackend(container.getAttribute('data-render-backend'));
    this.baseUrlAttr = (options.baseUrl ?? container.getAttribute('data-base-url') ?? '').trim();

    this.themeSetting =
      options.theme ?? parseRerunThemeAttribute(container.getAttribute('data-theme')) ?? 'auto';
    this.activeTheme =
      this.themeSetting === 'auto' ? detectRerunHostTheme() : this.themeSetting;

    let resolvedUrl: string | null = null;
    try {
      resolvedUrl = resolveRrdUrl(rawRrd, this.pageHref);
    } catch (err) {
      this.urlError = err instanceof Error ? err.message : String(err);
    }
    this.resolvedUrl = resolvedUrl;

    const downloadName = resolvedUrl ? filenameFromRrdUrl(resolvedUrl) : 'recording.rrd';
    const titleText =
      (options.title ?? container.getAttribute('data-title') ?? '').trim() ||
      (resolvedUrl ? downloadName : 'Interactive 3D Recording');

    this.applyTheme(this.activeTheme, false);

    // Clear existing fallback content inside the mount div before building shell UI.
    container.textContent = '';

    // --- Header toolbar ---
    const header = document.createElement('div');
    header.className = 'ribcage-rrd-header';

    const heading = document.createElement('div');
    heading.className = 'ribcage-rrd-heading';
    heading.appendChild(createCubeIcon());

    const titleEl = document.createElement('span');
    titleEl.className = 'ribcage-rrd-title';
    titleEl.textContent = titleText;
    heading.appendChild(titleEl);

    const statusEl = document.createElement('span');
    statusEl.className = 'ribcage-rrd-status';
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');
    heading.appendChild(statusEl);
    this.statusEl = statusEl;

    const actions = document.createElement('div');
    actions.className = 'ribcage-rrd-actions';

    const fullscreenBtn = document.createElement('button');
    fullscreenBtn.type = 'button';
    fullscreenBtn.className = 'ribcage-rrd-btn';
    fullscreenBtn.textContent = 'Fullscreen';
    fullscreenBtn.hidden = true;
    actions.appendChild(fullscreenBtn);
    this.fullscreenBtn = fullscreenBtn;

    const unloadBtn = document.createElement('button');
    unloadBtn.type = 'button';
    unloadBtn.className = 'ribcage-rrd-btn';
    unloadBtn.textContent = 'Unload';
    unloadBtn.hidden = true;
    actions.appendChild(unloadBtn);
    this.unloadBtn = unloadBtn;

    const headerDownloadLink = document.createElement('a');
    headerDownloadLink.className = 'ribcage-rrd-btn ribcage-rrd-download';
    headerDownloadLink.textContent = 'Download .rrd';
    if (resolvedUrl) {
      headerDownloadLink.href = resolvedUrl;
      headerDownloadLink.setAttribute('download', downloadName);
    } else {
      headerDownloadLink.hidden = true;
    }
    actions.appendChild(headerDownloadLink);

    header.appendChild(heading);
    header.appendChild(actions);

    // --- Viewer stage ---
    const stage = document.createElement('div');
    stage.className = 'ribcage-rrd-stage';
    if (explicitHeightCss) {
      stage.style.height = explicitHeightCss;
    }

    const canvasHost = document.createElement('div');
    canvasHost.className = 'ribcage-rrd-canvas-host';
    stage.appendChild(canvasHost);
    this.canvasHost = canvasHost;

    const overlay = document.createElement('div');
    overlay.className = 'ribcage-rrd-overlay';
    this.overlay = overlay;

    const overlayTitle = document.createElement('p');
    overlayTitle.className = 'ribcage-rrd-overlay-title';
    overlayTitle.textContent = titleText;
    overlay.appendChild(overlayTitle);

    const overlayCaption = document.createElement('p');
    overlayCaption.className = 'ribcage-rrd-overlay-caption';
    overlayCaption.textContent =
      captionText || 'Interactive Rerun 3D recording. Click below to load the Web Viewer.';
    overlay.appendChild(overlayCaption);

    const errorBox = document.createElement('div');
    errorBox.className = 'ribcage-rrd-error-box';
    errorBox.setAttribute('role', 'alert');
    errorBox.hidden = true;
    overlay.appendChild(errorBox);
    this.errorBox = errorBox;

    const overlayControls = document.createElement('div');
    overlayControls.className = 'ribcage-rrd-overlay-controls';

    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'ribcage-rrd-btn ribcage-rrd-btn--primary';
    loadBtn.textContent = 'Load 3D Viewer';
    overlayControls.appendChild(loadBtn);
    this.loadBtn = loadBtn;

    const fallbackDownloadLink = document.createElement('a');
    fallbackDownloadLink.className = 'ribcage-rrd-btn ribcage-rrd-download';
    fallbackDownloadLink.textContent = `Download ${downloadName}`;
    if (resolvedUrl) {
      fallbackDownloadLink.href = resolvedUrl;
      fallbackDownloadLink.setAttribute('download', downloadName);
    } else {
      fallbackDownloadLink.hidden = true;
    }
    overlayControls.appendChild(fallbackDownloadLink);

    overlay.appendChild(overlayControls);

    const hintEl = document.createElement('p');
    hintEl.className = 'ribcage-rrd-overlay-hint';
    hintEl.appendChild(
      document.createTextNode(
        `Rerun Web Viewer v${RERUN_VIEWER_VERSION} runs in your browser, or open locally with `,
      ),
    );
    const codeEl = document.createElement('code');
    codeEl.textContent = `rerun ${downloadName}`;
    hintEl.appendChild(codeEl);
    overlay.appendChild(hintEl);

    stage.appendChild(overlay);
    container.appendChild(header);
    container.appendChild(stage);

    this.handleFullscreenChange = () => {
      const active = document.fullscreenElement === this.element;
      this.fullscreenBtn.textContent = active ? 'Exit fullscreen' : 'Fullscreen';
    };

    fullscreenBtn.addEventListener('click', () => {
      if (document.fullscreenElement === this.element) {
        if (typeof document.exitFullscreen === 'function') {
          void Promise.resolve(document.exitFullscreen()).catch(() => {});
        }
      } else if (typeof this.element.requestFullscreen === 'function') {
        void Promise.resolve(this.element.requestFullscreen()).catch(() => {});
      }
    });
    document.addEventListener('fullscreenchange', this.handleFullscreenChange);

    loadBtn.addEventListener('click', () => {
      void this.load();
    });

    unloadBtn.addEventListener('click', () => {
      this.unload();
    });

    if (this.themeSetting === 'auto') {
      this.stopThemeObserver = observeRerunHostTheme((next) => {
        if (!this.destroyed && this.themeSetting === 'auto') {
          this.applyTheme(next, true);
        }
      });
    }

    activeRerunViewers.add(this);

    // Initial state determination
    if (this.urlError) {
      this.setState('error', 'Invalid URL', this.urlError);
      this.loadBtn.hidden = true;
    } else {
      const support = this.graphicsDetector();
      if (!support.supported) {
        this.setState(
          'unsupported',
          'WebGL unavailable',
          `${support.reason} Download the .rrd file to inspect it locally in the Rerun app.`,
        );
      } else if (this.autoloadMode === 'click') {
        this.setState('idle', 'Click to load', null);
      } else if (this.autoloadMode === 'eager') {
        this.setState('idle', 'Loading viewer…', null);
        void this.load();
      } else if (typeof IntersectionObserver === 'function') {
        this.setState('idle', 'Loads in view', null);
        this.intersectionObserver = new IntersectionObserver(
          (entries) => {
            if (this.destroyed || !this.intersectionObserver) {
              return;
            }
            for (const entry of entries) {
              if (entry.isIntersecting) {
                this.disconnectIntersectionObserver();
                void this.load();
                break;
              }
            }
          },
          { rootMargin: '160px 0px' },
        );
        this.intersectionObserver.observe(this.element);
      } else {
        // IntersectionObserver unavailable: fall back from "viewport" to "eager".
        this.setState('idle', 'Loading viewer…', null);
        void this.load();
      }
    }
  }

  getState(): RerunViewerState {
    return this.state;
  }

  getTheme(): ThemeMode {
    return this.activeTheme;
  }

  setTheme(setting: RerunThemeSetting): void {
    if (this.destroyed) return;
    this.themeSetting = setting;
    if (setting === 'auto') {
      if (!this.stopThemeObserver) {
        this.stopThemeObserver = observeRerunHostTheme((next) => {
          if (!this.destroyed && this.themeSetting === 'auto') {
            this.applyTheme(next, true);
          }
        });
      }
      this.applyTheme(detectRerunHostTheme(), true);
    } else {
      this.stopThemeObserver?.();
      this.stopThemeObserver = null;
      this.applyTheme(setting, true);
    }
  }

  getViewer(): RerunWebViewerInstance | null {
    return this.viewer;
  }

  private applyTheme(theme: ThemeMode, notify: boolean): void {
    const changed = theme !== this.activeTheme;
    this.activeTheme = theme;
    this.element.setAttribute('data-theme', theme);
    applyWidgetThemeTokens(this.element, theme);
    if (this.viewer && typeof this.viewer.setTheme === 'function') {
      try {
        this.viewer.setTheme(theme);
      } catch {
        // Ignore if viewer does not support live theme updates.
      }
    }
    if (notify && changed) {
      this.onThemeChangeCallback?.(theme);
    }
  }

  private disconnectIntersectionObserver(): void {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
  }

  private setState(state: RerunViewerState, badgeText: string, errorMessage: string | null): void {
    this.state = state;
    this.element.dataset.state = state;
    this.statusEl.textContent = badgeText;

    const isMounted = state === 'ready';
    this.fullscreenBtn.hidden = !isMounted || typeof this.element.requestFullscreen !== 'function';
    this.unloadBtn.hidden = !isMounted;

    if (errorMessage) {
      this.errorBox.textContent = errorMessage;
      this.errorBox.hidden = false;
    } else {
      this.errorBox.textContent = '';
      this.errorBox.hidden = true;
    }

    this.overlay.hidden = state === 'ready';

    if (state === 'loading') {
      this.loadBtn.disabled = true;
      this.loadBtn.textContent = 'Loading 3D Viewer…';
    } else if (state === 'error') {
      this.loadBtn.disabled = false;
      this.loadBtn.textContent = 'Retry 3D Viewer';
    } else if (state === 'unsupported') {
      this.loadBtn.hidden = true;
    } else {
      this.loadBtn.disabled = false;
      this.loadBtn.hidden = false;
      this.loadBtn.textContent = 'Load 3D Viewer';
    }
  }

  private stopViewer(): void {
    if (this.viewer) {
      try {
        if (typeof this.viewer.stop === 'function') {
          this.viewer.stop();
        }
      } catch {
        // Ignore teardown errors from partially initialized viewers.
      }
      this.viewer = null;
    }
    this.canvasHost.textContent = '';
  }

  unload(): void {
    if (this.destroyed) return;
    this.loadSeq += 1;
    this.disconnectIntersectionObserver();
    this.loading = false;
    this.stopViewer();
    if (
      document.fullscreenElement === this.element &&
      typeof document.exitFullscreen === 'function'
    ) {
      void Promise.resolve(document.exitFullscreen()).catch(() => {});
    }
    this.setState('idle', 'Click to load', null);
  }

  async load(): Promise<void> {
    if (this.destroyed || this.loading || this.viewer) {
      return;
    }
    this.disconnectIntersectionObserver();
    if (this.urlError || !this.resolvedUrl) {
      this.setState('error', 'Invalid URL', this.urlError || 'Missing `data-rrd` attribute.');
      return;
    }

    const support = this.graphicsDetector();
    if (!support.supported) {
      this.setState(
        'unsupported',
        'WebGL unavailable',
        `${support.reason} Download the .rrd file to inspect it locally in the Rerun app.`,
      );
      return;
    }

    const seq = ++this.loadSeq;
    this.loading = true;
    this.setState('loading', 'Loading viewer…', null);
    // Hide placeholder overlay while Rerun shows its own WASM progress bar,
    // then reveal error overlay if startup fails.
    this.overlay.hidden = true;

    try {
      await probeRrdReachable(this.resolvedUrl);
      if (this.destroyed || seq !== this.loadSeq) {
        return;
      }

      const candidates = resolveRerunViewerModuleCandidates(
        this.element,
        this.pageHref,
        this.scriptSrc,
        this.viewerUrlOverride,
      );
      const loaded = await loadRerunViewerModule(candidates, this.moduleImporter);
      const WebViewer = loaded?.mod?.WebViewer;
      if (typeof WebViewer !== 'function') {
        throw new Error(
          `Loaded module did not export \`WebViewer\`: ${
            loaded?.moduleUrl ||
            resolveRerunViewerModuleUrl(
              this.element,
              this.pageHref,
              this.scriptSrc,
              this.viewerUrlOverride,
            )
          }`,
        );
      }
      if (this.destroyed || seq !== this.loadSeq) {
        return;
      }

      const instance = new WebViewer();
      this.viewer = instance;

      if (typeof instance.on === 'function') {
        instance.on('recording_open', (ev) => {
          if (this.destroyed || this.viewer !== instance) {
            return;
          }
          const label = ev?.applicationId ? `Loaded: ${ev.applicationId}` : 'Interactive 3D';
          this.statusEl.textContent = label;
          void applyViewerLoopMode(
            instance,
            this.loopEnabled,
            ev,
            () => !this.destroyed && seq === this.loadSeq && this.viewer === instance,
          );
        });
      }

      const startOptions: Record<string, unknown> = {
        width: '100%',
        height: '100%',
        hideWelcomeScreen: true,
        analytics: 'off',
        checkForUpdatesOnStartup: false,
        memoryLimit: this.memoryLimit,
        theme: this.activeTheme,
      };
      if (this.renderBackend === 'webgl' || this.renderBackend === 'webgpu') {
        startOptions.renderBackend = this.renderBackend;
      }
      if (this.baseUrlAttr) {
        startOptions.baseUrl = new URL(this.baseUrlAttr, this.pageHref || getDefaultPageHref()).href;
      } else if (loaded.baseUrl) {
        startOptions.baseUrl = loaded.baseUrl;
      }

      await instance.start(this.resolvedUrl, this.canvasHost, startOptions);
      if (this.destroyed || seq !== this.loadSeq || this.viewer !== instance) {
        try {
          instance.stop?.();
        } catch {
          // Ignore.
        }
        if (this.viewer === instance) {
          this.viewer = null;
        }
        return;
      }

      this.loading = false;
      const badge = this.statusEl.textContent?.startsWith('Loaded:')
        ? this.statusEl.textContent
        : 'Interactive 3D';
      this.setState('ready', badge, null);
    } catch (err) {
      if (this.destroyed || seq !== this.loadSeq) {
        return;
      }
      this.loading = false;
      this.stopViewer();
      const codedErr = err as CodedError | undefined;
      const detail = err instanceof Error ? err.message : String(err);
      const isMissingBundle =
        Boolean(codedErr && codedErr.code === 'RIBCAGE_VENDOR_BUNDLE_MISSING') ||
        (!getRerunViewerModuleOverride(this.element, this.viewerUrlOverride) &&
          /re_viewer|wasm|404|failed to fetch|dynamically imported module/i.test(detail));
      if (isMissingBundle && !(codedErr && codedErr.code === 'RIBCAGE_VENDOR_BUNDLE_MISSING')) {
        logEmbedError(
          `Self-hosted Rerun web-viewer bundle failed to initialize (${detail}). Stage it locally with \`${SYNC_RERUN_VENDOR_CMD}\` before building or serving docs.`,
          err,
        );
      }
      const uiMessage = isMissingBundle
        ? detail.includes(SYNC_RERUN_VENDOR_CMD)
          ? `${detail} You can retry or download the .rrd file directly.`
          : `Unable to start self-hosted Rerun Web Viewer: ${detail} Run \`${SYNC_RERUN_VENDOR_CMD}\` to stage the viewer bundle, or download the .rrd file directly.`
        : `Unable to start Rerun Web Viewer: ${detail} You can retry or download the .rrd file directly.`;
      this.setState('error', isMissingBundle ? 'Viewer bundle missing' : 'Load failed', uiMessage);
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.loadSeq += 1;
    this.destroyed = true;
    this.disconnectIntersectionObserver();
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;
    document.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    this.stopViewer();
    activeRerunViewers.delete(this);
    delete this.element.dataset.ribcageRrdInit;
    clearThemeTokens(this.element);
    unmarkWidgetMounted(this.element);
  }
}
