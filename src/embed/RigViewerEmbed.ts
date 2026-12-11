import { loadRigSpec } from '../spec/loader';
import { rehydrateRemoteUrdfSpecTree } from '../spec/remoteUrdfHydration';
import type { RigSpec, ThemeMode, WorldKey } from '../spec/types';
import {
  createEl,
  markWidgetMounted,
  readSpecSourceFromElement,
  unmarkWidgetMounted,
} from '../shared/dom';
import {
  applyThemeTokens,
  observeHostColorScheme,
  resolveInitialTheme,
} from '../shared/theme';
import {
  DEFAULT_CAMERA_PROJECTION,
  DEFAULT_FLOOR_GRID_STYLE,
  parseCameraProjectionMode,
  parseFloorGridStyle,
  parseWheelZoomMode,
  StudioViewport,
  type CameraProjectionMode,
  type FloorGridStyle,
  type WheelZoomMode,
} from '../studio/StudioViewport';
import type { TfVisibilityMode } from '../studio/tfTree';
import {
  DEFAULT_RIG_RENDER_STYLE,
  parseRigRenderStyle,
  RIG_RENDER_STYLES,
  type RigRenderStyle,
} from '../viewer/lineArt';
import '../styles/tokens.css';
import '../styles/widgets.css';
import '../viewer/viewer.css';

export type { CameraProjectionMode, FloorGridStyle, WheelZoomMode, TfVisibilityMode };
export { parseCameraProjectionMode, parseFloorGridStyle, parseWheelZoomMode };

export interface RibcageRigViewerOptions {
  spec?: RigSpec | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  theme?: ThemeMode;
  world?: WorldKey;
  height?: number | string;
  title?: string;
  exploded?: boolean;
  wheelZoom?: WheelZoomMode;
  renderStyle?: RigRenderStyle;
  tfMode?: TfVisibilityMode;
  floorGridStyle?: FloorGridStyle;
  cameraProjection?: CameraProjectionMode;
  studioUrl?: string;
  /** Disable IntersectionObserver lazy WebGL mounting (defaults to true when IntersectionObserver exists). */
  lazy?: boolean;
  onThemeChange?: (theme: ThemeMode) => void;
}

const RENDER_STYLE_LABELS: Record<RigRenderStyle, string> = {
  shaded: 'Shaded',
  cad: 'CAD',
  muted: 'Muted',
  wireframe: 'Wireframe',
};

export function parseTfAttribute(raw: string | null | undefined): TfVisibilityMode | undefined {
  if (raw === null || raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'all') {
    return 'all';
  }
  if (normalized === 'auto') {
    return 'auto';
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off') {
    return 'off';
  }
  return undefined;
}

