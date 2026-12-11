import {
  RibcageRigViewer,
  type CameraProjectionMode,
  type FloorGridStyle,
  type RibcageRigViewerOptions,
  type WheelZoomMode,
} from '../embed/RigViewerEmbed';
import { createEl } from '../shared/dom';
import type { RigSpec, ThemeMode } from '../spec/types';
import { DEFAULT_CAMERA_PROJECTION, DEFAULT_FLOOR_GRID_STYLE } from './StudioViewport';
import type { TfVisibilityMode } from './tfTree';
import { DEFAULT_RIG_RENDER_STYLE, type RigRenderStyle } from '../viewer/lineArt';

export type WidgetCameraViewPreset = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top';

export const WIDGET_RENDER_OPTIONS: readonly RigRenderStyle[] = [
  'shaded',
  'cad',
  'muted',
  'wireframe',
];

export const WIDGET_TF_OPTIONS: readonly TfVisibilityMode[] = ['off', 'auto', 'all'];

export const WIDGET_GRID_OPTIONS: readonly FloorGridStyle[] = ['grid', 'off'];

export const WIDGET_CAMERA_OPTIONS: readonly CameraProjectionMode[] = ['ortho', 'persp'];

export const WIDGET_CAMERA_VIEW_OPTIONS: readonly WidgetCameraViewPreset[] = [
  'iso',
  'front',
  'back',
  'left',
  'right',
  'top',
];

export const WIDGET_WHEEL_ZOOM_OPTIONS: readonly WheelZoomMode[] = ['modifier', 'always', 'none'];

export interface WidgetEmbedConfig {
  specUrl: string;
  minimal: boolean;
  render: RigRenderStyle;
  tf: TfVisibilityMode;
  grid: FloorGridStyle;
  camera: CameraProjectionMode;
  cameraView: WidgetCameraViewPreset;
  toolbar: boolean;
  viewcube: boolean;
  home: boolean;
  hint: boolean;
  showTitle: boolean;
  showcase: boolean;
  hoverExplode: boolean;
  callouts: boolean;
  wheelZoom: WheelZoomMode;
}

export interface WidgetPreviewModalOptions {
  spec: RigSpec;
  theme: ThemeMode;
  baseUrl?: string;
  specUrl?: string;
  copyText: (text: string) => Promise<void>;
  onCopied?: (snippet: string) => void;
}

export interface WidgetPreviewModalController {
  setTheme: (theme: ThemeMode) => void;
  getConfig: () => WidgetEmbedConfig;
  getSnippet: () => string;
  dispose: () => void;
}

export function defaultSpecUrlForRig(rigName: string): string {
  const slug =
    rigName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'rig';
  return `./${slug}.rig.json`;
}

