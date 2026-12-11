import { loadRigSpec } from '../spec/loader';
import { rehydrateRemoteUrdfSpecTree } from '../spec/remoteUrdfHydration';
import type { DriverSpec, RigSpec, ThemeMode, WorldKey } from '../spec/types';
import {
  createEl,
  markWidgetMounted,
  readSpecSourceFromElement,
  unmarkWidgetMounted,
} from '../shared/dom';
import {
  applyWidgetThemeTokens,
  observeHostColorScheme,
  resolveInitialTheme,
} from '../shared/theme';
import {
  DEFAULT_CAMERA_PROJECTION,
  DEFAULT_FLOOR_GRID_STYLE,
  normalizeFloorGridStyle,
  parseCameraAttribute,
  parseCameraProjectionMode,
  parseCameraView,
  parseFloorGridStyle,
  parseWheelZoomMode,
  StudioViewport,
  type CameraProjectionMode,
  type CameraViewAngles,
  type CameraViewInput,
  type CameraViewPreset,
  type FloorGridStyle,
  type ProjectedRigAnchor,
  type ViewportRenderFrameInfo,
  type WheelZoomMode,
} from '../studio/StudioViewport';
import type { TfVisibilityMode } from '../studio/tfTree';
import {
  DEFAULT_RIG_RENDER_STYLE,
  parseRigRenderStyle,
  RIG_RENDER_STYLES,
  type RigRenderStyle,
} from '../viewer/lineArt';
import '../styles/widgets.css';
import '../viewer/viewer.css';

export type {
  CameraProjectionMode,
  CameraViewAngles,
  CameraViewInput,
  CameraViewPreset,
  FloorGridStyle,
  WheelZoomMode,
  TfVisibilityMode,
};
export {
  parseCameraAttribute,
  parseCameraProjectionMode,
  parseCameraView,
  parseFloorGridStyle,
  parseWheelZoomMode,
};

export const DEFAULT_DRIVER_ENVS: readonly string[] = ['mujoco', 'real'];

const SVG_NS = 'http://www.w3.org/2000/svg';

const DRIVER_ENV_LABELS: Record<string, string> = {
  mujoco: 'MuJoCo',
  real: 'Real',
  replay: 'Replay',
  toy: 'Toy',
  sim: 'Sim',
};

export interface RibcageRigViewerChromeOptions {
  showToolbar: boolean;
  showViewCube: boolean;
  showHome: boolean;
  showHint: boolean;
  showTitle: boolean;
}

export interface RibcageRigViewerOptions {
  spec?: RigSpec | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  theme?: ThemeMode;
  world?: WorldKey;
  height?: number | string;
  title?: string;
  exploded?: boolean;
  hoverExplode?: boolean;
  callouts?: boolean;
  driverEnvs?: string[];
  showcase?: boolean;
  wheelZoom?: WheelZoomMode;
  renderStyle?: RigRenderStyle;
  /** Clean alias for `renderStyle` (`shaded` | `cad` | `muted` | `wireframe`). */
  render?: RigRenderStyle;
  tfMode?: TfVisibilityMode;
  /** Clean alias for `tfMode` (`all` | `auto` | `off` | boolean). */
  tf?: TfVisibilityMode | boolean;
  floorGridStyle?: FloorGridStyle;
  /** Clean alias for `floorGridStyle` (`grid` | `off`). */
  grid?: FloorGridStyle;
  cameraProjection?: CameraProjectionMode;
  /** Clean alias supporting projection (`ortho` | `persp`), view preset (`iso`, `front`, ...), or `persp:iso` / `ortho:35,25`. */
  camera?: CameraProjectionMode | string;
  /** Initial / Home camera view preset (`home`, `iso`, `front`, `right`, `top`, ViewCube edges/corners) or `{ azimuth, elevation }` / `"azDeg,elDeg"`. */
  cameraView?: CameraViewInput;
  /** Clean alias for `cameraView` (`data-view`). */
  view?: CameraViewInput;
  /** Clean alias for `cameraView` (`data-pose`). */
  pose?: CameraViewInput;
  /** Minimal embed mode: defaults chrome controls (`showToolbar`, `showViewCube`, `showHome`, `showHint`, `showTitle`) off and omits disabled chrome DOM cleanly. */
  minimal?: boolean;
  /** Show bottom control toolbar (`data-toolbar`). Defaults to `!minimal`. */
  showToolbar?: boolean;
  /** Show 3D ViewCube (`data-viewcube` / `data-view-cube`). Defaults to `!minimal`. */
  showViewCube?: boolean;
  /** Show Home camera reset button (`data-home`). Defaults to `!minimal`. */
  showHome?: boolean;
  /** Show bottom interaction hint (`data-hint`). Defaults to `!minimal`. */
  showHint?: boolean;
  /** Show top-left title badge when `title` is set (`data-show-title`). Defaults to `!minimal`. */
  showTitle?: boolean;
  studioUrl?: string;
  /** Disable IntersectionObserver lazy WebGL mounting (defaults to true when IntersectionObserver exists). */
  lazy?: boolean;
  onThemeChange?: (theme: ThemeMode) => void;
}

