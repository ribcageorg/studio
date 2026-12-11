import { isWidgetMounted } from '../shared/dom';
import {
  DATA_PALETTE_SIZE,
  colorForKey,
  colorForKeyHex,
  colorForKeyRgba,
  fnv1a32,
  getDataPalette,
} from '../shared/colors';
import {
  DEFAULT_DRIVER_ENVS,
  RibcageRigViewer,
  parseBoolAttribute,
  parseCameraAttribute,
  parseCameraProjectionMode,
  parseCameraView,
  parseDriverEnvsAttribute,
  parseFloorGridStyle,
  parseTfAttribute,
  parseWheelZoomMode,
  type CameraProjectionMode,
  type CameraViewAngles,
  type CameraViewInput,
  type CameraViewPreset,
  type FloorGridStyle,
  type RibcageRigViewerChromeOptions,
  type RibcageRigViewerOptions,
  type TfVisibilityMode,
  type WheelZoomMode,
} from './RigViewerEmbed';
import {
  RibcageTerminal,
  ansi256ToColor,
  ansiColorToCss,
  decodeLiteralAnsiEscapes,
  isDefaultAnsiStyle,
  normalizeEmbeddedTerminalText,
  parseAnsiSgr,
  parseTerminalThemeAttribute,
  renderAnsiToFragment,
  stripAnsi,
  type AnsiColor,
  type AnsiNamedColorIndex,
  type AnsiSpan,
  type AnsiStyle,
  type RibcageTerminalOptions,
  type TerminalThemeSetting,
} from './TerminalEmbed';
import {
  RibcageGraphViewer,
  parseGraphDirection,
  parseGraphThemePreference,
  type GraphSelection,
  type GraphThemePreference,
  type RibcageGraphViewerOptions,
} from './GraphViewerEmbed';
import {
  GraphSpecParseError,
  formatSchemaFields,
  formatSchemaShort,
  layoutGraph,
  parseGraphSpecJson,
  type GraphDirection,
  type GraphEdge,
  type GraphLayout,
  type GraphLayoutOptions,
  type GraphPort,
  type GraphRenderNode,
  type GraphSpecV1,
  type ParsedGraph,
} from '../graph';
import { parseRigRenderStyle, type RigRenderStyle } from '../viewer/lineArt';
import {
  computeFrameTransformsThree,
  rosPosToThree,
  rosRpyDegToThreeQuat,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
  threePosToRos,
  threeQuatToRosRpyDeg,
} from '../spec/coords';
import { loadRigSpec, parseRigSpecJson, validateRigSpec } from '../spec/loader';
import '../styles/widgets.css';

export type MountedWidgetInstance = RibcageRigViewer | RibcageTerminal | RibcageGraphViewer;

const mountedInstances = new WeakMap<HTMLElement, MountedWidgetInstance>();

function mountGraphViewerElement(el: HTMLElement): RibcageGraphViewer {
  const existing = mountedInstances.get(el);
  if (existing instanceof RibcageGraphViewer) return existing;
  const opts: RibcageGraphViewerOptions = {};
  const src = el.getAttribute('data-src')?.trim();
  if (src) opts.src = src;
  const theme = parseGraphThemePreference(el.getAttribute('data-theme'));
  if (theme) opts.theme = theme;
  const direction = parseGraphDirection(el.getAttribute('data-direction'));
  if (direction) opts.direction = direction;
  const title = el.getAttribute('data-title')?.trim();
  if (title) opts.title = title;
  const height = el.getAttribute('data-height')?.trim();
  if (height) opts.height = height;
  const compact = parseBoolAttribute(el.getAttribute('data-compact'));
  if (compact !== undefined) opts.compact = compact;
  const tf = parseBoolAttribute(el.getAttribute('data-tf'));
  if (tf !== undefined) opts.tf = tf;
  const instance = new RibcageGraphViewer(el, opts);
  mountedInstances.set(el, instance);
  return instance;
}

