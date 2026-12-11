import { RibcageFlowGraph, type RibcageFlowGraphOptions } from '../flow/FlowGraph';
import { isWidgetMounted } from '../shared/dom';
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

export type MountedWidgetInstance = RibcageRigViewer | RibcageFlowGraph;

const mountedInstances = new WeakMap<HTMLElement, MountedWidgetInstance>();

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

function mountFlowElement(el: HTMLElement): RibcageFlowGraph {
  const existing = mountedInstances.get(el);
  if (existing instanceof RibcageFlowGraph) return existing;
  const instance = new RibcageFlowGraph(el);
  mountedInstances.set(el, instance);
  return instance;
}

export function mountAll(root: ParentNode = document): MountedWidgetInstance[] {
  const mounted: MountedWidgetInstance[] = [];

  if (root instanceof HTMLElement) {
    if (root.matches('.ribcage-rig-viewer') && !mountedInstances.has(root) && !isWidgetMounted(root)) {
      mounted.push(mountViewerElement(root));
    }
    if (root.matches('.ribcage-flow-graph') && !mountedInstances.has(root) && !isWidgetMounted(root)) {
      mounted.push(mountFlowElement(root));
    }
  }

  root.querySelectorAll<HTMLElement>('.ribcage-rig-viewer').forEach((el) => {
    if (!mountedInstances.has(el) && !isWidgetMounted(el)) {
      mounted.push(mountViewerElement(el));
    }
  });

  root.querySelectorAll<HTMLElement>('.ribcage-flow-graph').forEach((el) => {
    if (!mountedInstances.has(el) && !isWidgetMounted(el)) {
      mounted.push(mountFlowElement(el));
    }
  });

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
              .querySelectorAll<HTMLElement>('.ribcage-rig-viewer, .ribcage-flow-graph')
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
  RibcageFlowGraph,
  mountAll,
  getInstance,
  unmount,
  loadRigSpec,
  parseRigSpecJson,
  validateRigSpec,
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
  RibcageFlowGraphOptions,
  WheelZoomMode,
  RigRenderStyle,
  CameraProjectionMode,
  CameraViewAngles,
  CameraViewInput,
  CameraViewPreset,
  FloorGridStyle,
  TfVisibilityMode,
};
export {
  RibcageRigViewer,
  RibcageFlowGraph,
  DEFAULT_DRIVER_ENVS,
  parseCameraAttribute,
  parseCameraProjectionMode,
  parseCameraView,
  parseDriverEnvsAttribute,
};

if (typeof window !== 'undefined') {
  (window as unknown as { RibcageWidgets?: typeof RibcageWidgets }).RibcageWidgets =
    RibcageWidgets;
  startAutoMount();
}
