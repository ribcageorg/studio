import * as THREE from 'three';
import {
  computeFrameTransformsThree,
  rosTransformToThreeMatrix,
} from '../spec/coords';
import { loadRigSpec, shortDriverName } from '../spec/loader';
import { rehydrateRemoteUrdfSpecTree } from '../spec/remoteUrdfHydration';
import type { RigSpec, ThemeMode, WorldKey } from '../spec/types';
import {
  createEl,
  flattenRigHierarchy,
  markWidgetMounted,
  readSpecSourceFromElement,
  unmarkWidgetMounted,
} from '../shared/dom';
import {
  applyThemeTokens,
  getThemePalette,
  observeHostColorScheme,
  resolveInitialTheme,
} from '../shared/theme';
import { computeExplodeOffset, stepExplodeFactor } from './explode';
import {
  applyStudioRendererToneMapping,
  buildLineArtRigVisual,
  createStudioEnvironmentMap,
  createStudioLightingRig,
  DEFAULT_RIG_RENDER_STYLE,
  parseRigRenderStyle,
  type LineArtRigVisual,
  type RigHighlightState,
  type RigRenderStyle,
  type StudioEnvironmentHandle,
  type StudioLightingRig,
} from './lineArt';
import '../styles/tokens.css';
import '../styles/widgets.css';
import './viewer.css';

export type WheelZoomMode = 'modifier' | 'always' | 'none';

export function parseWheelZoomMode(raw: string | null | undefined): WheelZoomMode | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'modifier' || normalized === 'always' || normalized === 'none') {
    return normalized;
  }
  return undefined;
}

export interface RibcageRigViewerOptions {
  spec?: RigSpec | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  theme?: ThemeMode;
  world?: WorldKey;
  height?: number | string;
  exploded?: boolean;
  wheelZoom?: WheelZoomMode;
  renderStyle?: RigRenderStyle;
  onThemeChange?: (theme: ThemeMode) => void;
}

interface MountedSubRigEntry {
  id: string;
  mountName: string;
  mountPath: string;
  parentFrame: string;
  parentSubRig: MountedSubRigEntry | null;
  spec: RigSpec;
  wrapper: THREE.Group;
  visual: LineArtRigVisual;
  baseLocalPosition: THREE.Vector3;
  baseWorldPosition: THREE.Vector3;
  guideLine: THREE.Line;
  guideGeo: THREE.BufferGeometry;
  guideMat: THREE.LineDashedMaterial;
}

interface RigCardEntry {
  rigId: string;
  isSubRig: boolean;
  side: 'left' | 'right';
  spec: RigSpec;
  cardEl: HTMLElement;
  driverValueEl: HTMLElement;
  leaderPathEl: SVGPathElement;
  anchorRectEl: SVGRectElement;
  portRectEl: SVGRectElement;
  targetObject: THREE.Object3D;
  anchorLocal: THREE.Vector3;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_AZIMUTH = 0.72; // ~41 deg: +X faces right, rear faces left
const DEFAULT_ELEVATION = 0.44; // ~25 deg isometric elevation
const DEFAULT_CAMERA_ZOOM = 1.0;

export class RibcageRigViewer {
  private readonly container: HTMLElement;
  private readonly options: RibcageRigViewerOptions;

  private theme: ThemeMode;
  private world: WorldKey;
  private wheelZoom: WheelZoomMode;
  private renderStyle: RigRenderStyle;
  private spec: RigSpec | null = null;
  private destroyed = false;

  // DOM elements
  private headerTitleEl!: HTMLElement;
  private headerMetaEl!: HTMLElement;
  private explodeBtnEl!: HTMLButtonElement;
  private resetBtnEl!: HTMLButtonElement;
  private themeBtnEl!: HTMLButtonElement;
  private stageEl!: HTMLElement;
  private canvasEl!: HTMLCanvasElement;
  private leadersSvgEl!: SVGSVGElement;
  private leftColEl!: HTMLElement;
  private rightColEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private stateBadgeEl!: HTMLElement;
  private statusEl: HTMLElement | null = null;

  // Three.js scene
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
  private assemblyGroup = new THREE.Group();
  private guidesGroup = new THREE.Group();
  private lightingRig: StudioLightingRig | null = null;
  private studioEnv: StudioEnvironmentHandle | null = null;
  private rootVisual: LineArtRigVisual | null = null;
  private subRigs: MountedSubRigEntry[] = [];
  private allPickMeshes: THREE.Mesh[] = [];
  private cardEntries: RigCardEntry[] = [];

  // Camera framing & drag-only orbit state
  private orbitTarget = new THREE.Vector3(0, 0, 0);
  private orbitRadius = 4.0;
  private azimuth = DEFAULT_AZIMUTH;
  private elevation = DEFAULT_ELEVATION;
  private fitRadius = 0.45;
  private rootCenter = new THREE.Vector3(0, 0, 0);
  private rootRadius = 0.4;
  private isDragging = false;
  private dragPointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;

  // Hover & explode state
  private explodePinned = false;
  private isStageHovered = false;
  private isCardHovered = false;
  private explodeFactor = 0;
  private hoveredRigId: string | null = null;
  private activeRayRigId: string | null = null;
  private activeCardRigId: string | null = null;