function mountViewerElement(el: HTMLElement): RibcageRigViewer {
  const existing = mountedInstances.get(el);
  if (existing instanceof RibcageRigViewer) return existing;
  const wheelZoom = parseWheelZoomMode(el.getAttribute('data-wheel-zoom'));
  const renderStyle =
    parseRigRenderStyle(el.getAttribute('data-render-style')) ??
    parseRigRenderStyle(el.getAttribute('data-render'));
  const tfMode = parseTfAttribute(el.getAttribute('data-tf'));
  const floorGridStyle = parseFloorGridStyle(el.getAttribute('data-grid'));
  const parsedCamera = parseCameraAttribute(el.getAttribute('data-camera'));
  const cameraProjection = parsedCamera.projection;
  const cameraView =
    parseCameraView(el.getAttribute('data-camera-view')) ??
    parseCameraView(el.getAttribute('data-view')) ??
    parseCameraView(el.getAttribute('data-pose')) ??
    parseCameraView(el.getAttribute('data-camera-angles')) ??
    parsedCamera.view;
  const minimal = parseBoolAttribute(el.getAttribute('data-minimal'));
  const showToolbar = parseBoolAttribute(el.getAttribute('data-toolbar'));
  const showViewCube =
    parseBoolAttribute(el.getAttribute('data-viewcube')) ??
    parseBoolAttribute(el.getAttribute('data-view-cube'));
  const showHome = parseBoolAttribute(el.getAttribute('data-home'));
  const showHint = parseBoolAttribute(el.getAttribute('data-hint'));
  const showTitle = parseBoolAttribute(el.getAttribute('data-show-title'));
  const title = el.getAttribute('data-title')?.trim();
  const studioUrl = el.getAttribute('data-studio-url')?.trim();
  const hoverExplode = parseBoolAttribute(el.getAttribute('data-hover-explode'));
  const callouts = parseBoolAttribute(el.getAttribute('data-callouts'));
  const showcase = parseBoolAttribute(el.getAttribute('data-showcase'));
  const driverEnvs = parseDriverEnvsAttribute(el.getAttribute('data-driver-envs'));
  const opts: RibcageRigViewerOptions = {};
  if (wheelZoom) opts.wheelZoom = wheelZoom;
  if (renderStyle) opts.renderStyle = renderStyle;
  if (tfMode) opts.tfMode = tfMode;
  if (floorGridStyle) opts.floorGridStyle = floorGridStyle;
  if (cameraProjection) opts.cameraProjection = cameraProjection;
  if (cameraView) opts.cameraView = cameraView;
  if (minimal !== undefined) opts.minimal = minimal;
  if (showToolbar !== undefined) opts.showToolbar = showToolbar;
  if (showViewCube !== undefined) opts.showViewCube = showViewCube;
  if (showHome !== undefined) opts.showHome = showHome;
  if (showHint !== undefined) opts.showHint = showHint;
  if (showTitle !== undefined) opts.showTitle = showTitle;
  if (title) opts.title = title;
  if (studioUrl) opts.studioUrl = studioUrl;
  if (hoverExplode !== undefined) opts.hoverExplode = hoverExplode;
  if (callouts !== undefined) opts.callouts = callouts;
  if (showcase !== undefined) opts.showcase = showcase;
  if (driverEnvs !== undefined) opts.driverEnvs = driverEnvs;
  const instance = new RibcageRigViewer(el, opts);
  mountedInstances.set(el, instance);
  return instance;
}

function mountTerminalElement(el: HTMLElement, opts?: RibcageTerminalOptions): RibcageTerminal {
  const existing = mountedInstances.get(el);
  if (existing instanceof RibcageTerminal) return existing;
  const instance = new RibcageTerminal(el, opts);
  mountedInstances.set(el, instance);
  return instance;
}

function readAttrFromCandidates(
  candidates: ReadonlyArray<HTMLElement | null | undefined>,
  name: string,
): string | undefined {
  for (const el of candidates) {
    const val = el?.getAttribute(name)?.trim();
    if (val) return val;
  }
  return undefined;
}

function resolveAnsiCodeOuterTarget(el: HTMLElement): {
  outer: HTMLElement;
  codeEl: HTMLElement;
} | null {
  if (el.closest('.ribcage-terminal') || mountedInstances.has(el) || isWidgetMounted(el)) {
    return null;
  }

  if (el.matches('code.language-ansi')) {
    const pre = el.closest('pre');
    if (!pre) return null;
    const parent = pre.parentElement;
    const isHighlightWrapper =
      parent instanceof HTMLDivElement &&
      (parent.classList.contains('highlight') || parent.classList.contains('language-ansi')) &&
      parent.querySelectorAll('pre').length === 1;
    const outer = isHighlightWrapper ? parent : pre;
    if (outer.closest('.ribcage-terminal') || mountedInstances.has(outer) || isWidgetMounted(outer)) {
      return null;
    }
    return { outer, codeEl: el };
  }

  if (el.matches('pre.language-ansi')) {
    const codeEl = el.querySelector<HTMLElement>('code') ?? el;
    const parent = el.parentElement;
    const isHighlightWrapper =
      parent instanceof HTMLDivElement &&
      (parent.classList.contains('highlight') || parent.classList.contains('language-ansi')) &&
      parent.querySelectorAll('pre').length === 1;
    const outer = isHighlightWrapper ? parent : el;
    if (outer.closest('.ribcage-terminal') || mountedInstances.has(outer) || isWidgetMounted(outer)) {
      return null;
    }
    return { outer, codeEl };
  }

  if (el.matches('.language-ansi')) {
    const codeEl =
      el.querySelector<HTMLElement>('pre code') ?? el.querySelector<HTMLElement>('pre');
    if (!codeEl) return null;
    return { outer: el, codeEl };
  }

  return null;
}

