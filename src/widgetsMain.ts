import { RibcageFlowGraph } from './flow/FlowGraph';
import { applyThemeTokens } from './shared/theme';
import type { ThemeMode, WorldKey } from './spec/types';
import {
  RibcageRigViewer,
  parseBoolAttribute,
  parseCameraAttribute,
  parseCameraView,
  parseFloorGridStyle,
  parseTfAttribute,
} from './embed/RigViewerEmbed';
import { parseRigRenderStyle } from './viewer/lineArt';
import './styles/tokens.css';
import './demo.css';

const params = new URLSearchParams(window.location.search);

const rawTheme = params.get('theme')?.toLowerCase();
const initialTheme: ThemeMode = rawTheme === 'light' || rawTheme === 'white' ? 'light' : 'dark';

const rawWorld = params.get('world')?.toLowerCase();
const initialWorld: WorldKey =
  rawWorld === 'real' || rawWorld === 'replay' || rawWorld === 'mujoco' ? rawWorld : 'mujoco';

const rawExploded = params.get('exploded')?.toLowerCase();
const initialExploded = rawExploded === '1' || rawExploded === 'true';

const specUrl = params.get('spec') || './fixtures/go2_mid360.rig.json';
const initialMinimal = parseBoolAttribute(params.get('minimal'));
const initialShowToolbar = parseBoolAttribute(params.get('toolbar'));
const initialShowViewCube =
  parseBoolAttribute(params.get('viewcube')) ?? parseBoolAttribute(params.get('viewCube'));
const initialShowHome = parseBoolAttribute(params.get('home'));
const initialShowHint = parseBoolAttribute(params.get('hint'));
const initialShowTitle = parseBoolAttribute(params.get('showTitle'));
const initialRenderStyle =
  parseRigRenderStyle(params.get('render')) ??
  parseRigRenderStyle(params.get('renderStyle')) ??
  parseRigRenderStyle(params.get('style'));
const initialTfMode = parseTfAttribute(params.get('tf'));
const initialFloorGridStyle = parseFloorGridStyle(params.get('grid'));
const parsedCamera = parseCameraAttribute(params.get('camera'));
const initialCameraView =
  parseCameraView(params.get('cameraView')) ??
  parseCameraView(params.get('cameraAngles')) ??
  parsedCamera.view;

const viewerHost = document.getElementById('demo-rig-viewer');
const flowHost = document.getElementById('demo-flow-graph');
const globalThemeBtn = document.getElementById('demo-theme-toggle');

let viewer: RibcageRigViewer | null = null;
let flow: RibcageFlowGraph | null = null;
let syncingTheme = false;

function syncPageTheme(theme: ThemeMode): void {
  if (syncingTheme) return;
  syncingTheme = true;
  document.documentElement.setAttribute('data-theme', theme);
  applyThemeTokens(document.documentElement, theme);
  if (globalThemeBtn) {
    globalThemeBtn.textContent = theme === 'dark' ? 'SWITCH TO WHITE' : 'SWITCH TO DARK';
  }
  if (viewer && viewer.getTheme() !== theme) {
    viewer.setTheme(theme);
  }
  if (flow && flow.getTheme() !== theme) {
    flow.setTheme(theme);
  }
  syncingTheme = false;
}

document.documentElement.setAttribute('data-theme', initialTheme);
applyThemeTokens(document.documentElement, initialTheme);

if (viewerHost) {
  viewer = new RibcageRigViewer(viewerHost, {
    spec: specUrl,
    theme: initialTheme,
    world: initialWorld,
    height: 490,
    exploded: initialExploded,
    minimal: initialMinimal,
    showToolbar: initialShowToolbar,
    showViewCube: initialShowViewCube,
    showHome: initialShowHome,
    showHint: initialShowHint,
    showTitle: initialShowTitle,
    renderStyle: initialRenderStyle,
    tfMode: initialTfMode,
    floorGridStyle: initialFloorGridStyle,
    cameraProjection: parsedCamera.projection,
    cameraView: initialCameraView,
    onThemeChange: (nextTheme) => syncPageTheme(nextTheme),
  });
}

if (flowHost) {
  flow = new RibcageFlowGraph(flowHost, {
    spec: specUrl,
    theme: initialTheme,
    world: initialWorld,
    onThemeChange: (nextTheme) => syncPageTheme(nextTheme),
    onWorldChange: (nextWorld) => {
      viewer?.setWorld(nextWorld);
    },
  });
}

if (globalThemeBtn) {
  globalThemeBtn.textContent = initialTheme === 'dark' ? 'SWITCH TO WHITE' : 'SWITCH TO DARK';
  globalThemeBtn.addEventListener('click', () => {
    const current =
      document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    syncPageTheme(current === 'dark' ? 'light' : 'dark');
  });
}