function parseBoolAttribute(raw: string | null | undefined): boolean | undefined {
  if (raw === null || raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

function countMountedSubRigs(spec: RigSpec | null): number {
  if (!spec) return 0;
  let count = 0;
  const walk = (node: RigSpec) => {
    for (const mount of node.mounts) {
      count += 1;
      walk(mount.rig);
    }
  };
  walk(spec);
  return count;
}

export class RibcageRigViewer {
  private readonly container: HTMLElement;
  private readonly options: RibcageRigViewerOptions;

  private theme: ThemeMode;
  private world: WorldKey;
  private wheelZoom: WheelZoomMode;
  private renderStyle: RigRenderStyle;
  private tfMode: TfVisibilityMode;
  private floorGridStyle: FloorGridStyle;
  private cameraProjection: CameraProjectionMode;
  private exploded: boolean;
  private title: string;
  private studioUrl: string;

  private spec: RigSpec | null = null;
  private pendingSpecSource: RigSpec | string | null = null;
  private resolvedBaseUrl: string | undefined;
  private destroyed = false;
  private loadGeneration = 0;

  // DOM elements
  private stageEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private styleButtons = new Map<RigRenderStyle, HTMLButtonElement>();
  private tfBtnEl!: HTMLButtonElement;
  private explodeBtnEl!: HTMLButtonElement;
  private cameraBtnEl!: HTMLButtonElement;
  private resetBtnEl!: HTMLButtonElement;
  private statusEl: HTMLElement | null = null;

  // Underlying unified viewport & lifecycle observers
  private viewport: StudioViewport | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private stopThemeObserver: (() => void) | null = null;
  private isIntersecting = true;

  constructor(container: HTMLElement, options: RibcageRigViewerOptions = {}) {
    this.container = container;
    this.options = options;

    markWidgetMounted(container);
    this.container.classList.add('ribcage-rig-viewer');

    this.theme = resolveInitialTheme(options.theme, container);
    const rawWorld = options.world ?? (container.getAttribute('data-world')?.trim() as WorldKey);
    this.world =
      rawWorld === 'real' || rawWorld === 'replay' || rawWorld === 'mujoco' ? rawWorld : 'mujoco';
    this.container.setAttribute('data-world', this.world);

    this.wheelZoom =
      options.wheelZoom ??
      parseWheelZoomMode(container.getAttribute('data-wheel-zoom')) ??
      'modifier';
    this.container.setAttribute('data-wheel-zoom', this.wheelZoom);

    this.renderStyle =
      options.renderStyle ??
      parseRigRenderStyle(container.getAttribute('data-render-style')) ??
      DEFAULT_RIG_RENDER_STYLE;
    this.container.setAttribute('data-render-style', this.renderStyle);

    this.tfMode =
      options.tfMode ??
      parseTfAttribute(container.getAttribute('data-tf')) ??
      'off';
    this.container.setAttribute('data-tf', this.tfMode);

    this.floorGridStyle =
      options.floorGridStyle ??
      parseFloorGridStyle(container.getAttribute('data-grid')) ??
      DEFAULT_FLOOR_GRID_STYLE;
    this.container.setAttribute('data-grid', this.floorGridStyle);

    this.cameraProjection =
      options.cameraProjection ??
      parseCameraProjectionMode(container.getAttribute('data-camera')) ??
      DEFAULT_CAMERA_PROJECTION;
    this.container.setAttribute('data-camera', this.cameraProjection);

    this.exploded =
      options.exploded ??
      parseBoolAttribute(container.getAttribute('data-exploded')) ??
      false;
    this.container.setAttribute('data-exploded', String(this.exploded));

    this.title = (options.title ?? container.getAttribute('data-title') ?? '').trim();
    this.studioUrl = (options.studioUrl ?? container.getAttribute('data-studio-url') ?? '').trim();

    const heightVal = options.height ?? container.getAttribute('data-height');
    if (heightVal !== null && heightVal !== undefined && String(heightVal).trim() !== '') {
      const cssH = typeof heightVal === 'number' ? `${heightVal}px` : String(heightVal).trim();
      this.container.style.setProperty('--rc-viewer-height', cssH);
    }

    const specSource = options.spec ?? readSpecSourceFromElement(container);
    this.pendingSpecSource = specSource;
    this.resolvedBaseUrl = options.baseUrl;

    this.buildShellDom();
    this.applyThemeAttribute();

    this.stopThemeObserver = observeHostColorScheme((nextTheme) => {
      if (!this.destroyed && nextTheme !== this.theme) {
        this.setTheme(nextTheme);
      }
    });

    const useLazy = options.lazy !== false && typeof IntersectionObserver !== 'undefined';
    if (useLazy) {
      this.isIntersecting = false;
      this.setupIntersectionObserver();
    } else {
      this.mountViewport();
    }
  }

  private buildShellDom(): void {
    this.container.innerHTML = '';

    this.stageEl = createEl('div', 'rc-embed-stage');
    this.container.appendChild(this.stageEl);

    if (this.title.length > 0) {
      const titleBadgeEl = createEl('div', 'rc-embed-title', this.title);
      titleBadgeEl.setAttribute('data-embed-title', 'true');
      this.container.appendChild(titleBadgeEl);
    }

    const footerOverlay = createEl('div', 'rc-embed-overlay-bar');

    this.hintEl = createEl('span', 'rc-viewer-hint', this.getHintText());

    const controls = createEl('div', 'rc-embed-controls');
    controls.setAttribute('role', 'toolbar');
    controls.setAttribute('aria-label', 'Rig viewer controls');

    // Render style segmented pills
    const styleGroup = createEl('div', 'rc-embed-segmented');
    styleGroup.setAttribute('role', 'group');
    styleGroup.setAttribute('aria-label', 'Render style');
    this.styleButtons.clear();
    for (const style of RIG_RENDER_STYLES) {
      const btn = createEl('button', 'rc-btn rc-embed-seg-btn', RENDER_STYLE_LABELS[style]);
      btn.type = 'button';
      btn.setAttribute('data-action', 'render-style');
      btn.setAttribute('data-render-style', style);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setRenderStyle(style);
      });
      this.styleButtons.set(style, btn);
      styleGroup.appendChild(btn);
    }

    const sep1 = createEl('span', 'rc-embed-sep');
    sep1.setAttribute('aria-hidden', 'true');

    // TF toggle
    this.tfBtnEl = createEl('button', 'rc-btn', 'TF');
    this.tfBtnEl.type = 'button';
    this.tfBtnEl.setAttribute('data-action', 'tf');
    this.tfBtnEl.title = 'Toggle TF coordinate frames';
    this.tfBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setTfMode(this.tfMode === 'all' ? 'off' : 'all');
    });

    // Explode toggle (hidden unless spec has mounted sub-rigs)
    this.explodeBtnEl = createEl('button', 'rc-btn', 'EXPLODE');
    this.explodeBtnEl.type = 'button';
    this.explodeBtnEl.setAttribute('data-action', 'explode');
    this.explodeBtnEl.title = 'Toggle exploded assembly view';
    this.explodeBtnEl.hidden = true;
    this.explodeBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setExploded(!this.exploded);
    });

    // Ortho / Persp toggle
    this.cameraBtnEl = createEl('button', 'rc-btn', this.cameraProjection === 'persp' ? 'PERSP' : 'ORTHO');
    this.cameraBtnEl.type = 'button';
    this.cameraBtnEl.setAttribute('data-action', 'camera');
    this.cameraBtnEl.title = 'Toggle Orthographic / Perspective projection';
    this.cameraBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setCameraProjection(this.cameraProjection === 'ortho' ? 'persp' : 'ortho');
    });

    // Reset view button
    this.resetBtnEl = createEl('button', 'rc-btn', 'RESET');
    this.resetBtnEl.type = 'button';
    this.resetBtnEl.setAttribute('data-action', 'reset');
    this.resetBtnEl.title = 'Reset camera view';
    this.resetBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.resetView();
    });

    controls.append(
      styleGroup,
      sep1,
      this.tfBtnEl,
      this.explodeBtnEl,
      this.cameraBtnEl,
      this.resetBtnEl,
    );

    if (this.studioUrl.length > 0) {
      const sep2 = createEl('span', 'rc-embed-sep');
      sep2.setAttribute('aria-hidden', 'true');
      const link = createEl('a', 'rc-btn rc-embed-studio-link', 'OPEN IN STUDIO ↗');
      link.href = this.studioUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.setAttribute('data-action', 'open-studio');
      controls.append(sep2, link);
    }

    footerOverlay.append(this.hintEl, controls);
    this.container.appendChild(footerOverlay);

    this.syncToolbarState();
  }

  private getHintText(): string {
    if (this.wheelZoom === 'always') {
      return 'DRAG ORBIT · SCROLL ZOOM';
    }
    if (this.wheelZoom === 'none') {
      return 'DRAG ORBIT';
    }
    return 'DRAG ORBIT · CTRL+SCROLL ZOOM';
  }

  private syncToolbarState(): void {
    for (const [style, btn] of this.styleButtons) {
      const active = style === this.renderStyle;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    const tfActive = this.tfMode === 'all';
    this.tfBtnEl.classList.toggle('is-active', tfActive);
    this.tfBtnEl.setAttribute('aria-pressed', String(tfActive));

    const hasMounts = countMountedSubRigs(this.spec) > 0;
    this.explodeBtnEl.hidden = !hasMounts;
    this.explodeBtnEl.classList.toggle('is-active', this.exploded);
    this.explodeBtnEl.setAttribute('aria-pressed', String(this.exploded));

    this.cameraBtnEl.textContent = this.cameraProjection === 'persp' ? 'PERSP' : 'ORTHO';
    this.cameraBtnEl.setAttribute('aria-pressed', String(this.cameraProjection === 'persp'));

    this.hintEl.textContent = this.getHintText();
  }

  private showStatus(message: string, isError = false): void {
    if (!this.statusEl) {
      this.statusEl = createEl('div', 'rc-viewer-status');
      this.container.appendChild(this.statusEl);
    }
    this.statusEl.textContent = message;
    this.statusEl.classList.toggle('is-error', isError);
    this.statusEl.style.display = 'flex';
  }

  private hideStatus(): void {
    if (this.statusEl) {
      this.statusEl.style.display = 'none';
      this.statusEl.classList.remove('is-error');
    }
  }

  private setupIntersectionObserver(): void {
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (this.destroyed) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const visible = entry.isIntersecting;
        this.isIntersecting = visible;
        if (visible) {
          if (!this.viewport) {
            this.mountViewport();
          } else {
            this.viewport.resume();
          }
        } else if (this.viewport) {
          this.viewport.pause();
        }
      },
      { rootMargin: '200px 0px', threshold: 0 },
    );
    this.intersectionObserver.observe(this.container);
  }

  private mountViewport(): void {
    if (this.destroyed || this.viewport) return;

    this.viewport = new StudioViewport(this.stageEl, {
      readOnly: true,
      transparentBackground: true,
      theme: this.theme,
      renderStyle: this.renderStyle,
      tfMode: this.tfMode,
      floorGridStyle: this.floorGridStyle,
      cameraProjection: this.cameraProjection,
      exploded: this.exploded,
      wheelZoom: this.wheelZoom,
      paused: !this.isIntersecting,
      baseUrl: this.resolvedBaseUrl,
      fetchImpl: this.options.fetchImpl,
    });

    if (this.spec) {
      void this.applySpecToViewport(this.spec, this.resolvedBaseUrl);
    } else if (this.pendingSpecSource !== null) {
      const source = this.pendingSpecSource;
      this.pendingSpecSource = null;
      void this.setSpec(source);
    } else {
      this.showStatus('No rig.spec.v1 source provided (set data-spec or options.spec).', true);
    }
  }

  private async applySpecToViewport(spec: RigSpec, baseUrl?: string): Promise<void> {
    if (!this.viewport || this.destroyed) return;
    this.viewport.setExploded(this.exploded, { immediate: true });
    await this.viewport.setSpec(spec, { resetCamera: true, baseUrl });
    if (this.destroyed) return;
    this.viewport.renderOnce();
  }

  private applyThemeAttribute(): void {
    this.container.setAttribute('data-theme', this.theme);
    applyThemeTokens(this.container, this.theme);
  }

  public async setSpec(source: RigSpec | string): Promise<void> {
    if (this.destroyed) return;
    if (!this.viewport) {
      this.pendingSpecSource = source;
      if (typeof source !== 'string') {
        this.spec = source;
        this.syncToolbarState();
      }
      return;
    }

    const gen = ++this.loadGeneration;
    this.showStatus('Loading rig.spec.v1...');

    try {
      const loaded = await loadRigSpec(source, {
        baseUrl: this.options.baseUrl,
        fetchImpl: this.options.fetchImpl,
      });
      if (this.destroyed || gen !== this.loadGeneration) return;

      const effectiveBaseUrl = this.options.baseUrl ?? loaded.sourceUrl;
      this.resolvedBaseUrl = effectiveBaseUrl;

      const hydratedSpec = await rehydrateRemoteUrdfSpecTree(loaded.spec, {
        baseUrl: effectiveBaseUrl,
        fetchImpl: this.options.fetchImpl,
        onProgress: (rigName, loadedCount, totalCount, label) => {
          if (this.destroyed || gen !== this.loadGeneration) return;
          this.showStatus(
            totalCount > 0
              ? `Loading ${rigName} (${loadedCount}/${totalCount}) — ${label}`
              : `Loading ${rigName} — ${label}`,
          );
        },
      });
      if (this.destroyed || gen !== this.loadGeneration) return;

      this.spec = hydratedSpec;
      this.syncToolbarState();
      await this.applySpecToViewport(hydratedSpec, effectiveBaseUrl);
      if (this.destroyed || gen !== this.loadGeneration) return;

      this.hideStatus();
    } catch (err) {
      if (this.destroyed || gen !== this.loadGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Error loading rig spec: ${msg}`, true);
    }
  }

  public getSpec(): RigSpec | null {
    return this.spec;
  }

  public getViewport(): StudioViewport | null {
    return this.viewport;
  }

  public isViewportMounted(): boolean {
    return this.viewport !== null;
  }

  public isPaused(): boolean {
    return this.viewport ? this.viewport.isPaused() : true;
  }

  public pause(): void {
    this.viewport?.pause();
  }

  public resume(): void {
    if (!this.viewport && !this.destroyed) {
      this.isIntersecting = true;
      this.mountViewport();
      return;
    }
    this.viewport?.resume();
  }

  public renderOnce(): void {
    this.viewport?.renderOnce();
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this.applyThemeAttribute();
    this.viewport?.setTheme(theme);

    this.options.onThemeChange?.(theme);
    this.container.dispatchEvent(
      new CustomEvent('ribcage:theme-change', { detail: { theme }, bubbles: true }),
    );
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public setWorld(world: WorldKey): void {
    this.world = world;
    this.container.setAttribute('data-world', world);
  }

  public getWorld(): WorldKey {
    return this.world;
  }

  public getRenderStyle(): RigRenderStyle {
    return this.renderStyle;
  }

  public setRenderStyle(style: RigRenderStyle): void {
    this.renderStyle = style;
    this.container.setAttribute('data-render-style', style);
    this.viewport?.setRenderStyle(style);
    this.syncToolbarState();
  }

  public getTfMode(): TfVisibilityMode {
    return this.tfMode;
  }

  public setTfMode(mode: TfVisibilityMode): void {
    this.tfMode = mode;
    this.container.setAttribute('data-tf', mode);
    this.viewport?.setTfMode(mode);
    this.syncToolbarState();
  }

  public getFloorGridStyle(): FloorGridStyle {
    return this.floorGridStyle;
  }

  public setFloorGridStyle(style: FloorGridStyle): void {
    this.floorGridStyle = style;
    this.container.setAttribute('data-grid', style);
    this.viewport?.setFloorGridStyle(style);
  }

  public getCameraProjection(): CameraProjectionMode {
    return this.cameraProjection;
  }

  public setCameraProjection(mode: CameraProjectionMode): void {
    this.cameraProjection = mode;
    this.container.setAttribute('data-camera', mode);
    this.viewport?.setCameraProjection(mode);
    this.syncToolbarState();
  }

  public setExploded(exploded: boolean, options?: { immediate?: boolean }): void {
    this.exploded = exploded;
    this.container.setAttribute('data-exploded', String(exploded));
    this.viewport?.setExploded(exploded, options);
    this.syncToolbarState();
    this.container.dispatchEvent(
      new CustomEvent('ribcage:explode-change', { detail: { exploded }, bubbles: true }),
    );
  }

  public isExploded(): boolean {
    return this.exploded;
  }

  public getHoveredRigId(): string | null {
    return this.viewport?.getHoveredRigKey() ?? null;
  }

  public getOrbitAngles(): { azimuth: number; elevation: number } {
    if (!this.viewport) {
      return { azimuth: 0, elevation: 0 };
    }
    const { azimuth, elevation } = this.viewport.getCameraAngles();
    return { azimuth, elevation };
  }

  public getCameraZoom(): number {
    return this.viewport?.getCameraZoom() ?? 1.0;
  }

  public getWheelZoom(): WheelZoomMode {
    return this.wheelZoom;
  }

  public setWheelZoom(mode: WheelZoomMode): void {
    this.wheelZoom = mode;
    this.container.setAttribute('data-wheel-zoom', mode);
    this.viewport?.setWheelZoom(mode);
    this.syncToolbarState();
  }

  public resetView(): void {
    this.viewport?.resetView();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;
    this.viewport?.destroy();
    this.viewport = null;
    this.statusEl = null;
    this.styleButtons.clear();
    unmarkWidgetMounted(this.container);
  }
}