function upgradeAnsiCodeBlock(
  candidate: HTMLElement,
  upgradedOuters: WeakSet<HTMLElement>,
): RibcageTerminal | null {
  const resolved = resolveAnsiCodeOuterTarget(candidate);
  if (!resolved) return null;
  const { outer, codeEl } = resolved;
  if (upgradedOuters.has(outer)) return null;
  const preEl = codeEl.closest('pre');

  const rawText = normalizeEmbeddedTerminalText(codeEl.textContent ?? '');
  const unescapeRaw = readAttrFromCandidates([outer, preEl, codeEl], 'data-unescape');
  const shouldUnescape = unescapeRaw?.toLowerCase() !== 'false';
  const content = shouldUnescape ? decodeLiteralAnsiEscapes(rawText) : rawText;

  const filenameTitle = outer.querySelector<HTMLElement>('.filename')?.textContent?.trim();
  const title = readAttrFromCandidates([outer, preEl, codeEl], 'data-title') ?? filenameTitle;
  const command = readAttrFromCandidates([outer, preEl, codeEl], 'data-command');
  const themeAttr = readAttrFromCandidates([outer, preEl, codeEl], 'data-theme');
  const theme = parseTerminalThemeAttribute(themeAttr);

  const opts: RibcageTerminalOptions = {
    content,
    unescapeLiteralEscapes: false,
  };
  if (title) opts.title = title;
  if (command) opts.command = command;
  if (theme) opts.theme = theme;

  let hostEl: HTMLElement;
  if (outer.parentNode) {
    const doc = outer.ownerDocument ?? document;
    hostEl = doc.createElement('div');
    hostEl.className = 'ribcage-terminal';
    if (outer.id) hostEl.id = outer.id;
    if (title) hostEl.setAttribute('data-title', title);
    if (command) hostEl.setAttribute('data-command', command);
    if (themeAttr) hostEl.setAttribute('data-theme', themeAttr);
    outer.replaceWith(hostEl);
  } else if (outer.tagName === 'DIV') {
    outer.classList.add('ribcage-terminal');
    hostEl = outer;
  } else {
    return null;
  }

  upgradedOuters.add(outer);
  return mountTerminalElement(hostEl, opts);
}

export function mountAll(root: ParentNode = document): MountedWidgetInstance[] {
  const mounted: MountedWidgetInstance[] = [];

  if (root instanceof HTMLElement) {
    if (root.matches('.ribcage-rig-viewer') && !mountedInstances.has(root) && !isWidgetMounted(root)) {
      mounted.push(mountViewerElement(root));
    } else if (
      root.matches('.ribcage-terminal') &&
      !mountedInstances.has(root) &&
      !isWidgetMounted(root)
    ) {
      mounted.push(mountTerminalElement(root));
    } else if (
      root.matches('.ribcage-graph-viewer') &&
      !mountedInstances.has(root) &&
      !isWidgetMounted(root)
    ) {
      mounted.push(mountGraphViewerElement(root));
    }
  }

  root.querySelectorAll<HTMLElement>('.ribcage-rig-viewer').forEach((el) => {
    if (!mountedInstances.has(el) && !isWidgetMounted(el)) {
      mounted.push(mountViewerElement(el));
    }
  });

  root.querySelectorAll<HTMLElement>('.ribcage-terminal').forEach((el) => {
    if (!mountedInstances.has(el) && !isWidgetMounted(el)) {
      mounted.push(mountTerminalElement(el));
    }
  });

  root.querySelectorAll<HTMLElement>('.ribcage-graph-viewer').forEach((el) => {
    if (!mountedInstances.has(el) && !isWidgetMounted(el)) {
      mounted.push(mountGraphViewerElement(el));
    }
  });

  const ansiCandidates = new Set<HTMLElement>();
  if (
    root instanceof HTMLElement &&
    (root.matches('.language-ansi') || root.matches('pre.language-ansi'))
  ) {
    ansiCandidates.add(root);
  }
  root
    .querySelectorAll<HTMLElement>('.language-ansi, pre code.language-ansi')
    .forEach((el) => ansiCandidates.add(el));

  const upgradedOuters = new WeakSet<HTMLElement>();
  for (const candidate of ansiCandidates) {
    if (candidate !== root && !candidate.isConnected && root instanceof Node && !root.contains(candidate)) {
      continue;
    }
    const instance = upgradeAnsiCodeBlock(candidate, upgradedOuters);
    if (instance) {
      mounted.push(instance);
    }
  }

  return mounted;
}

