import { threeMatrixToRosTransform } from '../spec/coords';
import {
  loadRigSpec,
  parseRigSpecJson,
  resolveAssetUrl,
  serializeRigSpecJson,
  validateRigSpec,
} from '../spec/loader';
import type { RigFrame, RigMount, RigSpec, ThemeMode, Vec3, WorldKey } from '../spec/types';
import {
  applyMeshExportFormat,
  composeJoinedUrdfForSpec,
  type JoinedUrdfResult,
  type MeshExportFormat,
} from '../spec/urdfJoin';
import { bundleJoinedUrdfZip } from '../spec/zipWriter';
import { createEl } from '../shared/dom';
import { applyThemeTokens } from '../shared/theme';
import {
  BuildPersistenceController,
  computeRigSpecFingerprint,
  loadPersistedRigBuild,
  rehydratePersistedRigSpec,
  resolveApiTargetEntry,
} from './buildPersistence';
import {
  computeSavedRigFingerprint,
  computeSavedRigSummary,
  createSavedRig,
  deleteSavedRig,
  duplicateSavedRig,
  formatSavedRigTimestamp,
  getSavedRig,
  listSavedRigs,
  rehydrateSavedRig,
  renameSavedRig,
  suggestSaveAsName,
  updateSavedRig,
  type SavedRigRecord,
} from './savedRigs';
import {
  CatalogSpecLoader,
  computeCatalogCategoryPills,
  fetchStudioCatalog,
  filterCatalogEntries,
  formatBytes,
  formatCatalogEntryStats,
  formatCatalogEntryTierBadge,
  formatCatalogMakerDof,
  isAttachableCatalogEntry,
  isLazyCatalogEntry,
  isRemoteUrdfCatalogEntry,
  type CatalogEntry,
  type LoadedCatalog,
} from './catalog';
import { aggregateComposedContract } from './contract';
import {
  allocateNextFiducialTagId,
  clampFiducialSizeM,
  computeFiducialPlaqueDimensions,
  FIDUCIAL_FACE_PRESETS,
  getFiducialFamily,
  getFiducialSpec,
  listFiducialFamilies,
  matchFiducialFacePreset,
  MAX_FIDUCIAL_SIZE_M,
  MIN_FIDUCIAL_SIZE_M,
  type FiducialFacePresetId,
} from './fiducials';
import { GraphWorkspace, type GraphSourceState } from './GraphWorkspace';
import {
  cloneHistorySnapshot,
  StudioHistory,
  type StudioHistorySnapshot,
} from './history';
import { generateRigPythonCode, type PythonCodegenMode } from './pythonCodegen';
import {
  addCustomFrame,
  addCustomFrameAtPath,
  addOpticalFrameAtPath,
  attachSubRig,
  attachSubRigAtPath,
  composeDefaultGo2StartupRig,
  createFloorItem,
  DEFAULT_STARTUP_RIG_ENTRY_IDS,
  getAllConnectionPoints,
  getBaseLinks,
  getMountAtPath,
  getRigSpecAtPath,
  getSelectionMountPath,
  getSelectionRigPath,
  getValidParentsForFrame,
  normalizeCrossRigSelection,
  removeCustomFrameAtPath,
  removeFloorItem,
  removeMountAtPath,
  reparentMount,
  resolveActiveMountForSelection,
  resolveMountPlacement,
  resolveMountTargetAcrossRigs,
  rigPathKey,
  selectionsEqual,
  updateCustomFrameAtPath,
  updateFloorItem,
  updateMountAtPath,
  updateMountFiducialAtPath,
  type FloorItem,
  type StudioSelection,
} from './state';
import {
  parseRigRenderStyle,
  type RigRenderStyle,
} from '../viewer/lineArt';
import {
  DEFAULT_CAMERA_PROJECTION,
  DEFAULT_FLOOR_GRID_STYLE,
  normalizeFloorGridStyle,
  parseCameraProjectionMode,
  parseFloorGridStyle,
  STUDIO_CATALOG_MIME,
  StudioViewport,
  type CameraProjectionMode,
  type EditableStudioSelection,
  type FloorGridStyle,
  type GizmoMode,
} from './StudioViewport';
import {
  computeAncestorChain,
  formatQualifiedFrameLabel,
  makeFloorTfFrameId,
  makeTfFrameId,
  type TfVisibilityMode,
} from './tfTree';
import {
  mountWidgetPreviewModal,
  type WidgetPreviewModalController,
} from './widgetPreviewModal';

export type LeftTab = 'catalog' | 'saved';
export type RightTab = 'tf_edit' | 'tf_tree' | 'contract';
type ModalMode = 'import' | 'export' | 'urdf' | 'python' | 'widget' | 'save_as' | null;
export type StudioViewMode = 'rig' | 'graph';

const SAVED_DRAG_ID_PREFIX = 'saved:';

function isSavedDragId(dragId: string): boolean {
  return dragId.startsWith(SAVED_DRAG_ID_PREFIX) && dragId.length > SAVED_DRAG_ID_PREFIX.length;
}

function parseSavedDragId(dragId: string): string | null {
  return isSavedDragId(dragId) ? dragId.slice(SAVED_DRAG_ID_PREFIX.length) : null;
}

function makeSavedDragId(savedRigId: string): string {
  return `${SAVED_DRAG_ID_PREFIX}${savedRigId}`;
}

export function parseStudioRightTab(raw: string | null | undefined): RightTab | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'tf_edit' || normalized === 'tf-edit' || normalized === 'edit' || normalized === 'inspector') {
    return 'tf_edit';
  }
  if (
    normalized === 'tf_tree' ||
    normalized === 'tf-tree' ||
    normalized === 'tree' ||
    normalized === 'hierarchy'
  ) {
    return 'tf_tree';
  }
  if (normalized === 'contract' || normalized === 'drivers') {
    return 'contract';
  }
  return null;
}

export function parseStudioTabs(params: URLSearchParams): {
  leftTab: LeftTab;
  rightTab: RightTab;
} {
  const rawTab = params.get('tab')?.trim().toLowerCase();
  const explicitRight = parseStudioRightTab(
    params.get('rightTab') ?? params.get('right_tab'),
  );
  if (rawTab === 'saved') {
    return { leftTab: 'saved', rightTab: explicitRight ?? 'tf_edit' };
  }
  if (rawTab === 'hierarchy' || rawTab === 'tf_tree' || rawTab === 'tf-tree') {
    return { leftTab: 'catalog', rightTab: explicitRight ?? 'tf_tree' };
  }
  return { leftTab: 'catalog', rightTab: explicitRight ?? 'tf_edit' };
}

export function parseStudioViewMode(params: URLSearchParams): StudioViewMode {
  const rawView = params.get('view')?.trim().toLowerCase();
  if (rawView === 'graph' || rawView === 'graphs' || rawView === 'graph-viewer') {
    return 'graph';
  }
  if (rawView === 'rig' || rawView === 'rigs' || rawView === 'builder') {
    return 'rig';
  }
  const hasGraphParam = Boolean(
    params.get('graph')?.trim() ||
      params.get('graphUrl')?.trim() ||
      params.get('graph_url')?.trim(),
  );
  return hasGraphParam ? 'graph' : 'rig';
}

export interface StudioAppOptions {
  initialTheme?: ThemeMode;
  initialView?: StudioViewMode;
  initialGraphSampleId?: string | null;
  initialGraphUrl?: string | null;
  syncUrl?: boolean;
  initialSpec?: RigSpec | null;
  initialRigUrl?: string | null;
  initialPreset?: string | null;
  initialRigId?: string | null;
  initialExploded?: boolean;
  initialModal?: ModalMode;
  initialTab?: LeftTab | 'hierarchy';
  initialRightTab?: RightTab;
  initialGizmo?: GizmoMode;
  initialSelect?: string | null;
  initialSnapPreview?: boolean;
  initialTfMode?: TfVisibilityMode;
  initialTetherPreview?: boolean;
  initialRenderStyle?: RigRenderStyle;
  initialFloorGridStyle?: FloorGridStyle;
  initialCameraProjection?: CameraProjectionMode;
  initialHoverRig?: string | null;
  initialCatalogSearch?: string | null;
  initialCatalogCategory?: string | null;
  catalogUrl?: string | null;
  fetchImpl?: typeof fetch;
}

const BLANK_DRAG_GIF_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

let cachedBlankDragImage: HTMLImageElement | null = null;

export function getBlankDragImage(): HTMLImageElement | null {
  if (typeof document === 'undefined') return null;
  if (!cachedBlankDragImage) {
    const img = document.createElement('img');
    img.width = 1;
    img.height = 1;
    img.alt = '';
    img.src = BLANK_DRAG_GIF_DATA_URI;
    if (typeof img.decode === 'function') {
      void img.decode().catch(() => {});
    }
    cachedBlankDragImage = img;
  }
  return cachedBlankDragImage;
}

const CATALOG_DRAG_THRESHOLD_PX = 4;

interface ActivePointerCatalogDrag {
  dragId: string;
  entry?: CatalogEntry;
  savedRig?: SavedRigRecord;
  cardEl: HTMLElement;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  lastAltKey: boolean;
  activated: boolean;
}

export const DEFAULT_STUDIO_RENDER_STYLE: RigRenderStyle = 'cad';

const RENDER_STYLE_STORAGE_KEY = 'ribcage.studio.renderStyle';
const FLOOR_GRID_STYLE_STORAGE_KEY = 'ribcage.studio.floorGridStyle';
const CAMERA_PROJECTION_STORAGE_KEY = 'ribcage.studio.cameraProjection';