  // Lifecycle handles
  private rafId: number | null = null;
  private lastFrameTime = 0;
  private resizeObserver: ResizeObserver | null = null;
  private stopThemeObserver: (() => void) | null = null;
  private raycaster = new THREE.Raycaster();
  private pointerNdc = new THREE.Vector2();
  private loadGeneration = 0;

  constructor(container: HTMLElement, options: RibcageRigViewerOptions = {}) {
    this.container = container;
    this.options = options;

    markWidgetMounted(container);
    this.container.classList.add('ribcage-rig-viewer');
    this.theme = resolveInitialTheme(options.theme, container);
    this.world =
      options.world ??
      (container.getAttribute('data-world')?.trim() as WorldKey) ??
      'mujoco';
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

    const attrExploded = container.getAttribute('data-exploded');
    const initExploded =
      options.exploded ??
      (attrExploded === 'true' || attrExploded === '1' || attrExploded === '');
    this.explodePinned = initExploded;
    this.explodeFactor = initExploded ? 1 : 0;

    const heightVal = options.height ?? container.getAttribute('data-height');
    if (heightVal !== null && heightVal !== undefined && String(heightVal).trim() !== '') {
      const cssH = typeof heightVal === 'number' ? `${heightVal}px` : String(heightVal);
      this.container.style.setProperty('--rc-viewer-height', cssH);
    }

    const specSource = options.spec ?? readSpecSourceFromElement(container);

    this.buildShellDom();
    this.applyThemeAttribute();
    this.initThree();
    this.bindEvents();

    this.stopThemeObserver = observeHostColorScheme((nextTheme) => {
      if (!this.destroyed && nextTheme !== this.theme) {
        this.setTheme(nextTheme);
      }
    });

    if (specSource) {
      void this.setSpec(specSource);
    } else {
      this.showStatus('No rig.spec.v1 source provided (set data-spec or options.spec).', true);
    }
  }

  private buildShellDom(): void {
    this.container.innerHTML = '';

    const header = createEl('div', 'rc-viewer-header');
    const titleGroup = createEl('div', 'rc-viewer-title-group');
    this.headerTitleEl = createEl('span', 'rc-viewer-title', 'RIG VIEWER');
    this.headerMetaEl = createEl('span', 'rc-viewer-meta', 'RIG.SPEC.V1 · ORTHO 45°');
    titleGroup.append(this.headerTitleEl, this.headerMetaEl);

    const controls = createEl('div', 'rc-viewer-controls');

    this.explodeBtnEl = createEl('button', 'rc-btn', 'EXPLODE');
    this.explodeBtnEl.type = 'button';
    this.explodeBtnEl.setAttribute('data-action', 'explode');
    this.explodeBtnEl.setAttribute('aria-pressed', String(this.explodePinned));
    this.explodeBtnEl.addEventListener('click', () => {
      this.setExploded(!this.explodePinned);
    });

    this.resetBtnEl = createEl('button', 'rc-btn', 'RESET');
    this.resetBtnEl.type = 'button';
    this.resetBtnEl.setAttribute('data-action', 'reset');
    this.resetBtnEl.setAttribute('aria-label', 'Reset camera view');
    this.resetBtnEl.addEventListener('click', () => {
      this.resetView();
    });

    this.themeBtnEl = createEl('button', 'rc-btn');
    this.themeBtnEl.type = 'button';
    this.themeBtnEl.setAttribute('data-action', 'theme');
    this.themeBtnEl.addEventListener('click', () => {
      this.setTheme(this.theme === 'dark' ? 'light' : 'dark');
    });

    controls.append(this.explodeBtnEl, this.resetBtnEl, this.themeBtnEl);
    header.append(titleGroup, controls);

    this.stageEl = createEl('div', 'rc-viewer-stage');
    this.canvasEl = createEl('canvas', 'rc-viewer-canvas');
    this.stageEl.appendChild(this.canvasEl);

    this.leadersSvgEl = document.createElementNS(SVG_NS, 'svg');
    this.leadersSvgEl.setAttribute('class', 'rc-viewer-leaders');
    this.leadersSvgEl.setAttribute('aria-hidden', 'true');
    this.stageEl.appendChild(this.leadersSvgEl);

    const cardsLayer = createEl('div', 'rc-cards-layer');
    this.leftColEl = createEl('div', 'rc-cards-col is-left');
    this.rightColEl = createEl('div', 'rc-cards-col is-right');
    cardsLayer.append(this.leftColEl, this.rightColEl);
    this.stageEl.appendChild(cardsLayer);

    this.hintEl = createEl('div', 'rc-viewer-hint', this.getFooterHintText());
    this.stateBadgeEl = createEl(
      'div',
      'rc-viewer-state-badge',
      this.explodePinned ? 'EXPLODED' : 'ASSEMBLED',
    );
    if (this.explodePinned) {
      this.stateBadgeEl.classList.add('is-exploded');
    }
    this.stageEl.append(this.hintEl, this.stateBadgeEl);

    this.container.append(header, this.stageEl);
    this.updateThemeButtonLabel();
  }