export function getInstance(el: HTMLElement): MountedWidgetInstance | undefined {
  return mountedInstances.get(el);
}

export function unmount(el: HTMLElement): void {
  const existing = mountedInstances.get(el);
  if (existing) {
    existing.destroy();
    mountedInstances.delete(el);
  }
}

let observerStarted = false;

export function startAutoMount(): void {
  if (typeof document === 'undefined' || observerStarted) return;
  observerStarted = true;

  const init = () => {
    mountAll(document);
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node instanceof HTMLElement) {
            mountAll(node);
          }
        }
        for (const node of m.removedNodes) {
          if (node instanceof HTMLElement) {
            unmount(node);
            node
              .querySelectorAll<HTMLElement>('.ribcage-rig-viewer, .ribcage-terminal, .ribcage-graph-viewer')
              .forEach((child) => unmount(child));
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
}

export const RibcageWidgets = {
  RibcageRigViewer,
  RibcageTerminal,
  RibcageGraphViewer,
  parseAnsiSgr,
  stripAnsi,
  ansi256ToColor,
  ansiColorToCss,
  renderAnsiToFragment,
  parseTerminalThemeAttribute,
  mountAll,
  getInstance,
  unmount,
  loadRigSpec,
  parseRigSpecJson,
  validateRigSpec,
  parseGraphSpecJson,
  layoutGraph,
  formatSchemaShort,
  formatSchemaFields,
  GraphSpecParseError,
  DATA_PALETTE_SIZE,
  fnv1a32,
  getDataPalette,
  colorForKey,
  colorForKeyHex,
  colorForKeyRgba,
  coords: {
    rosPosToThree,
    threePosToRos,
    rosRpyDegToThreeQuat,
    threeQuatToRosRpyDeg,
    rosTransformToThreeMatrix,
    threeMatrixToRosTransform,
    computeFrameTransformsThree,
  },
};

export type {
  RibcageRigViewerOptions,
  RibcageRigViewerChromeOptions,
  RibcageGraphViewerOptions,
  GraphSelection,
  GraphThemePreference,
  GraphDirection,
  GraphSpecV1,
  ParsedGraph,
  GraphRenderNode,
  GraphPort,
  GraphEdge,
  GraphLayout,
  GraphLayoutOptions,
  WheelZoomMode,
  RigRenderStyle,
  CameraProjectionMode,
  CameraViewAngles,
  CameraViewInput,
  CameraViewPreset,
  FloorGridStyle,
  TfVisibilityMode,
  RibcageTerminalOptions,
  TerminalThemeSetting,
  AnsiColor,
  AnsiNamedColorIndex,
  AnsiSpan,
  AnsiStyle,
};
export {
  RibcageRigViewer,
  RibcageTerminal,
  RibcageGraphViewer,
  parseAnsiSgr,
  stripAnsi,
  ansi256ToColor,
  ansiColorToCss,
  isDefaultAnsiStyle,
  renderAnsiToFragment,
  parseTerminalThemeAttribute,
  DEFAULT_DRIVER_ENVS,
  parseCameraAttribute,
  parseCameraProjectionMode,
  parseCameraView,
  parseDriverEnvsAttribute,
  parseGraphDirection,
  parseGraphThemePreference,
  parseGraphSpecJson,
  layoutGraph,
  formatSchemaShort,
  formatSchemaFields,
  GraphSpecParseError,
  DATA_PALETTE_SIZE,
  fnv1a32,
  getDataPalette,
  colorForKey,
  colorForKeyHex,
  colorForKeyRgba,
};

if (typeof window !== 'undefined') {
  (window as unknown as { RibcageWidgets?: typeof RibcageWidgets }).RibcageWidgets =
    RibcageWidgets;
  startAutoMount();
}
