import * as THREE from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import {
  computeFrameTransformsThree,
  GLTF_Y_UP_TO_ROS_Z_UP_MATRIX,
  ROS_Z_UP_TO_GLTF_Y_UP_MATRIX,
  rosTransformToThreeMatrix,
  threeMatrixToRosTransform,
} from '../spec/coords';
import type { RigMount, RigSpec, ThemeMode, Vec3 } from '../spec/types';
import { createEl } from '../shared/dom';
import { getThemePalette } from '../shared/theme';
import { computeExplodeOffset, stepExplodeFactor } from '../viewer/explode';
import { buildLineArtRigVisual, type LineArtRigVisual } from '../viewer/lineArt';
import { getAllConnectionPoints, type StudioSelection } from './state';

export type GizmoMode = 'translate' | 'rotate';

export const STUDIO_CATALOG_MIME = 'application/x-ribcage-catalog-id';

export interface StudioViewportCallbacks {
  onSelect?: (selection: StudioSelection) => void;
  onLiveTransformChange?: (
    selection: { kind: 'frame' | 'mount'; name: string },
    xyz: Vec3,
    rpyDeg: Vec3,
  ) => void;
  onTransformCommit?: (
    selection: { kind: 'frame' | 'mount'; name: string },
    xyz: Vec3,
    rpyDeg: Vec3,
  ) => void;
  onDropCatalogItem?: (catalogId: string, parentFrame: string) => void;
  getActiveDragCatalogId?: () => string | null;
}

export interface StudioViewportOptions {
  theme?: ThemeMode;
  exploded?: boolean;
  gizmoMode?: GizmoMode;
  snapEnabled?: boolean;
  callbacks?: StudioViewportCallbacks;
}

interface MountedSubRigVisual {
  mountName: string;
  mountPath: string[];
  topLevelMountName: string;
  parentFrame: string;
  parentSubRig: MountedSubRigVisual | null;
  spec: RigSpec;
  wrapper: THREE.Group;
  visual: LineArtRigVisual;
  baseWorldPosition: THREE.Vector3;
  worldMatrix: THREE.Matrix4;
  guideLine: THREE.Line;
  guideGeo: THREE.BufferGeometry;
  guideMat: THREE.LineDashedMaterial;
}

interface CustomFrameMarker {
  frameName: string;
  group: THREE.Group;
  mesh: THREE.Mesh;
}

const DEFAULT_AZIMUTH = Math.PI * 0.25;
const DEFAULT_ELEVATION = 0.48;
const MIN_ELEVATION = -Math.PI * 0.46;
const MAX_ELEVATION = Math.PI * 0.46;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5.0;
const SNAP_TRANSLATE_METERS = 0.005; // 5mm
const SNAP_ROTATE_RADIANS = (5 * Math.PI) / 180; // 5 deg

/**
 * Builds crisp 3D ROS REP-103 coordinate axes (+X forward red, +Y left green, +Z up blue)
 * in Three.js Y-up coordinates: +X_ros -> (+1,0,0), +Y_ros -> (0,0,-1), +Z_ros -> (0,+1,0).
 */
function buildRosAxesGroup(axisLength = 0.14): THREE.Group {
  const group = new THREE.Group();
  group.name = 'studio:ros_axes';

  const axes: Array<{ dir: THREE.Vector3; color: number; name: string }> = [
    { dir: new THREE.Vector3(1, 0, 0), color: 0xef4444, name: 'ros_x' }, // +X forward (Red)
    { dir: new THREE.Vector3(0, 0, -1), color: 0x22c55e, name: 'ros_y' }, // +Y left (Green)
    { dir: new THREE.Vector3(0, 1, 0), color: 0x3b82f6, name: 'ros_z' }, // +Z up (Blue)
  ];

  for (const ax of axes) {
    const end = ax.dir.clone().multiplyScalar(axisLength);
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), end]);
    const mat = new THREE.LineBasicMaterial({
      color: ax.color,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    const line = new THREE.Line(geo, mat);
    line.name = ax.name;
    line.renderOrder = 20;
    group.add(line);

    const tipGeo = new THREE.BoxGeometry(0.009, 0.009, 0.009);
    const tipMat = new THREE.MeshBasicMaterial({
      color: ax.color,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    const tip = new THREE.Mesh(tipGeo, tipMat);
    tip.position.copy(end);
    tip.renderOrder = 21;
    group.add(tip);
  }

  return group;
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh | THREE.Line;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m) => m.dispose());
      } else {
        mesh.material.dispose();
      }
    }
  });
}

export class StudioViewport {
  private readonly container: HTMLElement;
  private readonly callbacks: StudioViewportCallbacks;

  private theme: ThemeMode;
  private gizmoMode: GizmoMode;
  private snapEnabled: boolean;
  private explodedTarget = 0;
  private explodeFactor = 0;

  private spec: RigSpec | null = null;
  private selection: StudioSelection | null = null;
  private destroyed = false;
  private loadGeneration = 0;

  // DOM
  private canvasEl!: HTMLCanvasElement;
  private snapOverlayEl!: HTMLElement;
  private hudStatusEl!: HTMLElement;
  private hudAxisLegendEl!: HTMLElement;

  // Three.js
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
  private assemblyGroup = new THREE.Group();
  private guidesGroup = new THREE.Group();
  private frameMarkersGroup = new THREE.Group();
  private gizmoAnchor = new THREE.Group();
  private rosAxesGroup = buildRosAxesGroup(0.13);
  private transformControls: TransformControls | null = null;