  private showStatus(message: string, isError = false): void {
    if (!this.statusEl) {
      this.statusEl = createEl('div', 'rc-status-msg');
      this.statusEl.style.position = 'absolute';
      this.statusEl.style.left = '50%';
      this.statusEl.style.top = '50%';
      this.statusEl.style.transform = 'translate(-50%, -50%)';
      this.statusEl.style.zIndex = '4';
      this.stageEl.appendChild(this.statusEl);
    }
    this.statusEl.textContent = message;
    this.statusEl.classList.toggle('is-error', isError);
    this.statusEl.style.display = 'block';
  }

  private hideStatus(): void {
    if (this.statusEl) {
      this.statusEl.style.display = 'none';
    }
  }

  private initThree(): void {
    this.scene.add(this.assemblyGroup);
    this.scene.add(this.guidesGroup);
    const palette = getThemePalette(this.theme);
    this.scene.background = new THREE.Color(palette.bgHex);
    this.lightingRig = createStudioLightingRig(palette);
    this.scene.add(this.lightingRig.group);

    const isJsdom =
      typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent);

    if (!isJsdom) {
      try {
        this.renderer = new THREE.WebGLRenderer({
          canvas: this.canvasEl,
          antialias: true,
          alpha: false,
          preserveDrawingBuffer: true,
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.setClearColor(palette.bgHex, 1);
        this.studioEnv = createStudioEnvironmentMap(this.renderer);
        if (this.studioEnv) {
          this.scene.environment = this.studioEnv.envMap;
        }
        applyStudioRendererToneMapping(this.renderer, this.scene, palette);
      } catch {
        this.renderer = null;
      }
    }

    this.resizeViewport();
    this.updateCameraTransform();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.resizeViewport();
        this.renderOnce();
      });
      this.resizeObserver.observe(this.stageEl);
    }