function loadSavedRenderStyle(): RigRenderStyle | undefined {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return undefined;
    return parseRigRenderStyle(window.localStorage.getItem(RENDER_STYLE_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function saveRenderStyle(style: RigRenderStyle): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(RENDER_STYLE_STORAGE_KEY, style);
  } catch {
    // Ignore storage quota / private-mode restrictions
  }
}

function loadSavedFloorGridStyle(): FloorGridStyle | undefined {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return undefined;
    return parseFloorGridStyle(window.localStorage.getItem(FLOOR_GRID_STYLE_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function saveFloorGridStyle(style: FloorGridStyle): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(FLOOR_GRID_STYLE_STORAGE_KEY, style);
  } catch {
    // Ignore storage restrictions
  }
}

function loadSavedCameraProjection(): CameraProjectionMode | undefined {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return undefined;
    return parseCameraProjectionMode(window.localStorage.getItem(CAMERA_PROJECTION_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function saveCameraProjection(mode: CameraProjectionMode): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(CAMERA_PROJECTION_STORAGE_KEY, mode);
  } catch {
    // Ignore storage restrictions
  }
}

const WORLD_LABELS: Record<string, string> = {
  mujoco: 'MuJoCo',
  real: 'Real HW',
  replay: 'Replay',
};

export class RibcageStudioApp {
  private readonly root: HTMLElement;
  private readonly options: StudioAppOptions;

  private theme: ThemeMode;
  private activeView: StudioViewMode;
  private rigBootstrapped = false;
  private graphWorkspace: GraphWorkspace | null = null;
  private leftTab: LeftTab;
  private rightTab: RightTab;
  private activeWorld: WorldKey = 'mujoco';
  private gizmoMode: GizmoMode;
  private readonly snapEnabled = true;
  private exploded: boolean;
  private renderStyle: RigRenderStyle;
  private floorGridStyle: FloorGridStyle;
  private cameraProjection: CameraProjectionMode;
  private modalMode: ModalMode = null;
  private pythonExportMode: PythonCodegenMode = 'class';
  private urdfExportFormat: MeshExportFormat = 'stl';
  private urdfModalSeq = 0;
  private exportMenuOpen = false;
  private activeWidgetModal: WidgetPreviewModalController | null = null;

  private catalog: LoadedCatalog | null = null;
  private spec: RigSpec | null = null;
  private floorItems: FloorItem[] = [];
  private selection: StudioSelection | null = null;
  private treeFilter = '';
  private collapsedTreeNodes = new Set<string>();
  private catalogSearchQuery = '';
  private catalogCategory = 'all';
  private activeDragCatalogId: string | null = null;
  private pointerCatalogDrag: ActivePointerCatalogDrag | null = null;
  private destroyed = false;
  private readonly catalogLoader: CatalogSpecLoader;
  private readonly buildPersistence: BuildPersistenceController;
  private savedRigs: SavedRigRecord[] = [];
  private activeSavedRigId: string | null = null;
  private activeSavedRigFingerprint: string | null = null;
  private renamingSavedRigId: string | null = null;
  private readonly savedRigPreviewCache = new Map<string, RigSpec>();
  private savedFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private saveJustCompleted = false;
  private restoreBannerText = '';
  private readonly loadingCatalogIds = new Map<
    string,
    { bannerText: string; cardLabel: string; loaded: number; total: number }
  >();
  private readonly catalogEntryErrors = new Map<string, string>();
  private baseLoadSeq = 0;
  private inspectorError: string | null = null;
  private toastTimer: number | null = null;
  private readonly history = new StudioHistory();
  private gizmoPreDragSnapshot: StudioHistorySnapshot | null = null;
  private numericPreEditSnapshot: StudioHistorySnapshot | null = null;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private exportMenuOutsideHandler: ((e: Event) => void) | null = null;
  private exportMenuResizeHandler: (() => void) | null = null;

  // DOM refs
  private toolbarEl!: HTMLElement;
  private rigViewTabBtnEl!: HTMLButtonElement;
  private graphViewTabBtnEl!: HTMLButtonElement;
  private rigBadgeEl!: HTMLElement;
  private graphBadgeEl!: HTMLElement;
  private rigCenterControlsEl!: HTMLElement;
  private graphCenterControlsEl!: HTMLElement;
  private graphCopyBtnEl!: HTMLButtonElement;
  private graphDownloadBtnEl!: HTMLButtonElement;
  private rigRightControlsEl!: HTMLElement;
  private undoBtnEl!: HTMLButtonElement;
  private redoBtnEl!: HTMLButtonElement;
  private translateBtnEl!: HTMLButtonElement;
  private rotateBtnEl!: HTMLButtonElement;
  private explodeBtnEl!: HTMLButtonElement;
  private saveBtnEl!: HTMLButtonElement;
  private saveBtnLabelEl!: HTMLElement;
  private saveBtnDirtyDotEl!: HTMLElement;
  private saveAsBtnEl!: HTMLButtonElement;
  private exportMenuBtnEl!: HTMLButtonElement;
  private exportMenuEl!: HTMLElement;
  private exportPythonBtnEl!: HTMLButtonElement;
  private exportUrdfBtnEl!: HTMLButtonElement;
  private exportJsonBtnEl!: HTMLButtonElement;
  private exportPngBtnEl!: HTMLButtonElement;
  private exportWidgetBtnEl!: HTMLButtonElement;
  private themeBtnEl!: HTMLButtonElement;
  private rigWorkspaceEl!: HTMLElement;
  private graphWorkspaceEl!: HTMLElement;
  private catalogTabBtnEl!: HTMLButtonElement;
  private savedTabBtnEl!: HTMLButtonElement;
  private savedTabCountEl!: HTMLElement;
  private leftBodyEl!: HTMLElement;
  private viewportHostEl!: HTMLElement;
  private statusBannerEl!: HTMLElement;
  private statusBannerTextEl!: HTMLElement;
  private tfEditTabBtnEl!: HTMLButtonElement;
  private tfTreeTabBtnEl!: HTMLButtonElement;
  private contractTabBtnEl!: HTMLButtonElement;
  private rightBodyEl!: HTMLElement;
  private modalRootEl!: HTMLElement;
  private toastEl!: HTMLElement;

  // Persistent Catalog tab DOM refs (keeps search <input> mounted across filter & load updates)
  private catalogPanelEl: HTMLElement | null = null;
  private catalogSearchInputEl: HTMLInputElement | null = null;
  private catalogSearchClearEl: HTMLButtonElement | null = null;
  private catalogPillsEl: HTMLElement | null = null;
  private catalogResultsEl: HTMLElement | null = null;

  // Live numeric inputs in inspector (updated directly during gizmo drag without rebuilding DOM)
  private numericInputs: {
    x?: HTMLInputElement;
    y?: HTMLInputElement;
    z?: HTMLInputElement;
    roll?: HTMLInputElement;
    pitch?: HTMLInputElement;
    yaw?: HTMLInputElement;
  } = {};
  private fiducialFaceButtons = new Map<FiducialFacePresetId, HTMLButtonElement>();

  private viewport!: StudioViewport;

  constructor(root: HTMLElement, options: StudioAppOptions = {}) {
    this.root = root;
    this.options = options;
    this.theme = options.initialTheme ?? 'dark';
    this.activeView =
      options.initialView ??
      (options.initialGraphSampleId?.trim() || options.initialGraphUrl?.trim() ? 'graph' : 'rig');
    if (options.initialTab === 'saved') {
      this.leftTab = 'saved';
      this.rightTab = options.initialRightTab ?? 'tf_edit';
    } else if (options.initialTab === 'hierarchy') {
      this.leftTab = 'catalog';
      this.rightTab = options.initialRightTab ?? 'tf_tree';
    } else {
      this.leftTab = 'catalog';
      this.rightTab = options.initialRightTab ?? 'tf_edit';
    }
    this.gizmoMode = options.initialGizmo ?? 'translate';
    this.exploded = Boolean(options.initialExploded);
    this.renderStyle =
      options.initialRenderStyle ?? loadSavedRenderStyle() ?? DEFAULT_STUDIO_RENDER_STYLE;
    this.floorGridStyle = normalizeFloorGridStyle(
      options.initialFloorGridStyle ?? loadSavedFloorGridStyle(),
      DEFAULT_FLOOR_GRID_STYLE,
    );
    this.cameraProjection =
      options.initialCameraProjection ?? loadSavedCameraProjection() ?? DEFAULT_CAMERA_PROJECTION;
    this.catalogSearchQuery = options.initialCatalogSearch?.trim() ?? '';
    this.catalogCategory = options.initialCatalogCategory?.trim().toLowerCase() || 'all';
    this.catalogLoader = new CatalogSpecLoader({ fetchImpl: options.fetchImpl });
    this.buildPersistence = new BuildPersistenceController({
      getBaseUrl: () => this.catalog?.baseUrl,
      getActiveSavedRigId: () => this.activeSavedRigId,
    });
    this.refreshSavedRigsFromStorage();

    this.applyTheme(this.theme);
    this.buildShell();
    this.bindGlobalShortcuts();
    this.applyWorkspaceViewState({ syncUrl: false });
  }

  private buildShell(): void {
    this.root.innerHTML = '';

    // 1. Top Toolbar
    const toolbar = createEl('header', 'studio-toolbar');
    this.toolbarEl = toolbar;

    const leftGroup = createEl('div', 'studio-toolbar-left');
    const brand = createEl('div', 'studio-brand');
    brand.append(
      createEl('span', 'studio-brand-mark'),
      createEl('span', 'studio-brand-name', 'RIBCAGE STUDIO'),
    );

    const viewSwitcher = createEl('div', 'studio-workspace-switcher');
    viewSwitcher.setAttribute('role', 'tablist');
    viewSwitcher.setAttribute('aria-label', 'Studio workspace');
    viewSwitcher.setAttribute('data-workspace-switcher', 'true');

    this.rigViewTabBtnEl = createEl('button', 'studio-workspace-tab', 'Rig Builder');
    this.rigViewTabBtnEl.type = 'button';
    this.rigViewTabBtnEl.setAttribute('role', 'tab');
    this.rigViewTabBtnEl.setAttribute('data-workspace-view', 'rig');
    this.rigViewTabBtnEl.addEventListener('click', () => this.setView('rig'));

    this.graphViewTabBtnEl = createEl('button', 'studio-workspace-tab', 'Graph Viewer');
    this.graphViewTabBtnEl.type = 'button';
    this.graphViewTabBtnEl.setAttribute('role', 'tab');
    this.graphViewTabBtnEl.setAttribute('data-workspace-view', 'graph');
    this.graphViewTabBtnEl.addEventListener('click', () => this.setView('graph'));

    viewSwitcher.append(this.rigViewTabBtnEl, this.graphViewTabBtnEl);

    this.rigBadgeEl = createEl('span', 'studio-rig-badge', 'LOADING…');
    this.graphBadgeEl = createEl('span', 'studio-rig-badge', 'GRAPH VIEWER');
    this.graphBadgeEl.setAttribute('data-graph-badge', 'true');
    this.graphBadgeEl.hidden = true;
    leftGroup.append(brand, viewSwitcher, this.rigBadgeEl, this.graphBadgeEl);

    const centerGroup = createEl('div', 'studio-toolbar-center');
    this.rigCenterControlsEl = createEl('div', 'studio-toolbar-mode-group');
    this.rigCenterControlsEl.setAttribute('data-toolbar-mode', 'rig');

    const historyGroup = createEl('div', 'studio-tool-group');
    this.undoBtnEl = createEl('button', 'st-btn', 'UNDO');
    this.undoBtnEl.type = 'button';
    this.undoBtnEl.title = 'Undo (Ctrl+Z)';
    this.undoBtnEl.setAttribute('data-action', 'undo');
    this.undoBtnEl.setAttribute('aria-label', 'Undo');
    this.undoBtnEl.addEventListener('click', () => {
      void this.handleUndo();
    });

    this.redoBtnEl = createEl('button', 'st-btn', 'REDO');
    this.redoBtnEl.type = 'button';
    this.redoBtnEl.title = 'Redo (Ctrl+Shift+Z)';
    this.redoBtnEl.setAttribute('data-action', 'redo');
    this.redoBtnEl.setAttribute('aria-label', 'Redo');
    this.redoBtnEl.addEventListener('click', () => {
      void this.handleRedo();
    });
    historyGroup.append(this.undoBtnEl, this.redoBtnEl);

    const gizmoGroup = createEl('div', 'studio-tool-group');
    this.translateBtnEl = createEl('button', 'st-btn', 'Translate (G)');
    this.translateBtnEl.type = 'button';
    this.translateBtnEl.addEventListener('click', () => this.setGizmoMode('translate'));

    this.rotateBtnEl = createEl('button', 'st-btn', 'Rotate (R)');
    this.rotateBtnEl.type = 'button';
    this.rotateBtnEl.addEventListener('click', () => this.setGizmoMode('rotate'));
    gizmoGroup.append(this.translateBtnEl, this.rotateBtnEl);

    this.explodeBtnEl = createEl('button', 'st-btn', 'Explode');
    this.explodeBtnEl.type = 'button';
    this.explodeBtnEl.addEventListener('click', () => this.setExploded(!this.exploded));

    const resetBtn = createEl('button', 'st-btn', 'Reset View');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => this.viewport.resetView());

    this.rigCenterControlsEl.append(
      historyGroup,
      createEl('span', 'studio-divider'),
      gizmoGroup,
      createEl('span', 'studio-divider'),
      this.explodeBtnEl,
      resetBtn,
    );

    this.graphCenterControlsEl = createEl('div', 'studio-toolbar-mode-group');
    this.graphCenterControlsEl.setAttribute('data-toolbar-mode', 'graph');
    this.graphCenterControlsEl.hidden = true;

    const graphOpenBtn = createEl('button', 'st-btn', 'Open JSON');
    graphOpenBtn.type = 'button';
    graphOpenBtn.setAttribute('data-action', 'graph-open-file');
    graphOpenBtn.title = 'Open a GraphSpec v1 .json file from disk';
    graphOpenBtn.addEventListener('click', () => {
      this.ensureGraphWorkspaceMounted().triggerOpenFile();
    });

    const graphPasteBtn = createEl('button', 'st-btn is-accent', 'Paste JSON');
    graphPasteBtn.type = 'button';
    graphPasteBtn.setAttribute('data-action', 'graph-paste-json');
    graphPasteBtn.title = 'Paste GraphSpec v1 JSON from g.export_ir_json()';
    graphPasteBtn.addEventListener('click', () => {
      this.ensureGraphWorkspaceMounted().openPasteModal();
    });

    this.graphCopyBtnEl = createEl('button', 'st-btn', 'Copy JSON');
    this.graphCopyBtnEl.type = 'button';
    this.graphCopyBtnEl.setAttribute('data-action', 'graph-copy-json');
    this.graphCopyBtnEl.title = 'Copy currently loaded GraphSpec v1 JSON';
    this.graphCopyBtnEl.addEventListener('click', () => {
      void this.ensureGraphWorkspaceMounted().copyCurrentJson();
    });

    this.graphDownloadBtnEl = createEl('button', 'st-btn', 'Download JSON');
    this.graphDownloadBtnEl.type = 'button';
    this.graphDownloadBtnEl.setAttribute('data-action', 'graph-download-json');
    this.graphDownloadBtnEl.title = 'Download currently loaded GraphSpec v1 JSON';
    this.graphDownloadBtnEl.addEventListener('click', () => {
      this.ensureGraphWorkspaceMounted().downloadCurrentJson();
    });

    this.graphCenterControlsEl.append(
      graphOpenBtn,
      graphPasteBtn,
      createEl('span', 'studio-divider'),
      this.graphCopyBtnEl,
      this.graphDownloadBtnEl,
    );

    centerGroup.append(this.rigCenterControlsEl, this.graphCenterControlsEl);

    const rightGroup = createEl('div', 'studio-toolbar-right');
    this.rigRightControlsEl = createEl('div', 'studio-toolbar-mode-group');
    this.rigRightControlsEl.setAttribute('data-toolbar-mode', 'rig');

    const importBtn = createEl('button', 'st-btn', 'Import .rig.json');
    importBtn.type = 'button';
    importBtn.setAttribute('data-action', 'import-rig');
    importBtn.addEventListener('click', () => this.openModal('import'));

    this.saveBtnEl = createEl('button', 'st-btn studio-save-btn');
    this.saveBtnEl.type = 'button';
    this.saveBtnEl.setAttribute('data-action', 'save-rig');
    this.saveBtnEl.title = 'Save rig to browser storage (Ctrl+S)';
    this.saveBtnDirtyDotEl = createEl('span', 'studio-dirty-dot');
    this.saveBtnDirtyDotEl.setAttribute('aria-hidden', 'true');
    this.saveBtnLabelEl = createEl('span', 'studio-save-btn-label', 'Save');
    this.saveBtnEl.append(this.saveBtnDirtyDotEl, this.saveBtnLabelEl);
    this.saveBtnEl.addEventListener('click', () => {
      this.commitPendingNumericEdit();
      this.handleSaveRig();
    });

    this.saveAsBtnEl = createEl('button', 'st-btn', 'Save As');
    this.saveAsBtnEl.type = 'button';
    this.saveAsBtnEl.setAttribute('data-action', 'save-as-rig');
    this.saveAsBtnEl.title = 'Save current rig as a new named entry in Saved';
    this.saveAsBtnEl.addEventListener('click', () => {
      this.commitPendingNumericEdit();
      this.openSaveAsModal();
    });

    const saveGroup = createEl('div', 'studio-tool-group');
    saveGroup.append(this.saveBtnEl, this.saveAsBtnEl);

    this.exportMenuBtnEl = createEl('button', 'st-btn is-accent studio-export-trigger', 'Export ▾');
    this.exportMenuBtnEl.type = 'button';
    this.exportMenuBtnEl.setAttribute('data-action', 'export-menu');
    this.exportMenuBtnEl.setAttribute('aria-haspopup', 'menu');
    this.exportMenuBtnEl.setAttribute('aria-expanded', 'false');
    this.exportMenuBtnEl.title =
      'Export rig as Python, URDF, JSON, PNG image, or embeddable HTML widget';
    this.exportMenuBtnEl.addEventListener('click', () => this.toggleExportMenu());

    const makeMenuItem = (
      action: string,
      label: string,
      badge: string,
      title: string,
      onClick: () => void,
    ): HTMLButtonElement => {
      const item = createEl('button', 'studio-dropdown-item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-action', action);
      item.title = title;
      item.append(
        createEl('span', 'studio-dropdown-item-label', label),
        createEl('span', 'studio-dropdown-item-meta', badge),
      );
      item.addEventListener('click', () => {
        this.closeExportMenu();
        onClick();
      });
      return item;
    };

    this.exportMenuEl = createEl('div', 'studio-dropdown-menu');
    this.exportMenuEl.setAttribute('role', 'menu');
    this.exportMenuEl.setAttribute('aria-label', 'Export options');
    this.exportMenuEl.setAttribute('data-export-menu', 'true');
    this.exportMenuEl.hidden = true;

    this.exportPythonBtnEl = makeMenuItem(
      'export-python',
      'Copy as Python',
      '.py',
      'Copy deterministic Ribcage Python rig builder code',
      () => this.openModal('python'),
    );
    this.exportUrdfBtnEl = makeMenuItem(
      'export-urdf',
      'Export URDF (.urdf / .zip)',
      'URDF',
      'Export physics-grade Joined URDF (.urdf or .zip with meshes)',
      () => this.openModal('urdf'),
    );
    this.exportJsonBtnEl = makeMenuItem(
      'export-json',
      'Export .rig.json',
      'JSON',
      'Inspect, copy, or download rig.spec.v1 JSON',
      () => this.openModal('export'),
    );
    const menuSep = createEl('div', 'studio-dropdown-sep');
    menuSep.setAttribute('role', 'separator');
    this.exportPngBtnEl = makeMenuItem(
      'export-png',
      'Export Image (PNG)',
      'PNG',
      'Download a clean high-resolution PNG of the current 3D view',
      () => {
        this.exportImagePng();
      },
    );
    this.exportWidgetBtnEl = makeMenuItem(
      'export-widget',
      'Embed Widget…',
      'HTML',
      'Preview and configure the embeddable RibcageRigViewer HTML widget',
      () => this.openModal('widget'),
    );

    this.exportMenuEl.append(
      this.exportPythonBtnEl,
      this.exportUrdfBtnEl,
      this.exportJsonBtnEl,
      menuSep,
      this.exportPngBtnEl,
      this.exportWidgetBtnEl,
    );

    this.rigRightControlsEl.append(
      importBtn,
      saveGroup,
      this.exportMenuBtnEl,
      createEl('span', 'studio-divider'),
    );

    this.themeBtnEl = createEl('button', 'st-btn');
    this.themeBtnEl.type = 'button';
    this.themeBtnEl.addEventListener('click', () =>
      this.setTheme(this.theme === 'dark' ? 'light' : 'dark', { syncUrl: true }),
    );

    rightGroup.append(this.rigRightControlsEl, this.themeBtnEl);

    toolbar.append(leftGroup, centerGroup, rightGroup);

    // 2. 3-Pane Workspace
    const workspace = createEl('div', 'studio-workspace');

    // Left Sidebar (Assets: Catalog | Saved)
    const leftPane = createEl('aside', 'studio-pane studio-pane-left');
    const leftTabs = createEl('div', 'studio-tabs');
    leftTabs.setAttribute('role', 'tablist');
    leftTabs.setAttribute('aria-label', 'Assets');
    this.catalogTabBtnEl = createEl('button', 'studio-tab', 'Catalog');
    this.catalogTabBtnEl.type = 'button';
    this.catalogTabBtnEl.setAttribute('role', 'tab');
    this.catalogTabBtnEl.setAttribute('data-left-tab', 'catalog');
    this.catalogTabBtnEl.addEventListener('click', () => this.setLeftTab('catalog'));

    this.savedTabBtnEl = createEl('button', 'studio-tab');
    this.savedTabBtnEl.type = 'button';
    this.savedTabBtnEl.setAttribute('role', 'tab');
    this.savedTabBtnEl.setAttribute('data-left-tab', 'saved');
    this.savedTabCountEl = createEl('span', 'studio-tab-count');
    this.savedTabCountEl.hidden = true;
    this.savedTabBtnEl.append(createEl('span', undefined, 'Saved'), this.savedTabCountEl);
    this.savedTabBtnEl.addEventListener('click', () => this.setLeftTab('saved'));

    leftTabs.append(this.catalogTabBtnEl, this.savedTabBtnEl);
    this.leftBodyEl = createEl('div', 'studio-pane-body');
    leftPane.append(leftTabs, this.leftBodyEl);

    // Center 3D Viewport
    const viewportWrap = createEl('main', 'studio-viewport-wrap');
    this.viewportHostEl = createEl('div', 'studio-viewport-stage');
    this.statusBannerEl = createEl('div', 'studio-status-banner');
    this.statusBannerEl.setAttribute('data-loading-banner', 'true');
    this.statusBannerEl.setAttribute('role', 'status');
    this.statusBannerEl.setAttribute('aria-live', 'polite');
    const statusDot = createEl('span', 'studio-status-dot');
    this.statusBannerTextEl = createEl('span', 'studio-status-banner-text');
    this.statusBannerEl.append(statusDot, this.statusBannerTextEl);
    viewportWrap.append(this.viewportHostEl, this.statusBannerEl);

    this.viewport = new StudioViewport(this.viewportHostEl, {
      theme: this.theme,
      exploded: this.exploded,
      gizmoMode: this.gizmoMode,
      snapEnabled: this.snapEnabled,
      tfMode: this.options.initialTfMode ?? 'auto',
      renderStyle: this.renderStyle,
      fetchImpl: this.options.fetchImpl,
      floorGridStyle: this.floorGridStyle,
      cameraProjection: this.cameraProjection,
      workspaceHidden: this.activeView !== 'rig',
      callbacks: {
        onSelect: (sel) => this.select(sel),
        onRenderStyleChange: (style) => {
          this.renderStyle = style;
          saveRenderStyle(style);
        },
        onFloorGridStyleChange: (style) => {
          this.floorGridStyle = style;
          saveFloorGridStyle(style);
        },
        onCameraProjectionChange: (mode) => {
          this.cameraProjection = mode;
          saveCameraProjection(mode);
        },
        onLiveTransformChange: (sel, xyz, rpyDeg) =>
          this.handleLiveViewportTransform(sel, xyz, rpyDeg),
        onTransformCommit: (sel, xyz, rpyDeg) =>
          this.handleCommitViewportTransform(sel, xyz, rpyDeg),
        onDropCatalogItem: (catalogId, parentFrame, dropOpts) => {
          const savedId = parseSavedDragId(catalogId);
          if (savedId) {
            void this.attachSavedRigById(savedId, parentFrame, dropOpts);
          } else {
            void this.attachCatalogEntryById(catalogId, parentFrame, dropOpts);
          }
        },
        onDropCatalogItemOnFloor: (catalogId, transform) => {
          const savedId = parseSavedDragId(catalogId);
          if (savedId) {
            void this.placeSavedRigOnFloor(savedId, transform);
          } else {
            void this.placeCatalogEntryOnFloor(catalogId, transform);
          }
        },
        onMoveFloorItem: (floorItemId, transform) => {
          this.handleMoveFloorItem(floorItemId, transform);
        },
        onAttachFloorItemToFrame: (floorItemId, targetRigPath, targetParentFrame, transform) => {
          void this.handleAttachFloorItemToFrame(
            floorItemId,
            targetRigPath,
            targetParentFrame,
            transform,
          );
        },
        onDeleteFloorItem: (floorItemId) => {
          void this.handleDeleteFloorItem(floorItemId);
        },
        onAddChildFrame: (rigPath, parentFrame) => {
          this.handleAddCustomFrame(parentFrame, rigPath, { focusInlineName: true });
        },
        onRenameCustomFrame: (rigPath, currentName, nextName) => {
          this.handleRenameCustomFrame(rigPath, currentName, nextName);
        },
        onDeleteCustomFrame: (rigPath, frameName) => {
          this.handleDeleteCustomFrame(frameName, rigPath);
        },
        onDeleteMount: (mountPath) => {
          const mountName = mountPath[mountPath.length - 1] ?? '';
          if (!mountName) return;
          void this.handleDeleteMount(mountName, mountPath);
        },
        onReparentMount: (sourceMountPath, targetRigPath, targetParentFrame, transform) => {
          void this.handleReparentMount(sourceMountPath, targetRigPath, targetParentFrame, transform);
        },
        onReparentCustomFrame: (rigPath, frameName, targetParentFrame) => {
          this.handleReparentCustomFrame(rigPath, frameName, targetParentFrame);
        },
        onConnectError: (message) => {
          this.showToast(message);
        },
        getActiveDragCatalogId: () => this.activeDragCatalogId,
        getActiveDragCatalogSpec: () => this.getActiveDragSpec(this.activeDragCatalogId),
        onCancelCatalogDrag: () => {
          this.endPointerCatalogDrag();
        },
        isModalOpen: () => this.modalMode !== null,
      },
    });

    // Right Sidebar (Current Rig: TF Edit | TF Tree | Contract)
    const rightPane = createEl('aside', 'studio-pane studio-pane-right');
    const rightHead = createEl('div', 'studio-tabs is-three');
    rightHead.setAttribute('role', 'tablist');
    rightHead.setAttribute('aria-label', 'Current Rig');

    this.tfEditTabBtnEl = createEl('button', 'studio-tab', 'TF Edit');
    this.tfEditTabBtnEl.type = 'button';
    this.tfEditTabBtnEl.setAttribute('role', 'tab');
    this.tfEditTabBtnEl.setAttribute('data-right-tab', 'tf_edit');
    this.tfEditTabBtnEl.addEventListener('click', () => this.setRightTab('tf_edit'));

    this.tfTreeTabBtnEl = createEl('button', 'studio-tab', 'TF Tree');
    this.tfTreeTabBtnEl.type = 'button';
    this.tfTreeTabBtnEl.setAttribute('role', 'tab');
    this.tfTreeTabBtnEl.setAttribute('data-right-tab', 'tf_tree');
    this.tfTreeTabBtnEl.addEventListener('click', () => this.setRightTab('tf_tree'));

    this.contractTabBtnEl = createEl('button', 'studio-tab', 'Contract');
    this.contractTabBtnEl.type = 'button';
    this.contractTabBtnEl.setAttribute('role', 'tab');
    this.contractTabBtnEl.setAttribute('data-right-tab', 'contract');
    this.contractTabBtnEl.addEventListener('click', () => this.setRightTab('contract'));

    rightHead.append(this.tfEditTabBtnEl, this.tfTreeTabBtnEl, this.contractTabBtnEl);
    this.rightBodyEl = createEl('div', 'studio-pane-body');
    rightPane.append(rightHead, this.rightBodyEl);

    workspace.append(leftPane, viewportWrap, rightPane);
    this.rigWorkspaceEl = workspace;

    this.graphWorkspaceEl = createEl('div', 'studio-graph-workspace');
    this.graphWorkspaceEl.hidden = true;

    // Modal & Toast containers
    this.modalRootEl = createEl('div');
    this.toastEl = createEl('div', 'studio-toast');

    this.root.append(
      toolbar,
      this.exportMenuEl,
      this.rigWorkspaceEl,
      this.graphWorkspaceEl,
      this.modalRootEl,
      this.toastEl,
    );
    this.syncToolbarButtons();
    getBlankDragImage();
  }

  private toggleExportMenu(): void {
    if (this.exportMenuOpen) {
      this.closeExportMenu();
    } else {
      this.openExportMenu();
    }
  }

  private openExportMenu(): void {
    if (this.exportMenuOpen) return;
    this.exportMenuOpen = true;
    this.exportMenuEl.hidden = false;
    this.exportMenuEl.classList.add('is-open');
    this.exportMenuBtnEl.setAttribute('aria-expanded', 'true');
    this.exportMenuBtnEl.classList.add('is-open');
    this.positionExportMenu();
  }

  private closeExportMenu(opts?: { restoreFocus?: boolean }): void {
    if (!this.exportMenuOpen) return;
    this.exportMenuOpen = false;
    this.exportMenuEl.hidden = true;
    this.exportMenuEl.classList.remove('is-open');
    this.exportMenuBtnEl.setAttribute('aria-expanded', 'false');
    this.exportMenuBtnEl.classList.remove('is-open');
    if (opts?.restoreFocus) {
      this.exportMenuBtnEl.focus();
    }
  }

  private positionExportMenu(): void {
    if (!this.exportMenuOpen) return;
    const btnRect = this.exportMenuBtnEl.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const top = Math.round(btnRect.bottom + 4);
    const right = Math.max(8, Math.round(vw - btnRect.right));
    this.exportMenuEl.style.top = `${top}px`;
    this.exportMenuEl.style.right = `${right}px`;
  }

  private bindGlobalShortcuts(): void {
    this.keydownHandler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );

      if (e.key === 'Escape') {
        if (this.activeView === 'graph') {
          if (this.graphWorkspace?.handleEscape()) {
            e.preventDefault();
          }
          return;
        }
        if (this.modalMode !== null) {
          e.preventDefault();
          this.closeModal();
          return;
        }
        if (this.exportMenuOpen) {
          e.preventDefault();
          this.closeExportMenu({ restoreFocus: true });
          return;
        }
        if (this.pointerCatalogDrag) {
          const wasActivated = this.pointerCatalogDrag.activated;
          this.cancelPointerCatalogDrag();
          if (wasActivated) {
            e.preventDefault();
            return;
          }
        }
        if (e.defaultPrevented) return;
        if (isTextInput) return;
        if (this.viewport.isWireConnectActive()) {
          e.preventDefault();
          this.viewport.cancelWireConnect();
          return;
        }
        if (this.selection !== null) {
          e.preventDefault();
          this.select(null);
        }
        return;
      }

      const lower = e.key.toLowerCase();

      // Save shortcut (Ctrl/Cmd+S) in Rig Builder mode — works even when an inspector input has focus
      if (
        this.activeView === 'rig' &&
        this.modalMode === null &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        lower === 's'
      ) {
        e.preventDefault();
        this.commitPendingNumericEdit();
        this.handleSaveRig();
        return;
      }

      if (isTextInput || this.modalMode !== null || this.activeView !== 'rig') return;

      // Undo / Redo shortcuts (#8067)
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (lower === 'z' && !e.shiftKey) {
          e.preventDefault();
          void this.handleUndo();
          return;
        }
        if ((lower === 'z' && e.shiftKey) || (lower === 'y' && !e.shiftKey)) {
          e.preventDefault();
          void this.handleRedo();
          return;
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // Delete / Backspace deletes selected floor item, mounted sub-rig, custom TF frame, or root rig (#8042)
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.selection && (this.spec || this.selection.kind === 'floor')) {
          e.preventDefault();
          void this.handleDeleteSelection();
        }
        return;
      }

      if (lower === 'g') {
        this.setGizmoMode('translate');
      } else if (lower === 'r') {
        this.setGizmoMode('rotate');
      } else if (lower === 'e') {
        this.setExploded(!this.exploded);
      } else if (lower === 'p') {
        const nextCam: CameraProjectionMode =
          this.viewport.getCameraProjection() === 'ortho' ? 'persp' : 'ortho';
        this.viewport.setCameraProjection(nextCam);
      } else if (lower === 't') {
        const cur = this.viewport.getTfMode();
        const next: TfVisibilityMode = cur === 'auto' ? 'all' : cur === 'all' ? 'off' : 'auto';
        this.viewport.setTfMode(next);
      } else if (lower === '0') {
        this.viewport.resetView();
      }
    };
    window.addEventListener('keydown', this.keydownHandler);

    this.exportMenuOutsideHandler = (e: Event) => {
      if (!this.exportMenuOpen) return;
      const target = e.target as Node | null;
      if (
        target &&
        (this.exportMenuEl.contains(target) || this.exportMenuBtnEl.contains(target))
      ) {
        return;
      }
      this.closeExportMenu();
    };
    document.addEventListener('pointerdown', this.exportMenuOutsideHandler, true);
    document.addEventListener('click', this.exportMenuOutsideHandler);

    this.exportMenuResizeHandler = () => {
      this.positionExportMenu();
    };
    window.addEventListener('resize', this.exportMenuResizeHandler);
    this.toolbarEl.addEventListener('scroll', this.exportMenuResizeHandler, { passive: true });
  }

  private async bootstrap(): Promise<void> {
    try {
      this.catalog = await fetchStudioCatalog({
        catalogUrl: this.options.catalogUrl,
        fetchImpl: this.options.fetchImpl,
      });
    } catch (err) {
      this.rigBadgeEl.textContent = 'CATALOG ERROR';
      this.leftBodyEl.innerHTML = `<div class="studio-error-note">${escapeHtml(
        err instanceof Error ? err.message : String(err),
      )}</div>`;
      return;
    }

    this.refreshSavedRigsFromStorage();
    this.renderLeftPane();

    // Determine initial rig load:
    // 1. Explicit overrides (`initialSpec`, `initialRigUrl` / `?spec=`, `initialPreset` / `?preset=`,
    //    `initialRigId` / `?rig=`, or local `ribcage studio <path>` target rig) take precedence
    //    and never clobber localStorage until the user edits.
    // 2. Otherwise restore the last persisted build from localStorage (with remote URDF re-hydration).
    // 3. Fall back to the composed Go2 + Go2Compute + Mid360 + ReSpeaker startup rig
    //    (or `go2_webrtc_mid360` -> first catalog entry when the catalog lacks any component).
    const loadDefaultStartupRig = async (): Promise<void> => {
      if (!this.catalog || this.destroyed) return;
      const go2Entry = this.catalog.entries.find(
        (e) => e.id === DEFAULT_STARTUP_RIG_ENTRY_IDS.base,
      );
      const computeEntry = this.catalog.entries.find(
        (e) => e.id === DEFAULT_STARTUP_RIG_ENTRY_IDS.compute,
      );
      const lidarEntry = this.catalog.entries.find(
        (e) => e.id === DEFAULT_STARTUP_RIG_ENTRY_IDS.lidar,
      );
      const respeakerEntry = this.catalog.entries.find(
        (e) => e.id === DEFAULT_STARTUP_RIG_ENTRY_IDS.respeaker,
      );

      if (go2Entry && computeEntry && lidarEntry && respeakerEntry) {
        const seq = ++this.baseLoadSeq;
        try {
          const [go2, compute, lidar, respeaker] = await Promise.all([
            this.catalogLoader.load(this.catalog, go2Entry),
            this.catalogLoader.load(this.catalog, computeEntry),
            this.catalogLoader.load(this.catalog, lidarEntry),
            this.catalogLoader.load(this.catalog, respeakerEntry),
          ]);
          if (seq !== this.baseLoadSeq || this.destroyed) {
            return;
          }
          this.spec = composeDefaultGo2StartupRig({ go2, compute, lidar, respeaker });
          this.setActiveSavedRig(null);
          this.inspectorError = null;
          this.selection = null;
          this.updateRigBadge();
          await this.viewport.setSpec(this.spec, {
            selection: this.selection,
            resetCamera: true,
          });
          if (seq !== this.baseLoadSeq || this.destroyed) {
            return;
          }
          this.renderLeftPane();
          this.renderRightPane();
          this.syncToolbarButtons();
          return;
        } catch {
          if (seq !== this.baseLoadSeq || this.destroyed) {
            return;
          }
          // Fall back cleanly if any component spec fails to load
        }
      }

      const defaultEntry =
        this.catalog.entries.find((e) => e.id === 'go2_webrtc_mid360') ??
        this.catalog.entries.find((e) => e.python_attr === 'go2_webrtc_mid360') ??
        this.catalog.entries[0];
      if (defaultEntry) {
        await this.loadCatalogEntryAsBase(defaultEntry, {
          silent: true,
          recordHistory: false,
          persist: false,
        });
      }
    };

    const preset = this.options.initialPreset?.trim().toLowerCase();
    const explicitRigId = this.options.initialRigId?.trim();
    const explicitRigUrl = this.options.initialRigUrl?.trim();
    const apiTargetEntry = resolveApiTargetEntry(this.catalog);

    if (this.options.initialSpec) {
      try {
        const validated = validateRigSpec(
          structuredClone(this.options.initialSpec),
          'rig',
          this.catalog.baseUrl,
        );
        await this.applyRestoredOrOverrideSpec(validated);
      } catch (err) {
        this.showToast(
          `Invalid initial spec: ${err instanceof Error ? err.message : String(err)}`,
          { variant: 'error', durationMs: 4500 },
        );
        await loadDefaultStartupRig();
      }
    } else if (explicitRigUrl) {
      try {
        let loadedSpec: RigSpec;
        if (explicitRigUrl.startsWith('{')) {
          loadedSpec = parseRigSpecJson(explicitRigUrl, this.catalog.baseUrl);
        } else {
          const resolvedUrl = resolveAssetUrl(explicitRigUrl, this.catalog.baseUrl);
          loadedSpec = (
            await loadRigSpec(resolvedUrl, {
              baseUrl: resolvedUrl,
              fetchImpl: this.options.fetchImpl,
            })
          ).spec;
        }
        await this.applyRestoredOrOverrideSpec(loadedSpec);
      } catch (err) {
        this.showToast(
          `Error loading spec "${explicitRigUrl}": ${err instanceof Error ? err.message : String(err)}`,
          { variant: 'error', durationMs: 4500 },
        );
        await loadDefaultStartupRig();
      }
    } else if (preset === 'go2_demo') {
      await this.loadGo2DemoComposition();
    } else if (preset) {
      const presetEntry =
        this.catalog.entries.find((e) => e.id.toLowerCase() === preset) ??
        this.catalog.entries.find((e) => e.python_attr?.toLowerCase() === preset);
      if (presetEntry) {
        await this.loadCatalogEntryAsBase(presetEntry, {
          silent: true,
          recordHistory: false,
          persist: false,
        });
      } else {
        await loadDefaultStartupRig();
      }
    } else if (explicitRigId) {
      const entry =
        this.catalog.entries.find((e) => e.id === explicitRigId) ??
        this.catalog.entries.find((e) => e.python_attr === explicitRigId) ??
        this.catalog.entries[0];
      if (entry) {
        await this.loadCatalogEntryAsBase(entry, {
          silent: true,
          recordHistory: false,
          persist: false,
        });
      }
    } else if (apiTargetEntry) {
      await this.loadCatalogEntryAsBase(apiTargetEntry, {
        silent: true,
        recordHistory: false,
        persist: false,
      });
    } else {
      const persisted = loadPersistedRigBuild({ baseUrl: this.catalog.baseUrl });
      if (persisted.status === 'ok') {
        try {
          const restoredActiveRecord = persisted.build.activeSavedRigId
            ? (this.savedRigs.find((r) => r.id === persisted.build.activeSavedRigId) ?? null)
            : null;
          const { warnings } = await this.applyRestoredOrOverrideSpec(persisted.build.spec, {
            showRestoreProgress: true,
            activeSavedRig: restoredActiveRecord,
          });
          if (!this.destroyed && this.spec) {
            if (warnings.length > 0) {
              const failedNames = warnings.map((w) => w.rigName).join(', ');
              this.showToast(
                `Restored last build: ${this.spec.name} (offline URDF unavailable: ${failedNames})`,
                { variant: 'error', durationMs: 4500 },
              );
            } else {
              this.showToast(`Restored last build: ${this.spec.name}`);
            }
          }
        } catch {
          await loadDefaultStartupRig();
        }
      } else {
        await loadDefaultStartupRig();
      }
    }
    if (this.destroyed) return;
    this.history.clear();
    this.syncToolbarButtons();

    if (this.options.initialSelect && this.spec) {
      const [kind, ...rest] = this.options.initialSelect.split(':');
      const rawTarget = rest.join(':').trim();
      if ((kind === 'link' || kind === 'frame' || kind === 'mount') && rawTarget) {
        const segments = rawTarget.split('/').filter(Boolean);
        if (kind === 'mount') {
          this.select({
            kind: 'mount',
            name: segments[segments.length - 1] ?? rawTarget,
            mountPath: segments,
          });
        } else if (segments.length > 1) {
          this.select({
            kind,
            name: segments[segments.length - 1]!,
            rigPath: segments.slice(0, -1),
          });
        } else {
          this.select({ kind, name: rawTarget });
        }
      }
    }

    if (this.options.initialExploded) {
      this.setExploded(true, { immediate: true });
    }

    if (this.options.initialSnapPreview) {
      const target =
        this.spec?.frames[0]?.name ??
        (this.spec?.links?.includes('front_camera') ? 'front_camera' : this.spec?.root_link);
      this.viewport.setSnapPreviewActive(true, target);
    }

    if (this.options.initialTetherPreview && this.spec) {
      const hostFrameName =
        this.spec.frames[0]?.name ??
        (this.spec.links?.includes('front_camera') ? 'front_camera' : this.spec.root_link);
      this.viewport.setTetherPreview({
        hostFrameName,
        hostRigPath: [],
        childRigLabel: 'mid360',
        childRootFrameName: 'mid360_base',
        offsetRos: [0.09, -0.075, 0.135],
        altKey: false,
      });
    }

    if (this.options.initialHoverRig !== undefined && this.options.initialHoverRig !== null && this.spec) {
      const raw = this.options.initialHoverRig.trim();
      const rigKey = raw === '' || raw.toLowerCase() === 'root' ? '' : raw;
      this.viewport.setHoveredRigKey(rigKey);
    }

    if (this.options.initialModal) {
      this.openModal(this.options.initialModal);
    }
  }

  private async fetchCatalogEntrySpecWithStatus(
    entry: CatalogEntry,
    opts?: { showBanner?: boolean },
  ): Promise<RigSpec> {
    if (!this.catalog) {
      throw new Error('Catalog not loaded');
    }
    this.catalogEntryErrors.delete(entry.id);
    if (this.catalogLoader.hasCached(entry.id)) {
      return this.catalogLoader.load(this.catalog, entry);
    }

    const wasLazy = isLazyCatalogEntry(entry);
    const isRemoteUrdf = isRemoteUrdfCatalogEntry(this.catalog, entry);
    const initialBannerMessage = isRemoteUrdf
      ? `Fetching ${entry.title} URDF…`
      : wasLazy
        ? `Fetching ${entry.title}…`
        : `Loading ${entry.title}…`;
    const initialCardLabel = isRemoteUrdf ? 'FETCHING URDF…' : 'LOADING…';
    const shouldShowBanner = opts?.showBanner !== false || wasLazy || isRemoteUrdf;

    const alreadyTracked = this.loadingCatalogIds.has(entry.id);
    if (!alreadyTracked) {
      this.loadingCatalogIds.set(entry.id, {
        bannerText: shouldShowBanner ? initialBannerMessage : '',
        cardLabel: initialCardLabel,
        loaded: 0,
        total: 0,
      });
      this.syncStatusBanner();
      this.refreshCatalogViewIfActive();
    }

    try {
      return await this.catalogLoader.load(this.catalog, entry, {
        onProgress: (loaded, total, label) => {
          const state = this.loadingCatalogIds.get(entry.id);
          if (!state) return;
          const cardLabel =
            total > 0 ? `MESHES ${loaded}/${total}…` : label || 'FETCHING URDF…';
          const bannerText =
            total > 0
              ? `Fetching ${entry.title} · Meshes ${loaded}/${total}${label ? ` (${label})` : ''}…`
              : `Fetching ${entry.title} URDF…`;
          state.cardLabel = cardLabel;
          state.loaded = loaded;
          state.total = total;
          if (shouldShowBanner) {
            state.bannerText = bannerText;
          }
          this.syncStatusBanner();
          this.updateCatalogCardLoadingProgress(entry.id, state);
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.catalogEntryErrors.set(entry.id, msg);
      throw err;
    } finally {
      if (!alreadyTracked) {
        this.loadingCatalogIds.delete(entry.id);
        this.syncStatusBanner();
        this.refreshCatalogViewIfActive();
      }
    }
  }

  private updateCatalogCardLoadingProgress(
    entryId: string,
    state: { cardLabel: string; loaded: number; total: number },
  ): void {
    if (!this.catalogResultsEl) return;
    const escapedId = entryId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const card = this.catalogResultsEl.querySelector<HTMLElement>(
      `[data-catalog-id="${escapedId}"]`,
    );
    if (!card) return;
    const statsEl = card.querySelector<HTMLElement>('.studio-catalog-stats.is-loading');
    if (statsEl) {
      statsEl.textContent = state.cardLabel;
    }
    const barFill = card.querySelector<HTMLElement>('.studio-catalog-progress-fill');
    if (barFill) {
      if (state.total > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((state.loaded / state.total) * 100)));
        barFill.style.width = `${pct}%`;
        barFill.classList.remove('is-indeterminate');
      } else {
        barFill.style.width = '35%';
        barFill.classList.add('is-indeterminate');
      }
    }
  }

  private syncStatusBanner(): void {
    let activeMessage = this.restoreBannerText;
    for (const state of this.loadingCatalogIds.values()) {
      if (state.bannerText) {
        activeMessage = state.bannerText;
      }
    }
    if (activeMessage) {
      this.statusBannerTextEl.textContent = activeMessage;
      this.statusBannerEl.classList.add('is-visible');
    } else {
      this.statusBannerEl.classList.remove('is-visible');
      this.statusBannerTextEl.textContent = '';
    }
  }

  private async applyRestoredOrOverrideSpec(
    rawSpec: RigSpec,
    opts?: {
      showRestoreProgress?: boolean;
      progressVerb?: string;
      recordHistory?: boolean;
      persist?: boolean;
      activeSavedRig?: SavedRigRecord | null;
    },
  ): Promise<{
    applied: boolean;
    warnings: Array<{ rigName: string; mountPath: string[]; reason: string }>;
  }> {
    const seq = ++this.baseLoadSeq;
    let rehydratedSpec = rawSpec;
    let warnings: Array<{ rigName: string; mountPath: string[]; reason: string }> = [];
    const progressVerb = opts?.progressVerb ?? 'Restoring';

    try {
      const rehydrated = await rehydratePersistedRigSpec(rawSpec, {
        catalog: this.catalog,
        catalogLoader: this.catalogLoader,
        fetchImpl: this.options.fetchImpl,
        onProgress: opts?.showRestoreProgress
          ? (rigName, loaded, total, label) => {
              if (this.destroyed) return;
              this.restoreBannerText =
                total > 0
                  ? `${progressVerb} ${rigName} (${loaded}/${total}) — ${label}`
                  : `${progressVerb} ${rigName} — ${label}`;
              this.syncStatusBanner();
            }
          : undefined,
      });
      rehydratedSpec = rehydrated.spec;
      warnings = rehydrated.warnings;
    } finally {
      if (this.restoreBannerText) {
        this.restoreBannerText = '';
        this.syncStatusBanner();
      }
    }

    if (this.destroyed || seq !== this.baseLoadSeq) {
      return { applied: false, warnings };
    }

    if (opts?.recordHistory) {
      this.recordHistoryCheckpoint();
    }
    this.spec = rehydratedSpec;
    this.setActiveSavedRig(opts?.activeSavedRig ?? null);
    if (opts?.persist) {
      this.buildPersistence.saveNow(this.spec);
    }
    this.selection = null;
    this.inspectorError = null;
    this.updateRigBadge();
    await this.viewport.setSpec(this.spec, {
      selection: this.selection,
      resetCamera: true,
    });
    if (this.destroyed || seq !== this.baseLoadSeq) {
      return { applied: false, warnings };
    }
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
    return { applied: true, warnings };
  }

  private async importRigSpec(parsed: RigSpec): Promise<void> {
    try {
      const { applied, warnings } = await this.applyRestoredOrOverrideSpec(parsed, {
        showRestoreProgress: true,
        progressVerb: 'Importing',
        recordHistory: true,
        persist: true,
      });
      if (!applied || this.destroyed || !this.spec) return;
      if (warnings.length > 0) {
        const failedNames = warnings.map((w) => w.rigName).join(', ');
        this.showToast(
          `Imported rig "${this.spec.name}" (offline URDF unavailable: ${failedNames})`,
          { variant: 'error', durationMs: 4500 },
        );
      } else {
        this.showToast(`Imported rig "${this.spec.name}"`);
      }
    } catch (err) {
      if (this.destroyed) return;
      this.showToast(
        `Error importing rig "${parsed.name}": ${err instanceof Error ? err.message : String(err)}`,
        { variant: 'error', durationMs: 4500 },
      );
    }
  }

  private async loadGo2DemoComposition(): Promise<void> {
    if (!this.catalog) return;
    const go2Entry = this.catalog.entries.find((e) => e.id === 'go2_webrtc');
    const midEntry = this.catalog.entries.find((e) => e.id === 'mid360');
    if (!go2Entry || !midEntry) {
      const fallback = this.catalog.entries[0];
      if (fallback) {
        await this.loadCatalogEntryAsBase(fallback, {
          silent: true,
          recordHistory: false,
          persist: false,
        });
      }
      return;
    }

    const [go2Spec, midSpec] = await Promise.all([
      this.catalogLoader.load(this.catalog, go2Entry),
      this.catalogLoader.load(this.catalog, midEntry),
    ]);

    const placement = resolveMountPlacement(go2Spec, midSpec, {
      isRootTarget: true,
      catalogMountHints: midEntry.mount_hints,
      catalogDefaultMountName: midEntry.default_mount_name,
    });

    const withFrame = addCustomFrame(go2Spec, {
      name: 'lidar_bracket',
      parent: placement.parent,
      xyz: placement.xyz,
      rpy_deg: [0, 0, 0],
    });

    const withLidar = attachSubRig(withFrame.spec, midSpec, {
      name: placement.mountName,
      parent: withFrame.frame.name,
      xyz: [0.0, 0.0, 0.015],
      rpy_deg: placement.rpy_deg,
    });

    this.spec = withLidar.spec;
    this.setActiveSavedRig(null);
    this.selection = null;
    this.inspectorError = null;
    this.updateRigBadge();
    await this.viewport.setSpec(this.spec, {
      selection: this.selection,
      resetCamera: true,
    });
    this.renderLeftPane();
    this.renderRightPane();
  }

  private async loadCatalogEntryAsBase(
    entry: CatalogEntry,
    opts?: { silent?: boolean; recordHistory?: boolean; persist?: boolean },
  ): Promise<void> {
    if (!this.catalog) return;
    const seq = ++this.baseLoadSeq;
    try {
      const loadedSpec = await this.fetchCatalogEntrySpecWithStatus(entry, {
        showBanner: !opts?.silent || isLazyCatalogEntry(entry),
      });
      if (seq !== this.baseLoadSeq || this.destroyed) {
        return;
      }
      if (opts?.recordHistory !== false) {
        this.recordHistoryCheckpoint();
      }
      this.spec = loadedSpec;
      this.setActiveSavedRig(null);
      if (opts?.persist !== false) {
        this.buildPersistence.saveNow(this.spec);
      }
      this.inspectorError = null;
      this.selection = null;
      this.updateRigBadge();
      await this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: true,
      });
      this.renderLeftPane();
      this.renderRightPane();
      this.syncToolbarButtons();
      if (!opts?.silent) {
        this.showToast(`Loaded ${entry.title}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Error loading ${entry.title}: ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private async attachCatalogEntryById(
    catalogId: string,
    parentFrame?: string,
    dropOptions?: { targetRigPath?: string[]; xyz?: Vec3; rpy_deg?: Vec3 },
  ): Promise<void> {
    if (!this.catalog) return;
    const entry = this.catalog.entries.find((e) => e.id === catalogId);
    if (!entry) return;

    // Dropping or attaching any rig onto an empty canvas loads it as the new root rig (#8042)
    if (!this.spec) {
      await this.loadCatalogEntryAsBase(entry);
      return;
    }

    try {
      const childSpec = await this.fetchCatalogEntrySpecWithStatus(entry);
      if (!this.spec) {
        await this.loadCatalogEntryAsBase(entry);
        return;
      }

      let fiducialDefaultMountName: string | undefined;
      let fiducialDefaultXyz: Vec3 | undefined;
      let fiducialDefaultRpy: Vec3 | undefined;
      if (childSpec.base.kind === 'fiducial') {
        const nextTagId = allocateNextFiducialTagId(this.spec, childSpec.base.family);
        const familyDef = getFiducialFamily(childSpec.base.family);
        const prefix = familyDef?.defaultMountPrefix ?? 'fiducial';
        fiducialDefaultMountName = `${prefix}_${nextTagId}`;
        childSpec.base = { ...childSpec.base, tag_id: nextTagId };
        childSpec.name = fiducialDefaultMountName;
        childSpec.default_mount_name = fiducialDefaultMountName;
        if (dropOptions?.xyz === undefined && dropOptions?.rpy_deg === undefined) {
          fiducialDefaultXyz = [0, 0, 0.14];
          fiducialDefaultRpy = [0, 0, -90];
        }
      }

      const hasExplicitDropTarget =
        Boolean(parentFrame) || dropOptions?.targetRigPath !== undefined;
      const sel = this.selection;
      const hasExplicitFrameSelection =
        !hasExplicitDropTarget &&
        sel !== null &&
        (sel.kind === 'frame' ||
          (sel.kind === 'link' &&
            ((sel.rigPath?.length ?? 0) > 0 || sel.name !== this.spec.root_link)));

      const { targetRigPath, placement } = resolveMountTargetAcrossRigs(this.spec, childSpec, {
        explicitRigPath: hasExplicitDropTarget
          ? (dropOptions?.targetRigPath ?? [])
          : hasExplicitFrameSelection
            ? [...(sel.rigPath ?? [])]
            : undefined,
        preferredParent: hasExplicitDropTarget
          ? parentFrame
          : hasExplicitFrameSelection
            ? sel.name
            : undefined,
        catalogMountHints: entry.mount_hints,
        catalogDefaultMountName: fiducialDefaultMountName ?? entry.default_mount_name,
        xyzOverride: dropOptions?.xyz ?? fiducialDefaultXyz,
        rpyOverride: dropOptions?.rpy_deg ?? fiducialDefaultRpy,
      });

      const { spec: nextSpec, mount, mountPath } = attachSubRigAtPath(
        this.spec,
        targetRigPath,
        childSpec,
        {
          name: placement.mountName,
          parent: placement.parent,
          xyz: placement.xyz,
          rpy_deg: placement.rpy_deg,
        },
      );

      this.recordHistoryCheckpoint();
      this.spec = nextSpec;
      this.buildPersistence.saveNow(this.spec);
      this.selection = { kind: 'mount', name: mount.name, mountPath };
      this.inspectorError = null;
      this.updateRigBadge();
      await this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: false,
      });
      this.renderLeftPane({ catalogDirty: false });
      this.renderRightPane();
      this.syncToolbarButtons();
      const targetQualified =
        targetRigPath.length > 0 ? `${targetRigPath.join('.')}.${mount.parent}` : mount.parent;
      this.showToast(`Attached ${mount.name} → ${targetQualified}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Attach failed (${entry.title}): ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private resolveAddFrameTarget(
    parentName?: string,
    rigPath?: string[],
  ): { rigPath: string[]; parent: string } | null {
    if (!this.spec) return null;
    const resolvedRigPath =
      rigPath ??
      (this.selection && (this.selection.kind === 'link' || this.selection.kind === 'frame')
        ? [...(this.selection.rigPath ?? [])]
        : []);
    const ownerRig = getRigSpecAtPath(this.spec, resolvedRigPath) ?? this.spec;
    const targetParent =
      parentName ??
      (this.selection && (this.selection.kind === 'link' || this.selection.kind === 'frame')
        ? this.selection.name
        : ownerRig.root_link);
    return { rigPath: resolvedRigPath, parent: targetParent };
  }

  private commitAddedFrame(
    nextSpec: RigSpec,
    frame: RigFrame,
    resolvedRigPath: string[],
    toastMessage: string,
    opts?: { focusInlineName?: boolean },
  ): void {
    this.recordHistoryCheckpoint();
    this.spec = nextSpec;
    this.buildPersistence.saveNow(this.spec);
    this.selection = {
      kind: 'frame',
      name: frame.name,
      ...(resolvedRigPath.length > 0 ? { rigPath: resolvedRigPath } : {}),
    };
    this.inspectorError = null;
    this.updateRigBadge();
    this.viewport.updateTransformsFromSpec(this.spec, this.selection);
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
    if (opts?.focusInlineName) {
      this.viewport.focusInlineFrameNameInput();
    }
    this.showToast(toastMessage);
  }

  private handleAddCustomFrame(
    parentName?: string,
    rigPath?: string[],
    opts?: { focusInlineName?: boolean },
  ): void {
    const target = this.resolveAddFrameTarget(parentName, rigPath);
    if (!target || !this.spec) return;

    const { spec: nextSpec, frame } = addCustomFrameAtPath(this.spec, target.rigPath, {
      name: `${target.parent}_mount`,
      parent: target.parent,
      xyz: [0, 0, 0.06],
      rpy_deg: [0, 0, 0],
    });
    this.commitAddedFrame(
      nextSpec,
      frame,
      target.rigPath,
      `Added TF frame ${frame.name} on ${frame.parent}`,
      opts,
    );
  }

  private handleAddOpticalFrame(parentName?: string, rigPath?: string[]): void {
    const target = this.resolveAddFrameTarget(parentName, rigPath);
    if (!target || !this.spec) return;

    const { spec: nextSpec, frame } = addOpticalFrameAtPath(this.spec, target.rigPath, {
      parent: target.parent,
    });
    this.commitAddedFrame(
      nextSpec,
      frame,
      target.rigPath,
      `Added optical TF frame ${frame.name} on ${frame.parent}`,
    );
  }

  private handleRenameCustomFrame(
    rigPath: string[],
    currentName: string,
    nextName: string,
  ): void {
    if (!this.spec) return;
    try {
      const res = updateCustomFrameAtPath(this.spec, rigPath, currentName, { name: nextName });
      this.recordHistoryCheckpoint();
      this.spec = res.spec;
      this.buildPersistence.saveNow(this.spec);
      this.selection = {
        kind: 'frame',
        name: res.frame.name,
        ...(rigPath.length > 0 ? { rigPath: [...rigPath] } : {}),
      };
      this.inspectorError = null;
      this.updateRigBadge();
      this.viewport.updateTransformsFromSpec(this.spec, this.selection);
      this.renderLeftPane();
      this.renderRightPane();
      this.syncToolbarButtons();
      this.showToast(`Renamed TF frame → ${res.frame.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.inspectorError = msg;
      this.showToast(msg);
      this.renderRightPane();
    }
  }

  private handleReparentCustomFrame(
    rigPath: string[],
    frameName: string,
    targetParentFrame: string,
  ): void {
    if (!this.spec) return;
    try {
      const res = updateCustomFrameAtPath(this.spec, rigPath, frameName, {
        parent: targetParentFrame,
      });
      this.recordHistoryCheckpoint();
      this.spec = res.spec;
      this.buildPersistence.saveNow(this.spec);
      this.inspectorError = null;
      this.viewport.updateTransformsFromSpec(this.spec, this.selection);
      this.renderLeftPane();
      this.renderRightPane();
      this.syncToolbarButtons();
      this.showToast(`Reparented ${frameName} → ${targetParentFrame}`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err));
    }
  }

  private handleDeleteCustomFrame(frameName: string, rigPath: string[] = []): void {
    if (!this.spec) return;
    const ownerRig = getRigSpecAtPath(this.spec, rigPath);
    const prev = ownerRig?.frames.find((f) => f.name === frameName);
    this.recordHistoryCheckpoint();
    this.spec = removeCustomFrameAtPath(this.spec, rigPath, frameName);
    this.buildPersistence.saveNow(this.spec);
    if (
      this.selection?.kind === 'frame' &&
      this.selection.name === frameName &&
      (this.selection.rigPath ?? []).join('/') === rigPath.join('/')
    ) {
      const nextOwner = getRigSpecAtPath(this.spec, rigPath);
      this.selection = {
        kind: 'link',
        name: prev?.parent ?? nextOwner?.root_link ?? this.spec.root_link,
        ...(rigPath.length > 0 ? { rigPath: [...rigPath] } : {}),
      };
    }
    this.inspectorError = null;
    this.updateRigBadge();
    this.viewport.updateTransformsFromSpec(this.spec, this.selection);
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
    this.showToast(`Removed TF frame ${frameName}`);
  }

  private async handleReparentMount(
    sourceMountPath: string[],
    targetRigPath: string[],
    targetParentFrame: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ): Promise<void> {
    if (!this.spec) return;
    try {
      const { spec: nextSpec, mount, mountPath } = reparentMount(
        this.spec,
        sourceMountPath,
        targetRigPath,
        targetParentFrame,
        transform,
      );
      this.recordHistoryCheckpoint();
      this.spec = nextSpec;
      this.buildPersistence.saveNow(this.spec);
      this.selection = { kind: 'mount', name: mount.name, mountPath };
      this.inspectorError = null;
      this.updateRigBadge();
      await this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: false,
      });
      this.renderLeftPane({ catalogDirty: false });
      this.renderRightPane();
      this.syncToolbarButtons();
      const targetQualified =
        targetRigPath.length > 0 ? `${targetRigPath.join('.')}.${mount.parent}` : mount.parent;
      this.showToast(`Mounted ${mount.name} → ${targetQualified}`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDeleteMount(mountName: string, mountPath?: string[]): Promise<void> {
    if (!this.spec) return;
    const resolvedPath = mountPath && mountPath.length > 0 ? mountPath : [mountName];
    const resolvedKey = resolvedPath.join('/');
    const isUnderDeleted = (path: readonly string[]): boolean => {
      const key = path.join('/');
      return key === resolvedKey || key.startsWith(`${resolvedKey}/`);
    };
    this.recordHistoryCheckpoint();
    this.spec = removeMountAtPath(this.spec, resolvedPath);
    this.buildPersistence.saveNow(this.spec);
    if (
      (this.selection?.kind === 'mount' &&
        isUnderDeleted(getSelectionMountPath(this.selection))) ||
      (this.selection &&
        (this.selection.kind === 'link' || this.selection.kind === 'frame') &&
        isUnderDeleted(this.selection.rigPath ?? []))
    ) {
      this.selection = null;
    }
    this.inspectorError = null;
    this.updateRigBadge();
    await this.viewport.setSpec(this.spec, {
      selection: this.selection,
      resetCamera: false,
    });
    this.renderLeftPane({ catalogDirty: false });
    this.renderRightPane();
    this.syncToolbarButtons();
    this.showToast(`Removed mount ${mountName}`);
  }

  private handleClearRootRig(): void {
    if (!this.spec) return;
    const removedName = this.spec.name;
    this.recordHistoryCheckpoint();
    this.spec = null;
    this.setActiveSavedRig(null);
    this.buildPersistence.clear();
    this.selection = null;
    this.inspectorError = null;
    this.viewport.clearSpec();
    this.updateRigBadge();
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
    this.showToast(
      this.floorItems.length > 0 ? `Removed ${removedName}` : `Removed ${removedName} — canvas empty`,
    );
  }

  private async placeCatalogEntryOnFloor(
    catalogId: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ): Promise<void> {
    if (!this.catalog) return;
    const entry = this.catalog.entries.find((e) => e.id === catalogId);
    if (!entry) return;

    if (!this.spec) {
      await this.loadCatalogEntryAsBase(entry);
      return;
    }

    try {
      const floorSpec = await this.fetchCatalogEntrySpecWithStatus(entry);
      if (this.destroyed) return;
      const newItem = createFloorItem(this.floorItems, floorSpec, {
        catalogId: entry.id,
        xyz: transform.xyz,
        rpy_deg: transform.rpy_deg,
      });
      this.recordHistoryCheckpoint();
      this.floorItems = [...this.floorItems, newItem];
      this.selection = { kind: 'floor', id: newItem.id, name: newItem.name };
      this.inspectorError = null;
      await this.viewport.setFloorItems(this.floorItems, { selection: this.selection });
      // Ensure exact floor seating once actual mesh bounds are computed
      const actualMinY = this.viewport.getFloorItemLocalMinY(newItem.id);
      const floorY = this.viewport.getFloorElevationY();
      const seatedZ = Math.round((floorY - actualMinY) * 1e5) / 1e5;
      if (Math.abs(newItem.xyz[2] - seatedZ) > 1e-4) {
        this.floorItems = updateFloorItem(this.floorItems, newItem.id, {
          xyz: [newItem.xyz[0], newItem.xyz[1], seatedZ],
        });
        this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
      }
      this.renderLeftPane();
      this.renderRightPane();
      this.syncToolbarButtons();
      this.showToast(`Placed ${newItem.name} on floor (unattached)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Floor placement failed (${entry.title}): ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private handleMoveFloorItem(
    floorItemId: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ): void {
    const existing = this.floorItems.find((it) => it.id === floorItemId);
    if (!existing) return;
    this.recordHistoryCheckpoint();
    this.floorItems = updateFloorItem(this.floorItems, floorItemId, transform);
    this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
  }

  private async handleAttachFloorItemToFrame(
    floorItemId: string,
    targetRigPath: string[],
    targetParentFrame: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ): Promise<void> {
    if (!this.spec) return;
    const item = this.floorItems.find((it) => it.id === floorItemId);
    if (!item) return;

    this.recordHistoryCheckpoint();
    const { spec: nextSpec, mount, mountPath } = attachSubRigAtPath(
      this.spec,
      targetRigPath,
      item.spec,
      {
        name: item.name,
        parent: targetParentFrame,
        xyz: transform.xyz,
        rpy_deg: transform.rpy_deg,
      },
    );
    this.spec = nextSpec;
    this.floorItems = removeFloorItem(this.floorItems, floorItemId);
    this.buildPersistence.saveNow(this.spec);
    this.selection = { kind: 'mount', name: mount.name, mountPath };
    this.inspectorError = null;
    this.updateRigBadge();
    await this.viewport.setFloorItems(this.floorItems, { selection: this.selection });
    await this.viewport.setSpec(this.spec, {
      selection: this.selection,
      resetCamera: false,
    });
    this.renderLeftPane({ catalogDirty: false });
    this.renderRightPane();
    this.syncToolbarButtons();
    const targetQualified =
      targetRigPath.length > 0 ? `${targetRigPath.join('.')}.${mount.parent}` : mount.parent;
    this.showToast(`Attached ${mount.name} → ${targetQualified}`);
  }

  private async handleDeleteFloorItem(floorItemId: string): Promise<void> {
    const existing = this.floorItems.find((it) => it.id === floorItemId);
    if (!existing) return;
    this.recordHistoryCheckpoint();
    this.floorItems = removeFloorItem(this.floorItems, floorItemId);
    if (this.selection?.kind === 'floor' && this.selection.id === floorItemId) {
      this.selection = null;
    }
    this.inspectorError = null;
    await this.viewport.setFloorItems(this.floorItems, { selection: this.selection });
    this.renderLeftPane();
    this.renderRightPane();
    this.syncToolbarButtons();
    this.showToast(`Removed ${existing.name} from floor`);
  }

  private handleSeatFloorItemOnFloor(floorItemId: string): void {
    const existing = this.floorItems.find((it) => it.id === floorItemId);
    if (!existing) return;
    const minY = this.viewport.getFloorItemLocalMinY(floorItemId);
    const floorY = this.viewport.getFloorElevationY();
    const seatedZ = Math.round((floorY - minY) * 1e5) / 1e5;
    this.recordHistoryCheckpoint();
    this.floorItems = updateFloorItem(this.floorItems, floorItemId, {
      xyz: [existing.xyz[0], existing.xyz[1], seatedZ],
      rpy_deg: [0, 0, existing.rpy_deg[2]],
    });
    this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
    this.renderRightPane();
    this.syncToolbarButtons();
  }

  private async handleDeleteSelection(): Promise<void> {
    if (!this.selection) return;
    const sel = this.selection;
    if (sel.kind === 'floor') {
      await this.handleDeleteFloorItem(sel.id);
      return;
    }
    if (!this.spec) return;
    if (sel.kind === 'mount') {
      await this.handleDeleteMount(sel.name, getSelectionMountPath(sel));
      return;
    }
    if (sel.kind === 'frame') {
      this.handleDeleteCustomFrame(sel.name, sel.rigPath ?? []);
      return;
    }
    // sel.kind === 'link': mounted sub-rig link deletes that sub-rig; root link clears root rig
    const rigPath = sel.rigPath ?? [];
    if (rigPath.length > 0) {
      await this.handleDeleteMount(rigPath[rigPath.length - 1]!, [...rigPath]);
      return;
    }
    this.handleClearRootRig();
  }

  private currentSnapshot(): StudioHistorySnapshot {
    return cloneHistorySnapshot({
      spec: this.spec,
      selection: this.selection,
      floorItems: this.floorItems,
    });
  }

  private recordHistoryCheckpoint(snapshot?: StudioHistorySnapshot): void {
    this.commitPendingNumericEdit();
    this.gizmoPreDragSnapshot = null;
    this.history.push(snapshot ?? this.currentSnapshot());
  }

  private commitPendingNumericEdit(): void {
    if (!this.numericPreEditSnapshot) return;
    const snap = this.numericPreEditSnapshot;
    this.numericPreEditSnapshot = null;
    this.history.push(snap);
    this.buildPersistence.flush();
    this.syncToolbarButtons();
  }

  public async handleUndo(): Promise<boolean> {
    this.commitPendingNumericEdit();
    this.gizmoPreDragSnapshot = null;
    const prev = this.history.undo(this.currentSnapshot());
    if (!prev) return false;
    await this.restoreHistorySnapshot(prev);
    this.showToast('Undo');
    return true;
  }

  public async handleRedo(): Promise<boolean> {
    this.commitPendingNumericEdit();
    this.gizmoPreDragSnapshot = null;
    const next = this.history.redo(this.currentSnapshot());
    if (!next) return false;
    await this.restoreHistorySnapshot(next);
    this.showToast('Redo');
    return true;
  }

  private async restoreHistorySnapshot(snapshot: StudioHistorySnapshot): Promise<void> {
    const prevSpec = this.spec;
    const prevFloorIds = this.floorItems
      .map((it) => `${it.id}:${it.spec.name}:${it.catalogId ?? ''}`)
      .join(',');
    const wasEmpty = prevSpec === null;
    this.spec = snapshot.spec ? structuredClone(snapshot.spec) : null;
    this.floorItems = snapshot.floorItems ? structuredClone(snapshot.floorItems) : [];
    const nextFloorIds = this.floorItems
      .map((it) => `${it.id}:${it.spec.name}:${it.catalogId ?? ''}`)
      .join(',');
    this.buildPersistence.saveNow(this.spec);
    this.selection = snapshot.selection ? cloneHistorySnapshot(snapshot).selection : null;
    this.inspectorError = null;
    this.updateRigBadge();

    if (prevFloorIds !== nextFloorIds) {
      await this.viewport.setFloorItems(this.floorItems, { selection: this.selection });
    } else {
      this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
    }

    if (!this.spec) {
      this.viewport.clearSpec();
    } else if (prevSpec && computeSpecTopologyKey(prevSpec) === computeSpecTopologyKey(this.spec)) {
      this.viewport.updateTransformsFromSpec(this.spec, this.selection);
    } else {
      await this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: wasEmpty,
      });
    }

    this.renderLeftPane({ catalogDirty: false });
    this.renderRightPane();
    this.syncToolbarButtons();
  }

  public canUndo(): boolean {
    return this.history.canUndo || this.numericPreEditSnapshot !== null;
  }

  public canRedo(): boolean {
    return this.history.canRedo;
  }

  public getSelection(): StudioSelection | null {
    return this.selection;
  }

  private select(selection: StudioSelection | null): void {
    this.commitPendingNumericEdit();
    const normalized = normalizeCrossRigSelection(this.spec, selection);
    this.selection = normalized;
    this.inspectorError = null;
    this.viewport.setSelection(normalized);
    this.renderRightPane();
  }

  public getRenderStyle(): RigRenderStyle {
    return this.renderStyle;
  }

  public setRenderStyle(style: RigRenderStyle): void {
    this.renderStyle = style;
    saveRenderStyle(style);
    this.viewport?.setRenderStyle(style);
  }

  public getFloorGridStyle(): FloorGridStyle {
    return this.floorGridStyle;
  }

  public setFloorGridStyle(style: FloorGridStyle): void {
    const next = normalizeFloorGridStyle(style, DEFAULT_FLOOR_GRID_STYLE);
    this.floorGridStyle = next;
    saveFloorGridStyle(next);
    this.viewport?.setFloorGridStyle(next);
  }

  public getCameraProjection(): CameraProjectionMode {
    return this.cameraProjection;
  }

  public setCameraProjection(mode: CameraProjectionMode): void {
    this.cameraProjection = mode;
    saveCameraProjection(mode);
    this.viewport?.setCameraProjection(mode);
  }

  public getFloorItems(): readonly FloorItem[] {
    return this.floorItems;
  }

  private handleLiveViewportTransform(
    sel: EditableStudioSelection,
    xyz: Vec3,
    rpyDeg: Vec3,
  ): void {
    if (!this.gizmoPreDragSnapshot) {
      this.commitPendingNumericEdit();
      this.gizmoPreDragSnapshot = this.currentSnapshot();
    }
    try {
      if (sel.kind === 'floor') {
        this.floorItems = updateFloorItem(this.floorItems, sel.id, {
          xyz,
          rpy_deg: rpyDeg,
        });
      } else {
        if (!this.spec) return;
        if (sel.kind === 'frame') {
          this.spec = updateCustomFrameAtPath(this.spec, sel.rigPath ?? [], sel.name, {
            xyz,
            rpy_deg: rpyDeg,
          }).spec;
        } else {
          this.spec = updateMountAtPath(this.spec, getSelectionMountPath(sel), {
            xyz,
            rpy_deg: rpyDeg,
          }).spec;
        }
      }
    } catch {
      return;
    }

    // Update numeric input boxes directly at 60fps without recreating DOM nodes
    if (this.numericInputs.x) this.numericInputs.x.value = formatCoord(xyz[0], 4);
    if (this.numericInputs.y) this.numericInputs.y.value = formatCoord(xyz[1], 4);
    if (this.numericInputs.z) this.numericInputs.z.value = formatCoord(xyz[2], 4);
    if (this.numericInputs.roll) this.numericInputs.roll.value = formatCoord(rpyDeg[0], 2);
    if (this.numericInputs.pitch) this.numericInputs.pitch.value = formatCoord(rpyDeg[1], 2);
    if (this.numericInputs.yaw) this.numericInputs.yaw.value = formatCoord(rpyDeg[2], 2);
    this.syncFiducialFacePresetButtons(rpyDeg);
    if (this.spec && sel.kind !== 'floor') {
      this.buildPersistence.scheduleSave(this.spec);
      this.updateRigBadge();
      this.syncToolbarButtons();
    }
  }

  private handleCommitViewportTransform(
    sel: EditableStudioSelection,
    xyz: Vec3,
    rpyDeg: Vec3,
  ): void {
    this.handleLiveViewportTransform(sel, xyz, rpyDeg);
    if (sel.kind === 'floor') {
      this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
    }
    if (this.gizmoPreDragSnapshot) {
      this.history.push(this.gizmoPreDragSnapshot);
      this.gizmoPreDragSnapshot = null;
    }
    if (this.spec && sel.kind !== 'floor') {
      this.buildPersistence.saveNow(this.spec);
    }
    this.updateRigBadge();
    this.syncToolbarButtons();
    if (this.leftTab === 'saved') {
      this.renderLeftPane();
    }
  }

  private applyTheme(theme: ThemeMode): void {
    this.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    applyThemeTokens(document.documentElement, theme);
    applyThemeTokens(this.root, theme);
    if (this.themeBtnEl) {
      this.themeBtnEl.textContent = theme === 'dark' ? 'WHITE MODE' : 'DARK MODE';
    }
    this.viewport?.setTheme(theme);
    this.activeWidgetModal?.setTheme(theme);
    this.graphWorkspace?.setTheme(theme);
  }

  public setTheme(theme: ThemeMode, opts?: { syncUrl?: boolean }): void {
    this.applyTheme(theme);
    if (opts?.syncUrl) {
      this.syncUrlQueryParams({ includeTheme: true });
    }
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public getView(): StudioViewMode {
    return this.activeView;
  }

  public getGraphWorkspace(): GraphWorkspace | null {
    return this.graphWorkspace;
  }

  public setView(view: StudioViewMode, opts?: { syncUrl?: boolean }): void {
    if (this.destroyed) return;
    const prev = this.activeView;
    if (prev !== view) {
      if (prev === 'rig') {
        this.closeExportMenu();
        if (this.modalMode !== null) {
          this.closeModal();
        }
      } else if (prev === 'graph') {
        this.graphWorkspace?.closePasteModal();
      }
      this.activeView = view;
    }
    this.applyWorkspaceViewState({ syncUrl: opts?.syncUrl ?? true });
  }

  private ensureRigBootstrapped(): void {
    if (this.rigBootstrapped || this.destroyed) return;
    this.rigBootstrapped = true;
    void this.bootstrap();
  }

  private ensureGraphWorkspaceMounted(): GraphWorkspace {
    if (this.graphWorkspace) return this.graphWorkspace;
    let mounting = true;
    this.graphWorkspace = new GraphWorkspace(this.graphWorkspaceEl, {
      theme: this.theme,
      initialSampleId: this.options.initialGraphSampleId,
      initialGraphUrl: this.options.initialGraphUrl,
      fetchImpl: this.options.fetchImpl,
      copyText: copyTextToClipboard,
      onToast: (message, opts) => this.showToast(message, opts),
      onGraphChange: ({ source }) => {
        this.updateGraphBadge(source);
        if (!mounting && this.activeView === 'graph') {
          this.syncUrlQueryParams();
        }
      },
    });
    mounting = false;
    this.updateGraphBadge(this.graphWorkspace.getSource());
    return this.graphWorkspace;
  }

  private updateGraphBadge(source?: GraphSourceState | null): void {
    if (!this.graphBadgeEl) return;
    const activeSource = source ?? this.graphWorkspace?.getSource() ?? null;
    const activeGraph = this.graphWorkspace?.getActiveGraph() ?? null;
    this.graphBadgeEl.textContent = activeSource?.title ?? activeGraph?.name ?? 'GRAPH VIEWER';
    const hasJson = Boolean(this.graphWorkspace?.getActiveJson());
    if (this.graphCopyBtnEl) this.graphCopyBtnEl.disabled = !hasJson;
    if (this.graphDownloadBtnEl) this.graphDownloadBtnEl.disabled = !hasJson;
  }

  private applyWorkspaceViewState(opts: { syncUrl: boolean }): void {
    const isGraph = this.activeView === 'graph';
    this.root.setAttribute('data-active-view', this.activeView);

    this.rigViewTabBtnEl.classList.toggle('is-active', !isGraph);
    this.rigViewTabBtnEl.setAttribute('aria-selected', String(!isGraph));
    this.graphViewTabBtnEl.classList.toggle('is-active', isGraph);
    this.graphViewTabBtnEl.setAttribute('aria-selected', String(isGraph));

    this.rigBadgeEl.hidden = isGraph;
    this.graphBadgeEl.hidden = !isGraph;
    this.rigCenterControlsEl.hidden = isGraph;
    this.graphCenterControlsEl.hidden = !isGraph;
    this.rigRightControlsEl.hidden = isGraph;
    this.rigWorkspaceEl.hidden = isGraph;
    this.graphWorkspaceEl.hidden = !isGraph;

    if (isGraph) {
      this.viewport.setWorkspaceHidden(true);
      const gw = this.ensureGraphWorkspaceMounted();
      gw.onShown();
      this.updateGraphBadge(gw.getSource());
    } else {
      this.viewport.setWorkspaceHidden(false);
      this.ensureRigBootstrapped();
    }

    if (opts.syncUrl) {
      this.syncUrlQueryParams();
    }
  }

  private syncUrlQueryParams(opts?: { includeTheme?: boolean }): void {
    if (this.options.syncUrl === false) return;
    if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') {
      return;
    }
    try {
      const url = new URL(window.location.href);
      if (this.activeView === 'graph') {
        url.searchParams.set('view', 'graph');
        const src = this.graphWorkspace?.getSource();
        if (src?.kind === 'sample') {
          url.searchParams.set('graph', src.sampleId);
          url.searchParams.delete('graphUrl');
          url.searchParams.delete('graph_url');
        } else if (src?.kind === 'url') {
          url.searchParams.set('graphUrl', src.url);
          url.searchParams.delete('graph');
          url.searchParams.delete('graph_url');
        } else {
          url.searchParams.delete('graph');
          url.searchParams.delete('graphUrl');
          url.searchParams.delete('graph_url');
        }
      } else {
        url.searchParams.delete('view');
        url.searchParams.delete('graph');
        url.searchParams.delete('graphUrl');
        url.searchParams.delete('graph_url');
      }

      if (opts?.includeTheme || url.searchParams.has('theme')) {
        url.searchParams.set('theme', this.theme);
      }

      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore history API restrictions in opaque origins
    }
  }

  private setGizmoMode(mode: GizmoMode): void {
    this.gizmoMode = mode;
    this.viewport.setGizmoMode(mode);
    this.syncToolbarButtons();
  }

  private setExploded(exploded: boolean, opts?: { immediate?: boolean }): void {
    this.exploded = exploded;
    this.viewport.setExploded(exploded, opts);
    this.syncToolbarButtons();
  }

  public getLeftTab(): LeftTab {
    return this.leftTab;
  }

  public getRightTab(): RightTab {
    return this.rightTab;
  }

  public setLeftTab(tab: LeftTab): void {
    this.leftTab = tab;
    if (tab !== 'saved') {
      this.renamingSavedRigId = null;
    }
    this.syncToolbarButtons();
    this.renderLeftPane();
  }

  public setRightTab(tab: RightTab): void {
    this.rightTab = tab;
    this.syncToolbarButtons();
    this.renderRightPane();
  }

  public getSavedRigs(): readonly SavedRigRecord[] {
    return this.savedRigs;
  }

  public getActiveSavedRig(): SavedRigRecord | null {
    if (!this.activeSavedRigId) return null;
    return this.savedRigs.find((r) => r.id === this.activeSavedRigId) ?? null;
  }

  public isDirty(): boolean {
    if (!this.activeSavedRigId || this.activeSavedRigFingerprint === null || !this.spec) {
      return false;
    }
    return (
      computeRigSpecFingerprint(this.spec, this.catalog?.baseUrl) !==
      this.activeSavedRigFingerprint
    );
  }

  private refreshSavedRigsFromStorage(): void {
    const res = listSavedRigs({ baseUrl: this.catalog?.baseUrl });
    if (res.ok) {
      this.savedRigs = res.value;
    } else if (res.code !== 'corrupt_store') {
      this.savedRigs = [];
    }
    if (this.activeSavedRigId && !this.savedRigs.some((r) => r.id === this.activeSavedRigId)) {
      this.activeSavedRigId = null;
      this.activeSavedRigFingerprint = null;
    }
    this.savedRigPreviewCache.clear();
  }

  private setActiveSavedRig(record: SavedRigRecord | null): void {
    this.activeSavedRigId = record?.id ?? null;
    this.activeSavedRigFingerprint = record
      ? computeSavedRigFingerprint(record, this.catalog?.baseUrl)
      : null;
    this.saveJustCompleted = false;
    if (this.savedFeedbackTimer !== null) {
      clearTimeout(this.savedFeedbackTimer);
      this.savedFeedbackTimer = null;
    }
  }

  private flashSavedFeedback(): void {
    this.saveJustCompleted = true;
    this.syncToolbarButtons();
    if (this.savedFeedbackTimer !== null) {
      clearTimeout(this.savedFeedbackTimer);
    }
    this.savedFeedbackTimer = setTimeout(() => {
      this.savedFeedbackTimer = null;
      this.saveJustCompleted = false;
      this.syncToolbarButtons();
    }, 1400);
  }

  public handleSaveRig(): void {
    if (!this.spec) return;
    const active = this.getActiveSavedRig();
    if (!active) {
      this.openSaveAsModal();
      return;
    }
    const res = updateSavedRig(
      active.id,
      { spec: this.spec },
      { baseUrl: this.catalog?.baseUrl },
    );
    if (!res.ok) {
      this.showToast(`Save failed: ${res.message}`, { variant: 'error', durationMs: 4500 });
      return;
    }
    this.refreshSavedRigsFromStorage();
    this.setActiveSavedRig(res.value);
    this.buildPersistence.saveNow(this.spec);
    this.updateRigBadge();
    this.renderLeftPane();
    this.flashSavedFeedback();
    this.showToast(`Saved "${res.value.name}"`);
  }

  public openSaveAsModal(): void {
    if (!this.spec) return;
    this.openModal('save_as');
  }

  private handleSaveAsSubmit(name: string): { ok: true; record: SavedRigRecord } | { ok: false; message: string } {
    if (!this.spec) {
      return { ok: false, message: 'No rig is currently loaded on the canvas.' };
    }
    const res = createSavedRig(
      { name, spec: this.spec },
      { baseUrl: this.catalog?.baseUrl },
    );
    if (!res.ok) {
      this.showToast(`Save failed: ${res.message}`, { variant: 'error', durationMs: 4500 });
      return { ok: false, message: res.message };
    }
    this.refreshSavedRigsFromStorage();
    this.setActiveSavedRig(res.value);
    this.buildPersistence.saveNow(this.spec);
    this.closeModal();
    this.updateRigBadge();
    this.renderLeftPane();
    this.flashSavedFeedback();
    this.showToast(`Saved "${res.value.name}"`);
    return { ok: true, record: res.value };
  }

  private async loadSavedRigAsBase(savedId: string): Promise<void> {
    const record =
      this.savedRigs.find((r) => r.id === savedId) ??
      (() => {
        const res = getSavedRig(savedId, { baseUrl: this.catalog?.baseUrl });
        return res.ok ? res.value : null;
      })();
    if (!record) {
      this.showToast('Saved rig not found.', { variant: 'error' });
      return;
    }
    try {
      const { applied, warnings } = await this.applyRestoredOrOverrideSpec(
        structuredClone(record.spec),
        {
          showRestoreProgress: true,
          progressVerb: 'Loading',
          recordHistory: true,
          persist: true,
          activeSavedRig: record,
        },
      );
      if (!applied || this.destroyed) return;
      if (warnings.length > 0) {
        const failedNames = warnings.map((w) => w.rigName).join(', ');
        this.showToast(
          `Loaded "${record.name}" (offline URDF unavailable: ${failedNames})`,
          { variant: 'error', durationMs: 4500 },
        );
      } else {
        this.showToast(`Loaded "${record.name}"`);
      }
    } catch (err) {
      if (this.destroyed) return;
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Error loading "${record.name}": ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private async fetchRehydratedSavedRigSpec(record: SavedRigRecord): Promise<RigSpec> {
    const result = await rehydrateSavedRig(record, {
      catalog: this.catalog,
      catalogLoader: this.catalogLoader,
      fetchImpl: this.options.fetchImpl,
      onProgress: (rigName, loaded, total, label) => {
        if (this.destroyed) return;
        this.restoreBannerText =
          total > 0
            ? `Hydrating ${rigName} (${loaded}/${total}) — ${label}`
            : `Hydrating ${rigName} — ${label}`;
        this.syncStatusBanner();
      },
    });
    if (this.restoreBannerText) {
      this.restoreBannerText = '';
      this.syncStatusBanner();
    }
    this.savedRigPreviewCache.set(record.id, structuredClone(result.spec));
    return structuredClone(result.spec);
  }

  private prewarmSavedRig(record: SavedRigRecord): void {
    const dragId = makeSavedDragId(record.id);
    const cached = this.savedRigPreviewCache.get(record.id);
    if (cached) {
      this.viewport.prewarmCatalogSpec(cached);
      this.viewport.notifyCatalogDragSpecReady(dragId, cached);
      return;
    }
    // Immediate local spec preview while async rehydration resolves any remote URDFs
    const immediateClone = structuredClone(record.spec);
    this.savedRigPreviewCache.set(record.id, immediateClone);
    this.viewport.prewarmCatalogSpec(immediateClone);
    this.viewport.notifyCatalogDragSpecReady(dragId, immediateClone);
    void rehydrateSavedRig(record, {
      catalog: this.catalog,
      catalogLoader: this.catalogLoader,
      fetchImpl: this.options.fetchImpl,
    })
      .then((res) => {
        if (this.destroyed) return;
        const fresh = structuredClone(res.spec);
        this.savedRigPreviewCache.set(record.id, fresh);
        this.viewport.prewarmCatalogSpec(fresh);
        this.viewport.notifyCatalogDragSpecReady(dragId, fresh);
      })
      .catch(() => {
        // Fallback preview already active
      });
  }

  private async attachSavedRigById(
    savedId: string,
    parentFrame?: string,
    dropOptions?: { targetRigPath?: string[]; xyz?: Vec3; rpy_deg?: Vec3 },
  ): Promise<void> {
    const record =
      this.savedRigs.find((r) => r.id === savedId) ??
      (() => {
        const res = getSavedRig(savedId, { baseUrl: this.catalog?.baseUrl });
        return res.ok ? res.value : null;
      })();
    if (!record) return;

    // Dropping or attaching onto an empty canvas loads it as the new base rig
    if (!this.spec) {
      await this.loadSavedRigAsBase(record.id);
      return;
    }

    try {
      const childSpec = await this.fetchRehydratedSavedRigSpec(record);
      if (this.destroyed) return;
      if (!this.spec) {
        await this.loadSavedRigAsBase(record.id);
        return;
      }

      const hasExplicitDropTarget =
        Boolean(parentFrame) || dropOptions?.targetRigPath !== undefined;
      const sel = this.selection;
      const hasExplicitFrameSelection =
        !hasExplicitDropTarget &&
        sel !== null &&
        (sel.kind === 'frame' ||
          (sel.kind === 'link' &&
            ((sel.rigPath?.length ?? 0) > 0 || sel.name !== this.spec.root_link)));

      const defaultMountName =
        record.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '') || childSpec.name;

      const { targetRigPath, placement } = resolveMountTargetAcrossRigs(this.spec, childSpec, {
        explicitRigPath: hasExplicitDropTarget
          ? (dropOptions?.targetRigPath ?? [])
          : hasExplicitFrameSelection
            ? [...(sel.rigPath ?? [])]
            : undefined,
        preferredParent: hasExplicitDropTarget
          ? parentFrame
          : hasExplicitFrameSelection
            ? sel.name
            : undefined,
        catalogDefaultMountName: defaultMountName,
        xyzOverride: dropOptions?.xyz,
        rpyOverride: dropOptions?.rpy_deg,
      });

      const { spec: nextSpec, mount, mountPath } = attachSubRigAtPath(
        this.spec,
        targetRigPath,
        structuredClone(childSpec),
        {
          name: placement.mountName,
          parent: placement.parent,
          xyz: placement.xyz,
          rpy_deg: placement.rpy_deg,
        },
      );

      this.recordHistoryCheckpoint();
      this.spec = nextSpec;
      this.buildPersistence.saveNow(this.spec);
      this.selection = { kind: 'mount', name: mount.name, mountPath };
      this.inspectorError = null;
      this.updateRigBadge();
      await this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: false,
      });
      this.renderLeftPane({ catalogDirty: false });
      this.renderRightPane();
      this.syncToolbarButtons();
      const targetQualified =
        targetRigPath.length > 0 ? `${targetRigPath.join('.')}.${mount.parent}` : mount.parent;
      this.showToast(`Attached ${mount.name} → ${targetQualified}`);
    } catch (err) {
      if (this.restoreBannerText) {
        this.restoreBannerText = '';
        this.syncStatusBanner();
      }
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Attach failed (${record.name}): ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private async placeSavedRigOnFloor(
    savedId: string,
    transform: { xyz: Vec3; rpy_deg: Vec3 },
  ): Promise<void> {
    const record =
      this.savedRigs.find((r) => r.id === savedId) ??
      (() => {
        const res = getSavedRig(savedId, { baseUrl: this.catalog?.baseUrl });
        return res.ok ? res.value : null;
      })();
    if (!record) return;

    if (!this.spec) {
      await this.loadSavedRigAsBase(record.id);
      return;
    }

    try {
      const floorSpec = await this.fetchRehydratedSavedRigSpec(record);
      if (this.destroyed) return;
      const newItem = createFloorItem(this.floorItems, structuredClone(floorSpec), {
        catalogId: makeSavedDragId(record.id),
        xyz: transform.xyz,
        rpy_deg: transform.rpy_deg,
      });
      this.recordHistoryCheckpoint();
      this.floorItems = [...this.floorItems, newItem];
      this.selection = { kind: 'floor', id: newItem.id, name: newItem.name };
      this.inspectorError = null;
      await this.viewport.setFloorItems(this.floorItems, { selection: this.selection });
      const actualMinY = this.viewport.getFloorItemLocalMinY(newItem.id);
      const floorY = this.viewport.getFloorElevationY();
      const seatedZ = Math.round((floorY - actualMinY) * 1e5) / 1e5;
      if (Math.abs(newItem.xyz[2] - seatedZ) > 1e-4) {
        this.floorItems = updateFloorItem(this.floorItems, newItem.id, {
          xyz: [newItem.xyz[0], newItem.xyz[1], seatedZ],
        });
        this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
      }
      this.renderLeftPane();
      this.renderRightPane();
      this.syncToolbarButtons();
      this.showToast(`Placed ${newItem.name} on floor (unattached)`);
    } catch (err) {
      if (this.restoreBannerText) {
        this.restoreBannerText = '';
        this.syncStatusBanner();
      }
      const message = err instanceof Error ? err.message : String(err);
      this.showToast(`Floor placement failed (${record.name}): ${message}`, {
        variant: 'error',
        durationMs: 4500,
      });
    }
  }

  private handleRenameSavedRig(id: string, nextName: string): boolean {
    const res = renameSavedRig(id, nextName, { baseUrl: this.catalog?.baseUrl });
    if (!res.ok) {
      this.showToast(`Rename failed: ${res.message}`, { variant: 'error', durationMs: 4000 });
      return false;
    }
    this.renamingSavedRigId = null;
    this.refreshSavedRigsFromStorage();
    this.updateRigBadge();
    this.renderLeftPane();
    this.syncToolbarButtons();
    this.showToast(`Renamed to "${res.value.name}"`);
    return true;
  }

  private handleDuplicateSavedRig(id: string): void {
    const res = duplicateSavedRig(id, { baseUrl: this.catalog?.baseUrl });
    if (!res.ok) {
      this.showToast(`Duplicate failed: ${res.message}`, { variant: 'error', durationMs: 4500 });
      return;
    }
    this.refreshSavedRigsFromStorage();
    this.renderLeftPane();
    this.syncToolbarButtons();
    this.showToast(`Duplicated as "${res.value.name}"`);
  }

  private handleDeleteSavedRig(id: string): void {
    const target = this.savedRigs.find((r) => r.id === id);
    const wasActive = this.activeSavedRigId === id;
    const res = deleteSavedRig(id, { baseUrl: this.catalog?.baseUrl });
    if (!res.ok) {
      this.showToast(`Delete failed: ${res.message}`, { variant: 'error', durationMs: 4500 });
      return;
    }
    if (this.renamingSavedRigId === id) {
      this.renamingSavedRigId = null;
    }
    if (wasActive) {
      this.setActiveSavedRig(null);
      if (this.spec) {
        this.buildPersistence.saveNow(this.spec);
      }
    }
    this.refreshSavedRigsFromStorage();
    this.updateRigBadge();
    this.renderLeftPane();
    this.syncToolbarButtons();
    this.showToast(target ? `Deleted "${target.name}"` : 'Deleted saved rig');
  }

  private syncToolbarButtons(): void {
    const hasSpec = Boolean(this.spec);
    const activeSaved = this.getActiveSavedRig();
    const dirty = this.isDirty();

    this.undoBtnEl.disabled = !this.canUndo();
    this.redoBtnEl.disabled = !this.canRedo();
    this.saveBtnEl.disabled = !hasSpec;
    this.saveAsBtnEl.disabled = !hasSpec;
    this.saveBtnEl.classList.toggle('is-dirty', dirty);
    this.saveBtnEl.classList.toggle('is-saved', !dirty && this.saveJustCompleted);
    this.saveBtnEl.setAttribute('data-dirty', String(dirty));
    this.saveBtnDirtyDotEl.hidden = !dirty;
    this.saveBtnLabelEl.textContent = !dirty && this.saveJustCompleted ? 'Saved' : 'Save';
    this.saveBtnEl.title = activeSaved
      ? dirty
        ? `Save changes to "${activeSaved.name}" (Ctrl+S)`
        : `"${activeSaved.name}" is up to date (Ctrl+S)`
      : 'Save rig as a named build (Ctrl+S)';

    this.exportMenuBtnEl.disabled = !hasSpec;
    this.exportPythonBtnEl.disabled = !hasSpec;
    this.exportUrdfBtnEl.disabled = !hasSpec;
    this.exportJsonBtnEl.disabled = !hasSpec;
    this.exportPngBtnEl.disabled = !hasSpec;
    this.exportWidgetBtnEl.disabled = !hasSpec;
    if (!hasSpec && this.exportMenuOpen) {
      this.closeExportMenu();
    }
    this.translateBtnEl.setAttribute('aria-pressed', String(this.gizmoMode === 'translate'));
    this.rotateBtnEl.setAttribute('aria-pressed', String(this.gizmoMode === 'rotate'));
    this.explodeBtnEl.setAttribute('aria-pressed', String(this.exploded));
    this.themeBtnEl.textContent = this.theme === 'dark' ? 'WHITE MODE' : 'DARK MODE';

    // Left tabs (Catalog | Saved)
    this.catalogTabBtnEl.classList.toggle('is-active', this.leftTab === 'catalog');
    this.catalogTabBtnEl.setAttribute('aria-selected', String(this.leftTab === 'catalog'));
    this.savedTabBtnEl.classList.toggle('is-active', this.leftTab === 'saved');
    this.savedTabBtnEl.setAttribute('aria-selected', String(this.leftTab === 'saved'));
    if (this.savedRigs.length > 0) {
      this.savedTabCountEl.textContent = String(this.savedRigs.length);
      this.savedTabCountEl.hidden = false;
    } else {
      this.savedTabCountEl.textContent = '';
      this.savedTabCountEl.hidden = true;
    }

    // Right tabs (TF Edit | TF Tree | Contract)
    this.tfEditTabBtnEl.classList.toggle('is-active', this.rightTab === 'tf_edit');
    this.tfEditTabBtnEl.setAttribute('aria-selected', String(this.rightTab === 'tf_edit'));
    this.tfTreeTabBtnEl.classList.toggle('is-active', this.rightTab === 'tf_tree');
    this.tfTreeTabBtnEl.setAttribute('aria-selected', String(this.rightTab === 'tf_tree'));
    this.contractTabBtnEl.classList.toggle('is-active', this.rightTab === 'contract');
    this.contractTabBtnEl.setAttribute('aria-selected', String(this.rightTab === 'contract'));
  }

  private updateRigBadge(): void {
    if (!this.spec) {
      this.rigBadgeEl.textContent = 'EMPTY CANVAS';
      this.rigBadgeEl.classList.remove('is-saved-active', 'is-dirty');
      this.rigBadgeEl.removeAttribute('title');
      return;
    }
    const activeSaved = this.getActiveSavedRig();
    const dirty = this.isDirty();
    const mountSummary =
      this.spec.mounts.length > 0
        ? ` + ${this.spec.mounts.map((m) => m.name).join(' + ')}`
        : '';
    const composition = `${this.spec.name}${mountSummary}`;

    if (activeSaved) {
      this.rigBadgeEl.textContent = dirty ? `${activeSaved.name} •` : activeSaved.name;
      this.rigBadgeEl.classList.add('is-saved-active');
      this.rigBadgeEl.classList.toggle('is-dirty', dirty);
      this.rigBadgeEl.title = `${activeSaved.name} (${dirty ? 'unsaved changes' : 'saved'}) — ${composition}`;
    } else {
      this.rigBadgeEl.textContent = composition;
      this.rigBadgeEl.classList.remove('is-saved-active', 'is-dirty');
      this.rigBadgeEl.title = composition;
    }
  }

  // ==================== LEFT PANE RENDERING ====================

  private renderLeftPane(options?: { catalogDirty?: boolean }): void {
    if (this.leftTab === 'catalog') {
      this.leftBodyEl.classList.add('is-catalog-mode');
      if (
        options?.catalogDirty === false &&
        this.catalogPanelEl &&
        this.catalogPanelEl.parentElement === this.leftBodyEl
      ) {
        return;
      }
      this.renderCatalogTab();
    } else {
      this.leftBodyEl.classList.remove('is-catalog-mode');
      this.catalogPanelEl = null;
      this.catalogSearchInputEl = null;
      this.catalogSearchClearEl = null;
      this.catalogPillsEl = null;
      this.catalogResultsEl = null;
      this.leftBodyEl.innerHTML = '';
      this.renderSavedTab();
    }
  }

  private renderSavedTab(): void {
    const panel = createEl('div', 'studio-saved-panel');
    panel.setAttribute('data-saved-panel', 'true');

    if (this.savedRigs.length === 0) {
      const empty = createEl('div', 'studio-saved-empty');
      empty.append(
        createEl('div', 'studio-saved-empty-title', 'No Saved Rigs Yet'),
        createEl(
          'div',
          'studio-saved-empty-desc',
          'Save your current rig with Save / Save As (Ctrl/Cmd+S) to reuse it as a base rig or attach it onto other assemblies.',
        ),
      );
      const cta = createEl('button', 'st-btn is-accent', '+ Save Current Rig');
      cta.type = 'button';
      cta.disabled = !this.spec;
      cta.setAttribute('data-action', 'saved-empty-cta');
      cta.addEventListener('click', () => this.openSaveAsModal());
      empty.appendChild(cta);
      panel.appendChild(empty);
      this.leftBodyEl.appendChild(panel);
      return;
    }

    const header = createEl('div', 'studio-saved-header');
    header.append(
      createEl(
        'span',
        'studio-section-meta',
        `${this.savedRigs.length} SAVED RIG${this.savedRigs.length === 1 ? '' : 'S'}`,
      ),
    );
    const saveAsQuickBtn = createEl('button', 'st-btn is-sm is-accent', '+ Save As');
    saveAsQuickBtn.type = 'button';
    saveAsQuickBtn.disabled = !this.spec;
    saveAsQuickBtn.setAttribute('data-action', 'saved-header-save-as');
    saveAsQuickBtn.addEventListener('click', () => this.openSaveAsModal());
    header.appendChild(saveAsQuickBtn);
    panel.appendChild(header);

    const list = createEl('div', 'studio-saved-list');
    for (const record of this.savedRigs) {
      list.appendChild(this.buildSavedRigCard(record));
    }
    panel.appendChild(list);
    this.leftBodyEl.appendChild(panel);
  }

  private buildSavedRigCard(record: SavedRigRecord): HTMLElement {
    const isActive = this.activeSavedRigId === record.id;
    const isDirty = isActive && this.isDirty();
    const isRenaming = this.renamingSavedRigId === record.id;
    const dragId = makeSavedDragId(record.id);
    const isDragging =
      Boolean(this.pointerCatalogDrag?.activated) &&
      this.pointerCatalogDrag?.dragId === dragId;

    const card = createEl(
      'div',
      `studio-saved-card${isActive ? ' is-active' : ''}${isDirty ? ' is-dirty' : ''}${isDragging ? ' is-dragging' : ''}`,
    );
    card.setAttribute('data-saved-rig-id', record.id);
    card.draggable = false;
    card.title = 'Drag onto the 3D viewport to attach or drop on floor, or use Load Base / + Attach';

    card.addEventListener('dragstart', (e) => {
      e.preventDefault();
    });

    card.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || isRenaming) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, input, textarea, select, a, form')) return;
      this.prewarmSavedRig(record);
      this.beginPointerSavedRigDrag(record, card, e);
    });

    const head = createEl('div', 'studio-saved-card-head');
    if (isRenaming) {
      const form = createEl('form', 'studio-saved-rename-form');
      const input = createEl('input', 'studio-search-input studio-saved-rename-input');
      input.type = 'text';
      input.value = record.name;
      input.setAttribute('aria-label', 'Rename saved rig');
      input.setAttribute('data-saved-rename-input', record.id);

      const confirmBtn = createEl('button', 'st-btn is-sm is-accent', 'OK');
      confirmBtn.type = 'submit';
      confirmBtn.setAttribute('data-action', 'saved-rename-confirm');

      const cancelBtn = createEl('button', 'st-btn is-sm', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-action', 'saved-rename-cancel');
      cancelBtn.addEventListener('click', () => {
        this.renamingSavedRigId = null;
        this.renderLeftPane();
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.renamingSavedRigId = null;
          this.renderLeftPane();
        }
      });

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        this.handleRenameSavedRig(record.id, input.value);
      });

      form.append(input, confirmBtn, cancelBtn);
      head.appendChild(form);
      queueMicrotask(() => {
        if (document.body.contains(input)) {
          input.focus();
          input.select();
        }
      });
    } else {
      const title = createEl('span', 'studio-saved-card-title', record.name);
      head.appendChild(title);
      if (isActive) {
        head.appendChild(
          createEl(
            'span',
            `studio-saved-status-pill${isDirty ? ' is-dirty' : ''}`,
            isDirty ? 'MODIFIED' : 'ACTIVE',
          ),
        );
      }
    }
    card.appendChild(head);

    const summary = computeSavedRigSummary(record.spec, this.catalog?.baseUrl);
    const metaParts: string[] = [
      `${summary.linkCount} ${summary.linkCount === 1 ? 'link' : 'links'}`,
      `${summary.mountCount} ${summary.mountCount === 1 ? 'mount' : 'mounts'}`,
    ];
    if (summary.frameCount > 0) {
      metaParts.push(`${summary.frameCount} TF`);
    }
    const meta = createEl('div', 'studio-saved-card-meta');
    meta.append(
      createEl('span', undefined, metaParts.join(' · ')),
      createEl('span', undefined, formatSavedRigTimestamp(record.updatedAt)),
    );
    card.appendChild(meta);

    const primaryActions = createEl('div', 'studio-saved-actions');
    const loadBtn = createEl('button', 'st-btn is-sm', 'Load Base');
    loadBtn.type = 'button';
    loadBtn.setAttribute('data-action', 'saved-load-base');
    loadBtn.title = `Load "${record.name}" as the active base rig`;
    loadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.loadSavedRigAsBase(record.id);
    });

    const attachBtn = createEl('button', 'st-btn is-sm is-accent', '+ Attach');
    attachBtn.type = 'button';
    attachBtn.setAttribute('data-action', 'saved-attach');
    attachBtn.title = `Attach "${record.name}" onto the current rig as a composable sub-rig`;
    attachBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.attachSavedRigById(record.id);
    });

    primaryActions.append(loadBtn, attachBtn);

    const secondaryActions = createEl('div', 'studio-saved-secondary-actions');
    const renameBtn = createEl('button', 'st-btn is-sm', 'Rename');
    renameBtn.type = 'button';
    renameBtn.setAttribute('data-action', 'saved-rename');
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.renamingSavedRigId = record.id;
      this.renderLeftPane();
    });

    const dupBtn = createEl('button', 'st-btn is-sm', 'Duplicate');
    dupBtn.type = 'button';
    dupBtn.setAttribute('data-action', 'saved-duplicate');
    dupBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.handleDuplicateSavedRig(record.id);
    });

    const delBtn = createEl('button', 'st-btn is-sm is-danger', 'Delete');
    delBtn.type = 'button';
    delBtn.setAttribute('data-action', 'saved-delete');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.handleDeleteSavedRig(record.id);
    });

    secondaryActions.append(renameBtn, dupBtn, delBtn);
    card.append(primaryActions, secondaryActions);
    return card;
  }

  private refreshCatalogViewIfActive(): void {
    if (this.leftTab === 'catalog' && this.catalog && this.catalogPanelEl) {
      this.renderCatalogPillsAndResults();
    }
  }

  private renderCatalogTab(): void {
    if (!this.catalog) {
      this.catalogPanelEl = null;
      this.catalogSearchInputEl = null;
      this.catalogSearchClearEl = null;
      this.catalogPillsEl = null;
      this.catalogResultsEl = null;
      this.leftBodyEl.innerHTML = '';
      this.leftBodyEl.appendChild(createEl('div', 'studio-section-meta', 'Loading catalog…'));
      return;
    }

    // Keep the search <input> mounted across filter updates and lazy load refreshes
    if (!this.catalogPanelEl || this.catalogPanelEl.parentElement !== this.leftBodyEl) {
      this.leftBodyEl.innerHTML = '';

      const panel = createEl('div', 'studio-catalog-panel');
      const controls = createEl('div', 'studio-catalog-controls');

      const searchRow = createEl('div', 'studio-catalog-search-row');
      const searchInput = createEl('input', 'studio-search-input studio-catalog-search-input');
      searchInput.type = 'text';
      searchInput.autocomplete = 'off';
      searchInput.spellcheck = false;
      searchInput.placeholder = 'Filter robots, arms, hands, sensors…';
      searchInput.setAttribute('aria-label', 'Filter catalog');
      searchInput.setAttribute('data-catalog-search', 'true');
      searchInput.value = this.catalogSearchQuery;

      const clearBtn = createEl('button', 'studio-catalog-search-clear', '×');
      clearBtn.type = 'button';
      clearBtn.title = 'Clear search';
      clearBtn.setAttribute('aria-label', 'Clear search');
      clearBtn.setAttribute('data-catalog-search-clear', 'true');
      clearBtn.classList.toggle('is-hidden', this.catalogSearchQuery.length === 0);

      searchInput.addEventListener('input', () => {
        this.catalogSearchQuery = searchInput.value;
        clearBtn.classList.toggle('is-hidden', this.catalogSearchQuery.length === 0);
        this.renderCatalogPillsAndResults();
      });

      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.catalogSearchQuery.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          this.catalogSearchQuery = '';
          searchInput.value = '';
          clearBtn.classList.add('is-hidden');
          this.renderCatalogPillsAndResults();
        }
      });

      clearBtn.addEventListener('click', () => {
        this.catalogSearchQuery = '';
        searchInput.value = '';
        clearBtn.classList.add('is-hidden');
        this.renderCatalogPillsAndResults();
        searchInput.focus();
      });

      searchRow.append(searchInput, clearBtn);

      const pillsEl = createEl('div', 'studio-catalog-pills');
      pillsEl.setAttribute('role', 'tablist');
      pillsEl.setAttribute('aria-label', 'Filter catalog by category');

      controls.append(searchRow, pillsEl);

      const resultsEl = createEl('div', 'studio-catalog-results');
      resultsEl.setAttribute('data-catalog-results', 'true');

      panel.append(controls, resultsEl);
      this.leftBodyEl.appendChild(panel);

      this.catalogPanelEl = panel;
      this.catalogSearchInputEl = searchInput;
      this.catalogSearchClearEl = clearBtn;
      this.catalogPillsEl = pillsEl;
      this.catalogResultsEl = resultsEl;
    } else if (this.catalogSearchInputEl && this.catalogSearchClearEl) {
      if (this.catalogSearchInputEl.value !== this.catalogSearchQuery) {
        this.catalogSearchInputEl.value = this.catalogSearchQuery;
      }
      this.catalogSearchClearEl.classList.toggle('is-hidden', this.catalogSearchQuery.length === 0);
    }

    this.renderCatalogPillsAndResults();
  }

  private renderCatalogPillsAndResults(): void {
    if (!this.catalog || !this.catalogPillsEl || !this.catalogResultsEl) {
      return;
    }

    const pills = computeCatalogCategoryPills(this.catalog.entries, this.catalogSearchQuery);
    if (!pills.some((p) => p.key === this.catalogCategory)) {
      this.catalogCategory = 'all';
    }

    this.catalogPillsEl.innerHTML = '';
    for (const pill of pills) {
      const btn = createEl(
        'button',
        `studio-cat-pill${this.catalogCategory === pill.key ? ' is-active' : ''}${pill.count === 0 ? ' is-empty' : ''}`,
      );
      btn.type = 'button';
      btn.setAttribute('data-catalog-category', pill.key);
      btn.setAttribute('aria-pressed', String(this.catalogCategory === pill.key));
      btn.append(
        createEl('span', 'studio-cat-pill-label', pill.label),
        createEl('span', 'studio-cat-pill-count', String(pill.count)),
      );
      btn.addEventListener('click', () => {
        this.catalogCategory = pill.key;
        this.renderCatalogPillsAndResults();
      });
      this.catalogPillsEl.appendChild(btn);
    }

    const filtered = filterCatalogEntries(this.catalog.entries, {
      query: this.catalogSearchQuery,
      category: this.catalogCategory,
    });

    const prevScrollTop = this.catalogResultsEl.scrollTop;
    this.catalogResultsEl.innerHTML = '';

    const hasActiveFilter =
      this.catalogCategory !== 'all' || this.catalogSearchQuery.trim().length > 0;
    const hasRemoteLazyEntries = this.catalog.entries.some((e) => Boolean(e.urdf_source && !e.spec));
    const sourceBadge =
      this.catalog.source === 'api'
        ? 'LOCAL API'
        : this.catalog.source === 'remote'
          ? 'REMOTE'
          : hasRemoteLazyEntries
            ? 'BUNDLED + URDF'
            : 'BUNDLED';

    if (filtered.length === 0) {
      const empty = createEl('div', 'studio-catalog-empty');
      empty.setAttribute('data-catalog-empty', 'true');
      empty.append(
        createEl('div', 'studio-catalog-empty-title', 'No matching robots or sensors'),
        createEl(
          'div',
          'studio-catalog-empty-sub',
          this.catalogSearchQuery.trim().length > 0
            ? `No entries match "${this.catalogSearchQuery.trim()}" in ${
                pills.find((p) => p.key === this.catalogCategory)?.label ?? 'All'
              }.`
            : 'No catalog entries in this category.',
        ),
      );
      const resetBtn = createEl('button', 'st-btn is-sm is-accent', 'Reset filters');
      resetBtn.type = 'button';
      resetBtn.setAttribute('data-action', 'reset-catalog-filters');
      resetBtn.addEventListener('click', () => {
        this.catalogSearchQuery = '';
        this.catalogCategory = 'all';
        if (this.catalogSearchInputEl) {
          this.catalogSearchInputEl.value = '';
        }
        if (this.catalogSearchClearEl) {
          this.catalogSearchClearEl.classList.add('is-hidden');
        }
        this.renderCatalogPillsAndResults();
        this.catalogSearchInputEl?.focus();
      });
      empty.appendChild(resetBtn);
      this.catalogResultsEl.appendChild(empty);
      return;
    }

    if (hasActiveFilter) {
      const activePill = pills.find((p) => p.key === this.catalogCategory);
      const sectionLabel =
        this.catalogCategory === 'all'
          ? 'Matching Hardware'
          : `${activePill?.label ?? this.catalogCategory} Hardware`;
      const head = createEl('div', 'studio-section-head');
      head.append(
        createEl('span', 'studio-section-title', sectionLabel),
        createEl(
          'span',
          'studio-section-meta',
          `${filtered.length} of ${this.catalog.entries.length} · ${sourceBadge}`,
        ),
      );
      this.catalogResultsEl.appendChild(head);

      const list = createEl('div', 'studio-catalog-list');
      for (const entry of filtered) {
        list.appendChild(this.buildCatalogCard(entry, isAttachableCatalogEntry(entry)));
      }
      this.catalogResultsEl.appendChild(list);
    } else {
      const attachableEntries = filtered.filter((e) => isAttachableCatalogEntry(e));
      const baseEntries = filtered.filter((e) => !isAttachableCatalogEntry(e));

      if (attachableEntries.length > 0) {
        const sensorHead = createEl('div', 'studio-section-head');
        sensorHead.append(
          createEl('span', 'studio-section-title', 'Attachable (Drag to 3D)'),
          createEl('span', 'studio-section-meta', `${attachableEntries.length} items`),
        );
        this.catalogResultsEl.appendChild(sensorHead);
        const sensorList = createEl('div', 'studio-catalog-list');
        for (const entry of attachableEntries) {
          sensorList.appendChild(this.buildCatalogCard(entry, true));
        }
        this.catalogResultsEl.appendChild(sensorList);
      }

      if (baseEntries.length > 0) {
        const baseHead = createEl('div', 'studio-section-head');
        baseHead.append(
          createEl('span', 'studio-section-title', 'Base Robots & Presets'),
          createEl('span', 'studio-section-meta', `${baseEntries.length} · ${sourceBadge}`),
        );
        this.catalogResultsEl.appendChild(baseHead);
        const baseList = createEl('div', 'studio-catalog-list');
        for (const entry of baseEntries) {
          baseList.appendChild(this.buildCatalogCard(entry, false));
        }
        this.catalogResultsEl.appendChild(baseList);
      }
    }

    this.catalogResultsEl.scrollTop = prevScrollTop;
  }

  private prewarmCatalogEntry(entry: CatalogEntry): void {
    if (!this.catalog) return;
    const cached = this.catalogLoader.getCached(entry.id);
    if (cached) {
      this.viewport.prewarmCatalogSpec(cached);
      if (this.activeDragCatalogId === entry.id) {
        this.viewport.notifyCatalogDragSpecReady(entry.id, cached);
      }
      return;
    }
    // Never fire remote/lazy URDF or API fetches speculatively on pointer hover or drag start
    if (isLazyCatalogEntry(entry) || isRemoteUrdfCatalogEntry(this.catalog, entry)) return;
    void this.catalogLoader
      .load(this.catalog, entry)
      .then((spec) => {
        if (this.destroyed) return;
        this.viewport.prewarmCatalogSpec(spec);
        if (this.activeDragCatalogId === entry.id) {
          this.viewport.notifyCatalogDragSpecReady(
            entry.id,
            this.catalogLoader.getCached(entry.id) ?? spec,
          );
        }
      })
      .catch(() => {
        // Speculative pre-warm never surfaces error toasts
      });
  }

  private setCatalogDragBodyState(active: boolean): void {
    this.root.classList.toggle('is-catalog-dragging', active);
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('is-catalog-dragging', active);
    }
    if (active && typeof window !== 'undefined') {
      try {
        window.getSelection?.()?.removeAllRanges();
      } catch {
        // Ignore selection errors in headless/jsdom
      }
    }
  }

  private getActiveDragSpec(dragId: string | null): RigSpec | null {
    if (!dragId) return null;
    const savedId = parseSavedDragId(dragId);
    if (savedId) {
      const cached = this.savedRigPreviewCache.get(savedId);
      if (cached) return cached;
      const rec = this.savedRigs.find((r) => r.id === savedId);
      return rec ? rec.spec : null;
    }
    return this.catalogLoader.getCached(dragId);
  }

  private beginPointerCatalogDrag(
    entry: CatalogEntry,
    cardEl: HTMLElement,
    e: PointerEvent,
  ): void {
    this.endPointerCatalogDrag();
    this.pointerCatalogDrag = {
      dragId: entry.id,
      entry,
      cardEl,
      pointerId: typeof e.pointerId === 'number' ? e.pointerId : 0,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      lastAltKey: e.altKey,
      activated: false,
    };
    window.addEventListener('pointermove', this.handleWindowCatalogPointerMove);
    window.addEventListener('pointerup', this.handleWindowCatalogPointerUp);
    window.addEventListener('pointercancel', this.handleWindowCatalogPointerCancel);
    window.addEventListener('blur', this.handleWindowCatalogBlur);
  }

  private beginPointerSavedRigDrag(
    savedRig: SavedRigRecord,
    cardEl: HTMLElement,
    e: PointerEvent,
  ): void {
    this.endPointerCatalogDrag();
    this.pointerCatalogDrag = {
      dragId: makeSavedDragId(savedRig.id),
      savedRig,
      cardEl,
      pointerId: typeof e.pointerId === 'number' ? e.pointerId : 0,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      lastAltKey: e.altKey,
      activated: false,
    };
    window.addEventListener('pointermove', this.handleWindowCatalogPointerMove);
    window.addEventListener('pointerup', this.handleWindowCatalogPointerUp);
    window.addEventListener('pointercancel', this.handleWindowCatalogPointerCancel);
    window.addEventListener('blur', this.handleWindowCatalogBlur);
  }

  private readonly handleWindowCatalogPointerMove = (e: PointerEvent): void => {
    const drag = this.pointerCatalogDrag;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0;
    if (!drag || pointerId !== drag.pointerId) return;

    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    drag.lastAltKey = e.altKey;

    if (!drag.activated) {
      const dist = Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY);
      if (dist <= CATALOG_DRAG_THRESHOLD_PX) return;
      drag.activated = true;
      this.activeDragCatalogId = drag.dragId;
      drag.cardEl.classList.add('is-dragging');
      this.setCatalogDragBodyState(true);
      if (drag.entry) {
        this.prewarmCatalogEntry(drag.entry);
      } else if (drag.savedRig) {
        this.prewarmSavedRig(drag.savedRig);
      }
    }

    if (this.viewport.isClientPointInside(e.clientX, e.clientY)) {
      this.viewport.updatePointerCatalogDrag({
        catalogId: drag.dragId,
        clientX: e.clientX,
        clientY: e.clientY,
        altKey: e.altKey,
        spec: this.getActiveDragSpec(drag.dragId),
      });
    } else {
      this.viewport.suspendPointerCatalogDrag();
    }
  };

  private readonly handleWindowCatalogPointerUp = (e: PointerEvent): void => {
    const drag = this.pointerCatalogDrag;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0;
    if (!drag || pointerId !== drag.pointerId) return;

    const wasActivated = drag.activated;
    const dragId = drag.dragId;
    const isInside = wasActivated && this.viewport.isClientPointInside(e.clientX, e.clientY);

    if (wasActivated && isInside) {
      this.viewport.commitPointerCatalogDrag({
        catalogId: dragId,
        clientX: e.clientX,
        clientY: e.clientY,
        altKey: e.altKey,
        spec: this.getActiveDragSpec(dragId),
      });
    } else if (wasActivated) {
      this.viewport.cancelCatalogDrag();
    }

    this.endPointerCatalogDrag();
  };

  private readonly handleWindowCatalogPointerCancel = (e: PointerEvent): void => {
    const drag = this.pointerCatalogDrag;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : 0;
    if (!drag || pointerId !== drag.pointerId) return;
    this.cancelPointerCatalogDrag();
  };

  private readonly handleWindowCatalogBlur = (): void => {
    if (!this.pointerCatalogDrag) return;
    this.cancelPointerCatalogDrag();
  };

  private cancelPointerCatalogDrag(): void {
    const wasActivated = Boolean(this.pointerCatalogDrag?.activated);
    this.endPointerCatalogDrag();
    if (wasActivated) {
      this.viewport.cancelCatalogDrag();
    }
  }

  private endPointerCatalogDrag(): void {
    const drag = this.pointerCatalogDrag;
    this.pointerCatalogDrag = null;
    if (drag) {
      drag.cardEl.classList.remove('is-dragging');
    }
    for (const el of Array.from(
      this.root.querySelectorAll('.studio-catalog-card.is-dragging, .studio-saved-card.is-dragging'),
    )) {
      el.classList.remove('is-dragging');
    }
    this.activeDragCatalogId = null;
    this.setCatalogDragBodyState(false);
    window.removeEventListener('pointermove', this.handleWindowCatalogPointerMove);
    window.removeEventListener('pointerup', this.handleWindowCatalogPointerUp);
    window.removeEventListener('pointercancel', this.handleWindowCatalogPointerCancel);
    window.removeEventListener('blur', this.handleWindowCatalogBlur);
  }

  private buildCatalogCard(entry: CatalogEntry, isAttachable: boolean): HTMLElement {
    const isLazy = isLazyCatalogEntry(entry);
    const loadingState = this.loadingCatalogIds.get(entry.id) ?? null;
    const isLoading = loadingState !== null;
    const entryError = this.catalogEntryErrors.get(entry.id) ?? null;
    const tierBadge = formatCatalogEntryTierBadge(entry);
    const isDragging =
      Boolean(this.pointerCatalogDrag?.activated) &&
      this.pointerCatalogDrag?.dragId === entry.id;
    const cardClasses = [
      'studio-catalog-card',
      isAttachable ? 'is-sensor' : '',
      isLazy ? 'is-lazy' : '',
      isLoading ? 'is-loading' : '',
      entryError ? 'is-error' : '',
      isDragging ? 'is-dragging' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const card = createEl('article', cardClasses);
    // Pointer-event dragging renders the live 3D model directly in the viewport without
    // letting browsers screenshot or drag a ghost copy of the HTML card element.
    card.draggable = false;
    card.setAttribute('data-catalog-id', entry.id);
    card.setAttribute('data-catalog-tier', tierBadge.kind);
    if (isLazy) {
      card.setAttribute('data-catalog-lazy', 'true');
    }
    if (isLoading) {
      card.setAttribute('data-catalog-loading', 'true');
    }
    if (entryError) {
      card.setAttribute('data-catalog-error', 'true');
    }

    card.addEventListener('pointerenter', () => {
      this.prewarmCatalogEntry(entry);
    });

    card.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (this.modalMode !== null) return;
      if (this.loadingCatalogIds.has(entry.id)) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea')) {
        return;
      }
      e.preventDefault();
      this.prewarmCatalogEntry(entry);
      this.beginPointerCatalogDrag(entry, card, e);
    });

    // Backward-compatible synthetic HTML5 drag handler (never triggered natively since draggable=false)
    card.addEventListener('dragstart', (e) => {
      if (this.loadingCatalogIds.has(entry.id)) {
        e.preventDefault();
        return;
      }
      this.activeDragCatalogId = entry.id;
      this.prewarmCatalogEntry(entry);
      if (e.dataTransfer) {
        e.dataTransfer.setData(STUDIO_CATALOG_MIME, entry.id);
        e.dataTransfer.setData('text/plain', entry.id);
        e.dataTransfer.effectAllowed = 'copy';
        if (typeof e.dataTransfer.setDragImage === 'function') {
          const blankImg = getBlankDragImage();
          if (blankImg) {
            e.dataTransfer.setDragImage(blankImg, 0, 0);
          }
        }
      }
    });
    card.addEventListener('dragend', () => {
      this.activeDragCatalogId = null;
      this.viewport.cancelCatalogDrag();
    });

    const head = createEl('div', 'studio-catalog-head');
    const titleEl = createEl('span', 'studio-catalog-title', entry.title);
    titleEl.title = entry.title;
    const catEl = createEl(
      'span',
      `studio-catalog-cat${isAttachable ? '' : ' is-base'}`,
      entry.category,
    );
    head.append(titleEl, catEl);

    const { maker, dofLabel } = formatCatalogMakerDof(entry);
    const metaEl = createEl('div', 'studio-catalog-meta');
    if (maker) {
      metaEl.appendChild(createEl('span', 'studio-catalog-maker', maker));
    }
    if (maker && dofLabel) {
      metaEl.appendChild(createEl('span', 'studio-catalog-meta-sep', '·'));
    }
    if (dofLabel) {
      metaEl.appendChild(createEl('span', 'studio-catalog-dof', dofLabel));
    }
    const tierEl = createEl(
      'span',
      `studio-catalog-tier is-${tierBadge.kind}`,
      tierBadge.label,
    );
    tierEl.setAttribute('data-catalog-tier-badge', tierBadge.kind);
    metaEl.appendChild(tierEl);

    const cleanDesc = entry.description.replace(/`/g, '');
    const desc = createEl('div', 'studio-catalog-desc', cleanDesc);
    desc.title = cleanDesc;

    let progressBarEl: HTMLElement | null = null;
    if (loadingState) {
      progressBarEl = createEl('div', 'studio-catalog-progress');
      const fill = createEl('div', 'studio-catalog-progress-fill');
      if (loadingState.total > 0) {
        const pct = Math.max(
          0,
          Math.min(100, Math.round((loadingState.loaded / loadingState.total) * 100)),
        );
        fill.style.width = `${pct}%`;
      } else {
        fill.style.width = '35%';
        fill.classList.add('is-indeterminate');
      }
      progressBarEl.appendChild(fill);
    }

    let errorEl: HTMLElement | null = null;
    if (entryError && !isLoading) {
      errorEl = createEl('div', 'studio-catalog-error', entryError);
      errorEl.setAttribute('role', 'alert');
      errorEl.title = entryError;
    }

    const foot = createEl('div', 'studio-catalog-foot');
    if (loadingState) {
      foot.appendChild(
        createEl('span', 'studio-catalog-stats is-loading', loadingState.cardLabel),
      );
    } else {
      const stats = formatCatalogEntryStats(entry);
      foot.appendChild(
        createEl(
          'span',
          `studio-catalog-stats${stats.isOnDemand ? ' is-lazy' : ''}`,
          stats.text,
        ),
      );
    }

    const actions = createEl('div', 'studio-catalog-actions');
    const loadBtn = createEl('button', 'st-btn is-sm', isLoading ? 'Loading…' : 'Load Base');
    loadBtn.type = 'button';
    loadBtn.disabled = isLoading;
    loadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.loadCatalogEntryAsBase(entry);
    });

    const attachBtn = createEl('button', 'st-btn is-sm is-accent', '+ Attach');
    attachBtn.type = 'button';
    attachBtn.disabled = isLoading;
    attachBtn.title = 'Attach to selected link or custom TF frame';
    attachBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.attachCatalogEntryById(entry.id);
    });

    actions.append(loadBtn, attachBtn);
    foot.appendChild(actions);
    card.append(head, metaEl, desc);
    if (progressBarEl) {
      card.appendChild(progressBarEl);
    }
    if (errorEl) {
      card.appendChild(errorEl);
    }
    card.appendChild(foot);
    return card;
  }

  private renderTfTreeTab(containerEl: HTMLElement): void {
    if (!this.spec && this.floorItems.length === 0) {
      const card = createEl('section', 'studio-card');
      const head = createEl('div', 'studio-card-head');
      head.append(
        createEl('span', 'studio-card-title', 'TF Tree'),
        createEl('span', 'studio-kind-pill', 'EMPTY'),
      );
      card.append(
        head,
        createEl(
          'div',
          'studio-idle-note',
          'Empty canvas — load a rig from Catalog or Saved to inspect its TF tree.',
        ),
      );
      containerEl.appendChild(card);
      return;
    }

    const controls = createEl('div', 'studio-tree-controls');
    const searchInput = createEl('input', 'studio-search-input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Filter links / frames…';
    searchInput.value = this.treeFilter;
    searchInput.addEventListener('input', () => {
      this.treeFilter = searchInput.value;
      this.renderHierarchyTreeItems(treeList);
    });

    const canAddFrame =
      this.spec !== null &&
      (this.selection?.kind === 'link' || this.selection?.kind === 'frame');
    const actionRow = createEl('div', 'studio-tree-actions');
    const addFrameBtn = createEl('button', 'st-btn is-amber', '+ TF Frame');
    addFrameBtn.type = 'button';
    addFrameBtn.disabled = !canAddFrame;
    addFrameBtn.title = canAddFrame
      ? `Add custom TF frame parented to "${this.selection!.name}"`
      : 'Select a link or TF frame to add a child frame';
    addFrameBtn.addEventListener('click', () => this.handleAddCustomFrame());

    const addOpticalBtn = createEl('button', 'st-btn is-amber', '+ Optical');
    addOpticalBtn.type = 'button';
    addOpticalBtn.setAttribute('data-action', 'add-optical-frame');
    addOpticalBtn.disabled = !canAddFrame;
    addOpticalBtn.title = canAddFrame
      ? `Add REP-103 optical TF frame (${this.selection!.name}.optical, RPY -90°/0°/-90°)`
      : 'Select a link or TF frame to add an optical frame';
    addOpticalBtn.addEventListener('click', () => this.handleAddOpticalFrame());

    actionRow.append(addFrameBtn, addOpticalBtn);
    controls.append(searchInput, actionRow);
    containerEl.appendChild(controls);

    const treeList = createEl('div', 'studio-tree-list');
    treeList.setAttribute('role', 'tree');
    containerEl.appendChild(treeList);
    this.renderHierarchyTreeItems(treeList);
  }

  private renderHierarchyTreeItems(container: HTMLElement): void {
    container.innerHTML = '';
    if (!this.spec && this.floorItems.length === 0) return;

    const q = this.treeFilter.trim().toLowerCase();

    interface HierarchyTreeNode {
      nodeKey: string;
      kind: 'link' | 'frame' | 'mount' | 'floor';
      name: string;
      floorId?: string;
      rigPath?: string[];
      mountPath?: string[];
      displayLabel?: string;
      tag: string;
      searchText: string;
      children: HierarchyTreeNode[];
      onDelete?: () => void;
    }

    const buildRigSubtree = (rigSpec: RigSpec, rigPath: string[]): HierarchyTreeNode[] => {
      const baseLinks = getBaseLinks(rigSpec);
      const baseLinkSet = new Set(baseLinks);
      const rigPrefix = rigPath.length > 0 ? rigPath.join('/') : 'root';

      // Merge kinematic parent->child topology from loaded GLB/URDF runtime + primitive joints
      const linkParents = this.viewport.getLinkParents(rigPath);
      if (rigSpec.base.kind === 'primitives' && rigSpec.base.joints) {
        for (const joint of rigSpec.base.joints) {
          if (joint.child && joint.parent && joint.child !== joint.parent && !linkParents.has(joint.child)) {
            linkParents.set(joint.child, joint.parent);
          }
        }
      }

      const childLinksByParent = new Map<string, string[]>();
      const topLevelLinks: string[] = [];
      for (const link of baseLinks) {
        if (link === rigSpec.root_link) {
          topLevelLinks.unshift(link);
          continue;
        }
        const rawParent = linkParents.get(link);
        const resolvedParent =
          rawParent && rawParent !== link && baseLinkSet.has(rawParent)
            ? rawParent
            : baseLinkSet.has(rigSpec.root_link)
              ? rigSpec.root_link
              : null;
        if (resolvedParent) {
          const list = childLinksByParent.get(resolvedParent) ?? [];
          list.push(link);
          childLinksByParent.set(resolvedParent, list);
        } else {
          topLevelLinks.push(link);
        }
      }

      const framesByParent = new Map<string, typeof rigSpec.frames>();
      for (const f of rigSpec.frames) {
        const list = framesByParent.get(f.parent) ?? [];
        list.push(f);
        framesByParent.set(f.parent, list);
      }

      const mountsByParent = new Map<string, typeof rigSpec.mounts>();
      for (const m of rigSpec.mounts) {
        const list = mountsByParent.get(m.parent) ?? [];
        list.push(m);
        mountsByParent.set(m.parent, list);
      }

      const visitedLinks = new Set<string>();
      const visitedFrames = new Set<string>();
      const visitedMounts = new Set<string>();

      const buildChildrenForAnchor = (anchorName: string): HierarchyTreeNode[] => {
        const out: HierarchyTreeNode[] = [];

        // 1. Mounted sub-rigs first (highest visibility)
        for (const mount of mountsByParent.get(anchorName) ?? []) {
          if (visitedMounts.has(mount.name)) continue;
          visitedMounts.add(mount.name);
          const nextMountPath = [...rigPath, mount.name];
          out.push({
            nodeKey: `mount:${nextMountPath.join('/')}`,
            kind: 'mount',
            name: mount.name,
            mountPath: nextMountPath,
            displayLabel: `${mount.name} (${mount.rig.name})`,
            tag: nextMountPath.length > 1 ? `M·D${nextMountPath.length}` : 'MOUNT',
            searchText: `${mount.name} ${mount.rig.name} ${mount.parent}`.toLowerCase(),
            children: buildRigSubtree(mount.rig, nextMountPath),
            onDelete: () => {
              void this.handleDeleteMount(mount.name, nextMountPath);
            },
          });
        }

        // 2. Custom TF frames
        for (const frame of framesByParent.get(anchorName) ?? []) {
          if (visitedFrames.has(frame.name)) continue;
          visitedFrames.add(frame.name);
          out.push({
            nodeKey: `frame:${rigPrefix}:${frame.name}`,
            kind: 'frame',
            name: frame.name,
            rigPath,
            tag: 'TF',
            searchText: `${frame.name} ${frame.parent}`.toLowerCase(),
            children: buildChildrenForAnchor(frame.name),
            onDelete: () => this.handleDeleteCustomFrame(frame.name, rigPath),
          });
        }

        // 3. Kinematic child links (sorted so sensor/branch links appear before leaf links)
        const childLinks = [...(childLinksByParent.get(anchorName) ?? [])].sort((a, b) => {
          const score = (n: string) => {
            if (mountsByParent.has(n) || framesByParent.has(n)) return 0;
            if (/front_camera|head|lidar|respeaker|hand|tcp|gripper|imu|radar|mount/i.test(n)) return 1;
            if (childLinksByParent.has(n)) return 2;
            return 3;
          };
          const diff = score(a) - score(b);
          return diff !== 0 ? diff : a.localeCompare(b);
        });
        for (const childLink of childLinks) {
          if (visitedLinks.has(childLink)) continue;
          visitedLinks.add(childLink);
          out.push({
            nodeKey: `link:${rigPrefix}:${childLink}`,
            kind: 'link',
            name: childLink,
            rigPath,
            tag: 'LINK',
            searchText: childLink.toLowerCase(),
            children: buildChildrenForAnchor(childLink),
          });
        }

        return out;
      };

      const roots: HierarchyTreeNode[] = [];
      for (const link of topLevelLinks) {
        if (visitedLinks.has(link)) continue;
        visitedLinks.add(link);
        roots.push({
          nodeKey: `link:${rigPrefix}:${link}`,
          kind: 'link',
          name: link,
          rigPath,
          tag: link === rigSpec.root_link ? 'ROOT' : 'LINK',
          searchText: `${link} ${rigSpec.name}`.toLowerCase(),
          children: buildChildrenForAnchor(link),
        });
      }

      // Catch any detached links/frames/mounts not reachable from root_link
      for (const link of baseLinks) {
        if (visitedLinks.has(link)) continue;
        visitedLinks.add(link);
        roots.push({
          nodeKey: `link:${rigPrefix}:${link}`,
          kind: 'link',
          name: link,
          rigPath,
          tag: 'LINK',
          searchText: link.toLowerCase(),
          children: buildChildrenForAnchor(link),
        });
      }
      for (const frame of rigSpec.frames) {
        if (visitedFrames.has(frame.name)) continue;
        visitedFrames.add(frame.name);
        roots.push({
          nodeKey: `frame:${rigPrefix}:${frame.name}`,
          kind: 'frame',
          name: frame.name,
          rigPath,
          tag: 'TF',
          searchText: `${frame.name} ${frame.parent}`.toLowerCase(),
          children: buildChildrenForAnchor(frame.name),
          onDelete: () => this.handleDeleteCustomFrame(frame.name, rigPath),
        });
      }
      for (const mount of rigSpec.mounts) {
        if (visitedMounts.has(mount.name)) continue;
        visitedMounts.add(mount.name);
        const nextMountPath = [...rigPath, mount.name];
        roots.push({
          nodeKey: `mount:${nextMountPath.join('/')}`,
          kind: 'mount',
          name: mount.name,
          mountPath: nextMountPath,
          displayLabel: `${mount.name} (${mount.rig.name})`,
          tag: nextMountPath.length > 1 ? `M·D${nextMountPath.length}` : 'MOUNT',
          searchText: `${mount.name} ${mount.rig.name} ${mount.parent}`.toLowerCase(),
          children: buildRigSubtree(mount.rig, nextMountPath),
          onDelete: () => {
            void this.handleDeleteMount(mount.name, nextMountPath);
          },
        });
      }

      return roots;
    };

    const filterTree = (nodes: HierarchyTreeNode[]): HierarchyTreeNode[] => {
      if (!q) return nodes;
      const out: HierarchyTreeNode[] = [];
      for (const node of nodes) {
        const filteredChildren = filterTree(node.children);
        if (node.searchText.includes(q) || filteredChildren.length > 0) {
          out.push({ ...node, children: filteredChildren });
        }
      }
      return out;
    };

    const countDescendants = (node: HierarchyTreeNode): number => {
      let total = node.children.length;
      for (const c of node.children) total += countDescendants(c);
      return total;
    };

    const renderNodes = (
      nodes: HierarchyTreeNode[],
      depth: number,
      ancestorHasNext: boolean[],
    ) => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]!;
        const isLast = i === nodes.length - 1;
        const hasChildren = node.children.length > 0;
        const isCollapsed = !q && hasChildren && this.collapsedTreeNodes.has(node.nodeKey);

        container.appendChild(
          this.buildTreeRow({
            kind: node.kind,
            name: node.name,
            floorId: node.floorId,
            rigPath: node.rigPath,
            mountPath: node.mountPath,
            displayLabel: node.displayLabel,
            tag: node.tag,
            depth,
            ancestorHasNext,
            isLast,
            hasChildren,
            isCollapsed,
            collapsedChildCount: isCollapsed ? countDescendants(node) : 0,
            onToggleCollapse: hasChildren
              ? () => {
                  if (this.collapsedTreeNodes.has(node.nodeKey)) {
                    this.collapsedTreeNodes.delete(node.nodeKey);
                  } else {
                    this.collapsedTreeNodes.add(node.nodeKey);
                  }
                  this.renderHierarchyTreeItems(container);
                }
              : undefined,
            onDelete: node.onDelete,
          }),
        );

        if (hasChildren && !isCollapsed) {
          renderNodes(node.children, depth + 1, [...ancestorHasNext, !isLast]);
        }
      }
    };

    if (this.spec) {
      const rootNodes = filterTree(buildRigSubtree(this.spec, []));
      renderNodes(rootNodes, 0, []);
    }

    if (this.floorItems.length > 0) {
      const floorNodes: HierarchyTreeNode[] = this.floorItems
        .filter((it) => !q || `${it.name} ${it.spec.name}`.toLowerCase().includes(q))
        .map((it) => ({
          nodeKey: `floor:${it.id}`,
          kind: 'floor',
          name: it.name,
          floorId: it.id,
          displayLabel: `${it.name} (${it.spec.name})`,
          tag: 'FLOOR',
          searchText: `${it.name} ${it.spec.name}`.toLowerCase(),
          children: [],
          onDelete: () => {
            void this.handleDeleteFloorItem(it.id);
          },
        }));

      if (floorNodes.length > 0) {
        const sectionHead = createEl('div', 'studio-section-head studio-tree-floor-head');
        sectionHead.append(
          createEl('span', 'studio-section-title', 'Floor (Unattached)'),
          createEl('span', 'studio-section-meta', String(floorNodes.length)),
        );
        container.appendChild(sectionHead);
        renderNodes(floorNodes, 0, []);
      }
    }
  }

  private buildTreeRow(params: {
    kind: 'link' | 'frame' | 'mount' | 'floor';
    name: string;
    floorId?: string;
    rigPath?: string[];
    mountPath?: string[];
    displayLabel?: string;
    tag: string;
    depth: number;
    ancestorHasNext?: boolean[];
    isLast?: boolean;
    hasChildren?: boolean;
    isCollapsed?: boolean;
    collapsedChildCount?: number;
    onToggleCollapse?: () => void;
    onDelete?: () => void;
  }): HTMLElement {
    const rowSel: StudioSelection =
      params.kind === 'floor'
        ? { kind: 'floor', id: params.floorId ?? params.name, name: params.name }
        : params.kind === 'mount'
          ? {
              kind: 'mount',
              name: params.name,
              ...(params.mountPath ? { mountPath: [...params.mountPath] } : {}),
            }
          : {
              kind: params.kind,
              name: params.name,
              ...(params.rigPath && params.rigPath.length > 0 ? { rigPath: [...params.rigPath] } : {}),
            };
    const isSelected =
      params.kind === 'floor'
        ? this.selection?.kind === 'floor' && this.selection.id === (params.floorId ?? params.name)
        : selectionsEqual(this.selection, rowSel);
    const row = createEl(
      'div',
      `studio-tree-row is-${params.kind}${isSelected ? ' is-selected' : ''}`,
    );
    row.setAttribute('role', 'treeitem');
    row.setAttribute('data-tree-kind', params.kind);
    row.setAttribute('data-tree-name', params.name);
    row.setAttribute('data-tree-depth', String(params.depth));
    if (params.hasChildren) {
      row.setAttribute('aria-expanded', params.isCollapsed ? 'false' : 'true');
    }

    row.addEventListener('click', () => {
      this.select(rowSel);
    });
    row.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.select(rowSel);
      this.setRightTab('tf_edit');
    });

    const main = createEl('div', 'studio-tree-row-main');

    // Directory-tree visual guide segments (`│`, `├─`, `└─`)
    if (params.depth > 0) {
      const guides = createEl('span', 'studio-tree-guides');
      guides.setAttribute('aria-hidden', 'true');
      const anc = params.ancestorHasNext ?? [];
      for (let d = 0; d < params.depth - 1; d++) {
        const seg = createEl(
          'span',
          `studio-tree-guide-col${anc[d] ? ' has-line' : ''}`,
        );
        guides.appendChild(seg);
      }
      const branch = createEl(
        'span',
        `studio-tree-guide-branch${params.isLast ? ' is-last' : ''}`,
      );
      guides.appendChild(branch);
      main.appendChild(guides);
    }

    // Expand/collapse caret for parent nodes (or aligned spacer for leaf nodes)
    if (params.hasChildren && params.onToggleCollapse) {
      const toggleBtn = createEl(
        'button',
        `studio-tree-caret${params.isCollapsed ? ' is-collapsed' : ''}`,
        params.isCollapsed ? '▸' : '▾',
      );
      toggleBtn.type = 'button';
      toggleBtn.title = params.isCollapsed ? 'Expand branch' : 'Collapse branch';
      toggleBtn.setAttribute('data-tree-toggle', 'true');
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        params.onToggleCollapse?.();
      });
      main.appendChild(toggleBtn);
    } else {
      main.appendChild(createEl('span', 'studio-tree-caret-spacer'));
    }

    main.append(
      createEl('span', 'studio-tree-glyph'),
      createEl('span', 'studio-tree-name', params.displayLabel ?? params.name),
    );
    if (params.isCollapsed && params.collapsedChildCount && params.collapsedChildCount > 0) {
      main.appendChild(
        createEl('span', 'studio-tree-collapsed-count', `+${params.collapsedChildCount}`),
      );
    }

    const right = createEl('div', 'studio-tree-row-right');
    right.appendChild(createEl('span', 'studio-tree-tag', params.tag));
    if (params.kind === 'mount' || params.kind === 'frame' || params.kind === 'floor') {
      const editBtn = createEl('button', 'studio-tree-edit', 'Edit');
      editBtn.type = 'button';
      editBtn.title = `Open ${params.name} in TF Edit`;
      editBtn.setAttribute('data-tree-edit', 'true');
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.select(rowSel);
        this.setRightTab('tf_edit');
      });
      right.appendChild(editBtn);
    }
    if (params.onDelete) {
      const delBtn = createEl('button', 'studio-tree-del', '×');
      delBtn.type = 'button';
      delBtn.title = `Remove ${params.name}`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        params.onDelete?.();
      });
      right.appendChild(delBtn);
    }

    row.append(main, right);
    return row;
  }

  // ==================== RIGHT PANE RENDERING ====================

  private renderRightPane(): void {
    this.rightBodyEl.innerHTML = '';
    this.numericInputs = {};
    this.fiducialFaceButtons.clear();

    if (this.rightTab === 'tf_tree') {
      this.renderTfTreeTab(this.rightBodyEl);
      return;
    }

    if (this.rightTab === 'contract') {
      if (!this.spec) {
        const card = createEl('section', 'studio-card');
        const head = createEl('div', 'studio-card-head');
        head.append(
          createEl('span', 'studio-card-title', 'Composed Contract & Drivers'),
          createEl('span', 'studio-kind-pill', 'EMPTY'),
        );
        card.append(
          head,
          createEl(
            'div',
            'studio-idle-note',
            'Empty canvas — load a rig from Catalog or Saved to inspect its streams and drivers.',
          ),
        );
        this.rightBodyEl.appendChild(card);
        return;
      }
      const stack = createEl('div', 'studio-inspector-stack');
      stack.append(this.buildContractAndDriversCard());
      this.rightBodyEl.appendChild(stack);
      return;
    }

    // Default: TF Edit
    if (!this.spec) {
      if (this.selection?.kind === 'floor') {
        const stack = createEl('div', 'studio-inspector-stack');
        stack.append(this.buildSelectionInspectorCard());
        this.rightBodyEl.appendChild(stack);
        return;
      }
      const card = createEl('section', 'studio-card');
      const head = createEl('div', 'studio-card-head');
      head.append(
        createEl('span', 'studio-card-title', 'Transform Inspector'),
        createEl('span', 'studio-kind-pill', 'EMPTY'),
      );
      card.append(
        head,
        createEl(
          'div',
          'studio-idle-note',
          'Empty canvas — drag or load a rig from Catalog or Saved, or press Ctrl+Z to restore.',
        ),
      );
      this.rightBodyEl.appendChild(card);
      return;
    }

    const stack = createEl('div', 'studio-inspector-stack');
    stack.append(this.buildSelectionInspectorCard());
    this.rightBodyEl.appendChild(stack);
  }

  private buildSelectionInspectorCard(): HTMLElement {
    const card = createEl('section', 'studio-card');

    if (!this.selection) {
      const head = createEl('div', 'studio-card-head');
      head.append(
        createEl('span', 'studio-card-title', 'Transform Inspector'),
        createEl('span', 'studio-kind-pill', 'IDLE'),
      );
      card.appendChild(head);

      if (this.inspectorError) {
        card.appendChild(createEl('div', 'studio-error-note', this.inspectorError));
      }

      const summaryField = createEl('div', 'studio-field-row');
      summaryField.appendChild(createEl('label', 'studio-field-label', 'Active Rig Assembly'));
      const input = createEl('input', 'studio-input');
      input.value = `${this.spec!.name} (${this.spec!.root_link} · ${this.spec!.mounts.length} mount${this.spec!.mounts.length === 1 ? '' : 's'})`;
      input.readOnly = true;
      summaryField.appendChild(input);
      card.appendChild(summaryField);

      card.appendChild(
        createEl(
          'div',
          'studio-idle-note',
          'Hover any rig to X-ray its 3D TF tree. Click a rig or TF square to inspect and edit transforms.',
        ),
      );

      const actions = createEl('div', 'studio-inline-actions');
      const addTfBtn = createEl('button', 'st-btn is-amber', '+ Add TF Frame');
      addTfBtn.type = 'button';
      addTfBtn.addEventListener('click', () =>
        this.handleAddCustomFrame(this.spec!.root_link, [], { focusInlineName: true }),
      );
      actions.appendChild(addTfBtn);

      const addOpticalBtn = createEl('button', 'st-btn is-amber', '+ Optical');
      addOpticalBtn.type = 'button';
      addOpticalBtn.setAttribute('data-action', 'add-optical-frame');
      addOpticalBtn.title = `Add REP-103 optical TF frame (${this.spec!.root_link}.optical, RPY -90°/0°/-90°)`;
      addOpticalBtn.addEventListener('click', () =>
        this.handleAddOpticalFrame(this.spec!.root_link, []),
      );
      actions.appendChild(addOpticalBtn);

      const quickEntry = this.findQuickAttachEntry(this.spec!, undefined, true);
      if (quickEntry) {
        const attachQuickBtn = createEl(
          'button',
          'st-btn is-accent',
          `+ Attach ${quickEntry.title}`,
        );
        attachQuickBtn.type = 'button';
        attachQuickBtn.addEventListener('click', () => {
          void this.attachCatalogEntryById(quickEntry.id, undefined, { targetRigPath: [] });
        });
        actions.appendChild(attachQuickBtn);
      }

      card.appendChild(actions);
      return card;
    }

    const sel = this.selection;

    if (sel.kind === 'floor') {
      const floorItem = this.floorItems.find((it) => it.id === sel.id);
      const head = createEl('div', 'studio-card-head');
      head.append(
        createEl('span', 'studio-card-title', 'Transform Inspector'),
        createEl('span', 'studio-kind-pill is-floor', 'FLOOR'),
      );
      card.appendChild(head);
      if (!floorItem) {
        card.appendChild(createEl('div', 'studio-section-meta', 'Floor item no longer exists.'));
        return card;
      }

      if (this.inspectorError) {
        card.appendChild(createEl('div', 'studio-error-note', this.inspectorError));
      }

      const selectedRigPath = sel.rigPath ?? [];
      const selectedFrameName =
        sel.frameName ??
        getRigSpecAtPath(floorItem.spec, selectedRigPath)?.root_link ??
        floorItem.spec.root_link;
      const selectedFrameLabel = formatQualifiedFrameLabel(selectedRigPath, selectedFrameName);
      const floorFrameId = makeFloorTfFrameId(floorItem.id, selectedRigPath, selectedFrameName);

      const tfGraph = this.viewport.getTfGraph();
      if (tfGraph) {
        const chain = computeAncestorChain(tfGraph, floorFrameId);
        if (chain.labels.length > 0) {
          const chainRow = createEl('div', 'studio-field-row');
          chainRow.appendChild(createEl('span', 'studio-field-label', 'TF Ancestor Chain'));
          const chainBox = createEl('div', 'studio-ancestor-chain', chain.labels.join(' → '));
          chainRow.appendChild(chainBox);
          card.appendChild(chainRow);
        }
      }

      const nameRow = createEl('div', 'studio-field-row');
      nameRow.appendChild(createEl('label', 'studio-field-label', 'Floor Object (Unattached)'));
      const nameInput = createEl('input', 'studio-input');
      nameInput.value = `${floorItem.name} (${floorItem.spec.name})`;
      nameInput.readOnly = true;
      nameRow.appendChild(nameInput);
      card.appendChild(nameRow);

      const frameRow = createEl('div', 'studio-field-row');
      frameRow.appendChild(createEl('label', 'studio-field-label', 'Selected Frame'));
      const frameInput = createEl('input', 'studio-input');
      frameInput.value = selectedFrameLabel;
      frameInput.readOnly = true;
      frameInput.setAttribute('data-floor-selected-frame', 'true');
      frameRow.appendChild(frameInput);
      card.appendChild(frameRow);

      const applyFloorNumeric = (nextXyz: Vec3, nextRpy: Vec3) => {
        if (!this.numericPreEditSnapshot) {
          this.numericPreEditSnapshot = this.currentSnapshot();
        }
        this.floorItems = updateFloorItem(this.floorItems, floorItem.id, {
          xyz: nextXyz,
          rpy_deg: nextRpy,
        });
        this.viewport.updateFloorItemsTransforms(this.floorItems, this.selection);
      };

      const makeFloorAxisInput = (
        label: string,
        val: number,
        step: string,
        digits: number,
        key: 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw',
        onChange: (nextNum: number) => void,
      ) => {
        const cell = createEl('div', 'studio-vec-cell');
        cell.appendChild(createEl('span', 'studio-vec-axis', label));
        const input = createEl('input', 'studio-input studio-num-input');
        input.type = 'number';
        input.step = step;
        input.value = formatCoord(val, digits);
        input.addEventListener('input', () => {
          const parsed = Number.parseFloat(input.value);
          if (Number.isFinite(parsed)) onChange(parsed);
        });
        input.addEventListener('change', () => this.commitPendingNumericEdit());
        input.addEventListener('blur', () => this.commitPendingNumericEdit());
        this.numericInputs[key] = input;
        cell.appendChild(input);
        return cell;
      };

      const posRow = createEl('div', 'studio-field-row');
      posRow.appendChild(createEl('span', 'studio-field-label', 'World Position XYZ (m)'));
      const posGrid = createEl('div', 'studio-vec-grid');
      posGrid.append(
        makeFloorAxisInput('X', floorItem.xyz[0], '0.01', 4, 'x', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric([v, cur.xyz[1], cur.xyz[2]], cur.rpy_deg);
        }),
        makeFloorAxisInput('Y', floorItem.xyz[1], '0.01', 4, 'y', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric([cur.xyz[0], v, cur.xyz[2]], cur.rpy_deg);
        }),
        makeFloorAxisInput('Z', floorItem.xyz[2], '0.01', 4, 'z', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric([cur.xyz[0], cur.xyz[1], v], cur.rpy_deg);
        }),
      );
      posRow.appendChild(posGrid);
      card.appendChild(posRow);

      const rotRow = createEl('div', 'studio-field-row');
      rotRow.appendChild(createEl('span', 'studio-field-label', 'Orientation RPY (deg)'));
      const rotGrid = createEl('div', 'studio-vec-grid');
      rotGrid.append(
        makeFloorAxisInput('R', floorItem.rpy_deg[0], '5', 2, 'roll', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric(cur.xyz, [v, cur.rpy_deg[1], cur.rpy_deg[2]]);
        }),
        makeFloorAxisInput('P', floorItem.rpy_deg[1], '5', 2, 'pitch', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric(cur.xyz, [cur.rpy_deg[0], v, cur.rpy_deg[2]]);
        }),
        makeFloorAxisInput('Y', floorItem.rpy_deg[2], '5', 2, 'yaw', (v) => {
          const cur = this.floorItems.find((i) => i.id === floorItem.id);
          if (cur) applyFloorNumeric(cur.xyz, [cur.rpy_deg[0], cur.rpy_deg[1], v]);
        }),
      );
      rotRow.appendChild(rotGrid);
      card.appendChild(rotRow);

      const actions = createEl('div', 'studio-inline-actions');
      const seatBtn = createEl('button', 'st-btn', 'Seat on Floor');
      seatBtn.type = 'button';
      seatBtn.addEventListener('click', () => this.handleSeatFloorItemOnFloor(floorItem.id));
      actions.appendChild(seatBtn);

      if (this.spec) {
        const wireBtn = createEl('button', 'st-btn is-accent', 'Connect Wire');
        wireBtn.type = 'button';
        wireBtn.setAttribute('data-action', 'connect-wire');
        wireBtn.title = `Click a host rig TF frame to connect "${selectedFrameLabel}"`;
        wireBtn.addEventListener('click', () => {
          this.viewport.startWireConnect(floorFrameId, 'click');
        });
        actions.appendChild(wireBtn);
      }

      const delBtn = createEl('button', 'st-btn is-danger', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        void this.handleDeleteFloorItem(floorItem.id);
      });
      actions.appendChild(delBtn);

      card.appendChild(actions);
      return card;
    }

    const resolvedMount = resolveActiveMountForSelection(this.spec, sel);
    const isLinkControllingMount = Boolean(sel.kind === 'link' && resolvedMount);

    const head = createEl('div', 'studio-card-head');
    head.append(
      createEl('span', 'studio-card-title', 'Transform Inspector'),
      createEl(
        'span',
        `studio-kind-pill is-${isLinkControllingMount ? 'mount' : sel.kind}`,
        isLinkControllingMount
          ? 'LINK · MOUNT'
          : sel.kind === 'link'
            ? 'LINK'
            : sel.kind === 'frame'
              ? 'TF FRAME'
              : 'MOUNT',
      ),
    );
    card.appendChild(head);

    if (this.inspectorError) {
      card.appendChild(createEl('div', 'studio-error-note', this.inspectorError));
    }

    // Show TF Ancestor Chain breadcrumb for the active selection
    const tfGraph = this.viewport.getTfGraph();
    const selRigPath = getSelectionRigPath(sel);
    const hostLinkFrameId =
      sel.kind === 'link' ? makeTfFrameId(sel.rigPath ?? [], sel.name) : null;
    const selFrameId = resolvedMount
      ? makeTfFrameId(resolvedMount.mountPath, resolvedMount.mount.rig.root_link)
      : sel.kind === 'mount'
        ? (() => {
            const subSpec = getRigSpecAtPath(this.spec!, selRigPath);
            return subSpec ? makeTfFrameId(selRigPath, subSpec.root_link) : null;
          })()
        : makeTfFrameId(sel.rigPath ?? [], sel.name);
    if (tfGraph && selFrameId) {
      const chain = computeAncestorChain(tfGraph, selFrameId);
      if (chain.labels.length > 0) {
        const chainRow = createEl('div', 'studio-field-row');
        chainRow.appendChild(createEl('span', 'studio-field-label', 'TF Ancestor Chain'));
        const chainBox = createEl('div', 'studio-ancestor-chain', chain.labels.join(' → '));
        chainRow.appendChild(chainBox);
        card.appendChild(chainRow);
      }
    }

    if (sel.kind === 'link' && !resolvedMount) {
      const rigPath = sel.rigPath ?? [];
      const nameField = createEl('div', 'studio-field-row');
      nameField.appendChild(
        createEl(
          'label',
          'studio-field-label',
          rigPath.length > 0 ? `Link Name (${rigPath.join('/')})` : 'Link Name (URDF / GLB)',
        ),
      );
      const input = createEl('input', 'studio-input');
      input.value = sel.name;
      input.readOnly = true;
      nameField.appendChild(input);
      card.appendChild(nameField);

      const linkMat = this.viewport.getLinkTransform(sel.name, rigPath);
      if (linkMat) {
        const tf = threeMatrixToRosTransform(linkMat);
        card.appendChild(this.buildReadOnlyVec3Row('Position in Rig Root (m)', tf.xyz, 4));
        card.appendChild(this.buildReadOnlyVec3Row('Orientation RPY (deg)', tf.rpy_deg, 1));
      }

      const actions = createEl('div', 'studio-inline-actions');
      const addTfBtn = createEl('button', 'st-btn is-amber', '+ Add TF Frame');
      addTfBtn.type = 'button';
      addTfBtn.addEventListener('click', () =>
        this.handleAddCustomFrame(sel.name, rigPath, { focusInlineName: true }),
      );
      actions.appendChild(addTfBtn);

      const addOpticalBtn = createEl('button', 'st-btn is-amber', '+ Optical');
      addOpticalBtn.type = 'button';
      addOpticalBtn.setAttribute('data-action', 'add-optical-frame');
      addOpticalBtn.title = `Add REP-103 optical TF frame (${sel.name}.optical, RPY -90°/0°/-90°)`;
      addOpticalBtn.addEventListener('click', () => this.handleAddOpticalFrame(sel.name, rigPath));
      actions.appendChild(addOpticalBtn);

      if (selFrameId) {
        const wireBtn = createEl('button', 'st-btn', 'Connect Wire');
        wireBtn.type = 'button';
        wireBtn.addEventListener('click', () => this.viewport.startWireConnect(selFrameId, 'click'));
        actions.appendChild(wireBtn);
      }

      const targetRig = getRigSpecAtPath(this.spec!, rigPath) ?? this.spec!;
      const quickEntry = this.findQuickAttachEntry(targetRig, sel.name, rigPath.length === 0);
      if (quickEntry) {
        const attachQuickBtn = createEl(
          'button',
          'st-btn is-accent',
          `+ Attach ${quickEntry.title}`,
        );
        attachQuickBtn.type = 'button';
        attachQuickBtn.addEventListener('click', () => {
          void this.attachCatalogEntryById(quickEntry.id, sel.name, { targetRigPath: rigPath });
        });
        actions.appendChild(attachQuickBtn);
      }

      card.appendChild(actions);
      return card;
    }

    // If a host link TF with mounted child rig(s) is selected, show connected-mount selector
    // (pill bar when >1 child mounts, compact note when 1) above the full mount controls.
    if (sel.kind === 'link' && resolvedMount) {
      const hostRigPath = sel.rigPath ?? [];
      if (resolvedMount.allConnectedMounts.length > 1) {
        const mountBarRow = createEl('div', 'studio-field-row studio-connected-mounts');
        mountBarRow.setAttribute('data-connected-mount-pills', 'true');
        mountBarRow.appendChild(
          createEl(
            'span',
            'studio-field-label',
            `Connected Mounts on "${sel.name}" (${resolvedMount.allConnectedMounts.length})`,
          ),
        );
        const pillsWrap = createEl('div', 'studio-connected-mount-pills');
        const activeKey = rigPathKey(resolvedMount.mountPath);
        for (const entry of resolvedMount.allConnectedMounts) {
          const entryKey = rigPathKey(entry.mountPath);
          const isActive = entryKey === activeKey;
          const pill = createEl(
            'button',
            `studio-connected-mount-pill${isActive ? ' is-active' : ''}`,
            entry.mount.name,
          );
          pill.type = 'button';
          pill.setAttribute('data-connected-mount', entryKey);
          pill.setAttribute('aria-pressed', isActive ? 'true' : 'false');
          pill.addEventListener('click', () => {
            this.select({
              kind: 'link',
              name: sel.name,
              ...(hostRigPath.length > 0 ? { rigPath: [...hostRigPath] } : {}),
              activeMountPath: [...entry.mountPath],
            });
          });
          pillsWrap.appendChild(pill);
        }
        mountBarRow.appendChild(pillsWrap);
        card.appendChild(mountBarRow);
      } else {
        const note = createEl(
          'div',
          'studio-connected-mount-note',
          resolvedMount.isHostLink
            ? `Host TF "${sel.name}" → mounted rig "${resolvedMount.mount.name}"`
            : `Rig TF "${sel.name}" → controlling mount "${resolvedMount.mount.name}"`,
        );
        note.setAttribute('data-host-link-mount-note', 'true');
        card.appendChild(note);
      }
    }

    // Editable custom TF Frame or Mount (including host-link-controlled Mount at arbitrary depth >= 0)
    const isFrame = sel.kind === 'frame';
    const frameRigPath = isFrame ? (sel.rigPath ?? []) : [];
    const mountPath = !isFrame
      ? (resolvedMount ? resolvedMount.mountPath : getSelectionMountPath(sel as Extract<StudioSelection, { kind: 'mount' }>))
      : [];
    const ownerRigPath = isFrame ? frameRigPath : mountPath.slice(0, -1);
    const ownerRigSpec = getRigSpecAtPath(this.spec!, ownerRigPath);

    const item = isFrame
      ? ownerRigSpec?.frames.find((f) => f.name === sel.name)
      : getMountAtPath(this.spec!, mountPath);

    if (!item || !ownerRigSpec) {
      card.appendChild(createEl('div', 'studio-section-meta', 'Selected item no longer exists.'));
      return card;
    }

    // Name field
    const nameRow = createEl('div', 'studio-field-row');
    nameRow.appendChild(
      createEl('label', 'studio-field-label', isFrame ? 'Frame Name' : 'Mount Name'),
    );
    const nameInput = createEl('input', 'studio-input');
    nameInput.value = item.name;
    const commitName = () => {
      if (!this.spec) return;
      const nextName = nameInput.value.trim();
      if (!nextName || nextName === item.name) {
        nameInput.value = item.name;
        return;
      }
      try {
        if (isFrame) {
          const res = updateCustomFrameAtPath(this.spec, frameRigPath, item.name, {
            name: nextName,
          });
          this.recordHistoryCheckpoint();
          this.spec = res.spec;
          this.selection = {
            kind: 'frame',
            name: res.frame.name,
            ...(frameRigPath.length > 0 ? { rigPath: [...frameRigPath] } : {}),
          };
          this.viewport.updateTransformsFromSpec(this.spec, this.selection);
        } else {
          const res = updateMountAtPath(this.spec, mountPath, { name: nextName });
          this.recordHistoryCheckpoint();
          this.spec = res.spec;
          if (sel.kind === 'link') {
            this.selection = {
              kind: 'link',
              name: sel.name,
              ...(sel.rigPath && sel.rigPath.length > 0 ? { rigPath: [...sel.rigPath] } : {}),
              activeMountPath: res.mountPath,
            };
          } else {
            this.selection = { kind: 'mount', name: res.mount.name, mountPath: res.mountPath };
          }
          void this.viewport.setSpec(this.spec, {
            selection: this.selection,
            resetCamera: false,
          });
        }
        this.inspectorError = null;
        this.buildPersistence.saveNow(this.spec);
        this.updateRigBadge();
        this.renderLeftPane({ catalogDirty: false });
        this.renderRightPane();
        this.syncToolbarButtons();
      } catch (err) {
        this.inspectorError = err instanceof Error ? err.message : String(err);
        this.renderRightPane();
      }
    };
    nameInput.addEventListener('change', commitName);
    nameRow.appendChild(nameInput);
    card.appendChild(nameRow);

    // Parent dropdown (cycle-safe for TF frames)
    const parentRow = createEl('div', 'studio-field-row');
    parentRow.appendChild(createEl('label', 'studio-field-label', 'Parent Link / TF Frame'));
    const parentSelect = createEl('select', 'studio-select');
    const validParents = isFrame
      ? getValidParentsForFrame(ownerRigSpec, item.name)
      : getAllConnectionPoints(ownerRigSpec);
    for (const p of validParents) {
      const opt = createEl('option', undefined, p);
      opt.value = p;
      if (p === item.parent) opt.selected = true;
      parentSelect.appendChild(opt);
    }
    parentSelect.addEventListener('change', () => {
      if (!this.spec) return;
      try {
        const nextSpec = isFrame
          ? updateCustomFrameAtPath(this.spec, frameRigPath, item.name, {
              parent: parentSelect.value,
            }).spec
          : updateMountAtPath(this.spec, mountPath, {
              parent: parentSelect.value,
            }).spec;
        this.recordHistoryCheckpoint();
        this.spec = nextSpec;
        this.buildPersistence.saveNow(this.spec);
        this.inspectorError = null;
        this.viewport.updateTransformsFromSpec(this.spec, this.selection);
        this.renderLeftPane();
        this.renderRightPane();
        this.syncToolbarButtons();
      } catch (err) {
        this.inspectorError = err instanceof Error ? err.message : String(err);
        this.renderRightPane();
      }
    });
    parentRow.appendChild(parentSelect);
    card.appendChild(parentRow);

    // Numeric X/Y/Z (m) and Roll/Pitch/Yaw (deg)
    const applyNumericPatch = () => {
      if (!this.spec) return;
      if (!this.numericPreEditSnapshot) {
        this.numericPreEditSnapshot = this.currentSnapshot();
      }
      const xyz: Vec3 = [
        parseFloat(this.numericInputs.x?.value ?? '0') || 0,
        parseFloat(this.numericInputs.y?.value ?? '0') || 0,
        parseFloat(this.numericInputs.z?.value ?? '0') || 0,
      ];
      const rpy_deg: Vec3 = [
        parseFloat(this.numericInputs.roll?.value ?? '0') || 0,
        parseFloat(this.numericInputs.pitch?.value ?? '0') || 0,
        parseFloat(this.numericInputs.yaw?.value ?? '0') || 0,
      ];
      if (isFrame) {
        this.spec = updateCustomFrameAtPath(this.spec, frameRigPath, item.name, {
          xyz,
          rpy_deg,
        }).spec;
      } else {
        this.spec = updateMountAtPath(this.spec, mountPath, { xyz, rpy_deg }).spec;
      }
      this.buildPersistence.scheduleSave(this.spec);
      this.updateRigBadge();
      this.syncToolbarButtons();
      if (this.leftTab === 'saved') {
        this.renderLeftPane();
      }
      this.viewport.updateTransformsFromSpec(this.spec, this.selection);
      this.syncFiducialFacePresetButtons(rpy_deg);
      this.syncToolbarButtons();
    };

    card.appendChild(
      this.buildEditableVec3Row(
        'Translation XYZ (m · ROS Z-up)',
        [
          { key: 'x', label: 'X', cls: 'is-x', value: item.xyz[0] },
          { key: 'y', label: 'Y', cls: 'is-y', value: item.xyz[1] },
          { key: 'z', label: 'Z', cls: 'is-z', value: item.xyz[2] },
        ],
        0.005,
        4,
        applyNumericPatch,
      ),
    );

    card.appendChild(
      this.buildEditableVec3Row(
        'Rotation RPY (deg · Extrinsic XYZ)',
        [
          { key: 'roll', label: 'ROLL', cls: 'is-x', value: item.rpy_deg[0] },
          { key: 'pitch', label: 'PITCH', cls: 'is-y', value: item.rpy_deg[1] },
          { key: 'yaw', label: 'YAW', cls: 'is-z', value: item.rpy_deg[2] },
        ],
        1,
        2,
        applyNumericPatch,
      ),
    );

    if (!isFrame && getFiducialSpec((item as RigMount).rig)) {
      card.appendChild(this.buildFiducialInspectorSection(item as RigMount, mountPath));
    }

    // Actions row
    const actions = createEl('div', 'studio-inline-actions');
    if (isFrame) {
      const addChildBtn = createEl('button', 'st-btn is-amber', '+ Child TF Frame');
      addChildBtn.type = 'button';
      addChildBtn.addEventListener('click', () =>
        this.handleAddCustomFrame(item.name, frameRigPath, { focusInlineName: true }),
      );
      actions.appendChild(addChildBtn);

      const addOpticalBtn = createEl('button', 'st-btn is-amber', '+ Optical');
      addOpticalBtn.type = 'button';
      addOpticalBtn.setAttribute('data-action', 'add-optical-frame');
      addOpticalBtn.title = `Add REP-103 optical TF frame (${item.name}.optical, RPY -90°/0°/-90°)`;
      addOpticalBtn.addEventListener('click', () =>
        this.handleAddOpticalFrame(item.name, frameRigPath),
      );
      actions.appendChild(addOpticalBtn);

      if (selFrameId) {
        const wireBtn = createEl('button', 'st-btn', 'Connect Wire');
        wireBtn.type = 'button';
        wireBtn.addEventListener('click', () => this.viewport.startWireConnect(selFrameId, 'click'));
        actions.appendChild(wireBtn);
      }

      const delBtn = createEl('button', 'st-btn is-danger', 'Delete Frame');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => this.handleDeleteCustomFrame(item.name, frameRigPath));
      actions.appendChild(delBtn);
    } else {
      if (selFrameId) {
        const wireBtn = createEl('button', 'st-btn is-accent', 'Re-Connect Wire');
        wireBtn.type = 'button';
        wireBtn.addEventListener('click', () => this.viewport.startWireConnect(selFrameId, 'click'));
        actions.appendChild(wireBtn);
      }
      const delBtn = createEl('button', 'st-btn is-danger', 'Detach Mount');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        void this.handleDeleteMount(item.name, mountPath);
      });
      actions.appendChild(delBtn);
    }
    card.appendChild(actions);

    // Compact host-link action footer so `+ Add TF Frame` & `Connect Wire` stay accessible
    // when a host link TF with mounted child rig(s) is selected.
    if (sel.kind === 'link' && resolvedMount) {
      const hostRigPath = sel.rigPath ?? [];
      const hostStrip = createEl('div', 'studio-host-link-strip');
      hostStrip.setAttribute('data-host-link-actions', 'true');
      hostStrip.appendChild(
        createEl('span', 'studio-field-label', `Host Link Actions · ${sel.name}`),
      );
      const hostActions = createEl('div', 'studio-inline-actions');

      const addTfBtn = createEl('button', 'st-btn is-amber', '+ Add TF Frame');
      addTfBtn.type = 'button';
      addTfBtn.addEventListener('click', () =>
        this.handleAddCustomFrame(sel.name, hostRigPath, { focusInlineName: true }),
      );
      hostActions.appendChild(addTfBtn);

      const addOpticalBtn = createEl('button', 'st-btn is-amber', '+ Optical');
      addOpticalBtn.type = 'button';
      addOpticalBtn.setAttribute('data-action', 'add-optical-frame');
      addOpticalBtn.title = `Add REP-103 optical TF frame (${sel.name}.optical, RPY -90°/0°/-90°)`;
      addOpticalBtn.addEventListener('click', () =>
        this.handleAddOpticalFrame(sel.name, hostRigPath),
      );
      hostActions.appendChild(addOpticalBtn);

      if (hostLinkFrameId) {
        const wireBtn = createEl('button', 'st-btn', 'Connect Wire');
        wireBtn.type = 'button';
        wireBtn.addEventListener('click', () =>
          this.viewport.startWireConnect(hostLinkFrameId, 'click'),
        );
        hostActions.appendChild(wireBtn);
      }

      const hostRig = getRigSpecAtPath(this.spec!, hostRigPath) ?? this.spec!;
      const quickEntry = this.findQuickAttachEntry(hostRig, sel.name, hostRigPath.length === 0);
      if (quickEntry) {
        const attachQuickBtn = createEl('button', 'st-btn', `+ Attach ${quickEntry.title}`);
        attachQuickBtn.type = 'button';
        attachQuickBtn.addEventListener('click', () => {
          void this.attachCatalogEntryById(quickEntry.id, sel.name, { targetRigPath: hostRigPath });
        });
        hostActions.appendChild(attachQuickBtn);
      }

      hostStrip.appendChild(hostActions);
      card.appendChild(hostStrip);
    }

    return card;
  }

  private findQuickAttachEntry(
    targetRig: RigSpec,
    parentFrame: string | undefined,
    isRootTarget: boolean,
  ): CatalogEntry | null {
    const entries = this.catalog?.entries;
    if (!entries || entries.length === 0) return null;
    const attachable = entries.filter((e) => isAttachableCatalogEntry(e));
    if (attachable.length === 0) return null;

    if (parentFrame) {
      const matched = attachable.find((e) =>
        e.mount_hints?.some((h) => h.parent === parentFrame && (!h.root_only || isRootTarget)),
      );
      if (matched) return matched;
    } else {
      const validParents = new Set(getAllConnectionPoints(targetRig));
      const matched = attachable.find((e) =>
        e.mount_hints?.some((h) => validParents.has(h.parent) && (!h.root_only || isRootTarget)),
      );
      if (matched) return matched;
    }

    return attachable[0] ?? null;
  }

  private syncFiducialFacePresetButtons(rpyDeg: Readonly<Vec3>): void {
    if (this.fiducialFaceButtons.size === 0) return;
    const matched = matchFiducialFacePreset(rpyDeg);
    for (const [id, btn] of this.fiducialFaceButtons) {
      const active = id === matched;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  private buildFiducialInspectorSection(mount: RigMount, mountPath: string[]): HTMLElement {
    const fiducial = getFiducialSpec(mount.rig)!;
    const families = listFiducialFamilies();
    const currentFamilyDef = getFiducialFamily(fiducial.family) ?? families[0]!;
    const dims = computeFiducialPlaqueDimensions(fiducial);

    const section = createEl('div', 'studio-fiducial-section');
    section.setAttribute('data-fiducial-controls', 'true');

    const head = createEl('div', 'studio-fiducial-head');
    head.appendChild(createEl('span', 'studio-field-label', 'Fiducial Marker'));
    const badgeEl = createEl(
      'span',
      'studio-fiducial-badge',
      `${fiducial.family} · ID ${fiducial.tag_id}`,
    );
    badgeEl.setAttribute('data-fiducial-summary', 'true');
    head.appendChild(badgeEl);
    section.appendChild(head);

    // Family selector (extensible registry)
    const familyRow = createEl('div', 'studio-field-row');
    familyRow.appendChild(createEl('label', 'studio-field-label', 'Family'));
    const familySelect = createEl('select', 'studio-select');
    familySelect.setAttribute('data-fiducial-family', 'true');
    for (const fam of families) {
      const opt = createEl('option', undefined, fam.label);
      opt.value = fam.id;
      if (fam.id === fiducial.family) opt.selected = true;
      familySelect.appendChild(opt);
    }
    familySelect.addEventListener('change', () => {
      if (!this.spec) return;
      this.commitPendingNumericEdit();
      const nextFamily = familySelect.value;
      const res = updateMountFiducialAtPath(this.spec, mountPath, { family: nextFamily });
      this.recordHistoryCheckpoint();
      this.spec = res.spec;
      this.buildPersistence.saveNow(this.spec);
      this.updateRigBadge();
      void this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: false,
      });
      this.renderRightPane();
      this.syncToolbarButtons();
    });
    familyRow.appendChild(familySelect);
    section.appendChild(familyRow);

    // Tag ID + Border Size (m) two-column grid
    const paramGrid = createEl('div', 'studio-fiducial-param-grid');

    const idField = createEl('div', 'studio-field-row');
    idField.appendChild(
      createEl(
        'label',
        'studio-field-label',
        `Tag ID (${currentFamilyDef.minId}–${currentFamilyDef.maxId})`,
      ),
    );
    const idInput = createEl('input', 'studio-input');
    idInput.type = 'number';
    idInput.min = String(currentFamilyDef.minId);
    idInput.max = String(currentFamilyDef.maxId);
    idInput.step = '1';
    idInput.value = String(fiducial.tag_id);
    idInput.setAttribute('data-fiducial-tag-id', 'true');
    idField.appendChild(idInput);

    const sizeField = createEl('div', 'studio-field-row');
    sizeField.appendChild(createEl('label', 'studio-field-label', 'Size (m · 8×8 border)'));
    const sizeInput = createEl('input', 'studio-input');
    sizeInput.type = 'number';
    sizeInput.min = String(MIN_FIDUCIAL_SIZE_M);
    sizeInput.max = String(MAX_FIDUCIAL_SIZE_M);
    sizeInput.step = '0.01';
    sizeInput.value = formatCoord(fiducial.size_m, 3);
    sizeInput.setAttribute('data-fiducial-size-m', 'true');
    sizeField.appendChild(sizeInput);

    paramGrid.append(idField, sizeField);
    section.appendChild(paramGrid);

    const metaEl = createEl(
      'div',
      'studio-fiducial-meta',
      `Plaque w/ quiet zone: ${dims.totalSizeM.toFixed(3)} m (${currentFamilyDef.totalCells}×${currentFamilyDef.totalCells} cells)`,
    );
    metaEl.setAttribute('data-fiducial-total-size', 'true');
    section.appendChild(metaEl);

    const applyFiducialNumericEdit = (
      patch: { tag_id?: number; size_m?: number },
      commit: boolean,
    ) => {
      if (!this.spec) return;
      if (!this.numericPreEditSnapshot) {
        this.numericPreEditSnapshot = this.currentSnapshot();
      }
      const res = updateMountFiducialAtPath(this.spec, mountPath, patch);
      const updatedFiducial = getFiducialSpec(res.mount.rig)!;
      const updatedFam = getFiducialFamily(updatedFiducial.family) ?? currentFamilyDef;
      const updatedDims = computeFiducialPlaqueDimensions(updatedFiducial);

      this.spec = res.spec;
      badgeEl.textContent = `${updatedFiducial.family} · ID ${updatedFiducial.tag_id}`;
      metaEl.textContent = `Plaque w/ quiet zone: ${updatedDims.totalSizeM.toFixed(3)} m (${updatedFam.totalCells}×${updatedFam.totalCells} cells)`;

      if (commit) {
        idInput.value = String(updatedFiducial.tag_id);
        sizeInput.value = formatCoord(updatedFiducial.size_m, 3);
        this.commitPendingNumericEdit();
        this.buildPersistence.saveNow(this.spec);
      } else {
        this.buildPersistence.scheduleSave(this.spec);
      }
      this.updateRigBadge();
      this.syncToolbarButtons();
      void this.viewport.setSpec(this.spec, {
        selection: this.selection,
        resetCamera: false,
      });
    };

    idInput.addEventListener('input', () => {
      const parsed = Number.parseInt(idInput.value, 10);
      if (!Number.isFinite(parsed)) return;
      const clamped = currentFamilyDef.clampTagId(parsed);
      applyFiducialNumericEdit({ tag_id: clamped }, false);
    });
    idInput.addEventListener('change', () => {
      const parsed = Number.parseInt(idInput.value, 10);
      const clamped = Number.isFinite(parsed)
        ? currentFamilyDef.clampTagId(parsed)
        : (getFiducialSpec(getMountAtPath(this.spec!, mountPath)?.rig)?.tag_id ?? 0);
      applyFiducialNumericEdit({ tag_id: clamped }, true);
    });
    idInput.addEventListener('blur', () => {
      const cur =
        getFiducialSpec(getMountAtPath(this.spec!, mountPath)?.rig)?.tag_id ?? fiducial.tag_id;
      idInput.value = String(cur);
      this.commitPendingNumericEdit();
    });

    sizeInput.addEventListener('input', () => {
      const parsed = Number.parseFloat(sizeInput.value);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      const clamped = clampFiducialSizeM(parsed);
      applyFiducialNumericEdit({ size_m: clamped }, false);
    });
    sizeInput.addEventListener('change', () => {
      const parsed = Number.parseFloat(sizeInput.value);
      const fallback =
        getFiducialSpec(getMountAtPath(this.spec!, mountPath)?.rig)?.size_m ?? fiducial.size_m;
      const clamped = Number.isFinite(parsed) && parsed > 0 ? clampFiducialSizeM(parsed) : fallback;
      applyFiducialNumericEdit({ size_m: clamped }, true);
    });
    sizeInput.addEventListener('blur', () => {
      const cur =
        getFiducialSpec(getMountAtPath(this.spec!, mountPath)?.rig)?.size_m ?? fiducial.size_m;
      sizeInput.value = formatCoord(cur, 3);
      this.commitPendingNumericEdit();
    });

    // Quick face-orientation presets (Left / Right / Front / Rear / Top / Bottom)
    const faceRow = createEl('div', 'studio-field-row');
    faceRow.appendChild(createEl('span', 'studio-field-label', 'Face Orientation (Parent ROS)'));
    const faceGrid = createEl('div', 'studio-fiducial-face-grid');
    const activeFace = matchFiducialFacePreset(mount.rpy_deg);

    for (const preset of FIDUCIAL_FACE_PRESETS) {
      const isActive = activeFace === preset.id;
      const btn = createEl(
        'button',
        `st-btn is-sm studio-fiducial-face-btn${isActive ? ' is-active' : ''}`,
        preset.label,
      );
      btn.type = 'button';
      btn.setAttribute('data-fiducial-face', preset.id);
      btn.setAttribute('aria-pressed', String(isActive));
      btn.title = `Face ${preset.label} (+Z outward [${preset.normalRos.join(', ')}], RPY [${preset.rpy_deg.join('°, ')}°])`;
      btn.addEventListener('click', () => {
        if (!this.spec) return;
        this.commitPendingNumericEdit();
        this.recordHistoryCheckpoint();
        const nextRpy: Vec3 = [preset.rpy_deg[0], preset.rpy_deg[1], preset.rpy_deg[2]];
        this.spec = updateMountAtPath(this.spec, mountPath, { rpy_deg: nextRpy }).spec;
        this.buildPersistence.saveNow(this.spec);
        this.viewport.updateTransformsFromSpec(this.spec, this.selection);
        this.renderRightPane();
        this.syncToolbarButtons();
      });
      this.fiducialFaceButtons.set(preset.id, btn);
      faceGrid.appendChild(btn);
    }
    faceRow.appendChild(faceGrid);
    section.appendChild(faceRow);

    return section;
  }

  private buildReadOnlyVec3Row(label: string, values: Vec3, decimals: number): HTMLElement {
    const row = createEl('div', 'studio-field-row');
    row.appendChild(createEl('span', 'studio-field-label', label));
    const grid = createEl('div', 'studio-vec3-grid');
    const axisLabels = ['X', 'Y', 'Z'];
    const axisCls = ['is-x', 'is-y', 'is-z'];
    for (let i = 0; i < 3; i++) {
      const col = createEl('div', 'studio-axis-field');
      col.appendChild(createEl('span', `studio-axis-label ${axisCls[i]}`, axisLabels[i]!));
      const input = createEl('input', 'studio-input');
      input.readOnly = true;
      input.value = formatCoord(values[i]!, decimals);
      col.appendChild(input);
      grid.appendChild(col);
    }
    row.appendChild(grid);
    return row;
  }

  private buildEditableVec3Row(
    label: string,
    axes: Array<{
      key: 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw';
      label: string;
      cls: string;
      value: number;
    }>,
    step: number,
    decimals: number,
    onChange: () => void,
  ): HTMLElement {
    const row = createEl('div', 'studio-field-row');
    row.appendChild(createEl('span', 'studio-field-label', label));
    const grid = createEl('div', 'studio-vec3-grid');
    for (const ax of axes) {
      const col = createEl('div', 'studio-axis-field');
      col.appendChild(createEl('span', `studio-axis-label ${ax.cls}`, ax.label));
      const input = createEl('input', 'studio-input');
      input.type = 'number';
      input.step = String(step);
      input.value = formatCoord(ax.value, decimals);
      input.setAttribute('data-axis-input', ax.key);
      input.addEventListener('input', onChange);
      input.addEventListener('change', () => {
        onChange();
        this.commitPendingNumericEdit();
      });
      input.addEventListener('blur', () => {
        this.commitPendingNumericEdit();
      });
      this.numericInputs[ax.key] = input;
      col.appendChild(input);
      grid.appendChild(col);
    }
    row.appendChild(grid);
    return row;
  }

  private buildContractAndDriversCard(): HTMLElement {
    const card = createEl('section', 'studio-card');
    const summary = aggregateComposedContract(this.spec!);

    const head = createEl('div', 'studio-card-head');
    head.append(
      createEl('span', 'studio-card-title', 'Composed Contract & Drivers'),
      createEl(
        'span',
        'studio-section-meta',
        `${summary.allInputs.length} IN · ${summary.allOutputs.length} OUT`,
      ),
    );
    card.appendChild(head);

    // Ports per rig
    for (const rig of summary.rigs) {
      const block = createEl('div', `studio-contract-rig${rig.isRoot ? '' : ' is-subrig'}`);
      const rHead = createEl('div', 'studio-contract-rig-head');
      const rigLabel = rig.isRoot ? rig.rigName : `+ ${rig.mountName} (${rig.rigName})`;
      rHead.append(
        createEl('span', 'studio-contract-rig-name', rigLabel),
        createEl('span', 'studio-contract-class', rig.contractName ?? 'NoContract'),
      );
      block.appendChild(rHead);

      if (rig.inputs.length > 0) {
        block.appendChild(createEl('div', 'studio-port-group-label is-in', '← IN · SINKPORT'));
        for (const inp of rig.inputs) {
          const prow = createEl('div', 'studio-port-row is-in');
          prow.append(
            createEl('span', 'studio-port-topic', `← ${inp.topic}`),
            createEl('span', 'studio-port-type', inp.type + (inp.optional ? ' ?' : '')),
          );
          block.appendChild(prow);
        }
      }

      if (rig.outputs.length > 0) {
        block.appendChild(createEl('div', 'studio-port-group-label is-out', '→ OUT · STREAM'));
        for (const out of rig.outputs) {
          const prow = createEl('div', 'studio-port-row is-out');
          prow.append(
            createEl('span', 'studio-port-topic', `→ ${out.topic}`),
            createEl('span', 'studio-port-type', out.type + (out.optional ? ' ?' : '')),
          );
          block.appendChild(prow);
        }
      }

      if (rig.inputs.length === 0 && rig.outputs.length === 0) {
        block.appendChild(createEl('div', 'studio-section-meta', 'No typed contract ports bound'));
      }
      card.appendChild(block);
    }

    // World selector tabs for Drivers
    const worldTabs = createEl('div', 'studio-world-tabs');
    for (const world of summary.worlds.slice(0, 3)) {
      const btn = createEl(
        'button',
        `studio-world-tab${world === this.activeWorld ? ' is-active' : ''}`,
        WORLD_LABELS[world] ?? world,
      );
      btn.type = 'button';
      btn.setAttribute('data-studio-world', world);
      btn.addEventListener('click', () => {
        this.activeWorld = world;
        this.renderRightPane();
      });
      worldTabs.appendChild(btn);
    }
    card.appendChild(worldTabs);

    const driversList = createEl('div');
    for (const drv of summary.driversForWorld(this.activeWorld)) {
      const row = createEl('div', `studio-driver-row${drv.isRoot ? '' : ' is-subrig'}`);
      const top = createEl('div', 'studio-driver-top');
      top.append(
        createEl('span', undefined, drv.isRoot ? drv.rigName : `+ ${drv.mountName} (${drv.rigName})`),
        createEl('span', undefined, this.activeWorld.toUpperCase()),
      );
      const cls = createEl(
        'div',
        `studio-driver-class${drv.driver ? '' : ' is-unbound'}`,
        drv.className,
      );
      const modText = drv.kwargsSummary
        ? `${drv.modulePath} (${drv.kwargsSummary})`
        : drv.modulePath;
      const mod = createEl('div', 'studio-driver-mod', modText);
      row.append(top, cls, mod);
      driversList.appendChild(row);
    }
    card.appendChild(driversList);

    return card;
  }

  // ==================== MODALS (IMPORT / EXPORT / URDF / PYTHON / WIDGET) ====================

  private disposeActiveModal(): void {
    if (this.activeWidgetModal) {
      this.activeWidgetModal.dispose();
      this.activeWidgetModal = null;
    }
  }

  private openModal(mode: Exclude<ModalMode, null>): void {
    this.closeExportMenu();
    this.disposeActiveModal();
    this.modalMode = mode;
    this.urdfModalSeq += 1;
    this.renderModal();
  }

  private closeModal(): void {
    this.disposeActiveModal();
    this.modalMode = null;
    this.urdfModalSeq += 1;
    this.modalRootEl.innerHTML = '';
  }

  private renderModal(): void {
    this.disposeActiveModal();
    this.modalRootEl.innerHTML = '';
    if (!this.modalMode) return;
    if (this.modalMode !== 'import' && !this.spec) return;

    const backdrop = createEl('div', 'studio-modal-backdrop');
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeModal();
    });

    const modal = createEl(
      'div',
      this.modalMode === 'widget'
        ? 'studio-modal is-widget-preview'
        : this.modalMode === 'save_as'
          ? 'studio-modal is-compact'
          : 'studio-modal',
    );
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('data-modal', this.modalMode);

    const head = createEl('div', 'studio-modal-head');
    const titleText =
      this.modalMode === 'save_as'
        ? 'SAVE RIG TO BROWSER STORAGE'
        : this.modalMode === 'python'
          ? 'COPY AS PYTHON · RIBCAGE RIG BUILDER'
          : this.modalMode === 'export'
            ? 'EXPORT RIG.SPEC.V1 JSON'
            : this.modalMode === 'urdf'
              ? 'EXPORT URDF · JOINED PHYSICS DESCRIPTION'
              : this.modalMode === 'widget'
                ? 'EMBED WIDGET · LIVE RIBCAGE-RIG-VIEWER PREVIEW'
                : 'IMPORT RIG.SPEC.V1 JSON';
    const closeBtn = createEl('button', 'st-btn is-sm', '× Close (Esc)');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-action', 'modal-close');
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', () => this.closeModal());
    head.append(createEl('span', 'studio-modal-title', titleText), closeBtn);

    const body = createEl('div', 'studio-modal-body');
    const foot = createEl('div', 'studio-modal-foot');
    const footRight = createEl('div', 'studio-modal-foot-right');

    if (this.modalMode === 'save_as' && this.spec) {
      const currentSpec = this.spec;
      const activeSaved = this.getActiveSavedRig();
      const suggested = suggestSaveAsName({
        activeSavedRigName: activeSaved?.name ?? null,
        spec: currentSpec,
        existingNames: this.savedRigs.map((r) => r.name),
      });
      const summary = computeSavedRigSummary(currentSpec, this.catalog?.baseUrl);

      const form = createEl('form', 'studio-save-as-form');
      const hint = createEl(
        'div',
        'studio-modal-hint',
        'Saved rigs are stored locally in your browser as lightweight rig.spec.v1 JSON referencing catalog meshes, and can be loaded as a base rig or attached onto other rigs.',
      );

      const field = createEl('div', 'studio-field');
      const label = createEl('label', 'studio-field-label', 'Saved Rig Name');
      label.htmlFor = 'studio-save-as-name-input';
      const input = createEl('input', 'studio-search-input studio-save-as-input');
      input.id = 'studio-save-as-name-input';
      input.type = 'text';
      input.autocomplete = 'off';
      input.placeholder = 'e.g. Go2 + Compute + Lidar';
      input.value = suggested;
      input.setAttribute('data-save-as-input', 'true');
      field.append(label, input);

      const metaRow = createEl('div', 'studio-save-as-meta');
      metaRow.textContent = `Base: ${currentSpec.name} · ${summary.linkCount} links · ${summary.mountCount} mounts · ${formatBytes(summary.byteSize)} JSON`;

      const errNote = createEl('div', 'studio-error-note');
      errNote.setAttribute('data-save-as-error', 'true');
      errNote.hidden = true;

      form.append(hint, field, metaRow, errNote);
      body.appendChild(form);

      const submitSaveAs = () => {
        const res = this.handleSaveAsSubmit(input.value);
        if (!res.ok) {
          errNote.textContent = res.message;
          errNote.hidden = false;
          input.focus();
        }
      };

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        submitSaveAs();
      });

      input.addEventListener('input', () => {
        if (!errNote.hidden && input.value.trim().length > 0) {
          errNote.hidden = true;
          errNote.textContent = '';
        }
      });

      const cancelBtn = createEl('button', 'st-btn', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-action', 'save-as-cancel');
      cancelBtn.addEventListener('click', () => this.closeModal());

      const confirmBtn = createEl('button', 'st-btn is-accent', 'Save Rig');
      confirmBtn.type = 'button';
      confirmBtn.setAttribute('data-action', 'save-as-confirm');
      confirmBtn.addEventListener('click', submitSaveAs);

      foot.appendChild(createEl('span', 'studio-section-meta', 'Stored in localStorage'));
      footRight.append(cancelBtn, confirmBtn);

      queueMicrotask(() => {
        if (document.body.contains(input)) {
          input.focus();
          input.select();
        }
      });
    } else if (this.modalMode === 'widget' && this.spec) {
      this.activeWidgetModal = mountWidgetPreviewModal(body, foot, footRight, {
        spec: this.spec,
        theme: this.theme,
        baseUrl: this.catalog?.baseUrl,
        copyText: copyTextToClipboard,
        onCopied: () => this.showToast('Embed HTML snippet copied to clipboard'),
      });
    } else if (this.modalMode === 'urdf' && this.spec) {
      this.renderUrdfModalContent(body, foot, footRight, this.spec, this.urdfModalSeq);
    } else if (this.modalMode === 'python' && this.spec) {
      const currentSpec = this.spec;
      const modeHints: Record<PythonCodegenMode, string> = {
        class:
          'Reusable `@rc.rig` subclass definition. Drop into a Ribcage module or register as a custom rig.',
        script:
          'Deterministic runnable Python script matching `Rig.to_python_code()`. Paste directly into a Ribcage script.',
      };

      const topBar = createEl('div', 'studio-python-modal-bar');
      const hintEl = createEl('div', 'studio-modal-hint');
      const toggleGroup = createEl('div', 'studio-segmented-toggle');
      toggleGroup.setAttribute('role', 'group');
      toggleGroup.setAttribute('aria-label', 'Python export format');
      toggleGroup.setAttribute('data-python-mode-toggle', 'true');

      const modeButtons = new Map<PythonCodegenMode, HTMLButtonElement>();
      const area = createEl('textarea', 'studio-code-area');
      area.readOnly = true;
      const metaEl = createEl('span', 'studio-section-meta');
      let currentCode = '';

      const syncPythonMode = (mode: PythonCodegenMode): void => {
        this.pythonExportMode = mode;
        currentCode = generateRigPythonCode(currentSpec, 'rig', {
          catalog: this.catalog?.entries,
          mode,
        });
        hintEl.textContent = modeHints[mode];
        area.value = currentCode;
        const lineCount = currentCode.split('\n').length - 1;
        metaEl.textContent = `${lineCount} lines · ribcage · ${mode}`;
        for (const [m, btn] of modeButtons) {
          const active = m === mode;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      };

      const modeDefs: ReadonlyArray<{ mode: PythonCodegenMode; label: string }> = [
        { mode: 'class', label: 'Class' },
        { mode: 'script', label: 'Script' },
      ];
      for (const { mode, label } of modeDefs) {
        const btn = createEl('button', 'studio-segmented-btn', label);
        btn.type = 'button';
        btn.setAttribute('data-python-mode', mode);
        btn.addEventListener('click', () => syncPythonMode(mode));
        modeButtons.set(mode, btn);
        toggleGroup.appendChild(btn);
      }

      topBar.append(hintEl, toggleGroup);
      body.append(topBar, area);
      foot.appendChild(metaEl);

      syncPythonMode(this.pythonExportMode);

      const copyBtn = createEl('button', 'st-btn is-accent', 'Copy Python');
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-action', 'python-copy');
      copyBtn.addEventListener('click', () => {
        void copyTextToClipboard(currentCode).then(() => {
          copyBtn.textContent = 'COPIED ✓';
          this.showToast('Python code copied to clipboard');
          setTimeout(() => {
            copyBtn.textContent = 'Copy Python';
          }, 1500);
        });
      });
      footRight.appendChild(copyBtn);
    } else if (this.modalMode === 'export' && this.spec) {
      const jsonText = serializeRigSpecJson(this.spec);
      body.appendChild(
        createEl(
          'div',
          'studio-modal-hint',
          'Canonical `rig.spec.v1` JSON validated against `schemas/rig.spec.v1.schema.json`.',
        ),
      );
      const area = createEl('textarea', 'studio-code-area');
      area.readOnly = true;
      area.value = jsonText;
      body.appendChild(area);

      foot.appendChild(
        createEl('span', 'studio-section-meta', `${formatBytes(jsonText.length)} · rig.spec.v1`),
      );

      const copyBtn = createEl('button', 'st-btn', 'Copy JSON');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        void copyTextToClipboard(jsonText).then(() => {
          copyBtn.textContent = 'COPIED ✓';
          this.showToast('rig.spec.v1 JSON copied');
          setTimeout(() => {
            copyBtn.textContent = 'Copy JSON';
          }, 1500);
        });
      });

      const downloadBtn = createEl('button', 'st-btn is-accent', 'Download .rig.json');
      downloadBtn.type = 'button';
      downloadBtn.addEventListener('click', () => {
        const blob = new Blob([jsonText], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${this.spec!.name}.rig.json`;
        a.click();
        URL.revokeObjectURL(url);
        this.showToast(`Downloaded ${this.spec!.name}.rig.json`);
      });

      footRight.append(copyBtn, downloadBtn);
    } else {
      // Import modal
      body.appendChild(
        createEl(
          'div',
          'studio-modal-hint',
          'Paste a `rig.spec.v1` JSON document or select a local `.rig.json` file to load into Studio.',
        ),
      );

      const errorSlot = createEl('div');
      body.appendChild(errorSlot);

      const area = createEl('textarea', 'studio-code-area');
      area.placeholder = '{\n  "schema_version": "rig.spec.v1",\n  ...\n}';
      body.appendChild(area);

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.json,.rig.json,application/json';
      fileInput.style.display = 'none';
      fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        void file.text().then((txt) => {
          area.value = txt;
        });
      });
      body.appendChild(fileInput);

      const openFileBtn = createEl('button', 'st-btn', 'Open File…');
      openFileBtn.type = 'button';
      openFileBtn.addEventListener('click', () => fileInput.click());
      foot.appendChild(openFileBtn);

      const loadBtn = createEl('button', 'st-btn is-accent', 'Validate & Load');
      loadBtn.type = 'button';
      loadBtn.addEventListener('click', () => {
        try {
          const parsed = parseRigSpecJson(area.value, this.catalog?.baseUrl);
          this.closeModal();
          void this.importRigSpec(parsed);
        } catch (err) {
          errorSlot.innerHTML = `<div class="studio-error-note">${escapeHtml(
            err instanceof Error ? err.message : String(err),
          )}</div>`;
        }
      });
      footRight.appendChild(loadBtn);
    }

    foot.appendChild(footRight);
    modal.append(head, body, foot);
    backdrop.appendChild(modal);
    this.modalRootEl.appendChild(backdrop);
  }

  private renderUrdfModalContent(
    body: HTMLElement,
    foot: HTMLElement,
    footRight: HTMLElement,
    spec: RigSpec,
    seq: number,
  ): void {
    body.appendChild(
      createEl(
        'div',
        'studio-modal-hint',
        '100% client-side physics-grade URDF export — preserves inertials, collisions, visuals, articulated joints, custom TF frames, and recursive mounts.',
      ),
    );

    // 1. Live physics & structure summary container
    const summaryBox = createEl('div', 'studio-urdf-summary');
    summaryBox.setAttribute('data-urdf-summary', 'true');
    const summaryLineEl = createEl('div', 'studio-urdf-summary-line', 'Composing joined URDF…');
    const synthNoteEl = createEl('div', 'studio-urdf-synth-note');
    synthNoteEl.style.display = 'none';
    summaryBox.append(summaryLineEl, synthNoteEl);
    body.appendChild(summaryBox);

    // 2. Mesh format toggle row
    const formatRow = createEl('div', 'studio-urdf-format-row');
    formatRow.appendChild(createEl('span', 'studio-urdf-format-label', 'MESH FORMAT'));
    const formatGroup = createEl('div', 'studio-tool-group');

    const stlBtn = createEl('button', 'st-btn', 'STL / Original (ROS · MuJoCo)');
    stlBtn.type = 'button';
    stlBtn.setAttribute('data-urdf-format', 'stl');

    const glbBtn = createEl('button', 'st-btn', 'GLB (Compact)');
    glbBtn.type = 'button';
    glbBtn.setAttribute('data-urdf-format', 'glb');

    formatGroup.append(stlBtn, glbBtn);
    const meshExtMetaEl = createEl('span', 'studio-section-meta');
    formatRow.append(formatGroup, meshExtMetaEl);
    body.appendChild(formatRow);

    // 3. Status / Progress / Error slot
    const statusSlot = createEl('div', 'studio-urdf-status-slot');
    body.appendChild(statusSlot);

    // 4. Collapsible XML preview (<details>)
    const detailsEl = document.createElement('details');
    detailsEl.className = 'studio-urdf-preview';
    detailsEl.open = true;
    const previewSummaryEl = document.createElement('summary');
    previewSummaryEl.className = 'studio-urdf-preview-summary';
    previewSummaryEl.textContent = 'XML PREVIEW';
    const preEl = createEl('pre', 'studio-urdf-code');
    const codeEl = document.createElement('code');
    codeEl.textContent = '<!-- Composing joined URDF… -->';
    preEl.appendChild(codeEl);
    detailsEl.append(previewSummaryEl, preEl);
    body.appendChild(detailsEl);

    // 5. Footer metadata & primary export buttons
    const footMetaEl = createEl('span', 'studio-section-meta', 'Composing…');
    foot.appendChild(footMetaEl);

    const copyBtn = createEl('button', 'st-btn', 'Copy XML');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-action', 'urdf-copy-xml');
    copyBtn.disabled = true;

    const downloadUrdfBtn = createEl('button', 'st-btn', 'Download .urdf');
    downloadUrdfBtn.type = 'button';
    downloadUrdfBtn.setAttribute('data-action', 'urdf-download-xml');
    downloadUrdfBtn.disabled = true;

    const downloadZipBtn = createEl('button', 'st-btn is-accent', 'Download .zip (URDF + Meshes)');
    downloadZipBtn.type = 'button';
    downloadZipBtn.setAttribute('data-action', 'urdf-download-zip');
    downloadZipBtn.disabled = true;

    footRight.append(copyBtn, downloadUrdfBtn, downloadZipBtn);

    let rawJoined: JoinedUrdfResult | null = null;
    let formattedJoined: JoinedUrdfResult | null = null;
    let isBundling = false;

    const syncFormatToggleButtons = (): void => {
      const isStl = this.urdfExportFormat === 'stl';
      stlBtn.classList.toggle('is-active', isStl);
      stlBtn.setAttribute('aria-pressed', String(isStl));
      glbBtn.classList.toggle('is-active', !isStl);
      glbBtn.setAttribute('aria-pressed', String(!isStl));
    };

    const renderFormattedView = (): void => {
      syncFormatToggleButtons();
      if (!rawJoined) return;
      formattedJoined = applyMeshExportFormat(rawJoined, this.urdfExportFormat);
      const { summary, meshes, urdfXml } = formattedJoined;

      const extCounts = new Map<string, number>();
      for (const m of meshes) {
        const dot = m.archivePath.lastIndexOf('.');
        const ext = dot >= 0 ? m.archivePath.slice(dot).toLowerCase() : `.${m.format}`;
        extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
      }
      const extLabel =
        extCounts.size > 0
          ? Array.from(extCounts.entries())
              .map(([ext, count]) => `${count} ${ext}`)
              .join(' · ')
          : 'no external meshes';

      summaryLineEl.textContent =
        `${summary.linkCount} links · ${summary.jointCount} joints · ` +
        `${summary.actuatedJointCount} actuated · ${summary.inertialCount} inertials · ` +
        `${summary.collisionCount} collisions · ${summary.meshCount} meshes`;
      meshExtMetaEl.textContent = extLabel;

      if (summary.synthesizedRigs.length > 0) {
        synthNoteEl.style.display = 'block';
        synthNoteEl.textContent = `Synthesized URDF for ${summary.synthesizedRigs.join(', ')} (computed inertial tensors & mesh refs)`;
      } else {
        synthNoteEl.style.display = 'none';
      }

      const lineCount = urdfXml.split('\n').length - 1;
      previewSummaryEl.textContent = `XML PREVIEW · ${lineCount} lines · ${formatBytes(urdfXml.length)}`;
      codeEl.textContent = urdfXml;

      footMetaEl.textContent = `${formatBytes(urdfXml.length)} · URDF 1.0 · ${
        this.urdfExportFormat === 'stl' ? 'STL / Original' : 'GLB'
      }`;

      copyBtn.disabled = isBundling;
      downloadUrdfBtn.disabled = isBundling;
      downloadZipBtn.disabled = isBundling;
    };

    stlBtn.addEventListener('click', () => {
      if (isBundling) return;
      this.urdfExportFormat = 'stl';
      renderFormattedView();
    });

    glbBtn.addEventListener('click', () => {
      if (isBundling) return;
      this.urdfExportFormat = 'glb';
      renderFormattedView();
    });

    copyBtn.addEventListener('click', () => {
      if (!formattedJoined) return;
      const xmlText = formattedJoined.urdfXml;
      void copyTextToClipboard(xmlText).then(() => {
        if (this.urdfModalSeq !== seq) return;
        copyBtn.textContent = 'COPIED ✓';
        this.showToast('Joined URDF XML copied to clipboard');
        setTimeout(() => {
          if (this.urdfModalSeq === seq) {
            copyBtn.textContent = 'Copy XML';
          }
        }, 1500);
      });
    });

    downloadUrdfBtn.addEventListener('click', () => {
      if (!formattedJoined) return;
      const filename = `${formattedJoined.robotName}.urdf`;
      const blob = new Blob([formattedJoined.urdfXml], { type: 'application/xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      this.showToast(`Downloaded ${filename}`);
    });

    downloadZipBtn.addEventListener('click', () => {
      if (!rawJoined || isBundling) return;
      isBundling = true;
      copyBtn.disabled = true;
      downloadUrdfBtn.disabled = true;
      downloadZipBtn.disabled = true;
      stlBtn.disabled = true;
      glbBtn.disabled = true;
      statusSlot.innerHTML = '';

      const progressEl = createEl('div', 'studio-urdf-progress', 'Preparing ZIP bundle…');
      statusSlot.appendChild(progressEl);

      void bundleJoinedUrdfZip(rawJoined, {
        format: this.urdfExportFormat,
        fetchImpl: this.options.fetchImpl,
        onProgress: (p) => {
          if (this.urdfModalSeq !== seq) return;
          progressEl.textContent = p.message;
        },
      })
        .then((bundle) => {
          if (this.urdfModalSeq !== seq) return;
          const zipBuffer = bundle.zipBytes.buffer.slice(
            bundle.zipBytes.byteOffset,
            bundle.zipBytes.byteOffset + bundle.zipBytes.byteLength,
          ) as ArrayBuffer;
          const blob = new Blob([zipBuffer], { type: 'application/zip' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = bundle.filename;
          a.click();
          URL.revokeObjectURL(url);
          statusSlot.innerHTML = '';
          this.showToast(
            `Downloaded ${bundle.filename} (${bundle.entryPaths.length} files, ${formatBytes(bundle.zipBytes.byteLength)})`,
          );
        })
        .catch((err) => {
          if (this.urdfModalSeq !== seq) return;
          statusSlot.innerHTML = `<div class="studio-error-note">${escapeHtml(
            err instanceof Error ? err.message : String(err),
          )}</div>`;
          this.showToast('URDF ZIP export failed', { variant: 'error' });
        })
        .finally(() => {
          if (this.urdfModalSeq !== seq) return;
          isBundling = false;
          stlBtn.disabled = false;
          glbBtn.disabled = false;
          renderFormattedView();
        });
    });

    syncFormatToggleButtons();

    void composeJoinedUrdfForSpec(spec, {
      catalog: this.catalog,
      fetchImpl: this.options.fetchImpl,
      onProgress: (msg) => {
        if (this.urdfModalSeq !== seq) return;
        summaryLineEl.textContent = msg;
      },
    })
      .then((result) => {
        if (this.urdfModalSeq !== seq) return;
        rawJoined = result;
        renderFormattedView();
      })
      .catch((err) => {
        if (this.urdfModalSeq !== seq) return;
        summaryLineEl.textContent = 'Failed to compose URDF';
        statusSlot.innerHTML = `<div class="studio-error-note">${escapeHtml(
          err instanceof Error ? err.message : String(err),
        )}</div>`;
      });
  }

  private showToast(
    message: string,
    opts?: { variant?: 'default' | 'error'; durationMs?: number },
  ): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.toggle('is-error', opts?.variant === 'error');
    this.toastEl.classList.add('is-visible');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    const durationMs = opts?.durationMs ?? (opts?.variant === 'error' ? 4500 : 2400);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('is-visible');
      this.toastTimer = null;
    }, durationMs);
  }

  public exportImagePng(): boolean {
    if (!this.spec) return false;
    const filename = sanitizeExportPngFilename(this.spec.name);
    let dataUrl: string | null = null;
    try {
      dataUrl = this.viewport.capturePngDataUrl();
    } catch {
      dataUrl = null;
    }
    if (!dataUrl || !dataUrl.startsWith('data:image/png')) {
      this.showToast('Unable to export PNG image from 3D viewport', { variant: 'error' });
      return false;
    }

    let objectUrl: string | null = null;
    try {
      let href = dataUrl;
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = dataUrlToBlob(dataUrl);
        objectUrl = URL.createObjectURL(blob);
        href = objectUrl;
      }
      const a = document.createElement('a');
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      this.showToast(`Downloaded ${filename}`);
      return true;
    } catch {
      this.showToast('Unable to export PNG image from 3D viewport', { variant: 'error' });
      return false;
    } finally {
      if (objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    }
  }

  public getSpec(): RigSpec | null {
    return this.spec;
  }

  public getViewport(): StudioViewport {
    return this.viewport;
  }

  public destroy(): void {
    this.destroyed = true;
    this.disposeActiveModal();
    this.closeExportMenu();
    this.buildPersistence.dispose();
    if (this.savedFeedbackTimer !== null) {
      clearTimeout(this.savedFeedbackTimer);
      this.savedFeedbackTimer = null;
    }
    this.endPointerCatalogDrag();
    if (this.keydownHandler) {
      window.removeEventListener('keydown', this.keydownHandler);
      this.keydownHandler = null;
    }
    if (this.exportMenuOutsideHandler) {
      document.removeEventListener('pointerdown', this.exportMenuOutsideHandler, true);
      document.removeEventListener('click', this.exportMenuOutsideHandler);
      this.exportMenuOutsideHandler = null;
    }
    if (this.exportMenuResizeHandler) {
      window.removeEventListener('resize', this.exportMenuResizeHandler);
      this.toolbarEl?.removeEventListener('scroll', this.exportMenuResizeHandler);
      this.exportMenuResizeHandler = null;
    }
    this.graphWorkspace?.destroy();
    this.graphWorkspace = null;
    this.viewport.destroy();
    this.root.innerHTML = '';
  }
}

export function sanitizeExportPngFilename(rigName: string | null | undefined): string {
  const trimmed = (rigName ?? '').trim().replace(/\.png$/i, '');
  const stem = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  return `${stem || 'rig'}.png`;
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) {
    throw new Error('Invalid data URL');
  }
  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const mime = mimeMatch ? mimeMatch[1]! : 'application/octet-stream';
  const isBase64 = /;base64$/i.test(header);
  const raw = isBase64 ? atob(body) : decodeURIComponent(body);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function computeSpecTopologyKey(spec: RigSpec): string {
  const serializeMounts = (s: RigSpec): string =>
    `${s.name}:${s.root_link}:${s.assets?.glb ?? s.base.kind}[${s.mounts
      .map((m) => `${m.name}@${m.parent}(${serializeMounts(m.rig)})`)
      .join(',')}]`;
  return serializeMounts(spec);
}

function formatCoord(val: number, decimals: number): string {
  const cleaned = Math.abs(val) < 1e-9 ? 0 : val;
  return Number(cleaned.toFixed(decimals)).toString();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}