  private glbCache = new Map<string, Promise<THREE.Object3D>>();
  private rootVisual: LineArtRigVisual | null = null;
  private subRigs: MountedSubRigVisual[] = [];
  private frameMarkers: CustomFrameMarker[] = [];
  private frameTransforms = new Map<string, THREE.Matrix4>();
  private allPickMeshes: THREE.Mesh[] = [];

  // Camera framing & interaction
  private baseOrbitTarget = new THREE.Vector3(0, 0, 0);
  private orbitTarget = new THREE.Vector3(0, 0, 0);
  private orbitRadius = 4.0;
  private azimuth = DEFAULT_AZIMUTH;
  private elevation = DEFAULT_ELEVATION;
  private fitRadius = 0.45;
  private rootCenter = new THREE.Vector3(0, 0, 0);
  private rootRadius = 0.4;
  private hasFramedOnce = false;

  // Pointer interaction state
  private pointerMode: 'none' | 'orbit' | 'pan' = 'none';
  private dragPointerId: number | null = null;
  private downX = 0;
  private downY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private isGizmoDragging = false;
  private gizmoSyncGuard = false;
  private gizmoLastTransform: { xyz: Vec3; rpy_deg: Vec3 } | null = null;

  // Drag-and-drop snap state
  private isDragOverActive = false;
  private activeSnapTarget: string | null = null;
  private dragDepth = 0;

  // Loop & observers
  private rafId: number | null = null;
  private lastFrameTime = 0;
  private resizeObserver: ResizeObserver | null = null;
  private raycaster = new THREE.Raycaster();
  private pointerNdc = new THREE.Vector2();

  constructor(container: HTMLElement, options: StudioViewportOptions = {}) {
    this.container = container;
    this.callbacks = options.callbacks ?? {};
    this.theme = options.theme ?? 'dark';
    this.gizmoMode = options.gizmoMode ?? 'translate';
    this.snapEnabled = options.snapEnabled ?? false;
    this.explodedTarget = options.exploded ? 1 : 0;
    this.explodeFactor = this.explodedTarget;

    this.buildDom();
    this.initThree();
    this.bindEvents();
    this.startLoop();
  }

  private buildDom(): void {
    this.container.innerHTML = '';
    this.container.classList.add('studio-viewport-stage');

    this.canvasEl = createEl('canvas', 'studio-viewport-canvas');
    this.canvasEl.setAttribute('aria-label', 'Interactive 3D Rig Studio Viewport');
    this.snapOverlayEl = createEl('div', 'studio-snap-overlay');
    this.snapOverlayEl.setAttribute('aria-hidden', 'true');

    this.hudAxisLegendEl = createEl('div', 'studio-viewport-axes-legend');
    this.hudAxisLegendEl.innerHTML =
      '<span class="axis-tag is-x">+X FWD</span>' +
      '<span class="axis-tag is-y">+Y LEFT</span>' +
      '<span class="axis-tag is-z">+Z UP</span>';

    this.hudStatusEl = createEl(
      'div',
      'studio-viewport-hud',
      'L-DRAG ORBIT · R-DRAG PAN · WHEEL ZOOM · G TRANSLATE · R ROTATE',
    );

    this.container.append(
      this.canvasEl,
      this.snapOverlayEl,
      this.hudAxisLegendEl,
      this.hudStatusEl,
    );
  }

  private initThree(): void {
    const palette = getThemePalette(this.theme);
    this.scene.background = new THREE.Color(palette.bgHex);
    this.scene.add(this.assemblyGroup);
    this.scene.add(this.guidesGroup);
    this.scene.add(this.frameMarkersGroup);
    this.gizmoAnchor.name = 'studio:gizmo_anchor';
    this.scene.add(this.gizmoAnchor);

    this.rosAxesGroup.visible = false;
    this.scene.add(this.rosAxesGroup);

    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvasEl,
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.setClearColor(palette.bgHex, 1);
    } catch {
      this.renderer = null;
    }

    // Set up TransformControls (Three 0.174 uses getHelper() to add to scene)
    try {
      this.transformControls = new TransformControls(this.camera, this.canvasEl);
      this.transformControls.setMode(this.gizmoMode);
      this.transformControls.setSpace('local');
      this.transformControls.setSize(0.72);
      this.applySnapSettings();

      const helper = this.transformControls.getHelper();
      helper.name = 'studio:transform_controls_helper';
      this.scene.add(helper);

      this.transformControls.addEventListener('dragging-changed', (event) => {
        const dragging = Boolean(event.value);
        this.isGizmoDragging = dragging;
        if (!dragging && this.gizmoLastTransform && this.selection) {
          if (this.selection.kind === 'frame' || this.selection.kind === 'mount') {
            this.callbacks.onTransformCommit?.(
              this.selection,
              this.gizmoLastTransform.xyz,
              this.gizmoLastTransform.rpy_deg,
            );
          }
          this.gizmoLastTransform = null;
        }
      });

      this.transformControls.addEventListener('objectChange', () => {
        this.handleGizmoObjectChange();
      });
    } catch {
      this.transformControls = null;
    }

