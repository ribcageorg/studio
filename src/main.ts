import type { ThemeMode } from './spec/types';
import { parseStudioTabs, parseStudioViewMode, RibcageStudioApp } from './studio/StudioApp';
import {
  parseCameraProjectionMode,
  parseFloorGridStyle,
  type GizmoMode,
} from './studio/StudioViewport';
import type { TfVisibilityMode } from './studio/tfTree';
import { parseRigRenderStyle } from './viewer/lineArt';
import './styles/tokens.css';
import './styles/widgets.css';
import './studio/studio.css';

const params = new URLSearchParams(window.location.search);

const rawTheme = params.get('theme')?.toLowerCase();
const initialTheme: ThemeMode = rawTheme === 'light' || rawTheme === 'white' ? 'light' : 'dark';
const initialView = parseStudioViewMode(params);
const initialGraphSampleId = params.get('graph');
const initialGraphUrl = params.get('graphUrl') ?? params.get('graph_url');

const rawExploded = params.get('exploded')?.toLowerCase();
const initialExploded = rawExploded === '1' || rawExploded === 'true';

const rawModal = params.get('modal')?.toLowerCase();
const initialModal =
  rawModal === 'python' ||
  rawModal === 'export' ||
  rawModal === 'urdf' ||
  rawModal === 'import' ||
  rawModal === 'widget' ||
  rawModal === 'save_as'
    ? rawModal
    : rawModal === 'embed'
      ? 'widget'
      : rawModal === 'save-as' || rawModal === 'saveas'
        ? 'save_as'
        : null;

const { leftTab: initialTab, rightTab: initialRightTab } = parseStudioTabs(params);

const rawGizmo = params.get('gizmo')?.toLowerCase();
const initialGizmo: GizmoMode = rawGizmo === 'rotate' ? 'rotate' : 'translate';

const rawSnapPreview = params.get('snapPreview')?.toLowerCase();
const initialSnapPreview = rawSnapPreview === '1' || rawSnapPreview === 'true';

const rawTf = params.get('tf')?.toLowerCase();
const initialTfMode: TfVisibilityMode =
  rawTf === 'all' || rawTf === 'off' ? rawTf : 'auto';

const rawTetherPreview = params.get('tetherPreview')?.toLowerCase();
const initialTetherPreview = rawTetherPreview === '1' || rawTetherPreview === 'true';

const initialRenderStyle =
  parseRigRenderStyle(params.get('render')) ??
  parseRigRenderStyle(params.get('style')) ??
  parseRigRenderStyle(params.get('renderStyle'));
const initialFloorGridStyle =
  parseFloorGridStyle(params.get('grid')) ??
  parseFloorGridStyle(params.get('floorGrid'));
const initialCameraProjection = parseCameraProjectionMode(
  params.get('camera') ?? params.get('projection'),
);

const rootEl = document.getElementById('studio-root');
if (rootEl) {
  const app = new RibcageStudioApp(rootEl, {
    initialTheme,
    initialView,
    initialGraphSampleId,
    initialGraphUrl,
    initialPreset: params.get('preset'),
    initialRigId: params.get('rig'),
    initialRigUrl: params.get('spec'),
    initialExploded,
    initialModal,
    initialTab,
    initialRightTab,
    initialGizmo,
    initialSelect: params.get('select'),
    initialSnapPreview,
    initialTfMode,
    initialTetherPreview,
    initialRenderStyle,
    initialFloorGridStyle,
    initialCameraProjection,
    initialHoverRig: params.get('hoverRig'),
    initialCatalogSearch: params.get('search'),
    initialCatalogCategory: params.get('category'),
    catalogUrl: params.get('catalog'),
  });
  (window as unknown as { __ribcageStudio?: RibcageStudioApp }).__ribcageStudio = app;
}