interface CalloutCardEntry {
  rigKey: string;
  isSubRig: boolean;
  side: 'left' | 'right';
  sideIndex: number;
  spec: RigSpec;
  cardEl: HTMLElement;
  leaderPathEl: SVGPathElement;
  anchorRectEl: SVGRectElement;
  portRectEl: SVGRectElement;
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

export function parseBoolAttribute(raw: string | null | undefined): boolean | undefined {
  if (raw === null || raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

export function parseDriverEnvsAttribute(raw: string | null | undefined): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed.toLowerCase() === 'none') return [];
  const seen = new Set<string>();
  const envs: string[] = [];
  for (const part of trimmed.split(',')) {
    const env = part.trim().toLowerCase();
    if (env.length > 0 && !seen.has(env)) {
      seen.add(env);
      envs.push(env);
    }
  }
  return envs.length > 0 ? envs : undefined;
}

function normalizeDriverEnvs(envs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of envs) {
    const env = raw.trim().toLowerCase();
    if (env.length > 0 && !seen.has(env)) {
      seen.add(env);
      out.push(env);
    }
  }
  return out;
}

function formatDriverEnvLabel(env: string): string {
  const lower = env.toLowerCase();
  return DRIVER_ENV_LABELS[lower] ?? (lower.charAt(0).toUpperCase() + lower.slice(1));
}

