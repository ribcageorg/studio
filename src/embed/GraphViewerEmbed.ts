import { DATA_PALETTE_SIZE, colorForKey, fnv1a32 } from '../shared/colors';
import { createEl, markWidgetMounted, unmarkWidgetMounted } from '../shared/dom';
import {
  applyWidgetThemeTokens,
  clearThemeTokens,
  mapMdColorSchemeToTheme,
  observeHostColorScheme,
  readMdColorScheme,
} from '../shared/theme';
import type { ThemeMode } from '../spec/types';
import {
  GraphSpecParseError,
  formatDurationNs,
  formatPolicyCompact,
  formatSchemaFields,
  layoutGraph,
  parseGraphSpecJson,
  type GraphDirection,
  type GraphEdge,
  type GraphLayout,
  type GraphPort,
  type GraphRenderNode,
  type GraphSpecV1,
  type LayoutEdge,
  type LayoutGroup,
  type LayoutNode,
  type ParsedGraph,
} from '../graph';

const SVG_NS = 'http://www.w3.org/2000/svg';
let nextViewerInstanceId = 1;

/** Default initial zoom boost (~2x '+' clicks: 1.2 * 1.2 = 1.44x) over tight fit-to-view. */
const DEFAULT_INITIAL_ZOOM_BOOST = 1.44;
/** If the full graph already fits at or above this scale, keep it centered without cropping. */
const DEFAULT_ALREADY_READABLE_FIT_SCALE = 0.88;
/** Minimum comfortable reading scale for wide/tall graphs on initial load. */
const DEFAULT_MIN_READABLE_SCALE = 0.85;
/** Upper cap when boosting wide/tall graphs so node typography stays near crisp native scale. */
const DEFAULT_BOOST_MAX_SCALE = 1.05;
/** Upper cap for small graphs and explicit FIT so 2-3 node diagrams stay crisp, not bloated. */
const MAX_AUTO_FIT_SCALE = 1.2;

export type GraphThemePreference = ThemeMode | 'auto';

export interface RibcageGraphViewerOptions {
  graph?: GraphSpecV1 | string;
  src?: string;
  theme?: GraphThemePreference;
  direction?: GraphDirection;
  title?: string;
  height?: number | string;
  compact?: boolean;
  tf?: boolean;
  framed?: boolean;
  grid?: boolean;
}

export type GraphSelection =
  | { kind: 'node'; nodeId: string }
  | { kind: 'port'; nodeId: string; portId: string; portName: string; direction: 'in' | 'out' }
  | { kind: 'edge'; edgeId: string };

export function parseGraphDirection(raw: string | null | undefined): GraphDirection | undefined {
  if (!raw) return undefined;
  const norm = raw.trim().toUpperCase();
  if (norm === 'LR' || norm === 'TB') return norm;
  return undefined;
}

export function parseGraphThemePreference(
  raw: string | null | undefined,
): GraphThemePreference | undefined {
  if (!raw) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'dark' || norm === 'light' || norm === 'auto') return norm;
  return undefined;
}