    this.resizeViewport();
    this.updateCameraTransform();
  }

  private applySnapSettings(): void {
    if (!this.transformControls) return;
    if (this.snapEnabled) {
      this.transformControls.setTranslationSnap(SNAP_TRANSLATE_METERS);
      this.transformControls.setRotationSnap(SNAP_ROTATE_RADIANS);
    } else {
      this.transformControls.setTranslationSnap(null);
      this.transformControls.setRotationSnap(null);
    }
  }

  private bindEvents(): void {
    this.canvasEl.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvasEl.addEventListener('contextmenu', this.handleContextMenu);

    this.container.addEventListener('dragenter', this.handleDragEnter);
    this.container.addEventListener('dragover', this.handleDragOver);
    this.container.addEventListener('dragleave', this.handleDragLeave);
    this.container.addEventListener('drop', this.handleDrop);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resizeViewport());
      this.resizeObserver.observe(this.container);
    }
  }

  private unbindEvents(): void {
    this.canvasEl.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    this.canvasEl.removeEventListener('wheel', this.handleWheel);
    this.canvasEl.removeEventListener('contextmenu', this.handleContextMenu);

    this.container.removeEventListener('dragenter', this.handleDragEnter);
    this.container.removeEventListener('dragover', this.handleDragOver);
    this.container.removeEventListener('dragleave', this.handleDragLeave);
    this.container.removeEventListener('drop', this.handleDrop);

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  private readonly handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private readonly handlePointerDown = (e: PointerEvent): void => {
    // If TransformControls is grabbing an axis or dragging, do not orbit/pan
    if (this.isGizmoDragging || (this.transformControls && this.transformControls.axis !== null)) {
      return;
    }

    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) {
      this.pointerMode = 'pan';
    } else if (e.button === 0) {
      this.pointerMode = 'orbit';
    } else {
      return;
    }

    this.dragPointerId = e.pointerId;
    this.downX = e.clientX;
    this.downY = e.clientY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.canvasEl.setPointerCapture?.(e.pointerId);
    this.canvasEl.classList.add('is-dragging');
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    if (this.pointerMode === 'none' || this.dragPointerId !== e.pointerId) return;

    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.pointerMode === 'orbit') {
      this.azimuth -= dx * 0.0085;
      this.elevation = THREE.MathUtils.clamp(
        this.elevation + dy * 0.0085,
        MIN_ELEVATION,
        MAX_ELEVATION,
      );
      this.updateCameraTransform();
    } else if (this.pointerMode === 'pan') {
      const rect = this.canvasEl.getBoundingClientRect();
      const viewHeight = Math.max(1, rect.height);
      const frustumHeight = (this.camera.top - this.camera.bottom) / this.camera.zoom;
      const worldPerPixel = frustumHeight / viewHeight;

      const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);

      this.orbitTarget.addScaledVector(right, -dx * worldPerPixel);
      this.orbitTarget.addScaledVector(up, dy * worldPerPixel);
      this.updateCameraTransform();
    }
  };

  private readonly handlePointerUp = (e: PointerEvent): void => {
    if (this.pointerMode === 'none' || this.dragPointerId !== e.pointerId) return;

    const wasOrbit = this.pointerMode === 'orbit';
    const moveDist = Math.hypot(e.clientX - this.downX, e.clientY - this.downY);

    this.pointerMode = 'none';
    this.dragPointerId = null;
    this.canvasEl.releasePointerCapture?.(e.pointerId);
    this.canvasEl.classList.remove('is-dragging');

    // Clean click -> pick link, custom TF frame, or mount in 3D
    if (wasOrbit && moveDist < 4 && !this.isGizmoDragging) {
      this.handleCanvasClick(e.clientX, e.clientY);
    }
  };

  private readonly handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const zoomFactor = Math.exp(-e.deltaY * 0.0014);
    this.camera.zoom = THREE.MathUtils.clamp(this.camera.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);
    this.camera.updateProjectionMatrix();
    this.updateOutlineWidths();
  };

  private handleCanvasClick(clientX: number, clientY: number): void {
    if (!this.spec) return;
    const rect = this.canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    // 1. Check proximity to custom TF frame markers in screen space first
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    let bestFrame: { name: string; dist: number } | null = null;
    for (const marker of this.frameMarkers) {
      const worldPos = new THREE.Vector3();
      marker.group.getWorldPosition(worldPos);
      const proj = this.projectToStage(worldPos, rect);
      if (!proj) continue;
      const d = Math.hypot(proj.x - localX, proj.y - localY);
      if (d <= 16 && (!bestFrame || d < bestFrame.dist)) {
        bestFrame = { name: marker.frameName, dist: d };
      }
    }
    if (bestFrame) {
      this.callbacks.onSelect?.({ kind: 'frame', name: bestFrame.name });
      return;
    }

    // 2. Raycast 3D pick meshes (mounts & base links)
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.allPickMeshes, false);
    if (hits.length > 0) {
      const hitMesh = hits[0]!.object as THREE.Mesh;
      const mountName = hitMesh.userData.mountName as string | undefined;
      if (mountName) {
        this.callbacks.onSelect?.({ kind: 'mount', name: mountName });
        return;
      }
      const linkName = hitMesh.userData.linkName as string | undefined;
      if (linkName) {
        this.callbacks.onSelect?.({ kind: 'link', name: linkName });
        return;
      }
    }
  }

  private readonly handleDragEnter = (e: DragEvent): void => {
    const hasCatalog =
      Boolean(this.callbacks.getActiveDragCatalogId?.()) ||
      Boolean(e.dataTransfer?.types.includes(STUDIO_CATALOG_MIME));
    if (!hasCatalog) return;
    e.preventDefault();
    this.dragDepth += 1;
    if (!this.isDragOverActive) {
      this.isDragOverActive = true;
      this.container.classList.add('is-drag-target');
      this.renderSnapTargets(e.clientX, e.clientY);
    }
  };

  private readonly handleDragOver = (e: DragEvent): void => {
    const hasCatalog =
      Boolean(this.callbacks.getActiveDragCatalogId?.()) ||
      Boolean(e.dataTransfer?.types.includes(STUDIO_CATALOG_MIME));
    if (!hasCatalog) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    this.isDragOverActive = true;
    this.container.classList.add('is-drag-target');
    this.renderSnapTargets(e.clientX, e.clientY);
  };

  private readonly handleDragLeave = (): void => {
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) {
      this.clearSnapOverlay();
    }
  };

  private readonly handleDrop = (e: DragEvent): void => {
    e.preventDefault();
    const catalogId =
      e.dataTransfer?.getData(STUDIO_CATALOG_MIME) ||
      this.callbacks.getActiveDragCatalogId?.() ||
      null;
    const targetParent =
      this.activeSnapTarget ??
      this.pickDropTargetAtClientPoint(e.clientX, e.clientY) ??
      this.getDefaultAttachParent();
    this.clearSnapOverlay();
    if (catalogId && targetParent) {
      this.callbacks.onDropCatalogItem?.(catalogId, targetParent);
    }
  };

  private getDefaultAttachParent(): string {
    if (!this.spec) return 'base';
    if (this.selection?.kind === 'link' || this.selection?.kind === 'frame') {
      return this.selection.name;
    }
    return this.spec.root_link;
  }

  private pickDropTargetAtClientPoint(clientX: number, clientY: number): string | null {
    if (!this.spec) return null;
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // 1. Closest projected connection point within snap radius
    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    const candidates = this.computeProjectedConnectionPoints(rect);
    let best: { name: string; dist: number } | null = null;
    for (const c of candidates) {
      const dist = Math.hypot(c.x - lx, c.y - ly);
      if (dist <= 40 && (!best || dist < best.dist)) {
        best = { name: c.name, dist };
      }
    }
    if (best) return best.name;

    // 2. Raycast mesh hit link
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.allPickMeshes, false);
    for (const hit of hits) {
      const linkName = (hit.object as THREE.Mesh).userData.linkName as string | undefined;
      if (linkName && this.frameTransforms.has(linkName)) {
        return linkName;
      }
    }

    return this.getDefaultAttachParent();
  }

  private computeProjectedConnectionPoints(
    rect: DOMRect,
  ): Array<{ name: string; x: number; y: number; isCustomFrame: boolean }> {
    if (!this.spec) return [];
    const customFrameSet = new Set(this.spec.frames.map((f) => f.name));
    const allNames = getAllConnectionPoints(this.spec);

    // Prioritize custom frames, root_link, and non-rotor structural links when clustering
    const prioritized = [...allNames].sort((a, b) => {
      const score = (n: string) => {
        if (customFrameSet.has(n)) return 0;
        if (n === this.spec!.root_link) return 1;
        if (/camera|head|lidar|hand|tcp|gripper|imu|radar/i.test(n)) return 2;
        if (/rotor|calflower/i.test(n)) return 5;
        return 3;
      };
      return score(a) - score(b);
    });

    const projected: Array<{ name: string; x: number; y: number; isCustomFrame: boolean }> = [];
    for (const name of prioritized) {
      const mat = this.frameTransforms.get(name);
      if (!mat) continue;
      const pos = new THREE.Vector3().setFromMatrixPosition(mat);
      const pt = this.projectToStage(pos, rect);
      if (!pt) continue;
      if (pt.x < 12 || pt.x > rect.width - 12 || pt.y < 12 || pt.y > rect.height - 12) continue;
      // Avoid unreadable overlapping markers unless it's a custom frame
      const isCustomFrame = customFrameSet.has(name);
      if (
        !isCustomFrame &&
        projected.some((existing) => Math.hypot(existing.x - pt.x, existing.y - pt.y) < 18)
      ) {
        continue;
      }
      projected.push({ name, x: pt.x, y: pt.y, isCustomFrame });
    }
    return projected;
  }

  private renderSnapTargets(clientX?: number, clientY?: number, forcedTarget?: string): void {
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const points = this.computeProjectedConnectionPoints(rect);
    let snapped: string | null = forcedTarget ?? null;

    if (!snapped && clientX !== undefined && clientY !== undefined) {
      snapped = this.pickDropTargetAtClientPoint(clientX, clientY);
    }
    this.activeSnapTarget = snapped;

    this.snapOverlayEl.innerHTML = '';
    this.snapOverlayEl.classList.add('is-active');

    for (const pt of points) {
      const isSnapped = pt.name === snapped;
      const node = createEl(
        'div',
        `studio-snap-node${pt.isCustomFrame ? ' is-frame' : ''}${isSnapped ? ' is-snapped' : ''}`,
      );
      node.style.left = `${pt.x.toFixed(1)}px`;
      node.style.top = `${pt.y.toFixed(1)}px`;
      node.setAttribute('data-snap-node', pt.name);

      if (isSnapped || pt.isCustomFrame) {
        const label = createEl(
          'span',
          'studio-snap-label',
          isSnapped ? `SNAP · ${pt.name}` : pt.name,
        );
        node.appendChild(label);
      }
      this.snapOverlayEl.appendChild(node);
    }
  }

  public setSnapPreviewActive(active: boolean, highlightTarget?: string): void {
    if (!active) {
      this.clearSnapOverlay();
      return;
    }
    this.isDragOverActive = true;
    this.container.classList.add('is-drag-target');
    this.renderSnapTargets(undefined, undefined, highlightTarget);
  }

  private clearSnapOverlay(): void {
    this.dragDepth = 0;
    this.isDragOverActive = false;
    this.activeSnapTarget = null;
    this.container.classList.remove('is-drag-target');
    this.snapOverlayEl.classList.remove('is-active');
    this.snapOverlayEl.innerHTML = '';
  }

  private handleGizmoObjectChange(): void {
    if (this.gizmoSyncGuard || !this.spec || !this.selection) return;
    if (this.selection.kind !== 'frame' && this.selection.kind !== 'mount') return;

    // gizmoAnchor carries local ROS Z-up basis (worldMat * R_x(-90 deg)) so TransformControls
    // X=Red (+X fwd), Y=Green (+Y left), Z=Blue (+Z up) match ROS REP-103 directly.
    // Right-multiply by R_x(+90 deg) to recover the Three.js Y-up frame matrix.
    this.gizmoAnchor.updateMatrix();
    const worldMat = this.gizmoAnchor.matrix.clone().multiply(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);

    let parentName = this.spec.root_link;
    if (this.selection.kind === 'frame') {
      const frame = this.spec.frames.find((f) => f.name === this.selection!.name);
      if (!frame) return;
      parentName = frame.parent;
    } else {
      const mount = this.spec.mounts.find((m) => m.name === this.selection!.name);
      if (!mount) return;
      parentName = mount.parent;
    }

    const parentMat = this.frameTransforms.get(parentName)?.clone() ?? new THREE.Matrix4().identity();
    const localThreeMat = parentMat.invert().multiply(worldMat);
    const { xyz, rpy_deg } = threeMatrixToRosTransform(localThreeMat);
    const cleanXyz: Vec3 = [round5(xyz[0]), round5(xyz[1]), round5(xyz[2])];
    const cleanRpy: Vec3 = [round5(rpy_deg[0]), round5(rpy_deg[1]), round5(rpy_deg[2])];

    // Live-update local spec copy so dependent frames/sub-rigs track at 60fps
    if (this.selection.kind === 'frame') {
      const frame = this.spec.frames.find((f) => f.name === this.selection!.name);
      if (frame) {
        frame.xyz = cleanXyz;
        frame.rpy_deg = cleanRpy;
      }
    } else {
      const mount = this.spec.mounts.find((m) => m.name === this.selection!.name);
      if (mount) {
        mount.xyz = cleanXyz;
        mount.rpy_deg = cleanRpy;
      }
    }

    this.gizmoLastTransform = { xyz: cleanXyz, rpy_deg: cleanRpy };
    this.refreshTransformsOnly({ syncGizmo: false });
    this.callbacks.onLiveTransformChange?.(this.selection, cleanXyz, cleanRpy);
  }

  private clearSceneContents(): void {
    this.transformControls?.detach();
    if (this.rootVisual) {
      this.assemblyGroup.remove(this.rootVisual.group);
      this.rootVisual.dispose();
      this.rootVisual = null;
    }
    for (const sub of this.subRigs) {
      this.assemblyGroup.remove(sub.wrapper);
      sub.visual.dispose();
      this.guidesGroup.remove(sub.guideLine);
      sub.guideGeo.dispose();
      sub.guideMat.dispose();
    }
    this.subRigs = [];
    this.allPickMeshes = [];
    this.clearFrameMarkers();
    this.frameTransforms.clear();
    this.rosAxesGroup.visible = false;
  }

  private clearFrameMarkers(): void {
    for (const m of this.frameMarkers) {
      this.frameMarkersGroup.remove(m.group);
      disposeObjectTree(m.group);
    }
    this.frameMarkers = [];
  }

  private rebuildFrameMarkers(): void {
    this.clearFrameMarkers();
    if (!this.spec) return;
    const palette = getThemePalette(this.theme);

    for (const frame of this.spec.frames) {
      const group = new THREE.Group();
      group.name = `tf_marker:${frame.name}`;
      const isSelected =
        this.selection?.kind === 'frame' && this.selection.name === frame.name;

      // Crisp 0px square anchor marker (wireframe cube + amber core)
      const coreSize = isSelected ? 0.022 : 0.016;
      const coreGeo = new THREE.BoxGeometry(coreSize, coreSize, coreSize);
      const coreMat = new THREE.MeshBasicMaterial({
        color: isSelected ? palette.tealHex : palette.amberHex,
        depthTest: false,
      });
      const mesh = new THREE.Mesh(coreGeo, coreMat);
      mesh.renderOrder = 15;
      group.add(mesh);

      const frameMat = this.frameTransforms.get(frame.name);
      if (frameMat) {
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        frameMat.decompose(pos, quat, scale);
        group.position.copy(pos);
        group.quaternion.copy(quat);
      }

      this.frameMarkersGroup.add(group);
      this.frameMarkers.push({ frameName: frame.name, group, mesh });
    }
  }

  public async setSpec(
    spec: RigSpec,
    options?: { selection?: StudioSelection | null; resetCamera?: boolean },
  ): Promise<void> {
    const gen = ++this.loadGeneration;
    this.spec = structuredClone(spec);
    if (options?.selection !== undefined) {
      this.selection = options.selection;
    }

    this.clearSceneContents();
    const palette = getThemePalette(this.theme);

    const rootId = `root:${this.spec.name}`;
    const rootVisual = await buildLineArtRigVisual(this.spec, rootId, false, palette, {
      glbCache: this.glbCache,
    });
    if (this.destroyed || gen !== this.loadGeneration) {
      rootVisual.dispose();
      return;
    }

    this.rootVisual = rootVisual;
    this.assemblyGroup.add(rootVisual.group);
    this.allPickMeshes.push(...rootVisual.pickMeshes);

    rootVisual.group.updateMatrixWorld(true);
    const rootBox = new THREE.Box3().setFromObject(rootVisual.group);
    const rootSphere = new THREE.Sphere();
    rootBox.getBoundingSphere(rootSphere);
    this.rootCenter.copy(rootSphere.center);
    this.rootRadius = Math.max(0.2, rootSphere.radius);

    this.frameTransforms = computeFrameTransformsThree(this.spec, rootVisual.linkTransforms);

    // Recursively build all mounted sub-rigs (depth >= 1)
    const buildMountedSubRigsRecursive = async (
      parentSpec: RigSpec,
      parentMountPath: string[],
      parentSubRig: MountedSubRigVisual | null,
    ): Promise<boolean> => {
      for (const mount of parentSpec.mounts) {
        const mountPath = [...parentMountPath, mount.name];
        const mountPathStr = mountPath.join('/');
        const topLevelMountName = mountPath[0]!;
        const subId = `mount:${mountPathStr}:${mount.rig.name}`;
        const subVisual = await buildLineArtRigVisual(mount.rig, subId, true, palette, {
          glbCache: this.glbCache,
        });
        if (this.destroyed || gen !== this.loadGeneration) {
          subVisual.dispose();
          return false;
        }

        for (const pm of subVisual.pickMeshes) {
          pm.userData.mountName = topLevelMountName;
          pm.userData.mountPath = mountPathStr;
        }

        const wrapper = new THREE.Group();
        wrapper.name = `mount:${mountPathStr}`;
        wrapper.add(subVisual.group);
        this.assemblyGroup.add(wrapper);
        this.allPickMeshes.push(...subVisual.pickMeshes);

        const guideGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(),
          new THREE.Vector3(),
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

        const entry: MountedSubRigVisual = {
          mountName: mount.name,
          mountPath,
          topLevelMountName,
          parentFrame: mount.parent,
          parentSubRig,
          spec: mount.rig,
          wrapper,
          visual: subVisual,
          baseWorldPosition: new THREE.Vector3(),
          worldMatrix: new THREE.Matrix4().identity(),
          guideLine,
          guideGeo,
          guideMat,
        };
        this.subRigs.push(entry);

        const ok = await buildMountedSubRigsRecursive(mount.rig, mountPath, entry);
        if (!ok) {
          return false;
        }
      }
      return true;
    };

    const builtAllMounts = await buildMountedSubRigsRecursive(this.spec, [], null);
    if (!builtAllMounts) {
      return;
    }

    this.refreshTransformsOnly({ syncGizmo: true });

    // Reframe camera on initial load or explicit resetCamera
    if (!this.hasFramedOnce || options?.resetCamera) {
      this.computeSceneFraming();
      this.resetView();
      this.hasFramedOnce = true;
    } else {
      this.updateOutlineWidths();
    }
  }

  /**
   * Fast path when only frame/mount transforms or selection changed (no GLB reload!).
   */
  public updateTransformsFromSpec(
    spec: RigSpec,
    selection?: StudioSelection | null,
  ): void {
    this.spec = structuredClone(spec);
    if (selection !== undefined) {
      this.selection = selection;
    }
    this.refreshTransformsOnly({ syncGizmo: true });
  }

  private findMountByPath(mountPath: readonly string[]): RigMount | null {
    if (!this.spec || mountPath.length === 0) return null;
    let currentMounts = this.spec.mounts;
    let found: RigMount | null = null;
    for (const seg of mountPath) {
      found = currentMounts.find((m) => m.name === seg) ?? null;
      if (!found) return null;
      currentMounts = found.rig.mounts;
    }
    return found;
  }

  private computeCumulativeExplodeOffsets(
    factor: number,
  ): Map<MountedSubRigVisual, { parentOffset: THREE.Vector3; totalOffset: THREE.Vector3 }> {
    const offsets = new Map<
      MountedSubRigVisual,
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

  private refreshTransformsOnly(options: { syncGizmo: boolean }): void {
    if (!this.spec || !this.rootVisual) return;

    this.frameTransforms = computeFrameTransformsThree(this.spec, this.rootVisual.linkTransforms);
    const rigFrameTransforms = new Map<MountedSubRigVisual | null, Map<string, THREE.Matrix4>>();
    rigFrameTransforms.set(null, this.frameTransforms);

    // Update each mount wrapper transform in topological parent-before-child order
    for (const sub of this.subRigs) {
      const mount = this.findMountByPath(sub.mountPath);
      if (!mount) continue;
      sub.parentFrame = mount.parent;
      const parentWorldMat = sub.parentSubRig
        ? sub.parentSubRig.worldMatrix
        : new THREE.Matrix4().identity();
      const parentFrames = rigFrameTransforms.get(sub.parentSubRig) ?? this.frameTransforms;
      const parentLocalFrameMat =
        parentFrames.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
      const mountLocalMat = rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg);
      const composedMat = parentWorldMat
        .clone()
        .multiply(parentLocalFrameMat)
        .multiply(mountLocalMat);

      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      composedMat.decompose(pos, quat, scale);

      sub.worldMatrix.copy(composedMat);
      sub.baseWorldPosition.copy(pos);
      sub.wrapper.position.copy(pos);
      sub.wrapper.quaternion.copy(quat);
      sub.wrapper.scale.copy(scale);

      rigFrameTransforms.set(
        sub,
        computeFrameTransformsThree(mount.rig, sub.visual.linkTransforms),
      );
    }

    this.applyExplodePositions();
    this.rebuildFrameMarkers();
    this.syncSelectionVisuals(options.syncGizmo);
  }

  private computeSceneFraming(): void {
    this.assemblyGroup.updateMatrixWorld(true);
    const totalBox = new THREE.Box3().setFromObject(this.assemblyGroup);
    const fullOffsets = this.computeCumulativeExplodeOffsets(1.0);
    for (const sub of this.subRigs) {
      const fullOffset = fullOffsets.get(sub)!.totalOffset;
      const subBox = new THREE.Box3().setFromObject(sub.wrapper);
      subBox.translate(fullOffset);
      totalBox.union(subBox);
    }
    const sphere = new THREE.Sphere();
    totalBox.getBoundingSphere(sphere);
    this.baseOrbitTarget.copy(sphere.center);
    this.orbitTarget.copy(sphere.center);
    this.fitRadius = Math.max(0.28, sphere.radius);
    this.orbitRadius = Math.max(2.5, this.fitRadius * 5.2);
  }

  private applyExplodePositions(): void {
    const offsets = this.computeCumulativeExplodeOffsets(this.explodeFactor);
    for (const sub of this.subRigs) {
      const { parentOffset, totalOffset } = offsets.get(sub)!;
      sub.wrapper.position.copy(sub.baseWorldPosition).add(totalOffset);

      const showGuide = this.explodeFactor > 0.015;
      sub.guideLine.visible = showGuide;
      if (showGuide) {
        const guideStart = sub.baseWorldPosition.clone().add(parentOffset);
        const posAttr = sub.guideGeo.getAttribute('position') as THREE.BufferAttribute;
        posAttr.setXYZ(0, guideStart.x, guideStart.y, guideStart.z);
        posAttr.setXYZ(1, sub.wrapper.position.x, sub.wrapper.position.y, sub.wrapper.position.z);
        posAttr.needsUpdate = true;
        sub.guideGeo.computeBoundingSphere();
        sub.guideLine.computeLineDistances();
      }
    }
  }

  private getSelectionWorldMatrix(selection: StudioSelection | null): THREE.Matrix4 | null {
    if (!selection || !this.spec) return null;
    if (selection.kind === 'link' || selection.kind === 'frame') {
      return this.frameTransforms.get(selection.name)?.clone() ?? null;
    }
    if (selection.kind === 'mount') {
      const sub = this.subRigs.find(
        (s) => s.parentSubRig === null && s.mountName === selection.name,
      );
      if (sub) {
        sub.wrapper.updateMatrix();
        return sub.wrapper.matrix.clone();
      }
      const mount = this.spec.mounts.find((m) => m.name === selection.name);
      if (!mount) return null;
      const parentMat =
        this.frameTransforms.get(mount.parent)?.clone() ?? new THREE.Matrix4().identity();
      return parentMat.multiply(rosTransformToThreeMatrix(mount.xyz, mount.rpy_deg));
    }
    return null;
  }

  private syncSelectionVisuals(syncGizmo: boolean): void {
    const palette = getThemePalette(this.theme);

    // Highlight selected sub-rig (including any nested child mounts) while keeping root crisp
    const selectedMount = this.selection?.kind === 'mount' ? this.selection.name : null;
    this.rootVisual?.applyStyle(palette, 'normal');
    for (const sub of this.subRigs) {
      sub.visual.applyStyle(
        palette,
        sub.topLevelMountName === selectedMount ? 'highlighted' : 'normal',
      );
    }

    const selMat = this.getSelectionWorldMatrix(this.selection);
    if (selMat) {
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scale = new THREE.Vector3();
      selMat.decompose(pos, quat, scale);

      // Attach TransformControls gizmo to custom TF frames & mounts (when not exploded)
      const isEditable =
        (this.selection?.kind === 'frame' || this.selection?.kind === 'mount') &&
        this.explodedTarget === 0;

      // Show standalone ROS axes on read-only links (or when exploded); when TransformControls
      // is attached in ROS-aligned local basis, its X/Y/Z arrows already display ROS REP-103 axes.
      this.rosAxesGroup.visible = !isEditable;
      this.rosAxesGroup.position.copy(pos);
      this.rosAxesGroup.quaternion.copy(quat);

      if (syncGizmo && this.transformControls) {
        if (isEditable) {
          this.gizmoSyncGuard = true;
          const gizmoMat = selMat.clone().multiply(ROS_Z_UP_TO_GLTF_Y_UP_MATRIX);
          const gPos = new THREE.Vector3();
          const gQuat = new THREE.Quaternion();
          const gScale = new THREE.Vector3();
          gizmoMat.decompose(gPos, gQuat, gScale);
          this.gizmoAnchor.position.copy(gPos);
          this.gizmoAnchor.quaternion.copy(gQuat);
          this.gizmoAnchor.scale.set(1, 1, 1);
          this.gizmoAnchor.updateMatrixWorld(true);
          this.transformControls.attach(this.gizmoAnchor);
          this.gizmoSyncGuard = false;
        } else {
          this.transformControls.detach();
        }
      }
    } else {
      this.rosAxesGroup.visible = false;
      if (syncGizmo) {
        this.transformControls?.detach();
      }
    }
  }

  public setSelection(selection: StudioSelection | null): void {
    this.selection = selection;
    this.rebuildFrameMarkers();
    this.syncSelectionVisuals(true);
  }

  public setGizmoMode(mode: GizmoMode): void {
    this.gizmoMode = mode;
    this.transformControls?.setMode(mode);
  }

  public getGizmoMode(): GizmoMode {
    return this.gizmoMode;
  }

  public setSnapEnabled(enabled: boolean): void {
    this.snapEnabled = enabled;
    this.applySnapSettings();
  }

  public isSnapEnabled(): boolean {
    return this.snapEnabled;
  }

  public setExploded(exploded: boolean, options?: { immediate?: boolean }): void {
    this.explodedTarget = exploded ? 1 : 0;
    if (options?.immediate) {
      this.explodeFactor = this.explodedTarget;
      this.applyExplodePositions();
    }
    this.syncSelectionVisuals(true);
  }

  public isExploded(): boolean {
    return this.explodedTarget > 0.5;
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    const palette = getThemePalette(theme);
    this.scene.background = new THREE.Color(palette.bgHex);
    this.renderer?.setClearColor(palette.bgHex, 1);
    for (const sub of this.subRigs) {
      sub.guideMat.color.setHex(palette.guideHex);
    }
    this.rebuildFrameMarkers();
    this.syncSelectionVisuals(false);
    this.renderOnce();
  }

  public resetView(): void {
    this.azimuth = DEFAULT_AZIMUTH;
    this.elevation = DEFAULT_ELEVATION;
    this.orbitTarget.copy(this.baseOrbitTarget);
    this.camera.zoom = 1.0;
    this.resizeViewport();
    this.updateCameraTransform();
  }

  public getLinkTransform(name: string): THREE.Matrix4 | undefined {
    return this.frameTransforms.get(name)?.clone();
  }

  private projectToStage(
    worldPos: THREE.Vector3,
    rect: DOMRect,
  ): { x: number; y: number } | null {
    const v = worldPos.clone().project(this.camera);
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
    return {
      x: (v.x * 0.5 + 0.5) * rect.width,
      y: (-v.y * 0.5 + 0.5) * rect.height,
    };
  }

  private resizeViewport(): void {
    const rect = this.container.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || 800));
    const height = Math.max(1, Math.round(rect.height || 540));

    if (this.renderer) {
      this.renderer.setSize(width, height, false);
    }

    const aspect = width / height;
    const halfH = Math.max(0.32, this.fitRadius * 1.42);
    const halfW = halfH * aspect;

    this.camera.left = -halfW;
    this.camera.right = halfW;
    this.camera.top = halfH;
    this.camera.bottom = -halfH;
    this.camera.near = 0.01;
    this.camera.far = Math.max(40, this.orbitRadius * 4);
    this.camera.updateProjectionMatrix();

    this.updateOutlineWidths(height);
  }

  private updateOutlineWidths(stageHeight?: number): void {
    const heightPx = Math.max(120, stageHeight ?? (this.container.clientHeight || 540));
    const frustumHeight = (this.camera.top - this.camera.bottom) / Math.max(0.1, this.camera.zoom);
    const worldWidth = (frustumHeight / heightPx) * 1.65;

    this.rootVisual?.setOutlineWorldWidth(worldWidth);
    for (const sub of this.subRigs) {
      sub.visual.setOutlineWorldWidth(worldWidth);
    }
  }

  private updateCameraTransform(): void {
    const cosEl = Math.cos(this.elevation);
    const x = this.orbitTarget.x + this.orbitRadius * cosEl * Math.cos(this.azimuth);
    const y = this.orbitTarget.y + this.orbitRadius * Math.sin(this.elevation);
    const z = this.orbitTarget.z + this.orbitRadius * cosEl * Math.sin(this.azimuth);

    this.camera.position.set(x, y, z);
    this.camera.lookAt(this.orbitTarget);
    this.camera.updateMatrixWorld();
  }

  private startLoop(): void {
    if (typeof requestAnimationFrame === 'undefined') return;
    this.lastFrameTime = performance.now();

    const tick = (now: number) => {
      if (this.destroyed) return;
      const dt = Math.min(0.1, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;

      if (Math.abs(this.explodeFactor - this.explodedTarget) > 1e-4) {
        this.explodeFactor = stepExplodeFactor(this.explodeFactor, this.explodedTarget, dt, 12);
        this.applyExplodePositions();
      }

      if (this.isDragOverActive) {
        this.renderSnapTargets(undefined, undefined, this.activeSnapTarget ?? undefined);
      }

      this.renderOnce();
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  public renderOnce(): void {
    if (this.destroyed || !this.renderer) return;
    this.renderer.render(this.scene, this.camera);
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.unbindEvents();
    this.clearSceneContents();
    disposeObjectTree(this.rosAxesGroup);
    if (this.transformControls) {
      this.scene.remove(this.transformControls.getHelper());
      this.transformControls.dispose();
      this.transformControls = null;
    }
    this.renderer?.dispose();
    this.renderer = null;
    this.container.innerHTML = '';
  }
}

function round5(n: number): number {
  const r = Math.round(n * 1e5) / 1e5;
  return Math.abs(r) < 1e-9 ? 0 : r;
}