export function createDefaultWidgetEmbedConfig(specUrl: string): WidgetEmbedConfig {
  return {
    specUrl,
    minimal: false,
    render: DEFAULT_RIG_RENDER_STYLE,
    tf: 'off',
    grid: DEFAULT_FLOOR_GRID_STYLE,
    camera: DEFAULT_CAMERA_PROJECTION,
    cameraView: 'iso',
    toolbar: true,
    viewcube: true,
    home: true,
    hint: true,
    showTitle: true,
    showcase: false,
    hoverExplode: false,
    callouts: false,
    wheelZoom: 'modifier',
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Returns the minimal `[name, value]` data-* attributes needed to reproduce `config`,
 * omitting every attribute whose value matches `RibcageRigViewer`'s effective default.
 */
export function buildWidgetEmbedAttributes(config: WidgetEmbedConfig): Array<[string, string]> {
  const attrs: Array<[string, string]> = [['data-spec', config.specUrl]];

  if (config.minimal) {
    attrs.push(['data-minimal', 'true']);
  }
  if (config.render !== DEFAULT_RIG_RENDER_STYLE) {
    attrs.push(['data-render', config.render]);
  }
  if (config.tf !== 'off') {
    attrs.push(['data-tf', config.tf]);
  }
  if (config.grid !== DEFAULT_FLOOR_GRID_STYLE) {
    attrs.push(['data-grid', config.grid]);
  }
  if (config.camera !== DEFAULT_CAMERA_PROJECTION) {
    attrs.push(['data-camera', config.camera]);
  }
  if (config.cameraView !== 'iso') {
    attrs.push(['data-camera-view', config.cameraView]);
  }

  const defaultChrome = !config.minimal;
  if (config.toolbar !== defaultChrome) {
    attrs.push(['data-toolbar', String(config.toolbar)]);
  }
  if (config.viewcube !== defaultChrome) {
    attrs.push(['data-viewcube', String(config.viewcube)]);
  }
  if (config.home !== defaultChrome) {
    attrs.push(['data-home', String(config.home)]);
  }
  if (config.hint !== defaultChrome) {
    attrs.push(['data-hint', String(config.hint)]);
  }
  if (config.showTitle !== defaultChrome) {
    attrs.push(['data-show-title', String(config.showTitle)]);
  }

  if (config.showcase) {
    attrs.push(['data-showcase', 'true']);
  }
  const defaultShowcaseFeature = config.showcase;
  if (config.hoverExplode !== defaultShowcaseFeature) {
    attrs.push(['data-hover-explode', String(config.hoverExplode)]);
  }
  if (config.callouts !== defaultShowcaseFeature) {
    attrs.push(['data-callouts', String(config.callouts)]);
  }
  if (config.wheelZoom !== 'modifier') {
    attrs.push(['data-wheel-zoom', config.wheelZoom]);
  }

  return attrs;
}

/**
 * Builds a minimal, idiomatic `<div class="ribcage-rig-viewer" ...></div>` snippet
 * omitting all attributes that match `RibcageRigViewer` defaults.
 */
export function buildWidgetEmbedSnippet(config: WidgetEmbedConfig): string {
  const attrs = buildWidgetEmbedAttributes(config);
  const formatted = attrs.map(([key, value]) => `${key}="${escapeHtmlAttr(value)}"`);

  if (formatted.length <= 2) {
    return `<div class="ribcage-rig-viewer" ${formatted.join(' ')}></div>`;
  }

  const lines = ['<div', '  class="ribcage-rig-viewer"', ...formatted.map((a) => `  ${a}`), '></div>'];
  return lines.join('\n');
}

function buildViewerOptionsFromConfig(
  config: WidgetEmbedConfig,
  spec: RigSpec,
  theme: ThemeMode,
  baseUrl?: string,
): RibcageRigViewerOptions {
  return {
    spec,
    baseUrl,
    theme,
    title: spec.name,
    height: '100%',
    lazy: false,
    minimal: config.minimal,
    renderStyle: config.render,
    tfMode: config.tf,
    floorGridStyle: config.grid,
    cameraProjection: config.camera,
    cameraView: config.cameraView,
    showToolbar: config.toolbar,
    showViewCube: config.viewcube,
    showHome: config.home,
    showHint: config.hint,
    showTitle: config.showTitle,
    showcase: config.showcase,
    hoverExplode: config.hoverExplode,
    callouts: config.callouts,
    wheelZoom: config.wheelZoom,
  };
}

export function mountWidgetPreviewModal(
  body: HTMLElement,
  foot: HTMLElement,
  footRight: HTMLElement,
  options: WidgetPreviewModalOptions,
): WidgetPreviewModalController {
  const defaultSpecUrl = options.specUrl ?? defaultSpecUrlForRig(options.spec.name);
  let config: WidgetEmbedConfig = createDefaultWidgetEmbedConfig(defaultSpecUrl);
  let currentTheme: ThemeMode = options.theme;
  let activeViewer: RibcageRigViewer | null = null;
  let disposed = false;

  const layout = createEl('div', 'studio-widget-layout');

  // Left: live widget stage + copyable HTML snippet
  const stageCol = createEl('div', 'studio-widget-stage-col');

  const previewFrame = createEl('div', 'studio-widget-preview-frame');
  const previewHeader = createEl('div', 'studio-widget-preview-head');
  previewHeader.appendChild(
    createEl('span', 'studio-widget-preview-label', 'LIVE PREVIEW · RIBCAGE-RIG-VIEWER'),
  );
  const previewSummaryEl = createEl('span', 'studio-widget-preview-summary');
  previewHeader.appendChild(previewSummaryEl);

  const previewHostEl = createEl('div', 'studio-widget-preview-host');
  previewHostEl.setAttribute('data-widget-preview-host', 'true');
  previewFrame.append(previewHeader, previewHostEl);

  const snippetBox = createEl('div', 'studio-widget-snippet-box');
  const snippetHead = createEl('div', 'studio-widget-snippet-head');
  snippetHead.appendChild(createEl('span', 'studio-widget-snippet-title', 'HTML EMBED SNIPPET'));
  const copySnippetBtn = createEl('button', 'st-btn is-sm is-accent', 'Copy HTML');
  copySnippetBtn.type = 'button';
  copySnippetBtn.setAttribute('data-action', 'widget-copy-html');
  snippetHead.appendChild(copySnippetBtn);

  const snippetPre = createEl('pre', 'studio-widget-snippet-code');
  const snippetCodeEl = createEl('code');
  snippetCodeEl.setAttribute('data-widget-snippet', 'true');
  snippetPre.appendChild(snippetCodeEl);
  snippetBox.append(snippetHead, snippetPre);

  stageCol.append(previewFrame, snippetBox);

  // Right: interactive attribute controls
  const controlsCol = createEl('div', 'studio-widget-controls-col');
  controlsCol.setAttribute('data-widget-controls', 'true');

  const checkboxMap = new Map<string, HTMLInputElement>();
  const selectMap = new Map<string, HTMLSelectElement>();

  const makeGroup = (title: string, metaText?: string): { group: HTMLElement; metaEl?: HTMLElement } => {
    const group = createEl('section', 'studio-widget-group');
    const head = createEl('div', 'studio-widget-group-head');
    head.appendChild(createEl('span', 'studio-widget-group-title', title));
    let metaEl: HTMLElement | undefined;
    if (metaText !== undefined) {
      metaEl = createEl('span', 'studio-widget-group-meta', metaText);
      head.appendChild(metaEl);
    }
    group.appendChild(head);
    controlsCol.appendChild(group);
    return { group, metaEl };
  };

  const addToggleRow = (
    parent: HTMLElement,
    attrName: string,
    label: string,
    onChange: (checked: boolean) => void,
  ): HTMLInputElement => {
    const row = createEl('label', 'studio-widget-toggle');
    const input = createEl('input', 'studio-widget-checkbox');
    input.type = 'checkbox';
    input.setAttribute('data-widget-attr', attrName);
    input.addEventListener('change', () => {
      onChange(input.checked);
      updatePreviewAndSnippet();
    });
    const textWrap = createEl('span', 'studio-widget-toggle-text');
    textWrap.append(
      createEl('span', 'studio-widget-toggle-label', label),
      createEl('span', 'studio-widget-toggle-attr', attrName),
    );
    row.append(input, textWrap);
    parent.appendChild(row);
    checkboxMap.set(attrName, input);
    return input;
  };

  const addSelectRow = <T extends string>(
    parent: HTMLElement,
    attrName: string,
    label: string,
    values: readonly T[],
    formatLabel: (value: T) => string,
    onChange: (value: T) => void,
  ): HTMLSelectElement => {
    const row = createEl('label', 'studio-widget-field');
    const labelWrap = createEl('span', 'studio-widget-field-head');
    labelWrap.append(
      createEl('span', 'studio-widget-field-label', label),
      createEl('span', 'studio-widget-toggle-attr', attrName),
    );
    const select = createEl('select', 'studio-widget-select');
    select.setAttribute('data-widget-attr', attrName);
    for (const val of values) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = formatLabel(val);
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      onChange(select.value as T);
      updatePreviewAndSnippet();
    });
    row.append(labelWrap, select);
    parent.appendChild(row);
    selectMap.set(attrName, select);
    return select;
  };

  // Group 1: Mode presets
  const { group: modeGroup } = makeGroup('MODE & PRESETS');
  addToggleRow(modeGroup, 'data-minimal', 'Minimal embed', (checked) => {
    config.minimal = checked;
    const defaultChrome = !checked;
    config.toolbar = defaultChrome;
    config.viewcube = defaultChrome;
    config.home = defaultChrome;
    config.hint = defaultChrome;
    config.showTitle = defaultChrome;
  });
  addToggleRow(modeGroup, 'data-showcase', 'Showcase mode', (checked) => {
    config.showcase = checked;
    config.hoverExplode = checked;
    config.callouts = checked;
  });

  // Group 2: Rendering & Camera
  const { group: sceneGroup } = makeGroup('RENDERING & CAMERA');
  const sceneGrid = createEl('div', 'studio-widget-select-grid');
  sceneGroup.appendChild(sceneGrid);

  const renderLabels: Record<RigRenderStyle, string> = {
    shaded: 'Shaded (default)',
    cad: 'CAD',
    muted: 'Muted',
    wireframe: 'Wireframe',
  };
  addSelectRow(sceneGrid, 'data-render', 'Render style', WIDGET_RENDER_OPTIONS, (v) => renderLabels[v], (v) => {
    config.render = v;
  });

  const tfLabels: Record<TfVisibilityMode, string> = {
    off: 'Off (default)',
    auto: 'Auto',
    all: 'All',
  };
  addSelectRow(sceneGrid, 'data-tf', 'TF frames', WIDGET_TF_OPTIONS, (v) => tfLabels[v], (v) => {
    config.tf = v;
  });

  const gridLabels: Record<FloorGridStyle, string> = {
    grid: 'Grid (default)',
    off: 'Off',
  };
  addSelectRow(sceneGrid, 'data-grid', 'Floor grid', WIDGET_GRID_OPTIONS, (v) => gridLabels[v], (v) => {
    config.grid = v;
  });

  const cameraLabels: Record<CameraProjectionMode, string> = {
    ortho: 'Ortho (default)',
    persp: 'Perspective',
  };
  addSelectRow(sceneGrid, 'data-camera', 'Camera', WIDGET_CAMERA_OPTIONS, (v) => cameraLabels[v], (v) => {
    config.camera = v;
  });

  const viewLabels: Record<WidgetCameraViewPreset, string> = {
    iso: 'Iso (default)',
    front: 'Front',
    back: 'Back',
    left: 'Left',
    right: 'Right',
    top: 'Top',
  };
  addSelectRow(
    sceneGrid,
    'data-camera-view',
    'Camera view',
    WIDGET_CAMERA_VIEW_OPTIONS,
    (v) => viewLabels[v],
    (v) => {
      config.cameraView = v;
    },
  );

  const wheelLabels: Record<WheelZoomMode, string> = {
    modifier: 'Modifier (default)',
    always: 'Always',
    none: 'None',
  };
  addSelectRow(
    sceneGrid,
    'data-wheel-zoom',
    'Wheel zoom',
    WIDGET_WHEEL_ZOOM_OPTIONS,
    (v) => wheelLabels[v],
    (v) => {
      config.wheelZoom = v;
    },
  );

  // Group 3: Chrome overlays
  const { group: chromeGroup, metaEl: chromeMetaEl } = makeGroup('CHROME OVERLAYS', 'default: on');
  addToggleRow(chromeGroup, 'data-toolbar', 'Toolbar', (checked) => {
    config.toolbar = checked;
  });
  addToggleRow(chromeGroup, 'data-viewcube', 'ViewCube', (checked) => {
    config.viewcube = checked;
  });
  addToggleRow(chromeGroup, 'data-home', 'Home button', (checked) => {
    config.home = checked;
  });
  addToggleRow(chromeGroup, 'data-hint', 'Hint bar', (checked) => {
    config.hint = checked;
  });
  addToggleRow(chromeGroup, 'data-show-title', 'Title badge', (checked) => {
    config.showTitle = checked;
  });

  // Group 4: Interactive features
  const { group: interactionGroup, metaEl: interactionMetaEl } = makeGroup(
    'EXPLODE & CALLOUTS',
    'default: off',
  );
  addToggleRow(interactionGroup, 'data-hover-explode', 'Hover explode', (checked) => {
    config.hoverExplode = checked;
  });
  addToggleRow(interactionGroup, 'data-callouts', 'Callouts', (checked) => {
    config.callouts = checked;
  });

  layout.append(stageCol, controlsCol);
  body.appendChild(layout);

  // Footer
  const footerMetaEl = createEl('span', 'studio-section-meta');
  foot.appendChild(footerMetaEl);

  const resetBtn = createEl('button', 'st-btn', 'Reset Defaults');
  resetBtn.type = 'button';
  resetBtn.setAttribute('data-action', 'widget-reset');
  resetBtn.addEventListener('click', () => {
    config = createDefaultWidgetEmbedConfig(defaultSpecUrl);
    updatePreviewAndSnippet();
  });

  const copyFootBtn = createEl('button', 'st-btn is-accent', 'Copy HTML');
  copyFootBtn.type = 'button';
  copyFootBtn.setAttribute('data-action', 'widget-copy-html-foot');

  const triggerCopy = (btn: HTMLButtonElement) => {
    const snippet = buildWidgetEmbedSnippet(config);
    void options.copyText(snippet).then(() => {
      btn.textContent = 'COPIED ✓';
      options.onCopied?.(snippet);
      setTimeout(() => {
        if (!disposed) {
          btn.textContent = 'Copy HTML';
        }
      }, 1500);
    });
  };
  copySnippetBtn.addEventListener('click', () => triggerCopy(copySnippetBtn));
  copyFootBtn.addEventListener('click', () => triggerCopy(copyFootBtn));

  footRight.append(resetBtn, copyFootBtn);

  function syncControlInputs(): void {
    const setChecked = (attr: string, val: boolean) => {
      const el = checkboxMap.get(attr);
      if (el) el.checked = val;
    };
    const setSelected = (attr: string, val: string) => {
      const el = selectMap.get(attr);
      if (el) el.value = val;
    };

    setChecked('data-minimal', config.minimal);
    setChecked('data-showcase', config.showcase);
    setChecked('data-toolbar', config.toolbar);
    setChecked('data-viewcube', config.viewcube);
    setChecked('data-home', config.home);
    setChecked('data-hint', config.hint);
    setChecked('data-show-title', config.showTitle);
    setChecked('data-hover-explode', config.hoverExplode);
    setChecked('data-callouts', config.callouts);

    setSelected('data-render', config.render);
    setSelected('data-tf', config.tf);
    setSelected('data-grid', config.grid);
    setSelected('data-camera', config.camera);
    setSelected('data-camera-view', config.cameraView);
    setSelected('data-wheel-zoom', config.wheelZoom);

    if (chromeMetaEl) {
      chromeMetaEl.textContent = config.minimal ? 'default: off (minimal)' : 'default: on';
    }
    if (interactionMetaEl) {
      interactionMetaEl.textContent = config.showcase ? 'default: on (showcase)' : 'default: off';
    }
  }

  function destroyViewer(): void {
    if (activeViewer) {
      activeViewer.destroy();
      activeViewer = null;
    }
    previewHostEl.innerHTML = '';
  }

  function remountViewer(): void {
    if (disposed) return;
    destroyViewer();
    const viewerEl = createEl('div', 'ribcage-rig-viewer');
    previewHostEl.appendChild(viewerEl);
    activeViewer = new RibcageRigViewer(
      viewerEl,
      buildViewerOptionsFromConfig(config, options.spec, currentTheme, options.baseUrl),
    );
  }

  function updateSnippetAndMeta(): void {
    const attrs = buildWidgetEmbedAttributes(config);
    const snippet = buildWidgetEmbedSnippet(config);
    snippetCodeEl.textContent = snippet;

    const nonDefaultCount = Math.max(0, attrs.length - 1);
    footerMetaEl.textContent =
      nonDefaultCount === 0
        ? 'all defaults · minimal embed snippet'
        : `${nonDefaultCount} non-default attribute${nonDefaultCount === 1 ? '' : 's'}`;

    const summaryParts = [
      config.minimal ? 'MINIMAL' : 'FULL',
      config.render.toUpperCase(),
      config.camera.toUpperCase(),
      config.cameraView.toUpperCase(),
    ];
    if (config.showcase) summaryParts.push('SHOWCASE');
    previewSummaryEl.textContent = summaryParts.join(' · ');
  }

  function updatePreviewAndSnippet(): void {
    syncControlInputs();
    updateSnippetAndMeta();
    remountViewer();
  }

  updatePreviewAndSnippet();

  return {
    setTheme(theme: ThemeMode): void {
      currentTheme = theme;
      activeViewer?.setTheme(theme);
    },
    getConfig(): WidgetEmbedConfig {
      return { ...config };
    },
    getSnippet(): string {
      return buildWidgetEmbedSnippet(config);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      destroyViewer();
    },
  };
}