function findDriverForEnv(
  drivers: Record<string, DriverSpec> | undefined,
  env: string,
): DriverSpec | undefined {
  if (!drivers) return undefined;
  if (env in drivers) return drivers[env];
  const lower = env.toLowerCase();
  for (const [key, value] of Object.entries(drivers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function shortDriverName(driver: DriverSpec | undefined): string {
  if (!driver) return '';
  const target = typeof driver === 'string' ? driver : driver.target;
  const idx = target.lastIndexOf(':');
  return idx >= 0 ? target.slice(idx + 1) : target;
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
  private cameraView: CameraViewAngles | undefined;
  private readonly minimal: boolean;
  private readonly showToolbar: boolean;
  private readonly showViewCube: boolean;
  private readonly showHome: boolean;
  private readonly showHint: boolean;
  private readonly showTitle: boolean;
  private exploded: boolean;
  private readonly hoverExplode: boolean;
  private readonly callouts: boolean;
  private readonly driverEnvs: string[];
  private title: string;
  private studioUrl: string;

  private spec: RigSpec | null = null;
  private pendingSpecSource: RigSpec | string | null = null;
  private resolvedBaseUrl: string | undefined;
  private destroyed = false;
  private loadGeneration = 0;

  // Hover-explode & callouts state
  private isStageHovered = false;
  private isCardHovered = false;
  private activeCardRigKey: string | null = null;
  private activeViewportRigKey: string | null = null;
  private lastExplodeFactor = 0;
  private lastProjectedAnchors = new Map<string, ProjectedRigAnchor>();

  // DOM elements
  private stageEl!: HTMLElement;
  private viewportHostEl!: HTMLElement;
  private leadersSvgEl: SVGSVGElement | null = null;
  private cardsLayerEl: HTMLElement | null = null;
  private leftColEl: HTMLElement | null = null;
  private rightColEl: HTMLElement | null = null;
  private calloutEntries: CalloutCardEntry[] = [];
  private hintEl: HTMLElement | null = null;
  private styleButtons = new Map<RigRenderStyle, HTMLButtonElement>();
  private tfBtnEl: HTMLButtonElement | null = null;
  private explodeBtnEl: HTMLButtonElement | null = null;
  private cameraBtnEl: HTMLButtonElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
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

    this.minimal =
      options.minimal ??
      parseBoolAttribute(container.getAttribute('data-minimal')) ??
      false;
    if (this.minimal) {
      this.container.setAttribute('data-minimal', 'true');
    } else if (container.hasAttribute('data-minimal')) {
      this.container.setAttribute('data-minimal', 'false');
    }

    const defaultChrome = !this.minimal;
    this.showToolbar =
      options.showToolbar ??
      parseBoolAttribute(container.getAttribute('data-toolbar')) ??
      defaultChrome;
    this.showViewCube =
      options.showViewCube ??
      parseBoolAttribute(container.getAttribute('data-viewcube')) ??
      parseBoolAttribute(container.getAttribute('data-view-cube')) ??
      defaultChrome;
    this.showHome =
      options.showHome ??
      parseBoolAttribute(container.getAttribute('data-home')) ??
      defaultChrome;
    this.showHint =
      options.showHint ??
      parseBoolAttribute(container.getAttribute('data-hint')) ??
      defaultChrome;
    this.showTitle =
      options.showTitle ??
      parseBoolAttribute(container.getAttribute('data-show-title')) ??
      defaultChrome;

    this.renderStyle =
      options.renderStyle ??
      options.render ??
      parseRigRenderStyle(container.getAttribute('data-render-style')) ??
      parseRigRenderStyle(container.getAttribute('data-render')) ??
      DEFAULT_RIG_RENDER_STYLE;
    this.container.setAttribute('data-render-style', this.renderStyle);

    const optTf =
      typeof options.tf === 'boolean' ? (options.tf ? 'all' : 'off') : options.tf;
    this.tfMode =
      options.tfMode ??
      optTf ??
      parseTfAttribute(container.getAttribute('data-tf')) ??
      'off';
    this.container.setAttribute('data-tf', this.tfMode);

    this.floorGridStyle = normalizeFloorGridStyle(
      options.floorGridStyle ??
        options.grid ??
        parseFloorGridStyle(container.getAttribute('data-grid')),
      DEFAULT_FLOOR_GRID_STYLE,
    );
    this.container.setAttribute('data-grid', this.floorGridStyle);

    const parsedOptCamera = parseCameraAttribute(options.camera);
    const parsedAttrCamera = parseCameraAttribute(container.getAttribute('data-camera'));
    this.cameraProjection =
      options.cameraProjection ??
      parsedOptCamera.projection ??
      parsedAttrCamera.projection ??
      DEFAULT_CAMERA_PROJECTION;
    this.container.setAttribute('data-camera', this.cameraProjection);

    this.cameraView =
      parseCameraView(options.cameraView) ??
      parseCameraView(options.view) ??
      parseCameraView(options.pose) ??
      parsedOptCamera.view ??
      parseCameraView(container.getAttribute('data-camera-view')) ??
      parseCameraView(container.getAttribute('data-view')) ??
      parseCameraView(container.getAttribute('data-pose')) ??
      parseCameraView(container.getAttribute('data-camera-angles')) ??
      parsedAttrCamera.view;

    this.exploded =
      options.exploded ??
      parseBoolAttribute(container.getAttribute('data-exploded')) ??
      false;
    this.container.setAttribute('data-exploded', String(this.exploded));
    this.lastExplodeFactor = this.exploded ? 1 : 0;

    const showcase =
      options.showcase ??
      parseBoolAttribute(container.getAttribute('data-showcase')) ??
      false;
    const explicitHoverExplode =
      options.hoverExplode ?? parseBoolAttribute(container.getAttribute('data-hover-explode'));
    const explicitCallouts =
      options.callouts ?? parseBoolAttribute(container.getAttribute('data-callouts'));

    this.hoverExplode = explicitHoverExplode ?? showcase;
    this.callouts = explicitCallouts ?? showcase;
    this.driverEnvs = normalizeDriverEnvs(
      options.driverEnvs ??
        parseDriverEnvsAttribute(container.getAttribute('data-driver-envs')) ??
        DEFAULT_DRIVER_ENVS,
    );

    if (this.hoverExplode) {
      this.container.setAttribute('data-hover-explode', 'true');
    } else if (container.hasAttribute('data-hover-explode')) {
      this.container.setAttribute('data-hover-explode', 'false');
    }
    if (this.callouts) {
      this.container.setAttribute('data-callouts', 'true');
    } else if (container.hasAttribute('data-callouts')) {
      this.container.setAttribute('data-callouts', 'false');
    }
    if (this.callouts || options.driverEnvs !== undefined || container.hasAttribute('data-driver-envs')) {
      this.container.setAttribute('data-driver-envs', this.driverEnvs.join(','));
    }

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
    this.viewportHostEl = createEl('div', 'rc-embed-viewport-host');
    this.stageEl.appendChild(this.viewportHostEl);
    this.container.appendChild(this.stageEl);

    const hasVisibleTitle = this.showTitle && this.title.length > 0;
    if (this.callouts) {
      this.container.classList.toggle('is-callouts-always', !this.hoverExplode);
      this.container.classList.toggle('has-embed-title', hasVisibleTitle);
      this.leadersSvgEl = document.createElementNS(SVG_NS, 'svg');
      this.leadersSvgEl.setAttribute('class', 'rc-viewer-leaders');
      this.leadersSvgEl.setAttribute('aria-hidden', 'true');
      this.stageEl.appendChild(this.leadersSvgEl);
    }

    if (hasVisibleTitle) {
      const titleBadgeEl = createEl('div', 'rc-embed-title', this.title);
      titleBadgeEl.setAttribute('data-embed-title', 'true');
      this.stageEl.appendChild(titleBadgeEl);
    }

    if (this.hoverExplode) {
      this.container.addEventListener('pointerenter', this.handleContainerPointerEnter);
      this.container.addEventListener('pointerleave', this.handleContainerPointerLeave);
      this.stageEl.addEventListener('pointerenter', this.handleStagePointerEnter);
      this.stageEl.addEventListener('pointerleave', this.handleStagePointerLeave);
    }

    this.hintEl = null;
    this.tfBtnEl = null;
    this.explodeBtnEl = null;
    this.cameraBtnEl = null;
    this.resetBtnEl = null;
    this.styleButtons.clear();

    if (this.showHint || this.showToolbar) {
      const footerOverlay = createEl('div', 'rc-embed-overlay-bar');

      if (this.showHint) {
        this.hintEl = createEl('span', 'rc-viewer-hint', this.getHintText());
        footerOverlay.appendChild(this.hintEl);
      }

      if (this.showToolbar) {
        const controls = createEl('div', 'rc-embed-controls');
        controls.setAttribute('role', 'toolbar');
        controls.setAttribute('aria-label', 'Rig viewer controls');

        // Render style segmented pills
        const styleGroup = createEl('div', 'rc-embed-segmented');
        styleGroup.setAttribute('role', 'group');
        styleGroup.setAttribute('aria-label', 'Render style');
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

        footerOverlay.appendChild(controls);
      }

      this.stageEl.appendChild(footerOverlay);
    }

    if (this.callouts) {
      this.cardsLayerEl = createEl('div', 'rc-cards-layer');
      this.leftColEl = createEl('div', 'rc-cards-col is-left');
      this.rightColEl = createEl('div', 'rc-cards-col is-right');
      this.cardsLayerEl.append(this.leftColEl, this.rightColEl);
      this.container.appendChild(this.cardsLayerEl);
    }

    this.syncToolbarState();
    this.syncCalloutChoreography(this.lastExplodeFactor);
  }

  private getHintText(): string {
    const hoverPrefix = this.hoverExplode && countMountedSubRigs(this.spec) > 0 ? 'HOVER EXPLODE · ' : '';
    if (this.wheelZoom === 'always') {
      return `${hoverPrefix}DRAG ORBIT · SCROLL ZOOM`;
    }
    if (this.wheelZoom === 'none') {
      return `${hoverPrefix}DRAG ORBIT`;
    }
    return `${hoverPrefix}DRAG ORBIT · CTRL+SCROLL ZOOM`;
  }

  private syncToolbarState(): void {
    for (const [style, btn] of this.styleButtons) {
      const active = style === this.renderStyle;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    if (this.tfBtnEl) {
      const tfActive = this.tfMode === 'all';
      this.tfBtnEl.classList.toggle('is-active', tfActive);
      this.tfBtnEl.setAttribute('aria-pressed', String(tfActive));
    }

    if (this.explodeBtnEl) {
      const hasMounts = countMountedSubRigs(this.spec) > 0;
      this.explodeBtnEl.hidden = !hasMounts;
      this.explodeBtnEl.classList.toggle('is-active', this.exploded);
      this.explodeBtnEl.setAttribute('aria-pressed', String(this.exploded));
    }

    if (this.cameraBtnEl) {
      this.cameraBtnEl.textContent = this.cameraProjection === 'persp' ? 'PERSP' : 'ORTHO';
      this.cameraBtnEl.setAttribute('aria-pressed', String(this.cameraProjection === 'persp'));
    }

    if (this.hintEl) {
      this.hintEl.textContent = this.getHintText();
    }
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

    this.viewport = new StudioViewport(this.viewportHostEl, {
      readOnly: true,
      transparentBackground: true,
      theme: this.theme,
      renderStyle: this.renderStyle,
      tfMode: this.tfMode,
      floorGridStyle: this.floorGridStyle,
      cameraProjection: this.cameraProjection,
      cameraView: this.cameraView,
      showViewCube: this.showViewCube,
      showHome: this.showHome,
      exploded: this.getEffectiveExplodeTarget(),
      wheelZoom: this.wheelZoom,
      paused: !this.isIntersecting,
      baseUrl: this.resolvedBaseUrl,
      fetchImpl: this.options.fetchImpl,
      hoverFocusDim: this.callouts,
      framingHorizontalInsetPx: this.callouts ? 252 : 0,
      framingInsetOnExplodeOnly: this.callouts && this.hoverExplode,
      callbacks: this.callouts || this.hoverExplode
        ? {
            onHoverRigChange: (rigKey) => {
              if (this.destroyed) return;
              this.activeViewportRigKey = rigKey;
              this.syncCalloutHoverState();
            },
            onRenderFrame: (info) => {
              if (this.destroyed) return;
              this.handleViewportRenderFrame(info);
            },
          }
        : undefined,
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
    const effectiveExploded = this.getEffectiveExplodeTarget();
    this.viewport.setExploded(effectiveExploded, { immediate: true });
    await this.viewport.setSpec(spec, { resetCamera: true, baseUrl });
    if (this.destroyed) return;
    if (this.callouts) {
      this.rebuildCallouts(spec);
    }
    this.viewport.renderOnce();
  }

  private getEffectiveExplodeTarget(): boolean {
    if (this.exploded) return true;
    if (this.hoverExplode && (this.isStageHovered || this.isCardHovered)) {
      return true;
    }
    return false;
  }

  private syncHoverExplodeTarget(immediate = false): void {
    const target = this.getEffectiveExplodeTarget();
    if (this.viewport) {
      this.viewport.setExploded(target, { immediate });
    }
    if (!this.hoverExplode || countMountedSubRigs(this.spec) === 0) {
      this.syncCalloutChoreography(this.viewport?.getExplodeFactor() ?? (target ? 1 : 0));
    } else {
      this.syncCalloutChoreography(this.lastExplodeFactor);
    }
  }

  private readonly handleContainerPointerEnter = (): void => {
    if (this.destroyed || !this.hoverExplode) return;
    if (this.isStageHovered) return;
    this.isStageHovered = true;
    this.syncHoverExplodeTarget(false);
  };

  private readonly handleContainerPointerLeave = (): void => {
    if (this.destroyed || !this.hoverExplode) return;
    this.isStageHovered = false;
    this.isCardHovered = false;
    if (this.activeCardRigKey !== null) {
      this.activeCardRigKey = null;
      this.viewport?.setHoveredRigKey(null, { notify: false });
      this.syncCalloutHoverState();
    }
    this.syncHoverExplodeTarget(false);
  };

  private readonly handleStagePointerEnter = (): void => {
    if (this.destroyed || !this.hoverExplode) return;
    if (this.isStageHovered) return;
    this.isStageHovered = true;
    this.syncHoverExplodeTarget(false);
  };

  private readonly handleStagePointerLeave = (e: PointerEvent): void => {
    if (this.destroyed || !this.hoverExplode) return;
    const related = e.relatedTarget as Node | null;
    if (related && this.container.contains(related)) {
      return;
    }
    this.isStageHovered = false;
    this.syncHoverExplodeTarget(false);
  };

  private clearCallouts(): void {
    this.calloutEntries = [];
    if (this.leftColEl) this.leftColEl.innerHTML = '';
    if (this.rightColEl) this.rightColEl.innerHTML = '';
    if (this.leadersSvgEl) this.leadersSvgEl.innerHTML = '';
    this.activeCardRigKey = null;
  }

  private rebuildCallouts(spec: RigSpec): void {
    if (!this.callouts || !this.leftColEl || !this.rightColEl || !this.leadersSvgEl) return;
    this.clearCallouts();

    this.registerCalloutCard({
      rigKey: '',
      isSubRig: false,
      side: 'left',
      sideIndex: 0,
      spec,
      roleLabel: 'ROOT',
    });

    let rightIndex = 0;
    const walkMounts = (parentSpec: RigSpec, parentPath: string[]) => {
      for (const mount of parentSpec.mounts) {
        const mountPath = [...parentPath, mount.name];
        const mountKey = mountPath.join('/');
        this.registerCalloutCard({
          rigKey: mountKey,
          isSubRig: true,
          side: 'right',
          sideIndex: rightIndex++,
          spec: mount.rig,
          roleLabel: `MOUNT · ${mountKey}`,
        });
        walkMounts(mount.rig, mountPath);
      }
    };
    walkMounts(spec, []);

    this.syncCalloutHoverState();
    this.syncCalloutChoreography(this.lastExplodeFactor);
    if (this.lastProjectedAnchors.size > 0) {
      this.updateLeaders(this.lastProjectedAnchors, this.lastExplodeFactor);
    }
  }

  private registerCalloutCard(params: {
    rigKey: string;
    isSubRig: boolean;
    side: 'left' | 'right';
    sideIndex: number;
    spec: RigSpec;
    roleLabel: string;
  }): void {
    if (!this.leftColEl || !this.rightColEl || !this.leadersSvgEl) return;
    const { rigKey, isSubRig, side, sideIndex, spec, roleLabel } = params;

    const inputs = spec.contract?.inputs ?? [];
    const outputs = spec.contract?.outputs ?? [];
    const hasContract = Boolean(spec.contract) || inputs.length > 0 || outputs.length > 0;
    const hasAnyDriver = Object.keys(spec.drivers ?? {}).length > 0;
    const isPassive = !hasContract && !hasAnyDriver;

    const cardEl = createEl(
      'article',
      `rc-rig-card${isSubRig ? ' is-subrig' : ''}${isPassive ? ' is-passive' : ''}`,
    );
    cardEl.setAttribute('data-rig-key', rigKey);
    cardEl.setAttribute('data-rig-name', spec.name);

    const head = createEl('div', 'rc-card-head');
    const titleRow = createEl('div', 'rc-card-title-row');
    const nameEl = createEl('span', 'rc-card-name', spec.name);
    const roleEl = createEl('span', 'rc-card-role', roleLabel);
    titleRow.append(nameEl, roleEl);
    head.appendChild(titleRow);

    if (isPassive) {
      head.appendChild(createEl('div', 'rc-card-passive-meta', 'MECHANICAL MOUNT'));
      cardEl.appendChild(head);
    } else {
      if (spec.contract?.name) {
        head.appendChild(createEl('div', 'rc-card-contract', spec.contract.name));
      }

      if (this.driverEnvs.length > 0) {
        const driversRow = createEl('div', 'rc-card-drivers');
        driversRow.setAttribute('aria-label', 'Driver environments');
        for (const env of this.driverEnvs) {
          const drv = findDriverForEnv(spec.drivers, env);
          const present = drv !== undefined;
          const label = formatDriverEnvLabel(env);
          const badge = createEl(
            'span',
            `rc-driver-badge ${present ? 'is-present' : 'is-absent'}`,
          );
          badge.setAttribute('data-driver-env', env);
          badge.setAttribute('data-present', String(present));
          badge.title = present
            ? `${label} driver: ${shortDriverName(drv)}`
            : `No ${label} driver`;
          const dot = createEl('span', 'rc-driver-dot');
          dot.setAttribute('aria-hidden', 'true');
          const text = createEl('span', 'rc-driver-label', label);
          badge.append(dot, text);
          driversRow.appendChild(badge);
        }
        head.appendChild(driversRow);
      }

      cardEl.appendChild(head);

      if (outputs.length > 0 || inputs.length > 0) {
        const portsWrap = createEl('div', 'rc-card-ports');
        for (const out of outputs) {
          const row = createEl('div', 'rc-port-row is-out');
          row.setAttribute('data-port-dir', 'out');
          row.setAttribute('data-port-name', out.port);
          const left = createEl('span', 'rc-port-name');
          const arrow = createEl('span', 'rc-port-arrow', '→');
          arrow.setAttribute('aria-hidden', 'true');
          left.append(arrow, out.port);
          const typeEl = createEl('span', 'rc-port-type', out.type);
          typeEl.title = out.type;
          row.append(left, typeEl);
          portsWrap.appendChild(row);
        }
        for (const inp of inputs) {
          const row = createEl('div', 'rc-port-row is-in');
          row.setAttribute('data-port-dir', 'in');
          row.setAttribute('data-port-name', inp.port);
          const left = createEl('span', 'rc-port-name');
          const arrow = createEl('span', 'rc-port-arrow', '←');
          arrow.setAttribute('aria-hidden', 'true');
          left.append(arrow, inp.port);
          const typeEl = createEl('span', 'rc-port-type', inp.type);
          typeEl.title = inp.type;
          row.append(left, typeEl);
          portsWrap.appendChild(row);
        }
        cardEl.appendChild(portsWrap);
      }
    }

    cardEl.addEventListener('pointerenter', () => {
      if (this.destroyed) return;
      this.isCardHovered = true;
      this.activeCardRigKey = rigKey;
      if (this.hoverExplode) {
        this.syncHoverExplodeTarget(false);
      }
      this.viewport?.setHoveredRigKey(rigKey, { notify: false });
      this.syncCalloutHoverState();
    });

    cardEl.addEventListener('pointerleave', () => {
      if (this.destroyed) return;
      this.isCardHovered = false;
      if (this.activeCardRigKey === rigKey) {
        this.activeCardRigKey = null;
        this.viewport?.setHoveredRigKey(null, { notify: false });
      }
      if (this.hoverExplode) {
        this.syncHoverExplodeTarget(false);
      }
      this.syncCalloutHoverState();
    });

    if (side === 'left') {
      this.leftColEl.appendChild(cardEl);
    } else {
      this.rightColEl.appendChild(cardEl);
    }

    const leaderPathEl = document.createElementNS(SVG_NS, 'path');
    leaderPathEl.setAttribute('class', `rc-leader-path${isSubRig ? ' is-subrig' : ''}`);
    leaderPathEl.setAttribute('data-rig-key', rigKey);

    const anchorRectEl = document.createElementNS(SVG_NS, 'rect');
    anchorRectEl.setAttribute('width', '5');
    anchorRectEl.setAttribute('height', '5');
    anchorRectEl.setAttribute('class', `rc-leader-anchor${isSubRig ? ' is-subrig' : ''}`);
    anchorRectEl.setAttribute('data-rig-key', rigKey);

    const portRectEl = document.createElementNS(SVG_NS, 'rect');
    portRectEl.setAttribute('width', '5');
    portRectEl.setAttribute('height', '5');
    portRectEl.setAttribute('class', `rc-leader-anchor rc-leader-port${isSubRig ? ' is-subrig' : ''}`);
    portRectEl.setAttribute('data-rig-key', rigKey);

    this.leadersSvgEl.append(leaderPathEl, anchorRectEl, portRectEl);

    this.calloutEntries.push({
      rigKey,
      isSubRig,
      side,
      sideIndex,
      spec,
      cardEl,
      leaderPathEl,
      anchorRectEl,
      portRectEl,
    });
  }

  private syncCalloutHoverState(): void {
    if (!this.callouts) return;
    const activeKey = this.activeCardRigKey ?? this.activeViewportRigKey;
    for (const entry of this.calloutEntries) {
      const isHighlighted = activeKey !== null && entry.rigKey === activeKey;
      const isDimmed = activeKey !== null && entry.rigKey !== activeKey;
      entry.cardEl.classList.toggle('is-highlighted', isHighlighted);
      entry.cardEl.classList.toggle('is-dimmed', isDimmed);
      entry.leaderPathEl.classList.toggle('is-highlighted', isHighlighted);
      entry.leaderPathEl.classList.toggle('is-dimmed', isDimmed);
      entry.anchorRectEl.classList.toggle('is-highlighted', isHighlighted);
      entry.anchorRectEl.classList.toggle('is-dimmed', isDimmed);
      entry.portRectEl.classList.toggle('is-highlighted', isHighlighted);
      entry.portRectEl.classList.toggle('is-dimmed', isDimmed);
    }
  }

  private getEffectiveCalloutReveal(explodeFactor: number): number {
    if (!this.callouts) return 0;
    if (!this.hoverExplode) return 1;
    if (countMountedSubRigs(this.spec) === 0) {
      return this.exploded || this.isStageHovered || this.isCardHovered ? 1 : 0;
    }
    const raw = (explodeFactor - 0.06) / 0.86;
    return Math.max(0, Math.min(1, raw));
  }

  private syncCalloutChoreography(explodeFactor: number): void {
    if (!this.callouts) return;
    const reveal = this.getEffectiveCalloutReveal(explodeFactor);
    const isOpen = !this.hoverExplode || this.getEffectiveExplodeTarget() || reveal > 0.04;
    this.container.style.setProperty('--rc-explode-progress', reveal.toFixed(4));
    this.container.classList.toggle('is-callouts-open', isOpen);
  }

  private handleViewportRenderFrame(info: ViewportRenderFrameInfo): void {
    this.lastExplodeFactor = info.explodeFactor;
    this.lastProjectedAnchors = info.anchors;
    if (this.callouts) {
      this.syncCalloutChoreography(info.explodeFactor);
      this.updateLeaders(info.anchors, info.explodeFactor);
    }
  }

  private updateLeaders(
    anchors: Map<string, ProjectedRigAnchor>,
    explodeFactor: number,
  ): void {
    if (!this.callouts || this.calloutEntries.length === 0 || !this.leadersSvgEl) return;
    const stageRect = this.stageEl.getBoundingClientRect();
    if (stageRect.width <= 760 || stageRect.width === 0 || stageRect.height === 0) {
      return;
    }

    const reveal = this.getEffectiveCalloutReveal(explodeFactor);

    for (const entry of this.calloutEntries) {
      const anchor = anchors.get(entry.rigKey);
      if (!anchor || !anchor.visible || reveal <= 0.005) {
        entry.leaderPathEl.style.visibility = 'hidden';
        entry.anchorRectEl.style.visibility = 'hidden';
        entry.portRectEl.style.visibility = 'hidden';
        continue;
      }

      const cardRect = entry.cardEl.getBoundingClientRect();
      if (cardRect.width === 0 || cardRect.height === 0) {
        entry.leaderPathEl.style.visibility = 'hidden';
        entry.anchorRectEl.style.visibility = 'hidden';
        entry.portRectEl.style.visibility = 'hidden';
        continue;
      }

      const ax = anchor.x;
      const ay = anchor.y;
      const cx =
        entry.side === 'left'
          ? cardRect.right - stageRect.left
          : cardRect.left - stageRect.left;
      const cy = cardRect.top - stageRect.top + Math.min(20, cardRect.height * 0.35);

      const elbowRatio =
        entry.side === 'right' ? 0.42 + (entry.sideIndex % 3) * 0.08 : 0.46;
      const midX = cx + (ax - cx) * elbowRatio;

      // Path originates at the 3D rig anchor and routes orthogonally out to its side card
      const d = `M ${ax.toFixed(1)} ${ay.toFixed(1)} L ${midX.toFixed(1)} ${ay.toFixed(1)} L ${midX.toFixed(1)} ${cy.toFixed(1)} L ${cx.toFixed(1)} ${cy.toFixed(1)}`;
      entry.leaderPathEl.setAttribute('d', d);
      entry.leaderPathEl.style.visibility = 'visible';

      if (reveal < 0.99) {
        const pathLen =
          Math.abs(midX - ax) + Math.abs(cy - ay) + Math.abs(cx - midX);
        entry.leaderPathEl.style.strokeDasharray = `${pathLen.toFixed(1)}`;
        entry.leaderPathEl.style.strokeDashoffset = `${((1 - reveal) * pathLen).toFixed(1)}`;
      } else {
        entry.leaderPathEl.style.strokeDasharray = '';
        entry.leaderPathEl.style.strokeDashoffset = '';
      }

      entry.anchorRectEl.setAttribute('x', (ax - 2.5).toFixed(1));
      entry.anchorRectEl.setAttribute('y', (ay - 2.5).toFixed(1));
      entry.anchorRectEl.style.visibility = 'visible';

      entry.portRectEl.setAttribute('x', (cx - 2.5).toFixed(1));
      entry.portRectEl.setAttribute('y', (cy - 2.5).toFixed(1));
      entry.portRectEl.style.visibility = reveal >= 0.96 ? 'visible' : 'hidden';
    }
  }

  private applyThemeAttribute(): void {
    this.container.setAttribute('data-theme', this.theme);
    applyWidgetThemeTokens(this.container, this.theme);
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
    const next = normalizeFloorGridStyle(style, DEFAULT_FLOOR_GRID_STYLE);
    this.floorGridStyle = next;
    this.container.setAttribute('data-grid', next);
    this.viewport?.setFloorGridStyle(next);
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

  public getCameraView(): CameraViewAngles | undefined {
    return this.cameraView ? { ...this.cameraView } : this.viewport?.getHomeCameraAngles();
  }

  public setCameraView(
    view: CameraViewInput,
    options?: { immediate?: boolean; updateHome?: boolean },
  ): boolean {
    const parsed = parseCameraView(view);
    if (!parsed) return false;
    this.cameraView = parsed;
    return this.viewport ? this.viewport.setCameraView(parsed, options) : true;
  }

  public isMinimal(): boolean {
    return this.minimal;
  }

  public getChromeOptions(): RibcageRigViewerChromeOptions {
    return {
      showToolbar: this.showToolbar,
      showViewCube: this.showViewCube,
      showHome: this.showHome,
      showHint: this.showHint,
      showTitle: this.showTitle,
    };
  }

  public setExploded(exploded: boolean, options?: { immediate?: boolean }): void {
    this.exploded = exploded;
    this.container.setAttribute('data-exploded', String(exploded));
    const effective = this.getEffectiveExplodeTarget();
    this.viewport?.setExploded(effective, options);
    if (options?.immediate) {
      this.lastExplodeFactor = effective ? 1 : 0;
    }
    this.syncToolbarState();
    this.syncCalloutChoreography(this.viewport?.getExplodeFactor() ?? this.lastExplodeFactor);
    this.container.dispatchEvent(
      new CustomEvent('ribcage:explode-change', { detail: { exploded }, bubbles: true }),
    );
  }

  public isExploded(): boolean {
    return this.exploded;
  }

  public isHoverExplodeEnabled(): boolean {
    return this.hoverExplode;
  }

  public isCalloutsEnabled(): boolean {
    return this.callouts;
  }

  public getDriverEnvs(): string[] {
    return [...this.driverEnvs];
  }

  public getExplodeFactor(): number {
    return this.viewport?.getExplodeFactor() ?? this.lastExplodeFactor;
  }

  public getHoveredRigId(): string | null {
    return this.activeCardRigKey ?? this.viewport?.getHoveredRigKey() ?? null;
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
    if (this.hoverExplode) {
      this.container.removeEventListener('pointerenter', this.handleContainerPointerEnter);
      this.container.removeEventListener('pointerleave', this.handleContainerPointerLeave);
      this.stageEl?.removeEventListener('pointerenter', this.handleStagePointerEnter);
      this.stageEl?.removeEventListener('pointerleave', this.handleStagePointerLeave);
    }
    this.clearCallouts();
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;
    this.viewport?.destroy();
    this.viewport = null;
    this.statusEl = null;
    this.leadersSvgEl = null;
    this.cardsLayerEl = null;
    this.leftColEl = null;
    this.rightColEl = null;
    this.hintEl = null;
    this.tfBtnEl = null;
    this.explodeBtnEl = null;
    this.cameraBtnEl = null;
    this.resetBtnEl = null;
    this.styleButtons.clear();
    unmarkWidgetMounted(this.container);
  }
}