    this.startLoop();
  }

  private bindEvents(): void {
    this.stageEl.addEventListener('pointerenter', this.handleStagePointerEnter);
    this.stageEl.addEventListener('pointerleave', this.handleStagePointerLeave);
    this.canvasEl.addEventListener('pointerdown', this.handlePointerDown);
    this.canvasEl.addEventListener('pointermove', this.handlePointerMove);
    this.canvasEl.addEventListener('pointerup', this.handlePointerUp);
    this.canvasEl.addEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.addEventListener('wheel', this.handleWheel, { passive: false });
  }

  private unbindEvents(): void {
    this.stageEl.removeEventListener('pointerenter', this.handleStagePointerEnter);
    this.stageEl.removeEventListener('pointerleave', this.handleStagePointerLeave);
    this.canvasEl.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvasEl.removeEventListener('pointermove', this.handlePointerMove);
    this.canvasEl.removeEventListener('pointerup', this.handlePointerUp);
    this.canvasEl.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.removeEventListener('wheel', this.handleWheel);
  }

  private readonly handleStagePointerEnter = (): void => {
    this.isStageHovered = true;
  };

  private readonly handleStagePointerLeave = (): void => {
    this.isStageHovered = false;
    this.activeRayRigId = null;
    this.syncHoverHighlight();
  };

  private readonly handlePointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    this.isDragging = true;
    this.dragPointerId = e.pointerId;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.stageEl.classList.add('is-dragging');
    try {
      this.canvasEl.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    if (this.isDragging && e.pointerId === this.dragPointerId) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;

      this.azimuth -= dx * 0.008;
      this.elevation = THREE.MathUtils.clamp(
        this.elevation + dy * 0.008,
        -Math.PI * 0.44,
        Math.PI * 0.44,
      );
      this.updateCameraTransform();
      return;
    }

    // Passive hover: NEVER moves or tilts the camera; only raycasts for rig isolation
    if (this.allPickMeshes.length === 0) return;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.allPickMeshes, false);
    const firstHit = hits[0];
    const hitRigId =
      firstHit && typeof firstHit.object.userData.rigId === 'string'
        ? (firstHit.object.userData.rigId as string)
        : null;
    if (hitRigId !== this.activeRayRigId) {
      this.activeRayRigId = hitRigId;
      this.syncHoverHighlight();
    }
  };

  private readonly handlePointerUp = (e: PointerEvent): void => {
    if (!this.isDragging || (this.dragPointerId !== null && e.pointerId !== this.dragPointerId)) {
      return;
    }
    this.isDragging = false;
    this.dragPointerId = null;
    this.stageEl.classList.remove('is-dragging');
    try {
      this.canvasEl.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }
  };

  private getFooterHintText(): string {
    switch (this.wheelZoom) {
      case 'always':
        return 'DRAG TO ORBIT · SCROLL TO ZOOM · HOVER TO EXPLODE';
      case 'none':
        return 'DRAG TO ORBIT · HOVER TO EXPLODE';
      case 'modifier':
      default:
        return 'DRAG TO ORBIT · CTRL+SCROLL TO ZOOM · HOVER TO EXPLODE';
    }
  }

  private readonly handleWheel = (e: WheelEvent): void => {
    if (this.wheelZoom === 'none') return;
    if (this.wheelZoom === 'modifier' && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.92 : 1.08;
    this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * factor, 0.55, 2.6);
    this.camera.updateProjectionMatrix();
    this.updateOutlineWidths();
  };

  public async setSpec(source: RigSpec | string): Promise<void> {
    const gen = ++this.loadGeneration;
    this.showStatus('Loading rig.spec.v1...');

    try {
      const loaded = await loadRigSpec(source, {
        baseUrl: this.options.baseUrl,
        fetchImpl: this.options.fetchImpl,
      });
      if (this.destroyed || gen !== this.loadGeneration) return;
      const hydratedSpec = await rehydrateRemoteUrdfSpecTree(loaded.spec, {
        baseUrl: this.options.baseUrl,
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
      await this.rebuildSceneFromSpec(hydratedSpec, gen);
      if (this.destroyed || gen !== this.loadGeneration) return;
      this.hideStatus();
      this.renderOnce();
    } catch (err) {
      if (this.destroyed || gen !== this.loadGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Error loading rig spec: ${msg}`, true);
    }
  }

  private clearSceneContents(): void {
    if (this.rootVisual) {
      this.rootVisual.dispose();
      this.rootVisual = null;
    }
    for (const sub of this.subRigs) {
      sub.visual.dispose();
      sub.guideGeo.dispose();
      sub.guideMat.dispose();
    }
    this.subRigs = [];
    this.allPickMeshes = [];
    this.cardEntries = [];
    this.assemblyGroup.clear();
    this.guidesGroup.clear();
    this.leftColEl.innerHTML = '';
    this.rightColEl.innerHTML = '';
    this.leadersSvgEl.innerHTML = '';
  }

  private async rebuildSceneFromSpec(spec: RigSpec, gen: number): Promise<void> {
    this.clearSceneContents();
    const palette = getThemePalette(this.theme);

    const mountNames = flattenRigHierarchy(spec)
      .slice(1)
      .map((node) => node.mountName)
      .filter((name): name is string => Boolean(name));
    this.headerTitleEl.textContent =
      mountNames.length > 0 ? `${spec.name} + ${mountNames.join(' + ')}` : spec.name;
    this.headerMetaEl.textContent = `${spec.schema_version.toUpperCase()} · ${spec.root_link} · ORTHO 45°`;

    const rootId = `root:${spec.name}`;
    const rootVisual = await buildLineArtRigVisual(spec, rootId, false, palette, {
      renderStyle: this.renderStyle,
      fetchImpl: this.options.fetchImpl,
      rehydrateRemoteUrdf: false,
    });
    if (this.destroyed || gen !== this.loadGeneration) {
      rootVisual.dispose();
      return;
    }

    this.rootVisual = rootVisual;
    this.assemblyGroup.add(rootVisual.group);
    this.allPickMeshes.push(...rootVisual.pickMeshes);

    // Compute root bounding sphere & center in Three.js space
    rootVisual.group.updateMatrixWorld(true);
    const rootBox = new THREE.Box3().setFromObject(rootVisual.group);
    const rootSphere = new THREE.Sphere();
    rootBox.getBoundingSphere(rootSphere);
    this.rootCenter.copy(rootSphere.center);
    this.rootRadius = Math.max(0.2, rootSphere.radius);

    // Anchor on the upper-rear chassis so the left leader points directly onto the torso
    const rootAnchorLocal = new THREE.Vector3(
      THREE.MathUtils.lerp(rootBox.min.x, rootBox.max.x, 0.34),
      THREE.MathUtils.lerp(rootBox.min.y, rootBox.max.y, 0.78),
      THREE.MathUtils.lerp(rootBox.min.z, rootBox.max.z, 0.52),
    );

    // Add root card in left column
    this.registerRigCard({
      rigId: rootId,
      isSubRig: false,
      side: 'left',
      spec,
      roleLabel: 'ROOT RIG',
      targetObject: rootVisual.group,
      anchorLocal: rootAnchorLocal,
    });

    // Recursively build mounted sub-rigs (depth >= 1) matching FlowGraph's hierarchy
    const mountSubRigsRecursive = async (
      parentSpec: RigSpec,
      parentWorldMat: THREE.Matrix4,
      parentLinkTransforms: ReadonlyMap<string, THREE.Matrix4>,
      parentMountPath: string[],
      parentSubRig: MountedSubRigEntry | null,
    ): Promise<boolean> => {
      const parentFrameTransforms = computeFrameTransformsThree(parentSpec, parentLinkTransforms);

      for (const mount of parentSpec.mounts) {
        const mountPath = [...parentMountPath, mount.name];
        const mountPathStr = mountPath.join('/');
        const subId = `mount:${mountPathStr}:${mount.rig.name}`;
        const subVisual = await buildLineArtRigVisual(mount.rig, subId, true, palette, {
          renderStyle: this.renderStyle,
          fetchImpl: this.options.fetchImpl,
          rehydrateRemoteUrdf: false,
        });
        if (this.destroyed || gen !== this.loadGeneration) {
          subVisual.dispose();
          return false;
        }

        const parentLocalFrameMat =
          parentFrameTransforms.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
        const mountLocalMat = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);
        const composedMat = parentWorldMat
          .clone()
          .multiply(parentLocalFrameMat)
          .multiply(mountLocalMat);

        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        composedMat.decompose(pos, quat, scale);

        // Compute local anchor before attaching to wrapper so anchorLocal is strictly wrapper-local
        subVisual.group.updateMatrixWorld(true);
        const subLocalBox = new THREE.Box3().setFromObject(subVisual.group);
        const subAnchorLocal = new THREE.Vector3();
        if (!subLocalBox.isEmpty()) {
          subLocalBox.getCenter(subAnchorLocal);
        }

        const wrapper = new THREE.Group();
        wrapper.name = `mount:${mountPathStr}`;
        wrapper.position.copy(pos);
        wrapper.quaternion.copy(quat);
        wrapper.scale.copy(scale);
        wrapper.add(subVisual.group);
        this.assemblyGroup.add(wrapper);
        this.allPickMeshes.push(...subVisual.pickMeshes);

        // Dashed 3D assembly guide line from mount attachment point to exploded sub-rig
        const guideGeo = new THREE.BufferGeometry().setFromPoints([
          pos.clone(),
          pos.clone(),
        ]);
        const guideMat = new THREE.LineDashedMaterial({
          color: palette.guideHex,
          dashSize: 0.018,
          gapSize: 0.014,
          transparent: true,
          opacity: 0.85,
        });
        const guideLine = new THREE.Line(guideGeo, guideMat);
        guideLine.visible = false;
        this.guidesGroup.add(guideLine);

        const subEntry: MountedSubRigEntry = {
          id: subId,
          mountName: mount.name,
          mountPath: mountPathStr,
          parentFrame: mount.parent,
          parentSubRig,
          spec: mount.rig,
          wrapper,
          visual: subVisual,
          baseLocalPosition: pos.clone(),
          baseWorldPosition: pos.clone(),
          guideLine,
          guideGeo,
          guideMat,
        };
        this.subRigs.push(subEntry);

        this.registerRigCard({
          rigId: subId,
          isSubRig: true,
          side: 'right',
          spec: mount.rig,
          roleLabel: `MOUNT · ${mountPathStr}`,
          targetObject: wrapper,
          anchorLocal: subAnchorLocal,
        });

        const ok = await mountSubRigsRecursive(
          mount.rig,
          composedMat,
          subVisual.linkTransforms,
          mountPath,
          subEntry,
        );
        if (!ok) {
          return false;
        }
      }

      return true;
    };

    const builtAllMounts = await mountSubRigsRecursive(
      spec,
      new THREE.Matrix4().identity(),
      rootVisual.linkTransforms,
      [],
      null,
    );
    if (!builtAllMounts) {
      return;
    }

    // Compute combined bounds across both assembled and exploded positions so framing never clips
    this.assemblyGroup.updateMatrixWorld(true);
    const totalBox = new THREE.Box3().setFromObject(this.assemblyGroup);
    const fullOffsets = this.computeCumulativeExplodeOffsets(1.0);
    for (const sub of this.subRigs) {
      const fullOffset = fullOffsets.get(sub)!.totalOffset;
      const subBox = new THREE.Box3().setFromObject(sub.wrapper);
      subBox.translate(fullOffset);
      totalBox.union(subBox);
    }

    const totalSphere = new THREE.Sphere();
    totalBox.getBoundingSphere(totalSphere);
    this.orbitTarget.copy(totalSphere.center);
    this.fitRadius = Math.max(0.28, totalSphere.radius);
    this.orbitRadius = Math.max(2.5, this.fitRadius * 5.2);

    this.applyExplodePositions();
    this.resizeViewport();
    this.updateCameraTransform();
    this.syncHoverHighlight();
  }

  private registerRigCard(params: {
    rigId: string;
    isSubRig: boolean;
    side: 'left' | 'right';
    spec: RigSpec;
    roleLabel: string;
    targetObject: THREE.Object3D;
    anchorLocal: THREE.Vector3;
  }): void {
    const { rigId, isSubRig, side, spec, roleLabel, targetObject, anchorLocal } = params;

    const cardEl = createEl('article', `rc-rig-card${isSubRig ? ' is-subrig' : ''}`);
    cardEl.setAttribute('data-rig-id', rigId);

    const head = createEl('div', 'rc-card-head');
    const titleRow = createEl('div', 'rc-card-title-row');
    const nameEl = createEl('span', 'rc-card-name', spec.name);
    const roleEl = createEl('span', 'rc-card-role', roleLabel);
    titleRow.append(nameEl, roleEl);
    head.appendChild(titleRow);

    const contractName = spec.contract?.name ?? 'NoContract';
    head.appendChild(createEl('div', 'rc-card-contract', contractName));

    const driverRow = createEl('div', 'rc-card-driver');
    driverRow.append('DRIVER · ');
    const driverValueEl = createEl(
      'strong',
      undefined,
      shortDriverName(spec.drivers?.[this.world]),
    );
    driverRow.appendChild(driverValueEl);
    head.appendChild(driverRow);
    cardEl.appendChild(head);

    const portsWrap = createEl('div', 'rc-card-ports');
    const inputs = spec.contract?.inputs ?? [];
    const outputs = spec.contract?.outputs ?? [];

    if (inputs.length > 0) {
      portsWrap.appendChild(createEl('div', 'rc-port-section-label is-in', 'IN · SINKPORT'));
      for (const inp of inputs) {
        const row = createEl('div', 'rc-port-row is-in');
        const left = createEl('span', 'rc-port-name');
        const arrow = createEl('span', 'rc-port-arrow', '←');
        left.append(arrow, inp.port);
        const typeEl = createEl('span', 'rc-port-type', inp.type);
        row.append(left, typeEl);
        portsWrap.appendChild(row);
      }
    }

    if (outputs.length > 0) {
      portsWrap.appendChild(createEl('div', 'rc-port-section-label is-out', 'OUT · STREAM'));
      for (const out of outputs) {
        const row = createEl('div', 'rc-port-row is-out');
        const left = createEl('span', 'rc-port-name');
        const arrow = createEl('span', 'rc-port-arrow', '→');
        left.append(arrow, out.port);
        const typeEl = createEl('span', 'rc-port-type', out.type);
        row.append(left, typeEl);
        portsWrap.appendChild(row);
      }
    }

    if (inputs.length === 0 && outputs.length === 0) {
      portsWrap.appendChild(createEl('div', 'rc-card-contract', 'No declared ports'));
    }

    cardEl.appendChild(portsWrap);

    cardEl.addEventListener('pointerenter', () => {
      this.isCardHovered = true;
      this.activeCardRigId = rigId;
      this.syncHoverHighlight();
    });
    cardEl.addEventListener('pointerleave', () => {
      this.isCardHovered = false;
      if (this.activeCardRigId === rigId) {
        this.activeCardRigId = null;
      }
      this.syncHoverHighlight();
    });

    if (side === 'left') {
      this.leftColEl.appendChild(cardEl);
    } else {
      this.rightColEl.appendChild(cardEl);
    }

    const leaderPathEl = document.createElementNS(SVG_NS, 'path');
    leaderPathEl.setAttribute('class', `rc-leader-path${isSubRig ? ' is-subrig' : ''}`);

    const anchorRectEl = document.createElementNS(SVG_NS, 'rect');
    anchorRectEl.setAttribute('width', '5');
    anchorRectEl.setAttribute('height', '5');
    anchorRectEl.setAttribute('class', `rc-leader-anchor${isSubRig ? ' is-subrig' : ''}`);

    const portRectEl = document.createElementNS(SVG_NS, 'rect');
    portRectEl.setAttribute('width', '5');
    portRectEl.setAttribute('height', '5');
    portRectEl.setAttribute('class', `rc-leader-anchor${isSubRig ? ' is-subrig' : ''}`);

    this.leadersSvgEl.append(leaderPathEl, anchorRectEl, portRectEl);

    this.cardEntries.push({
      rigId,
      isSubRig,
      side,
      spec,
      cardEl,
      driverValueEl,
      leaderPathEl,
      anchorRectEl,
      portRectEl,
      targetObject,
      anchorLocal,
    });
  }

  private computeCumulativeExplodeOffsets(
    factor: number,
  ): Map<MountedSubRigEntry, { parentOffset: THREE.Vector3; totalOffset: THREE.Vector3 }> {
    const offsets = new Map<
      MountedSubRigEntry,
      { parentOffset: THREE.Vector3; totalOffset: THREE.Vector3 }
    >();
    for (const sub of this.subRigs) {
      const parentOffset = sub.parentSubRig
        ? (offsets.get(sub.parentSubRig)?.totalOffset.clone() ?? new THREE.Vector3())
        : new THREE.Vector3();
      const ownOffset = computeExplodeOffset(
        sub.baseWorldPosition,
        this.rootCenter,
        this.rootRadius,
        factor,
      );
      const totalOffset = parentOffset.clone().add(ownOffset);
      offsets.set(sub, { parentOffset, totalOffset });
    }
    return offsets;
  }

  private applyExplodePositions(): void {
    const offsets = this.computeCumulativeExplodeOffsets(this.explodeFactor);
    for (const sub of this.subRigs) {
      const { parentOffset, totalOffset } = offsets.get(sub)!;
      sub.wrapper.position.copy(sub.baseLocalPosition).add(totalOffset);

      if (this.explodeFactor > 0.015) {
        sub.guideLine.visible = true;
        const guideStart = sub.baseLocalPosition.clone().add(parentOffset);
        const posAttr = sub.guideGeo.getAttribute('position') as THREE.BufferAttribute;
        posAttr.setXYZ(0, guideStart.x, guideStart.y, guideStart.z);
        posAttr.setXYZ(
          1,
          sub.wrapper.position.x,
          sub.wrapper.position.y,
          sub.wrapper.position.z,
        );
        posAttr.needsUpdate = true;
        sub.guideGeo.computeBoundingSphere();
        sub.guideLine.computeLineDistances();
        sub.guideMat.opacity = Math.min(0.9, this.explodeFactor * 1.15);
      } else {
        sub.guideLine.visible = false;
      }
    }

    const isVisiblyExploded = this.explodeFactor > 0.12;
    this.stateBadgeEl.textContent = isVisiblyExploded ? 'EXPLODED' : 'ASSEMBLED';
    this.stateBadgeEl.classList.toggle('is-exploded', isVisiblyExploded);
  }

  private syncHoverHighlight(): void {
    const activeId = this.activeCardRigId ?? this.activeRayRigId;
    this.hoveredRigId = activeId;
    const palette = getThemePalette(this.theme);

    const stateFor = (id: string): RigHighlightState => {
      if (!activeId) return 'normal';
      return activeId === id ? 'highlighted' : 'dimmed';
    };

    if (this.rootVisual && this.spec) {
      this.rootVisual.applyStyle(palette, stateFor(`root:${this.spec.name}`), this.renderStyle);
    }
    for (const sub of this.subRigs) {
      sub.visual.applyStyle(palette, stateFor(sub.id), this.renderStyle);
    }

    for (const card of this.cardEntries) {
      const st = stateFor(card.rigId);
      card.cardEl.classList.toggle('is-highlighted', st === 'highlighted');
      card.cardEl.classList.toggle('is-dimmed', st === 'dimmed');
      card.leaderPathEl.classList.toggle('is-highlighted', st === 'highlighted');
      card.leaderPathEl.classList.toggle('is-dimmed', st === 'dimmed');
      card.anchorRectEl.classList.toggle('is-dimmed', st === 'dimmed');
      card.portRectEl.classList.toggle('is-dimmed', st === 'dimmed');
    }
  }

  private resizeViewport(): void {
    const rect = this.stageEl.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || this.stageEl.clientWidth || 960));
    const height = Math.max(1, Math.round(rect.height || this.stageEl.clientHeight || 480));

    if (this.renderer) {
      this.renderer.setSize(width, height, false);
    }

    // Reserve clean margins for left & right CAD cards on desktop widths
    const hasSideColumns = width > 720;
    const cardReserve = hasSideColumns ? Math.min(268, width * 0.34) : 0;
    const clearWidth = Math.max(220, width - 2 * cardReserve - 36);
    const clearHeight = Math.max(180, height - 48);

    const diameter = this.fitRadius * 1.58;
    const worldPerPxHeight = diameter / (clearHeight * 0.9);
    const worldPerPxWidth = diameter / (clearWidth * 0.88);
    const worldPerPx = Math.max(worldPerPxHeight, worldPerPxWidth);

    const frustumHeight = worldPerPx * height;
    const frustumWidth = frustumHeight * (width / height);

    this.camera.left = -frustumWidth / 2;
    this.camera.right = frustumWidth / 2;
    this.camera.top = frustumHeight / 2;
    this.camera.bottom = -frustumHeight / 2;
    this.camera.near = 0.01;
    this.camera.far = Math.max(30, this.orbitRadius * 4);
    this.camera.updateProjectionMatrix();

    this.updateOutlineWidths(height);
  }

  private updateOutlineWidths(stageHeight?: number): void {
    const h = Math.max(1, stageHeight ?? (this.stageEl.clientHeight || 480));
    const frustumH = (this.camera.top - this.camera.bottom) / Math.max(0.01, this.camera.zoom);
    const outlineWorldWidth = 1.95 * (frustumH / h);

    this.rootVisual?.setOutlineWorldWidth(outlineWorldWidth);
    for (const sub of this.subRigs) {
      sub.visual.setOutlineWorldWidth(outlineWorldWidth);
    }
  }

  private updateCameraTransform(): void {
    const cosElev = Math.cos(this.elevation);
    const x = this.orbitTarget.x + this.orbitRadius * cosElev * Math.sin(this.azimuth);
    const y = this.orbitTarget.y + this.orbitRadius * Math.sin(this.elevation);
    const z = this.orbitTarget.z + this.orbitRadius * cosElev * Math.cos(this.azimuth);
    this.camera.position.set(x, y, z);
    this.camera.lookAt(this.orbitTarget);
    this.camera.updateMatrixWorld(true);
  }

  private updateLeaders(): void {
    if (this.cardEntries.length === 0) return;
    const stageRect = this.stageEl.getBoundingClientRect();
    if (stageRect.width <= 720 || stageRect.width === 0 || stageRect.height === 0) {
      return;
    }

    this.assemblyGroup.updateMatrixWorld(true);
    const worldPoint = new THREE.Vector3();

    for (const entry of this.cardEntries) {
      worldPoint.copy(entry.anchorLocal).applyMatrix4(entry.targetObject.matrixWorld);
      worldPoint.project(this.camera);

      const ax = (worldPoint.x * 0.5 + 0.5) * stageRect.width;
      const ay = (-worldPoint.y * 0.5 + 0.5) * stageRect.height;

      const cardRect = entry.cardEl.getBoundingClientRect();
      if (cardRect.width === 0 || cardRect.height === 0) continue;

      const cx =
        entry.side === 'left'
          ? cardRect.right - stageRect.left
          : cardRect.left - stageRect.left;
      const cy = cardRect.top - stageRect.top + Math.min(26, cardRect.height * 0.35);

      const midX = cx + (ax - cx) * 0.48;
      const d = `M ${cx.toFixed(1)} ${cy.toFixed(1)} L ${midX.toFixed(1)} ${cy.toFixed(1)} L ${midX.toFixed(1)} ${ay.toFixed(1)} L ${ax.toFixed(1)} ${ay.toFixed(1)}`;
      entry.leaderPathEl.setAttribute('d', d);

      entry.anchorRectEl.setAttribute('x', (ax - 2.5).toFixed(1));
      entry.anchorRectEl.setAttribute('y', (ay - 2.5).toFixed(1));

      entry.portRectEl.setAttribute('x', (cx - 2.5).toFixed(1));
      entry.portRectEl.setAttribute('y', (cy - 2.5).toFixed(1));
    }
  }

  private startLoop(): void {
    if (typeof requestAnimationFrame === 'undefined') return;
    this.lastFrameTime = performance.now();
    const tick = (now: number) => {
      if (this.destroyed) return;
      const dt = Math.min(0.1, Math.max(0, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;

      const targetExplode =
        this.explodePinned || this.isStageHovered || this.isCardHovered ? 1 : 0;
      if (Math.abs(targetExplode - this.explodeFactor) > 1e-4) {
        this.explodeFactor = stepExplodeFactor(this.explodeFactor, targetExplode, dt, 11);
        this.applyExplodePositions();
      }

      this.renderOnce();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public renderOnce(): void {
    if (this.destroyed) return;
    if (this.renderer) {
      this.renderer.render(this.scene, this.camera);
    }
    this.updateLeaders();
  }

  private applyThemeAttribute(): void {
    this.container.setAttribute('data-theme', this.theme);
    applyThemeTokens(this.container, this.theme);
  }

  private updateThemeButtonLabel(): void {
    if (!this.themeBtnEl) return;
    this.themeBtnEl.textContent = this.theme === 'dark' ? 'WHITE' : 'DARK';
    this.themeBtnEl.setAttribute(
      'aria-label',
      `Switch viewer to ${this.theme === 'dark' ? 'white' : 'dark'} theme`,
    );
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this.applyThemeAttribute();
    this.updateThemeButtonLabel();

    const palette = getThemePalette(theme);
    this.scene.background = new THREE.Color(palette.bgHex);
    this.lightingRig?.updatePalette(palette);
    applyStudioRendererToneMapping(this.renderer, this.scene, palette);
    if (this.renderer) {
      this.renderer.setClearColor(palette.bgHex, 1);
    }
    for (const sub of this.subRigs) {
      sub.guideMat.color.setHex(palette.guideHex);
    }
    this.syncHoverHighlight();
    this.renderOnce();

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
    for (const card of this.cardEntries) {
      card.driverValueEl.textContent = shortDriverName(card.spec.drivers?.[world]);
    }
  }

  public setExploded(exploded: boolean, options?: { immediate?: boolean }): void {
    this.explodePinned = exploded;
    this.explodeBtnEl.setAttribute('aria-pressed', String(exploded));
    this.container.setAttribute('data-exploded', String(exploded));
    if (options?.immediate) {
      this.explodeFactor = exploded ? 1 : 0;
      this.applyExplodePositions();
      this.renderOnce();
    }
    this.container.dispatchEvent(
      new CustomEvent('ribcage:explode-change', { detail: { exploded }, bubbles: true }),
    );
  }

  public isExploded(): boolean {
    return this.explodePinned;
  }

  public getHoveredRigId(): string | null {
    return this.hoveredRigId;
  }

  public getOrbitAngles(): { azimuth: number; elevation: number } {
    return { azimuth: this.azimuth, elevation: this.elevation };
  }

  public getCameraZoom(): number {
    return this.camera.zoom;
  }

  public getWheelZoom(): WheelZoomMode {
    return this.wheelZoom;
  }

  public setWheelZoom(mode: WheelZoomMode): void {
    this.wheelZoom = mode;
    this.container.setAttribute('data-wheel-zoom', mode);
    if (this.hintEl) {
      this.hintEl.textContent = this.getFooterHintText();
    }
  }

  public getRenderStyle(): RigRenderStyle {
    return this.renderStyle;
  }

  public setRenderStyle(style: RigRenderStyle): void {
    this.renderStyle = style;
    this.container.setAttribute('data-render-style', style);
    this.syncHoverHighlight();
    this.renderOnce();
  }

  public resetView(): void {
    this.azimuth = DEFAULT_AZIMUTH;
    this.elevation = DEFAULT_ELEVATION;
    this.camera.zoom = DEFAULT_CAMERA_ZOOM;
    this.camera.updateProjectionMatrix();
    this.updateCameraTransform();
    this.updateOutlineWidths();
    this.renderOnce();
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.stopThemeObserver?.();
    this.unbindEvents();
    this.clearSceneContents();
    this.lightingRig?.dispose();
    this.lightingRig = null;
    this.scene.environment = null;
    this.studioEnv?.dispose();
    this.studioEnv = null;
    this.renderer?.dispose();
    this.renderer = null;
    unmarkWidgetMounted(this.container);
  }
}