function parseBoolAttr(raw: string | null | undefined): boolean | undefined {
  if (raw === null || raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  return undefined;
}

function detectAutoHostTheme(): ThemeMode {
  const mdTheme = readMdColorScheme();
  if (mdTheme) return mdTheme;
  if (typeof document !== 'undefined') {
    const htmlTheme = mapMdColorSchemeToTheme(
      document.documentElement?.getAttribute('data-theme'),
    );
    if (htmlTheme) return htmlTheme;
    const bodyTheme = mapMdColorSchemeToTheme(document.body?.getAttribute('data-theme'));
    if (bodyTheme) return bodyTheme;
    if (
      document.documentElement?.classList.contains('dark') ||
      document.body?.classList.contains('dark')
    ) {
      return 'dark';
    }
    if (
      document.documentElement?.classList.contains('light') ||
      document.body?.classList.contains('light')
    ) {
      return 'light';
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch {
      // Ignore matchMedia errors in headless environments
    }
  }
  return 'dark';
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  className?: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  if (className) el.setAttribute('class', className);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function streamColorVar(key: string): string {
  const idx = fnv1a32(key) % DATA_PALETTE_SIZE;
  return `var(--rc-data-${idx})`;
}

function formatParamValue(val: unknown): string {
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export class RibcageGraphViewer {
  private readonly container: HTMLElement;
  private readonly instanceId: number;

  private themePreference: GraphThemePreference;
  private theme: ThemeMode;
  private direction: GraphDirection;
  private compact: boolean;
  private framed: boolean;
  private grid: boolean;
  private tfExplicit: boolean | undefined;
  private showTfEdges: boolean;
  private explicitTitle: string;

  private graph: ParsedGraph | null = null;
  private layout: GraphLayout | null = null;
  private selection: GraphSelection | null = null;
  private destroyed = false;
  private loadGeneration = 0;

  // Pan & zoom state
  private scale = 1;
  private tx = 0;
  private ty = 0;
  private viewportMode: 'default' | 'fit' | 'manual' = 'default';
  private dragging = false;
  private dragMoved = false;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginTx = 0;
  private dragOriginTy = 0;

  // DOM references
  private headerEl!: HTMLElement;
  private titleEl!: HTMLElement;
  private metaEl!: HTMLElement;
  private dirBtnEl!: HTMLButtonElement;
  private tfBtnEl!: HTMLButtonElement;
  private zoomInBtnEl!: HTMLButtonElement;
  private zoomOutBtnEl!: HTMLButtonElement;
  private fitBtnEl!: HTMLButtonElement;
  private bodyEl!: HTMLElement;
  private stageEl!: HTMLElement;
  private svgEl!: SVGSVGElement;
  private viewportGroupEl!: SVGGElement;
  private statusEl: HTMLElement | null = null;
  private inspectorEl!: HTMLElement;
  private inspectorHeaderTitleEl!: HTMLElement;
  private inspectorKindBadgeEl!: HTMLElement;
  private inspectorContentEl!: HTMLElement;

  // Lookup maps for interactive highlighting
  private nodeElById = new Map<string, SVGGElement>();
  private edgeElById = new Map<string, SVGGElement>();
  private portElById = new Map<string, SVGGElement>();
  private groupElById = new Map<string, SVGGElement>();
  private incomingEdgesByNode = new Map<string, GraphEdge[]>();
  private outgoingEdgesByNode = new Map<string, GraphEdge[]>();

  // Cleanup hooks
  private stopMdThemeObserver: (() => void) | null = null;
  private hostClassObserver: MutationObserver | null = null;
  private mediaQueryCleanup: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;

  constructor(container: HTMLElement, options: RibcageGraphViewerOptions = {}) {
    this.container = container;
    this.instanceId = nextViewerInstanceId++;

    // Read inline <script type="application/json"> before building widget DOM
    const inlineJson = this.readInlineScriptJson(container);
    const dataSrc = options.src ?? container.getAttribute('data-src')?.trim() ?? '';

    markWidgetMounted(container);
    this.container.classList.add('ribcage-graph-viewer');

    const attrTheme = parseGraphThemePreference(container.getAttribute('data-theme'));
    this.themePreference = options.theme ?? attrTheme ?? 'auto';
    this.theme =
      this.themePreference === 'auto' ? detectAutoHostTheme() : this.themePreference;

    this.direction =
      options.direction ?? parseGraphDirection(container.getAttribute('data-direction')) ?? 'LR';

    this.compact = options.compact ?? parseBoolAttr(container.getAttribute('data-compact')) ?? false;
    if (this.compact) {
      this.container.setAttribute('data-compact', 'true');
    }

    this.framed = options.framed ?? parseBoolAttr(container.getAttribute('data-framed')) ?? false;
    this.grid = options.grid ?? parseBoolAttr(container.getAttribute('data-grid')) ?? false;
    this.applyChromeFlags();

    this.tfExplicit = options.tf ?? parseBoolAttr(container.getAttribute('data-tf'));
    this.showTfEdges = this.tfExplicit ?? true;

    this.explicitTitle = (options.title ?? container.getAttribute('data-title') ?? '').trim();

    const heightVal = options.height ?? container.getAttribute('data-height');
    if (heightVal !== null && heightVal !== undefined && String(heightVal).trim() !== '') {
      const cssH = typeof heightVal === 'number' ? `${heightVal}px` : String(heightVal).trim();
      this.container.style.setProperty('--rc-graph-height', cssH);
    }

    this.buildShellDom();
    this.applyTheme();
    this.setupThemeObservers();
    this.setupStageInteractions();

    if (options.graph !== undefined) {
      this.setGraph(options.graph);
    } else if (inlineJson !== null) {
      this.setGraph(inlineJson);
    } else if (dataSrc.length > 0) {
      void this.loadFromUrl(dataSrc);
    } else {
      this.showStatus('No GraphSpec IR provided.', false);
    }
  }

  private readInlineScriptJson(el: HTMLElement): string | null {
    const script = el.querySelector<HTMLScriptElement>('script[type="application/json"]');
    if (script && script.textContent && script.textContent.trim().length > 0) {
      return script.textContent.trim();
    }
    return null;
  }

  private buildShellDom(): void {
    this.container.innerHTML = '';

    this.headerEl = createEl('div', 'rc-gv-header');
    const titleWrap = createEl('div', 'rc-gv-title-wrap');
    this.titleEl = createEl('span', 'rc-gv-title', this.explicitTitle || 'GraphSpec');
    this.metaEl = createEl('span', 'rc-gv-meta', '');
    titleWrap.append(this.titleEl, this.metaEl);

    const toolbar = createEl('div', 'rc-gv-toolbar');
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Graph viewer controls');

    this.dirBtnEl = createEl('button', 'rc-btn rc-gv-btn', this.direction);
    this.dirBtnEl.type = 'button';
    this.dirBtnEl.setAttribute('data-action', 'direction');
    this.dirBtnEl.setAttribute('title', 'Toggle layout direction (LR / TB)');
    this.dirBtnEl.addEventListener('click', () => {
      this.setDirection(this.direction === 'LR' ? 'TB' : 'LR');
    });

    this.tfBtnEl = createEl('button', 'rc-btn rc-gv-btn', 'TF');
    this.tfBtnEl.type = 'button';
    this.tfBtnEl.setAttribute('data-action', 'tf');
    this.tfBtnEl.setAttribute('title', 'Toggle TF dependency edges');
    this.tfBtnEl.setAttribute('aria-pressed', String(this.showTfEdges));
    this.tfBtnEl.hidden = true;
    this.tfBtnEl.addEventListener('click', () => {
      this.setShowTf(!this.showTfEdges);
    });

    this.zoomOutBtnEl = createEl('button', 'rc-btn rc-gv-btn', '−');
    this.zoomOutBtnEl.type = 'button';
    this.zoomOutBtnEl.setAttribute('data-action', 'zoom-out');
    this.zoomOutBtnEl.setAttribute('aria-label', 'Zoom out');
    this.zoomOutBtnEl.addEventListener('click', () => this.zoomBy(1 / 1.2));

    this.zoomInBtnEl = createEl('button', 'rc-btn rc-gv-btn', '+');
    this.zoomInBtnEl.type = 'button';
    this.zoomInBtnEl.setAttribute('data-action', 'zoom-in');
    this.zoomInBtnEl.setAttribute('aria-label', 'Zoom in');
    this.zoomInBtnEl.addEventListener('click', () => this.zoomBy(1.2));

    this.fitBtnEl = createEl('button', 'rc-btn rc-gv-btn', 'FIT');
    this.fitBtnEl.type = 'button';
    this.fitBtnEl.setAttribute('data-action', 'fit');
    this.fitBtnEl.setAttribute('title', 'Fit graph to view');
    this.fitBtnEl.addEventListener('click', () => this.fitToView());

    toolbar.append(
      this.dirBtnEl,
      this.tfBtnEl,
      this.zoomOutBtnEl,
      this.zoomInBtnEl,
      this.fitBtnEl,
    );
    this.headerEl.append(titleWrap, toolbar);

    this.bodyEl = createEl('div', 'rc-gv-body');
    this.stageEl = createEl('div', 'rc-gv-stage');

    this.svgEl = createSvgEl(
      'svg',
      {
        width: '100%',
        height: '100%',
        role: 'img',
        'aria-label': 'Ribcage GraphSpec diagram',
      },
      'rc-gv-svg',
    );
    this.viewportGroupEl = createSvgEl('g', undefined, 'rc-gv-viewport');
    this.svgEl.appendChild(this.viewportGroupEl);
    this.stageEl.appendChild(this.svgEl);

    // Collapsible inspector drawer
    this.inspectorEl = createEl('aside', 'rc-gv-inspector');
    this.inspectorEl.setAttribute('aria-label', 'Graph element inspector');
    this.inspectorEl.hidden = true;

    const inspHeader = createEl('div', 'rc-gv-inspector-header');
    const inspTitleGroup = createEl('div', 'rc-gv-inspector-title-group');
    this.inspectorKindBadgeEl = createEl('span', 'rc-gv-inspector-kind', '');
    this.inspectorHeaderTitleEl = createEl('span', 'rc-gv-inspector-title', '');
    inspTitleGroup.append(this.inspectorKindBadgeEl, this.inspectorHeaderTitleEl);

    const closeBtn = createEl('button', 'rc-btn rc-gv-inspector-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-action', 'close-inspector');
    closeBtn.setAttribute('aria-label', 'Close inspector');
    closeBtn.addEventListener('click', () => this.clearSelection());

    inspHeader.append(inspTitleGroup, closeBtn);
    this.inspectorContentEl = createEl('div', 'rc-gv-inspector-content');
    this.inspectorEl.append(inspHeader, this.inspectorContentEl);

    this.bodyEl.append(this.stageEl, this.inspectorEl);
    this.container.append(this.headerEl, this.bodyEl);
  }

  private setupThemeObservers(): void {
    const syncAutoTheme = () => {
      if (this.destroyed || this.themePreference !== 'auto') return;
      const detected = detectAutoHostTheme();
      if (detected !== this.theme) {
        this.theme = detected;
        this.applyTheme();
      }
    };

    this.stopMdThemeObserver = observeHostColorScheme((next) => {
      if (this.destroyed || this.themePreference !== 'auto') return;
      if (next !== this.theme) {
        this.theme = next;
        this.applyTheme();
      }
    });

    if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
      this.hostClassObserver = new MutationObserver(syncAutoTheme);
      const obsCfg: MutationObserverInit = {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      };
      if (document.documentElement) {
        this.hostClassObserver.observe(document.documentElement, obsCfg);
      }
      if (document.body) {
        this.hostClassObserver.observe(document.body, obsCfg);
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        const mql = window.matchMedia('(prefers-color-scheme: dark)');
        const onChange = () => syncAutoTheme();
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onChange);
          this.mediaQueryCleanup = () => mql.removeEventListener('change', onChange);
        }
      } catch {
        // Ignore unsupported matchMedia
      }
    }
  }

  private setupStageInteractions(): void {
    this.svgEl.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);
    this.svgEl.addEventListener('wheel', this.handleWheel, { passive: false });
    this.svgEl.addEventListener('click', this.handleBackgroundClick);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.destroyed && this.layout) {
          if (this.viewportMode === 'default') {
            this.fitInitialView();
          } else if (this.viewportMode === 'fit') {
            this.fitToView();
          }
        }
      });
      this.resizeObserver.observe(this.stageEl);
    }
  }

  private readonly handlePointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0) return;
    this.dragging = true;
    this.dragMoved = false;
    this.dragPointerId = ev.pointerId;
    this.dragStartX = ev.clientX;
    this.dragStartY = ev.clientY;
    this.dragOriginTx = this.tx;
    this.dragOriginTy = this.ty;
  };

  private readonly handlePointerMove = (ev: PointerEvent): void => {
    if (!this.dragging) return;
    if (this.dragPointerId !== null && ev.pointerId !== this.dragPointerId) return;
    const dx = ev.clientX - this.dragStartX;
    const dy = ev.clientY - this.dragStartY;
    if (!this.dragMoved && Math.hypot(dx, dy) < 4) return;
    this.dragMoved = true;
    this.viewportMode = 'manual';
    this.stageEl.classList.add('is-dragging');
    this.tx = this.dragOriginTx + dx;
    this.ty = this.dragOriginTy + dy;
    this.applyViewportTransform();
  };

  private readonly handlePointerUp = (ev: PointerEvent): void => {
    if (!this.dragging) return;
    if (this.dragPointerId !== null && ev.pointerId !== this.dragPointerId) return;
    this.dragging = false;
    this.dragPointerId = null;
    this.stageEl.classList.remove('is-dragging');
  };

  private readonly handleWheel = (ev: WheelEvent): void => {
    // Only capture wheel zoom with a modifier key so embedded doc pages scroll naturally
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) return;
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    const rect = this.stageEl.getBoundingClientRect();
    const cx = ev.clientX - rect.left;
    const cy = ev.clientY - rect.top;
    this.zoomAt(factor, cx, cy);
  };

  private readonly handleBackgroundClick = (ev: MouseEvent): void => {
    if (this.dragMoved) {
      this.dragMoved = false;
      return;
    }
    const target = ev.target as Element | null;
    if (!target) return;
    if (
      target === this.svgEl ||
      target.classList.contains('rc-gv-bg-catcher')
    ) {
      this.clearSelection();
    }
  };

  private applyChromeFlags(): void {
    this.container.classList.toggle('is-framed', this.framed);
    if (this.framed) {
      this.container.setAttribute('data-framed', 'true');
    } else {
      this.container.removeAttribute('data-framed');
    }

    this.container.classList.toggle('has-grid', this.grid);
    if (this.grid) {
      this.container.setAttribute('data-grid', 'true');
    } else {
      this.container.removeAttribute('data-grid');
    }
  }

  private applyTheme(): void {
    this.container.setAttribute('data-theme', this.theme);
    applyWidgetThemeTokens(this.container, this.theme);
  }

  private applyViewportTransform(): void {
    const tx = Math.round(this.tx * 10) / 10;
    const ty = Math.round(this.ty * 10) / 10;
    const sc = Math.round(this.scale * 1000) / 1000;
    this.viewportGroupEl.setAttribute('transform', `translate(${tx}, ${ty}) scale(${sc})`);
  }

  private showStatus(message: string, isError: boolean): void {
    this.clearStatus();
    this.statusEl = createEl('div', `rc-status-msg rc-gv-status${isError ? ' is-error' : ''}`, message);
    this.stageEl.appendChild(this.statusEl);
  }

  private clearStatus(): void {
    if (this.statusEl) {
      this.statusEl.remove();
      this.statusEl = null;
    }
  }

  public async loadFromUrl(url: string): Promise<ParsedGraph | null> {
    const gen = ++this.loadGeneration;
    this.showStatus(`Loading ${url}…`, false);
    try {
      const res = await fetch(url);
      if (this.destroyed || gen !== this.loadGeneration) return null;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText || 'request failed'}`);
      }
      const text = await res.text();
      if (this.destroyed || gen !== this.loadGeneration) return null;
      return this.setGraph(text);
    } catch (err) {
      if (this.destroyed || gen !== this.loadGeneration) return null;
      const msg = err instanceof Error ? err.message : String(err);
      this.graph = null;
      this.layout = null;
      this.clearSvg();
      this.showStatus(`Failed to load GraphSpec (${url}): ${msg}`, true);
      return null;
    }
  }

  public setGraph(irJson: GraphSpecV1 | string | unknown): ParsedGraph | null {
    this.loadGeneration += 1;
    try {
      const parsed = parseGraphSpecJson(irJson);
      this.graph = parsed;
      this.selection = null;
      this.inspectorEl.hidden = true;
      this.clearStatus();

      // Default TF visibility to true when TF deps exist unless explicitly configured
      if (this.tfExplicit === undefined) {
        this.showTfEdges = parsed.hasTfEdges;
      }

      this.updateHeaderChrome();
      this.relayoutAndRender(true);
      return parsed;
    } catch (err) {
      this.graph = null;
      this.layout = null;
      this.selection = null;
      this.inspectorEl.hidden = true;
      this.clearSvg();
      const msg =
        err instanceof GraphSpecParseError || err instanceof Error ? err.message : String(err);
      this.showStatus(msg, true);
      return null;
    }
  }

  public getGraph(): ParsedGraph | null {
    return this.graph;
  }

  public getLayout(): GraphLayout | null {
    return this.layout;
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public setTheme(theme: GraphThemePreference): void {
    this.themePreference = theme;
    this.theme = theme === 'auto' ? detectAutoHostTheme() : theme;
    this.applyTheme();
  }

  public getDirection(): GraphDirection {
    return this.direction;
  }

  public setDirection(direction: GraphDirection): void {
    if (this.direction === direction) return;
    this.direction = direction;
    this.container.setAttribute('data-direction', direction);
    this.dirBtnEl.textContent = direction;
    if (this.graph) {
      this.relayoutAndRender(true);
    }
  }

  public getShowTf(): boolean {
    return this.showTfEdges;
  }

  public setShowTf(show: boolean): void {
    this.tfExplicit = show;
    this.showTfEdges = show;
    this.container.setAttribute('data-tf', String(show));
    this.tfBtnEl.setAttribute('aria-pressed', String(show));
    if (this.graph) {
      this.relayoutAndRender(false);
    }
  }

  public isFramed(): boolean {
    return this.framed;
  }

  public setFramed(framed: boolean): void {
    this.framed = framed;
    this.applyChromeFlags();
  }

  public hasGrid(): boolean {
    return this.grid;
  }

  public setGrid(grid: boolean): void {
    this.grid = grid;
    this.applyChromeFlags();
  }

  public getSelection(): GraphSelection | null {
    return this.selection;
  }

  public clearSelection(): void {
    this.selection = null;
    this.inspectorEl.hidden = true;
    this.syncSelectionClasses();
  }

  public zoomBy(factor: number): void {
    const rect = this.stageEl.getBoundingClientRect();
    const cx = (rect.width || 640) / 2;
    const cy = (rect.height || 420) / 2;
    this.zoomAt(factor, cx, cy);
  }

  private zoomAt(factor: number, cx: number, cy: number): void {
    const nextScale = Math.max(0.2, Math.min(3, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.viewportMode = 'manual';
    this.applyViewportTransform();
  }

  private getViewportPad(): number {
    return this.compact ? 4 : 6;
  }

  private getStageSize(): { vw: number; vh: number } {
    return {
      vw: this.stageEl.clientWidth || 720,
      vh: this.stageEl.clientHeight || 420,
    };
  }

  /**
   * Applies the default readable initial viewport: boosts wide/tall graphs (~1.44x over tight fit,
   * equivalent to 2x '+' clicks) into a crisp reading scale with minimal outer margins, while
   * keeping small graphs centered without overshooting or clipping.
   */
  public fitInitialView(): void {
    if (!this.layout) return;
    const { vw, vh } = this.getStageSize();
    const pad = this.getViewportPad();
    const availW = Math.max(80, vw - pad * 2);
    const availH = Math.max(80, vh - pad * 2);
    const fitW = availW / this.layout.width;
    const fitH = availH / this.layout.height;
    const fitScale = Math.min(fitW, fitH);

    if (fitScale >= DEFAULT_ALREADY_READABLE_FIT_SCALE) {
      this.scale = Math.max(0.25, Math.min(MAX_AUTO_FIT_SCALE, fitScale));
    } else {
      const crossFit = this.layout.direction === 'LR' ? fitH : fitW;
      const readableFloor =
        vw >= 360
          ? DEFAULT_MIN_READABLE_SCALE
          : Math.min(DEFAULT_MIN_READABLE_SCALE, availW / 380);
      const boosted = Math.max(
        fitScale * DEFAULT_INITIAL_ZOOM_BOOST,
        Math.min(crossFit, 0.95),
        readableFloor,
      );
      this.scale = Math.max(0.25, Math.min(DEFAULT_BOOST_MAX_SCALE, boosted));
    }

    const scaledW = this.layout.width * this.scale;
    const scaledH = this.layout.height * this.scale;
    this.tx = scaledW <= vw ? (vw - scaledW) / 2 : pad;
    this.ty = scaledH <= vh ? (vh - scaledH) / 2 : pad;
    this.viewportMode = 'default';
    this.applyViewportTransform();
  }

  public fitToView(): void {
    if (!this.layout) return;
    const { vw, vh } = this.getStageSize();
    const pad = this.getViewportPad();
    const availW = Math.max(80, vw - pad * 2);
    const availH = Math.max(80, vh - pad * 2);
    const fitScale = Math.min(availW / this.layout.width, availH / this.layout.height);
    this.scale = Math.max(0.2, Math.min(MAX_AUTO_FIT_SCALE, fitScale));
    this.tx = (vw - this.layout.width * this.scale) / 2;
    this.ty = (vh - this.layout.height * this.scale) / 2;
    this.viewportMode = 'fit';
    this.applyViewportTransform();
  }

  public getViewportTransform(): { scale: number; tx: number; ty: number } {
    return { scale: this.scale, tx: this.tx, ty: this.ty };
  }

  private updateHeaderChrome(): void {
    if (!this.graph) return;
    this.titleEl.textContent = this.explicitTitle || this.graph.name;
    const visibleEdges = this.graph.edges.filter((e) => this.showTfEdges || e.kind !== 'tf').length;
    const parts = [`${this.graph.nodes.length} nodes`, `${visibleEdges} edges`];
    if (this.graph.stats.gateCount > 0) {
      parts.push(`${this.graph.stats.gateCount} gates`);
    }
    this.metaEl.textContent = parts.join(' · ');

    this.dirBtnEl.textContent = this.direction;
    this.container.setAttribute('data-direction', this.direction);

    this.tfBtnEl.hidden = !this.graph.hasTfEdges;
    this.tfBtnEl.setAttribute('aria-pressed', String(this.showTfEdges));
    this.container.setAttribute('data-tf', String(this.showTfEdges));
  }

  private clearSvg(): void {
    while (this.svgEl.firstChild) {
      this.svgEl.removeChild(this.svgEl.firstChild);
    }
    this.viewportGroupEl = createSvgEl('g', undefined, 'rc-gv-viewport');
    this.svgEl.appendChild(this.viewportGroupEl);
    this.nodeElById.clear();
    this.edgeElById.clear();
    this.portElById.clear();
    this.groupElById.clear();
    this.incomingEdgesByNode.clear();
    this.outgoingEdgesByNode.clear();
  }

  private relayoutAndRender(resetFit: boolean): void {
    if (!this.graph) return;
    this.layout = layoutGraph(this.graph, {
      direction: this.direction,
      compact: this.compact,
      includeTfEdges: this.showTfEdges,
    });
    this.updateHeaderChrome();
    this.renderSvg(this.layout);
    if (resetFit || this.viewportMode === 'default') {
      this.fitInitialView();
    } else if (this.viewportMode === 'fit') {
      this.fitToView();
    } else {
      this.applyViewportTransform();
    }
    this.syncSelectionClasses();
  }

  private markerId(kind: string): string {
    return `rc-gv-${this.instanceId}-arrow-${kind}`;
  }

  private buildSvgDefs(): SVGDefsElement {
    const defs = createSvgEl('defs');
    const specs: Array<{ id: string; className: string }> = [
      { id: 'trigger', className: 'rc-gv-marker-trigger' },
      { id: 'sampled', className: 'rc-gv-marker-sampled' },
      { id: 'tf', className: 'rc-gv-marker-tf' },
      { id: 'sink', className: 'rc-gv-marker-sink' },
      { id: 'mux', className: 'rc-gv-marker-mux' },
      { id: 'highlight', className: 'rc-gv-marker-highlight' },
    ];
    for (const s of specs) {
      const marker = createSvgEl('marker', {
        id: this.markerId(s.id),
        viewBox: '0 0 8 8',
        refX: 7,
        refY: 4,
        markerWidth: 6.5,
        markerHeight: 6.5,
        orient: 'auto-start-reverse',
      });
      const poly = createSvgEl('path', { d: 'M 0 1 L 7.5 4 L 0 7 z' }, s.className);
      marker.appendChild(poly);
      defs.appendChild(marker);
    }
    return defs;
  }

  private renderSvg(layout: GraphLayout): void {
    this.clearSvg();
    this.svgEl.setAttribute('data-graph-width', String(layout.width));
    this.svgEl.setAttribute('data-graph-height', String(layout.height));

    const defs = this.buildSvgDefs();
    this.svgEl.insertBefore(defs, this.viewportGroupEl);

    // Build adjacency indexes for hover path tracing
    for (const ln of layout.nodes) {
      this.incomingEdgesByNode.set(ln.node.id, []);
      this.outgoingEdgesByNode.set(ln.node.id, []);
    }
    for (const le of layout.edges) {
      this.incomingEdgesByNode.get(le.edge.targetNodeId)?.push(le.edge);
      this.outgoingEdgesByNode.get(le.edge.sourceNodeId)?.push(le.edge);
    }

    // 1. Groups (gates & mux groups)
    const groupsLayer = createSvgEl('g', undefined, 'rc-gv-groups');
    for (const lg of layout.groups) {
      const gEl = this.renderGroup(lg);
      groupsLayer.appendChild(gEl);
      this.groupElById.set(lg.group.id, gEl);
    }

    // 2. Edges
    const edgesLayer = createSvgEl('g', undefined, 'rc-gv-edges');
    for (const le of layout.edges) {
      const eEl = this.renderEdge(le);
      edgesLayer.appendChild(eEl);
      this.edgeElById.set(le.edge.id, eEl);
    }

    // 3. Nodes
    const nodesLayer = createSvgEl('g', undefined, 'rc-gv-nodes');
    for (const ln of layout.nodes) {
      const nEl = this.renderNode(ln, layout.direction);
      nodesLayer.appendChild(nEl);
      this.nodeElById.set(ln.node.id, nEl);
    }

    this.viewportGroupEl.append(groupsLayer, edgesLayer, nodesLayer);
  }

  private renderGroup(lg: LayoutGroup): SVGGElement {
    const { group } = lg;
    const gEl = createSvgEl(
      'g',
      {
        'data-group-id': group.id,
        'data-group-kind': group.kind,
      },
      `rc-gv-group rc-gv-group-${group.kind}`,
    );

    const box = createSvgEl(
      'rect',
      {
        x: lg.x,
        y: lg.y,
        width: lg.width,
        height: lg.height,
      },
      'rc-gv-group-box',
    );
    gEl.appendChild(box);

    const rawBadgeText = `${group.kind === 'mux_group' ? 'SWITCH' : 'GATE'} · ${group.condition}`;
    const maxPillWidth = Math.max(76, lg.width - 16);
    const maxBadgeChars = Math.max(10, Math.floor((maxPillWidth - 18) / 5.9));
    const badgeText = truncateLabel(rawBadgeText, maxBadgeChars);
    const pillWidth = Math.min(maxPillWidth, Math.max(76, badgeText.length * 5.9 + 18));
    const pill = createSvgEl(
      'rect',
      {
        x: lg.x + 8,
        y: lg.y + 6,
        width: pillWidth,
        height: 19,
      },
      'rc-gv-group-badge-bg',
    );
    const label = createSvgEl(
      'text',
      {
        x: lg.x + 14,
        y: lg.y + 18.5,
      },
      'rc-gv-group-badge-text',
    );
    label.textContent = badgeText;
    gEl.append(pill, label);

    if (group.initialActive) {
      const dot = createSvgEl(
        'circle',
        {
          cx: lg.x + pillWidth + 3,
          cy: lg.y + 15.5,
          r: 2.5,
        },
        'rc-gv-group-active-dot',
      );
      gEl.appendChild(dot);
    }

    return gEl;
  }

  private renderEdge(le: LayoutEdge): SVGGElement {
    const { edge } = le;
    const gEl = createSvgEl(
      'g',
      {
        'data-edge-id': edge.id,
        'data-edge-kind': edge.kind,
        'data-source-node': edge.sourceNodeId,
        'data-target-node': edge.targetNodeId,
      },
      `rc-gv-edge rc-gv-edge-${edge.kind}${edge.optional ? ' is-optional' : ''}`,
    );

    const hitPath = createSvgEl(
      'path',
      {
        d: le.path,
        fill: 'none',
      },
      'rc-gv-edge-hit',
    );

    const visPath = createSvgEl(
      'path',
      {
        d: le.path,
        fill: 'none',
        'marker-end': `url(#${this.markerId(edge.kind)})`,
      },
      'rc-gv-edge-path',
    );

    gEl.append(hitPath, visPath);

    // Compact badge on non-trigger edges (latest, window, TF, feedback)
    const compactLabel =
      edge.kind === 'tf'
        ? 'TF'
        : edge.kind === 'sampled'
          ? formatPolicyCompact(edge.policy, edge.allowNone)
          : '';
    if (compactLabel) {
      const w = Math.max(26, compactLabel.length * 5.8 + 10);
      const h = 15;
      const bg = createSvgEl(
        'rect',
        {
          x: Math.round(le.labelPoint.x - w / 2),
          y: Math.round(le.labelPoint.y - h / 2),
          width: Math.round(w),
          height: h,
        },
        `rc-gv-edge-label-bg rc-gv-edge-label-${edge.kind}`,
      );
      const txt = createSvgEl(
        'text',
        {
          x: Math.round(le.labelPoint.x),
          y: Math.round(le.labelPoint.y + 3.2),
          'text-anchor': 'middle',
        },
        `rc-gv-edge-label-text rc-gv-edge-label-${edge.kind}`,
      );
      txt.textContent = compactLabel;
      gEl.append(bg, txt);
    }

    gEl.addEventListener('mouseenter', () => this.applyEdgeHoverHighlight(edge));
    gEl.addEventListener('mouseleave', () => this.clearHoverHighlight());
    gEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (this.dragMoved) return;
      this.selectElement({ kind: 'edge', edgeId: edge.id });
    });

    return gEl;
  }

  private renderNode(ln: LayoutNode, direction: GraphDirection): SVGGElement {
    const { node } = ln;
    const badgeKey = node.badge.toLowerCase();
    const gEl = createSvgEl(
      'g',
      {
        'data-node-id': node.id,
        'data-node-role': node.role,
        'data-node-badge': node.badge,
      },
      `rc-gv-node rc-gv-role-${node.role} rc-gv-badge-${badgeKey}`,
    );

    // Card surface
    const card = createSvgEl(
      'rect',
      {
        x: ln.x,
        y: ln.y,
        width: ln.width,
        height: ln.height,
      },
      'rc-gv-node-bg',
    );
    gEl.appendChild(card);

    // Top accent bar (2px)
    const accentBar = createSvgEl(
      'rect',
      {
        x: ln.x,
        y: ln.y,
        width: ln.width,
        height: 2.5,
      },
      `rc-gv-node-accent rc-gv-accent-${badgeKey}`,
    );
    gEl.appendChild(accentBar);

    const headerTop = direction === 'TB' && node.inputs.length > 0 ? ln.y + (this.compact ? 22 : 24) : ln.y;

    // Header divider(s)
    if (direction === 'LR') {
      const divider = createSvgEl(
        'line',
        {
          x1: ln.x,
          y1: ln.y + ln.headerHeight,
          x2: ln.x + ln.width,
          y2: ln.y + ln.headerHeight,
        },
        'rc-gv-node-divider',
      );
      gEl.appendChild(divider);
    } else {
      if (node.inputs.length > 0) {
        gEl.appendChild(
          createSvgEl(
            'line',
            { x1: ln.x, y1: headerTop, x2: ln.x + ln.width, y2: headerTop },
            'rc-gv-node-divider',
          ),
        );
      }
      if (node.outputs.length > 0) {
        const bottomDividerY = headerTop + ln.headerHeight;
        gEl.appendChild(
          createSvgEl(
            'line',
            { x1: ln.x, y1: bottomDividerY, x2: ln.x + ln.width, y2: bottomDividerY },
            'rc-gv-node-divider',
          ),
        );
      }
    }

    // Runtime badge pill on top-right of header
    const badgeW = Math.max(30, node.badge.length * 6.2 + 10);
    const badgeH = 16;
    const badgeX = ln.x + ln.width - badgeW - 8;
    const badgeY = headerTop + 9;
    const badgeRect = createSvgEl(
      'rect',
      { x: badgeX, y: badgeY, width: badgeW, height: badgeH },
      `rc-gv-badge-pill rc-gv-pill-${badgeKey}`,
    );
    const badgeText = createSvgEl(
      'text',
      {
        x: badgeX + badgeW / 2,
        y: badgeY + 11.2,
        'text-anchor': 'middle',
      },
      `rc-gv-badge-text rc-gv-pill-text-${badgeKey}`,
    );
    badgeText.textContent = node.badge.toUpperCase();
    gEl.append(badgeRect, badgeText);

    // Stateful indicator dot if stateful
    let titleRightLimit = badgeX - 6;
    if (node.stateful) {
      const stX = badgeX - 16;
      const stPill = createSvgEl(
        'rect',
        { x: stX, y: badgeY, width: 13, height: badgeH },
        'rc-gv-stateful-pill',
      );
      const stText = createSvgEl(
        'text',
        { x: stX + 6.5, y: badgeY + 11.2, 'text-anchor': 'middle' },
        'rc-gv-stateful-text',
      );
      stText.textContent = 'S';
      gEl.append(stPill, stText);
      titleRightLimit = stX - 5;
    }

    // Title
    const availTitlePx = Math.max(40, titleRightLimit - (ln.x + 10));
    const maxTitleChars = Math.max(6, Math.floor(availTitlePx / (this.compact ? 6.8 : 7.3)));
    const titleText = createSvgEl(
      'text',
      {
        x: ln.x + 10,
        y: headerTop + (this.compact ? 20 : 21),
      },
      'rc-gv-node-title',
    );
    titleText.textContent = truncateLabel(node.displayName, maxTitleChars);
    gEl.appendChild(titleText);

    // Subtitle (contract name / operator kind / clock)
    if (node.subtitle) {
      const maxSubChars = Math.max(8, Math.floor((ln.width - 20) / 6.1));
      const subText = createSvgEl(
        'text',
        {
          x: ln.x + 10,
          y: headerTop + (this.compact ? 33 : 35),
        },
        'rc-gv-node-subtitle',
      );
      subText.textContent = truncateLabel(node.subtitle, maxSubChars);
      gEl.appendChild(subText);
    }

    // Ports
    const portMaxChars =
      direction === 'LR'
        ? Math.max(6, Math.floor((ln.width * (node.inputs.length > 0 && node.outputs.length > 0 ? 0.44 : 0.8)) / 6.4))
        : Math.max(5, Math.floor((ln.width / Math.max(1, Math.max(node.inputs.length, node.outputs.length)) - 8) / 6.2));

    for (let i = 0; i < ln.inputs.length; i += 1) {
      const lp = ln.inputs[i]!;
      const portData = node.inputs[i]!;
      const pEl = this.renderPort(node, portData, lp, direction, portMaxChars);
      gEl.appendChild(pEl);
      this.portElById.set(portData.id, pEl);
    }

    for (let i = 0; i < ln.outputs.length; i += 1) {
      const lp = ln.outputs[i]!;
      const portData = node.outputs[i]!;
      const pEl = this.renderPort(node, portData, lp, direction, portMaxChars);
      gEl.appendChild(pEl);
      this.portElById.set(portData.id, pEl);
    }

    // TF anchor marker when TF edges target this node
    const hasIncomingTf =
      this.showTfEdges &&
      (this.incomingEdgesByNode.get(node.id)?.some((e) => e.kind === 'tf') ?? false);
    if (hasIncomingTf) {
      const d = 4;
      const ax = ln.tfAnchor.x;
      const ay = ln.tfAnchor.y;
      const diamond = createSvgEl(
        'path',
        {
          d: `M ${ax} ${ay - d} L ${ax + d} ${ay} L ${ax} ${ay + d} L ${ax - d} ${ay} Z`,
        },
        'rc-gv-tf-anchor',
      );
      gEl.appendChild(diamond);
    }

    gEl.addEventListener('mouseenter', () => this.applyNodeHoverHighlight(node.id));
    gEl.addEventListener('mouseleave', () => this.clearHoverHighlight());
    gEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (this.dragMoved) return;
      this.selectElement({ kind: 'node', nodeId: node.id });
    });

    return gEl;
  }

  private renderPort(
    node: GraphRenderNode,
    port: GraphPort,
    lp: { x: number; y: number; labelX: number; labelY: number },
    direction: GraphDirection,
    maxChars: number,
  ): SVGGElement {
    const pEl = createSvgEl(
      'g',
      {
        'data-port-id': port.id,
        'data-node-id': node.id,
        'data-port-name': port.name,
        'data-port-dir': port.direction,
      },
      `rc-gv-port rc-gv-port-${port.direction}`,
    );

    // Deterministic color accent from tokens palette via CSS var (--rc-data-0..11)
    const dot = createSvgEl(
      'circle',
      {
        cx: lp.x,
        cy: lp.y,
        r: 3.6,
      },
      'rc-gv-port-dot',
    );
    dot.style.fill = streamColorVar(port.canonicalStream);

    const anchor =
      direction === 'TB' ? 'middle' : port.direction === 'in' ? 'start' : 'end';
    const label = createSvgEl(
      'text',
      {
        x: lp.labelX,
        y: lp.labelY + (direction === 'LR' ? 3.5 : 0),
        'text-anchor': anchor,
      },
      'rc-gv-port-label',
    );
    label.textContent = truncateLabel(port.name, maxChars);

    // Generous hit area for easy clicking
    const hitRect = createSvgEl(
      'rect',
      {
        x: direction === 'LR' ? (port.direction === 'in' ? lp.x - 6 : lp.x - 74) : lp.x - 28,
        y: lp.y - 9,
        width: direction === 'LR' ? 80 : 56,
        height: 18,
      },
      'rc-gv-port-hit',
    );

    pEl.append(hitRect, label, dot);

    pEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (this.dragMoved) return;
      this.selectElement({
        kind: 'port',
        nodeId: node.id,
        portId: port.id,
        portName: port.name,
        direction: port.direction,
      });
    });

    return pEl;
  }

  private collectUpstreamDownstream(
    startUpstreamNodes: string[],
    startDownstreamNodes: string[],
    seedEdgeIds: string[] = [],
  ): { nodes: Set<string>; edges: Set<string> } {
    const activeNodes = new Set<string>([...startUpstreamNodes, ...startDownstreamNodes]);
    const activeEdges = new Set<string>(seedEdgeIds);

    // BFS upstream (following incoming edges)
    const upQueue = [...startUpstreamNodes];
    const upVisited = new Set<string>(upQueue);
    while (upQueue.length > 0) {
      const cur = upQueue.shift()!;
      for (const edge of this.incomingEdgesByNode.get(cur) ?? []) {
        activeEdges.add(edge.id);
        activeNodes.add(edge.sourceNodeId);
        if (!upVisited.has(edge.sourceNodeId)) {
          upVisited.add(edge.sourceNodeId);
          upQueue.push(edge.sourceNodeId);
        }
      }
    }

    // BFS downstream (following outgoing edges)
    const downQueue = [...startDownstreamNodes];
    const downVisited = new Set<string>(downQueue);
    while (downQueue.length > 0) {
      const cur = downQueue.shift()!;
      for (const edge of this.outgoingEdgesByNode.get(cur) ?? []) {
        activeEdges.add(edge.id);
        activeNodes.add(edge.targetNodeId);
        if (!downVisited.has(edge.targetNodeId)) {
          downVisited.add(edge.targetNodeId);
          downQueue.push(edge.targetNodeId);
        }
      }
    }

    return { nodes: activeNodes, edges: activeEdges };
  }

  private applyHoverClasses(activeNodes: Set<string>, activeEdges: Set<string>): void {
    this.svgEl.classList.add('is-hover-active');

    for (const [id, el] of this.nodeElById) {
      const hit = activeNodes.has(id);
      el.classList.toggle('is-highlighted', hit);
      el.classList.toggle('is-dimmed', !hit);
    }

    for (const [id, el] of this.edgeElById) {
      const hit = activeEdges.has(id);
      el.classList.toggle('is-highlighted', hit);
      el.classList.toggle('is-dimmed', !hit);
      const visPath = el.querySelector<SVGPathElement>('.rc-gv-edge-path');
      if (visPath) {
        const edgeKind = el.getAttribute('data-edge-kind') || 'trigger';
        visPath.setAttribute(
          'marker-end',
          `url(#${this.markerId(hit && edgeKind !== 'tf' ? 'highlight' : edgeKind)})`,
        );
      }
    }

    if (this.graph) {
      for (const group of this.graph.groups) {
        const gEl = this.groupElById.get(group.id);
        if (!gEl) continue;
        const hit = group.memberNodeIds.some((nid) => activeNodes.has(nid));
        gEl.classList.toggle('is-dimmed', !hit);
      }
    }
  }

  private applyNodeHoverHighlight(nodeId: string): void {
    const { nodes, edges } = this.collectUpstreamDownstream([nodeId], [nodeId]);
    this.applyHoverClasses(nodes, edges);
  }

  private applyEdgeHoverHighlight(edge: GraphEdge): void {
    const { nodes, edges } = this.collectUpstreamDownstream(
      [edge.sourceNodeId],
      [edge.targetNodeId],
      [edge.id],
    );
    this.applyHoverClasses(nodes, edges);
  }

  private clearHoverHighlight(): void {
    this.svgEl.classList.remove('is-hover-active');
    for (const el of this.nodeElById.values()) {
      el.classList.remove('is-highlighted', 'is-dimmed');
    }
    for (const el of this.edgeElById.values()) {
      el.classList.remove('is-highlighted', 'is-dimmed');
      const visPath = el.querySelector<SVGPathElement>('.rc-gv-edge-path');
      if (visPath) {
        const edgeKind = el.getAttribute('data-edge-kind') || 'trigger';
        visPath.setAttribute('marker-end', `url(#${this.markerId(edgeKind)})`);
      }
    }
    for (const el of this.groupElById.values()) {
      el.classList.remove('is-dimmed');
    }
  }

  private selectElement(selection: GraphSelection): void {
    this.selection = selection;
    this.syncSelectionClasses();
    this.renderInspector(selection);
  }

  private syncSelectionClasses(): void {
    for (const [id, el] of this.nodeElById) {
      el.classList.toggle(
        'is-selected',
        this.selection?.kind === 'node' && this.selection.nodeId === id,
      );
    }
    for (const [id, el] of this.edgeElById) {
      el.classList.toggle(
        'is-selected',
        this.selection?.kind === 'edge' && this.selection.edgeId === id,
      );
    }
    for (const [id, el] of this.portElById) {
      el.classList.toggle(
        'is-selected',
        this.selection?.kind === 'port' && this.selection.portId === id,
      );
    }
  }

  private appendKvRow(parent: HTMLElement, key: string, value: string): void {
    const row = createEl('div', 'rc-gv-kv-row');
    row.append(
      createEl('span', 'rc-gv-kv-key', key),
      createEl('span', 'rc-gv-kv-val', value),
    );
    parent.appendChild(row);
  }

  private appendInspectorSection(title: string): HTMLElement {
    const sec = createEl('div', 'rc-gv-insp-section');
    sec.appendChild(createEl('div', 'rc-gv-insp-heading', title));
    this.inspectorContentEl.appendChild(sec);
    return sec;
  }

  private renderSchemaSection(
    schemaLabel: string,
    schema: GraphPort['schema'],
    schemaHash?: string,
  ): void {
    const sec = this.appendInspectorSection('Message Type');
    this.appendKvRow(sec, 'Schema', schemaLabel);
    if (schema?.name && schema.name !== schemaLabel) {
      this.appendKvRow(sec, 'Canonical', schema.name);
    }
    if (schemaHash) {
      this.appendKvRow(sec, 'Hash', schemaHash.slice(0, 12));
    }
    const fields = formatSchemaFields(schema);
    if (fields.length > 0) {
      const fieldList = createEl('div', 'rc-gv-schema-fields');
      for (const f of fields) {
        const line = createEl('div', 'rc-gv-schema-field');
        line.append(
          createEl('span', 'rc-gv-schema-fname', `${f.name}${f.nullable ? '?' : ''}`),
          createEl('span', 'rc-gv-schema-ftype', f.typeText),
        );
        fieldList.appendChild(line);
      }
      sec.appendChild(fieldList);
    }
  }

  private renderFramesSection(frames: GraphPort['frames']): void {
    if (!frames) return;
    const sec = this.appendInspectorSection('Frames');
    if (frames.defaultFrame) {
      this.appendKvRow(sec, 'default_frame', frames.defaultFrame);
    }
    if (frames.parentFrame) {
      this.appendKvRow(sec, 'parent_frame', frames.parentFrame);
    }
    if (frames.childFrame) {
      this.appendKvRow(sec, 'child_frame', frames.childFrame);
    }
  }

  private renderInspector(selection: GraphSelection): void {
    if (!this.graph) return;
    this.inspectorContentEl.innerHTML = '';
    this.inspectorEl.hidden = false;

    if (selection.kind === 'node') {
      const node = this.graph.nodesById[selection.nodeId];
      if (!node) {
        this.inspectorEl.hidden = true;
        return;
      }
      this.inspectorKindBadgeEl.textContent = node.badge.toUpperCase();
      this.inspectorHeaderTitleEl.textContent = node.displayName;

      const metaSec = this.appendInspectorSection('Overview');
      this.appendKvRow(metaSec, 'ID', node.id);
      this.appendKvRow(metaSec, 'Role', node.role);
      if (node.runtimeDetail) {
        this.appendKvRow(metaSec, 'Runtime', node.runtimeDetail);
      }
      if (node.kindLabel) {
        this.appendKvRow(metaSec, 'Operator', node.kindLabel);
      }
      if (node.contractName) {
        this.appendKvRow(metaSec, 'Contract', node.contractName);
      }
      if (node.memberSourceIds && node.memberSourceIds.length > 0) {
        this.appendKvRow(metaSec, 'Sources', node.memberSourceIds.join(', '));
      }
      if (node.role === 'node') {
        this.appendKvRow(metaSec, 'Stateful', node.stateful ? 'true' : 'false');
      }
      if (node.vizHz !== undefined) {
        this.appendKvRow(metaSec, 'viz_hz', `${node.vizHz} Hz`);
      } else if (this.graph.vizRates?.global_hz != null) {
        this.appendKvRow(metaSec, 'viz_hz', `${this.graph.vizRates.global_hz} Hz (global)`);
      }
      if (node.tags.length > 0) {
        this.appendKvRow(metaSec, 'Tags', node.tags.join(', '));
      }
      if (node.codeHash) {
        this.appendKvRow(metaSec, 'Code Hash', node.codeHash.slice(0, 12));
      }

      const paramKeys = Object.keys(node.params);
      if (paramKeys.length > 0) {
        const paramSec = this.appendInspectorSection('Resolved Params');
        for (const k of paramKeys.sort()) {
          this.appendKvRow(paramSec, k, formatParamValue(node.params[k]));
        }
      }

      if (node.tfDependency && node.tfDependency.streams.length > 0) {
        const tfSec = this.appendInspectorSection('TF Dependencies');
        for (const s of node.tfDependency.streams) {
          this.appendKvRow(tfSec, 'Stream', `${s.producer_id}.${s.port}`);
        }
        if (node.tfDependency.waitBudgetNs !== undefined) {
          this.appendKvRow(tfSec, 'wait_budget', formatDurationNs(node.tfDependency.waitBudgetNs));
        }
        if (node.tfDependency.maxStalenessNs !== undefined) {
          this.appendKvRow(
            tfSec,
            'max_staleness',
            formatDurationNs(node.tfDependency.maxStalenessNs),
          );
        }
      }

      if (node.gateIds.length > 0) {
        const gateSec = this.appendInspectorSection('Activation Gates');
        for (const gid of node.gateIds) {
          const grp = this.graph.groups.find((g) => g.id === gid);
          this.appendKvRow(gateSec, gid, grp ? grp.condition : gid);
        }
      }

      if (node.inputs.length > 0) {
        const inSec = this.appendInspectorSection(`Inputs (${node.inputs.length})`);
        for (const p of node.inputs) {
          const btn = createEl('button', 'rc-gv-insp-port-btn');
          btn.type = 'button';
          btn.append(
            createEl('span', 'rc-gv-insp-port-name', p.name),
            createEl(
              'span',
              'rc-gv-insp-port-type',
              `${p.schemaLabel}${p.policyLabel ? ` · ${p.policyLabel}` : ''}`,
            ),
          );
          btn.addEventListener('click', () =>
            this.selectElement({
              kind: 'port',
              nodeId: node.id,
              portId: p.id,
              portName: p.name,
              direction: 'in',
            }),
          );
          inSec.appendChild(btn);
        }
      }

      if (node.outputs.length > 0) {
        const outSec = this.appendInspectorSection(`Outputs (${node.outputs.length})`);
        for (const p of node.outputs) {
          const btn = createEl('button', 'rc-gv-insp-port-btn');
          btn.type = 'button';
          const dot = createEl('span', 'rc-gv-insp-swatch');
          dot.style.backgroundColor = colorForKey(p.canonicalStream, this.theme);
          const left = createEl('span', 'rc-gv-insp-port-name');
          left.append(dot, document.createTextNode(p.name));
          btn.append(left, createEl('span', 'rc-gv-insp-port-type', p.schemaLabel));
          btn.addEventListener('click', () =>
            this.selectElement({
              kind: 'port',
              nodeId: node.id,
              portId: p.id,
              portName: p.name,
              direction: 'out',
            }),
          );
          outSec.appendChild(btn);
        }
      }
      return;
    }

    if (selection.kind === 'port') {
      const node = this.graph.nodesById[selection.nodeId];
      const list = selection.direction === 'in' ? node?.inputs : node?.outputs;
      const port = list?.find((p) => p.id === selection.portId);
      if (!node || !port) {
        this.inspectorEl.hidden = true;
        return;
      }

      this.inspectorKindBadgeEl.textContent = port.direction === 'in' ? 'INPUT PORT' : 'OUTPUT PORT';
      this.inspectorHeaderTitleEl.textContent = `${node.displayName}.${port.name}`;

      const infoSec = this.appendInspectorSection('Port');
      this.appendKvRow(infoSec, 'Node', node.displayName);
      this.appendKvRow(infoSec, 'Stream', port.canonicalStream);
      if (port.policyLabel) {
        this.appendKvRow(infoSec, 'Binding', port.policyLabel);
      }
      if (port.allowNone) {
        this.appendKvRow(infoSec, 'allow_none', 'true');
      }
      if (port.tags.length > 0) {
        this.appendKvRow(infoSec, 'Tags', port.tags.join(', '));
      }

      this.renderSchemaSection(port.schemaLabel, port.schema, port.schemaHash);
      this.renderFramesSection(port.frames);
      return;
    }

    if (selection.kind === 'edge') {
      const edge = this.graph.edges.find((e) => e.id === selection.edgeId);
      if (!edge) {
        this.inspectorEl.hidden = true;
        return;
      }

      this.inspectorKindBadgeEl.textContent = edge.kind === 'tf' ? 'TF EDGE' : 'EDGE';
      this.inspectorHeaderTitleEl.textContent = edge.streamName;

      const connSec = this.appendInspectorSection('Connection');
      this.appendKvRow(connSec, 'Stream', edge.streamName);
      this.appendKvRow(connSec, 'Source', `${edge.sourceNodeId}.${edge.sourcePortName}`);
      this.appendKvRow(
        connSec,
        'Target',
        edge.kind === 'tf'
          ? `${edge.targetNodeId} (TF)`
          : `${edge.targetNodeId}.${edge.targetPortName}`,
      );
      this.appendKvRow(connSec, 'Binding', edge.policyLabel);
      if (edge.allowNone) {
        this.appendKvRow(connSec, 'allow_none', 'true');
      }
      if (edge.policy?.kind === 'trigger') {
        if (edge.policy.backpressure) {
          this.appendKvRow(connSec, 'Backpressure', edge.policy.backpressure);
        }
        if (edge.policy.queue_capacity != null) {
          this.appendKvRow(connSec, 'Queue Cap', String(edge.policy.queue_capacity));
        }
      }
      if (edge.tfMeta) {
        if (edge.tfMeta.waitBudgetNs !== undefined) {
          this.appendKvRow(connSec, 'wait_budget', formatDurationNs(edge.tfMeta.waitBudgetNs));
        }
        if (edge.tfMeta.maxStalenessNs !== undefined) {
          this.appendKvRow(connSec, 'max_staleness', formatDurationNs(edge.tfMeta.maxStalenessNs));
        }
      }

      this.renderSchemaSection(edge.schemaLabel, edge.schema);
      this.renderFramesSection(edge.frames);
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadGeneration += 1;

    this.stopMdThemeObserver?.();
    this.stopMdThemeObserver = null;
    this.hostClassObserver?.disconnect();
    this.hostClassObserver = null;
    this.mediaQueryCleanup?.();
    this.mediaQueryCleanup = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    this.svgEl?.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    this.svgEl?.removeEventListener('wheel', this.handleWheel);
    this.svgEl?.removeEventListener('click', this.handleBackgroundClick);

    clearThemeTokens(this.container);
    unmarkWidgetMounted(this.container);
    this.container.innerHTML = '';
    this.nodeElById.clear();
    this.edgeElById.clear();
    this.portElById.clear();
    this.groupElById.clear();
  }
}
