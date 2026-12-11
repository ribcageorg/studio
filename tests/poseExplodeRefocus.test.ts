import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import {
  HOME_TARGET_FILL_RATIO,
  StudioViewport,
  parseCameraView,
  type ViewCubeTargetId,
} from '../src/studio/StudioViewport';
import { shortestAngleDelta } from '../src/viewer/ViewCube';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import { getInstance, mountAll, unmount } from '../src/embed/index';

function makeBoxRig(name: string, size: [number, number, number], centerZ = size[2] * 0.5): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link: 'base_link',
    base: {
      kind: 'primitives',
      links: ['base_link'],
      bodies: [
        {
          name: `${name}_body`,
          link: 'base_link',
          xyz: [0, 0, centerZ],
          shape: { kind: 'box', size },
        },
      ],
    },
    frames: [
      {
        name: 'top_mount',
        parent: 'base_link',
        xyz: [0, 0, centerZ + size[2] * 0.5],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [],
  };
}

/**
 * Strongly asymmetric multi-mount rig (long in X = 1.1m, narrow in Y = 0.28m, medium in Z = 0.36m)
 * so side (`right`/`left`), front/back, top/bottom, and isometric poses produce genuinely
 * distinct projected bounding boxes both collapsed and exploded.
 */
function makeAsymmetricMountedRig(): RigSpec {
  const compute = makeBoxRig('jetson_orin', [0.22, 0.14, 0.08], 0.04);
  const lidar = makeBoxRig('mid360', [0.1, 0.1, 0.09], 0.045);
  return {
    schema_version: 'rig.spec.v1',
    name: 'asymmetric_quadruped',
    root_link: 'base_link',
    base: {
      kind: 'primitives',
      links: ['base_link'],
      bodies: [
        {
          name: 'chassis',
          link: 'base_link',
          xyz: [0, 0, 0.22],
          shape: { kind: 'box', size: [1.1, 0.28, 0.36] },
        },
      ],
    },
    frames: [
      { name: 'rear_deck', parent: 'base_link', xyz: [-0.28, 0, 0.4], rpy_deg: [0, 0, 0] },
      { name: 'head_mount', parent: 'base_link', xyz: [0.42, 0, 0.4], rpy_deg: [0, 0, 0] },
    ],
    mounts: [
      {
        name: 'compute',
        parent: 'rear_deck',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
        rig: compute,
      },
      {
        name: 'lidar',
        parent: 'head_mount',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
        rig: lidar,
      },
    ],
  };
}

function mockElementRect(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height });
  el.getBoundingClientRect = () =>
    ({
      width,
      height,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function makePointerEvent(
  type: string,
  init: Partial<PointerEventInit & { pointerId: number; pointerType: string; button: number }> = {},
): PointerEvent {
  const evt = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
  }) as PointerEvent;
  Object.defineProperty(evt, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(evt, 'pointerType', { value: init.pointerType ?? 'mouse' });
  return evt;
}

function flush(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setupDeterministicRaf(startTime = 1000): {
  stepFrames: (count: number, dtMs?: number) => void;
  getNow: () => number;
} {
  const rafQueue: FrameRequestCallback[] = [];
  let rafCounter = 1;
  let fakeNow = startTime;
  vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafCounter++;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  return {
    stepFrames(count: number, dtMs = 32) {
      for (let i = 0; i < count; i++) {
        const batch = rafQueue.splice(0, rafQueue.length);
        fakeNow += dtMs;
        for (const cb of batch) cb(fakeNow);
      }
    },
    getNow: () => fakeNow,
  };
}

describe('Issue #474: Dynamic explode refocus & projected framing across all preset camera poses', () => {
  afterEach(() => {
    document.querySelectorAll<HTMLElement>('.ribcage-rig-viewer').forEach((el) => unmount(el));
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('recomputes pose-specific projected framing and smoothly refocuses on explode 0 -> 1 -> 0 for cardinal faces, edges, and corners', async () => {
    const { stepFrames } = setupDeterministicRaf(1000);
    const spec = makeAsymmetricMountedRig();
    const host = document.createElement('div');
    document.body.appendChild(host);
    // Square viewport makes width vs depth projection differences between front and right unmistakable
    mockElementRect(host, 600, 600);

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      readOnly: true,
      cameraProjection: 'ortho',
    });
    await viewport.setSpec(spec, { resetCamera: true });

    const initialHomeAngles = viewport.getHomeCameraAngles();
    expect(viewport.isInHomeMode()).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);

    const poses: ViewCubeTargetId[] = [
      'right',
      'left',
      'front',
      'back',
      'top',
      'bottom',
      'front-right',
      'front-right-top',
    ];

    const collapsedHalfHByPose = new Map<ViewCubeTargetId, number>();

    for (const pose of poses) {
      expect(viewport.snapToView(pose, { immediate: true })).toBe(true);
      expect(viewport.isInAutoFramingPose()).toBe(true);
      expect(viewport.isInHomeMode()).toBe(false);
      // Home angles must remain untouched by ViewCube snaps
      expect(viewport.getHomeCameraAngles()).toEqual(initialHomeAngles);
      expect(viewport.getCameraZoom()).toBeCloseTo(1.0, 5);

      const collapsed = viewport.getFramingState();
      collapsedHalfHByPose.set(pose, collapsed.orthoHalfH);

      const collapsedCov = viewport.getProjectedAssemblyCoverage()!;
      expect(collapsedCov.allCornersInView).toBe(true);
      expect(collapsedCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

      // Animate explode 0 -> 1 smoothly from this preset pose
      viewport.setExploded(true, { immediate: false });
      let prevOrthoHalfH = collapsed.orthoHalfH;
      let prevPerspDist = collapsed.perspDistance;
      for (let i = 0; i < 6; i++) {
        stepFrames(1, 32);
        const mid = viewport.getFramingState();
        expect(mid.orthoHalfH).toBeGreaterThanOrEqual(prevOrthoHalfH - 1e-6);
        expect(mid.perspDistance).toBeGreaterThanOrEqual(prevPerspDist - 1e-6);
        prevOrthoHalfH = mid.orthoHalfH;
        prevPerspDist = mid.perspDistance;
        expect(viewport.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);
      }

      stepFrames(40, 36);
      expect(viewport.getExplodeFactor()).toBe(1);

      const exploded = viewport.getFramingState();
      const explodedCov = viewport.getProjectedAssemblyCoverage()!;
      expect(explodedCov.allCornersInView).toBe(true);
      expect(explodedCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

      // For side/front/back/edge/corner views, vertical explode grows projected framing noticeably
      if (pose !== 'top' && pose !== 'bottom') {
        expect(exploded.orthoHalfH).toBeGreaterThan(collapsed.orthoHalfH * 1.05);
        expect(exploded.perspDistance).toBeGreaterThan(collapsed.perspDistance * 1.05);
        expect(exploded.target.y).toBeGreaterThan(collapsed.target.y + 0.05);
      } else {
        // Top/bottom views still refocus target.y (or perspective distance) cleanly on explode
        expect(exploded.target.y).toBeGreaterThan(collapsed.target.y + 0.05);
        expect(exploded.perspDistance).toBeGreaterThan(collapsed.perspDistance);
      }

      // Verify zero clipping in perspective mode as well
      viewport.setCameraProjection('persp');
      expect(viewport.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);
      viewport.setCameraProjection('ortho');

      // Collapse smoothly 1 -> 0 and verify exact return to this pose's collapsed framing
      viewport.setExploded(false, { immediate: false });
      stepFrames(45, 36);
      expect(viewport.getExplodeFactor()).toBe(0);
      const returned = viewport.getFramingState();
      expect(returned.orthoHalfH).toBeCloseTo(collapsed.orthoHalfH, 4);
      expect(returned.perspDistance).toBeCloseTo(collapsed.perspDistance, 4);
      expect(returned.target.distanceTo(collapsed.target)).toBeLessThan(1e-4);
    }

    // Side view (`right`) sees the 1.1m length across screen width, whereas `front` sees the 0.28m width,
    // proving projected framing is genuinely computed per-pose rather than reused from Home.
    expect(collapsedHalfHByPose.get('right')!).toBeGreaterThan(
      collapsedHalfHByPose.get('front')! * 1.5,
    );

    // Snapping to Home restores Home angles and Home mode
    viewport.snapToHome({ immediate: true });
    expect(viewport.isInHomeMode()).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.getCameraAngles().azimuth).toBeCloseTo(initialHomeAngles.azimuth, 5);
    expect(viewport.getCameraAngles().elevation).toBeCloseTo(initialHomeAngles.elevation, 5);

    viewport.dispose();
  });

  it('frames already-exploded assembly cleanly when snapping to a preset pose, handles resize and spec reload, and respects setCameraView updateHome', async () => {
    const { stepFrames } = setupDeterministicRaf(2000);
    const spec = makeAsymmetricMountedRig();
    const host = document.createElement('div');
    document.body.appendChild(host);
    mockElementRect(host, 800, 500);

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      cameraProjection: 'ortho',
    });
    await viewport.setSpec(spec, { resetCamera: true });

    // Explode first while in Home mode
    viewport.setExploded(true, { immediate: true });
    expect(viewport.getExplodeFactor()).toBe(1);

    // Smoothly snap to 'right' while ALREADY exploded -> must land on right's EXPLODED framing with zoom = 1
    expect(viewport.snapToView('right', { immediate: false })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(false);
    stepFrames(15, 30);

    const rightExploded = viewport.getFramingState();
    expect(viewport.getCameraZoom()).toBeCloseTo(1.0, 5);
    const rightExplodedCov = viewport.getProjectedAssemblyCoverage()!;
    expect(rightExplodedCov.allCornersInView).toBe(true);
    expect(rightExplodedCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

    // Viewport resize while in non-Home 'right' pose keeps 'right' framed tightly (does NOT revert to Home)
    mockElementRect(host, 420, 620);
    (viewport as unknown as { resizeViewport(): void }).resizeViewport();
    const rightAz = parseCameraView('right')!.azimuth;
    expect(viewport.getCameraAngles().azimuth).toBeCloseTo(rightAz, 5);
    const resizedCov = viewport.getProjectedAssemblyCoverage()!;
    expect(resizedCov.allCornersInView).toBe(true);
    expect(resizedCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

    // Restore desktop size & unexplode -> smoothly zooms in to right's collapsed framing
    mockElementRect(host, 800, 500);
    (viewport as unknown as { resizeViewport(): void }).resizeViewport();
    viewport.setExploded(false, { immediate: true });
    const rightCollapsed = viewport.getFramingState();
    expect(rightCollapsed.orthoHalfH).toBeLessThan(rightExploded.orthoHalfH * 0.9);
    expect(viewport.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);

    // Spec reload without resetCamera while in auto-framing pose ('right') updates framing for new bounds
    const biggerSpec = makeAsymmetricMountedRig();
    (biggerSpec.base as { bodies: Array<{ shape: { size: [number, number, number] } }> }).bodies[0]!.shape.size = [
      2.0, 0.4, 0.7,
    ];
    await viewport.setSpec(biggerSpec);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(false);
    expect(viewport.getCameraAngles().azimuth).toBeCloseTo(rightAz, 5);
    expect(viewport.getFramingState().orthoHalfH).toBeGreaterThan(rightCollapsed.orthoHalfH * 1.4);
    expect(viewport.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);

    // setCameraView without updateHome keeps Home angles intact; with updateHome=true updates Home
    const oldHome = viewport.getHomeCameraAngles();
    expect(viewport.setCameraView('35,25', { immediate: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(false);
    expect(viewport.getHomeCameraAngles()).toEqual(oldHome);

    expect(viewport.setCameraView('left', { immediate: true, updateHome: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(true);
    const leftAngles = parseCameraView('left')!;
    expect(viewport.getHomeCameraAngles().azimuth).toBeCloseTo(leftAngles.azimuth, 5);
    expect(viewport.getHomeCameraAngles().elevation).toBeCloseTo(leftAngles.elevation, 5);

    viewport.dispose();
  });

  it('disables auto-framing on manual orbit, pan, wheel zoom, and pinch, and re-enables it on any preset pose or Home', async () => {
    const spec = makeAsymmetricMountedRig();
    const host = document.createElement('div');
    document.body.appendChild(host);
    mockElementRect(host, 900, 540);

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      wheelZoom: 'always',
      cameraProjection: 'ortho',
    });
    await viewport.setSpec(spec, { resetCamera: true });

    const canvas = host.querySelector<HTMLCanvasElement>('canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();

    const assertExplodeLeavesCameraUntouched = () => {
      expect(viewport.isInAutoFramingPose()).toBe(false);
      expect(viewport.isInHomeMode()).toBe(false);
      const before = {
        angles: viewport.getCameraAngles(),
        zoom: viewport.getCameraZoom(),
        framing: viewport.getFramingState(),
      };
      viewport.setExploded(true, { immediate: true });
      const after = {
        angles: viewport.getCameraAngles(),
        zoom: viewport.getCameraZoom(),
        framing: viewport.getFramingState(),
      };
      expect(after.angles.azimuth).toBeCloseTo(before.angles.azimuth, 6);
      expect(after.angles.elevation).toBeCloseTo(before.angles.elevation, 6);
      expect(after.zoom).toBeCloseTo(before.zoom, 6);
      expect(after.framing.orthoHalfH).toBeCloseTo(before.framing.orthoHalfH, 6);
      expect(after.framing.perspDistance).toBeCloseTo(before.framing.perspDistance, 6);
      expect(after.framing.target.distanceTo(before.framing.target)).toBeLessThan(1e-6);
      viewport.setExploded(false, { immediate: true });
    };

    // Start from preset pose 'right'
    expect(viewport.snapToView('right', { immediate: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(false);

    // 1. Orbit drag disables auto-framing
    canvas.dispatchEvent(makePointerEvent('pointerdown', { button: 0, clientX: 200, clientY: 200, pointerId: 1 }));
    window.dispatchEvent(makePointerEvent('pointermove', { button: 0, clientX: 255, clientY: 220, pointerId: 1 }));
    window.dispatchEvent(makePointerEvent('pointerup', { button: 0, clientX: 255, clientY: 220, pointerId: 1 }));
    assertExplodeLeavesCameraUntouched();

    // Clicking another ViewCube pose re-enables auto-framing and explode refocus
    expect(viewport.snapToView('left', { immediate: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.isInHomeMode()).toBe(false);
    const leftCollapsed = viewport.getFramingState();
    viewport.setExploded(true, { immediate: true });
    expect(viewport.getFramingState().orthoHalfH).toBeGreaterThan(leftCollapsed.orthoHalfH * 1.08);
    viewport.setExploded(false, { immediate: true });

    // 2. Pan drag disables auto-framing
    canvas.dispatchEvent(makePointerEvent('pointerdown', { button: 2, clientX: 300, clientY: 240, pointerId: 2 }));
    window.dispatchEvent(makePointerEvent('pointermove', { button: 2, clientX: 345, clientY: 270, pointerId: 2 }));
    window.dispatchEvent(makePointerEvent('pointerup', { button: 2, clientX: 345, clientY: 270, pointerId: 2 }));
    assertExplodeLeavesCameraUntouched();

    // 3. Wheel zoom from a preset pose disables auto-framing, and snapping to a pose resets zoom to 1.0
    expect(viewport.snapToView('front-right', { immediate: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true, cancelable: true }));
    expect(viewport.getCameraZoom()).toBeGreaterThan(1.05);
    assertExplodeLeavesCameraUntouched();

    expect(viewport.snapToView('front', { immediate: true })).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.getCameraZoom()).toBeCloseTo(1.0, 5);

    // 4. Touch pinch disables auto-framing, and Home re-enables both Home and auto-framing
    canvas.dispatchEvent(
      makePointerEvent('pointerdown', { pointerType: 'touch', pointerId: 11, clientX: 120, clientY: 200 }),
    );
    canvas.dispatchEvent(
      makePointerEvent('pointerdown', { pointerType: 'touch', pointerId: 12, clientX: 220, clientY: 200 }),
    );
    window.dispatchEvent(
      makePointerEvent('pointermove', { pointerType: 'touch', pointerId: 12, clientX: 270, clientY: 200 }),
    );
    window.dispatchEvent(
      makePointerEvent('pointerup', { pointerType: 'touch', pointerId: 11, clientX: 120, clientY: 200 }),
    );
    window.dispatchEvent(
      makePointerEvent('pointerup', { pointerType: 'touch', pointerId: 12, clientX: 270, clientY: 200 }),
    );
    assertExplodeLeavesCameraUntouched();

    viewport.snapToHome({ immediate: true });
    expect(viewport.isInHomeMode()).toBe(true);
    expect(viewport.isInAutoFramingPose()).toBe(true);
    expect(viewport.getCameraZoom()).toBeCloseTo(1.0, 5);

    viewport.dispose();
  });
});

describe('Issue #474: Embed data-view / data-pose attributes and minimal side-view hover-explode', () => {
  afterEach(() => {
    document.querySelectorAll<HTMLElement>('.ribcage-rig-viewer').forEach((el) => unmount(el));
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses data-view and data-pose across canonical pose names, ViewCube edges/corners, and azDeg,elDeg via mountAll', async () => {
    const specJson = JSON.stringify(makeAsymmetricMountedRig());
    const cases: Array<{ attr: 'data-view' | 'data-pose'; value: string }> = [
      { attr: 'data-view', value: 'home' },
      { attr: 'data-view', value: 'iso' },
      { attr: 'data-view', value: 'front' },
      { attr: 'data-view', value: 'back' },
      { attr: 'data-view', value: 'left' },
      { attr: 'data-view', value: 'right' },
      { attr: 'data-view', value: 'top' },
      { attr: 'data-view', value: 'bottom' },
      { attr: 'data-pose', value: 'front-right' },
      { attr: 'data-pose', value: 'front-right-top' },
      { attr: 'data-pose', value: '35,25' },
    ];

    for (const tc of cases) {
      const el = document.createElement('div');
      el.className = 'ribcage-rig-viewer';
      el.setAttribute('data-spec', specJson);
      el.setAttribute(tc.attr, tc.value);
      document.body.appendChild(el);

      const mounted = mountAll(el);
      expect(mounted).toHaveLength(1);
      const viewer = getInstance(el) as RibcageRigViewer;
      await flush(10);

      const expected = parseCameraView(tc.value)!;
      const actual = viewer.getCameraView()!;
      expect(Math.abs(shortestAngleDelta(actual.azimuth, expected.azimuth))).toBeLessThan(1e-5);
      expect(actual.elevation).toBeCloseTo(expected.elevation, 5);

      const vp = viewer.getViewport()!;
      expect(vp.isInHomeMode()).toBe(true);
      expect(vp.isInAutoFramingPose()).toBe(true);
      expect(
        Math.abs(shortestAngleDelta(vp.getHomeCameraAngles().azimuth, expected.azimuth)),
      ).toBeLessThan(1e-5);
      expect(vp.getHomeCameraAngles().elevation).toBeCloseTo(expected.elevation, 5);

      unmount(el);
      el.remove();
    }
  });

  it('supports view and pose JS options on RibcageRigViewerOptions with clean precedence', async () => {
    const spec = makeAsymmetricMountedRig();

    const elView = document.createElement('div');
    document.body.appendChild(elView);
    const viewerByView = new RibcageRigViewer(elView, { spec, view: 'right', lazy: false });
    await flush(10);
    const rightAngles = parseCameraView('right')!;
    expect(viewerByView.getCameraView()!.azimuth).toBeCloseTo(rightAngles.azimuth, 5);
    expect(viewerByView.getCameraView()!.elevation).toBeCloseTo(rightAngles.elevation, 5);
    viewerByView.destroy();

    const elPose = document.createElement('div');
    document.body.appendChild(elPose);
    const viewerByPose = new RibcageRigViewer(elPose, { spec, pose: 'back-left-top', lazy: false });
    await flush(10);
    const cornerAngles = parseCameraView('back-left-top')!;
    expect(viewerByPose.getCameraView()!.azimuth).toBeCloseTo(cornerAngles.azimuth, 5);
    expect(viewerByPose.getCameraView()!.elevation).toBeCloseTo(cornerAngles.elevation, 5);
    viewerByPose.destroy();

    // data-camera-view > data-view > data-pose precedence in mountAll
    const elPrec = document.createElement('div');
    elPrec.className = 'ribcage-rig-viewer';
    elPrec.setAttribute('data-spec', JSON.stringify(spec));
    elPrec.setAttribute('data-pose', 'left');
    elPrec.setAttribute('data-view', 'right');
    document.body.appendChild(elPrec);
    const [mountedPrec] = mountAll(elPrec) as [RibcageRigViewer];
    await flush(10);
    expect(mountedPrec.getCameraView()!.azimuth).toBeCloseTo(rightAngles.azimuth, 5);
    unmount(elPrec);
  });

  it('mounts minimal side-view wireframe hover-explode embed snippet and smoothly zooms out and back from right pose', async () => {
    const { stepFrames } = setupDeterministicRaf(3000);
    const spec = makeAsymmetricMountedRig();

    const el = document.createElement('div');
    el.className = 'ribcage-rig-viewer';
    el.setAttribute('data-spec', JSON.stringify(spec));
    el.setAttribute('data-view', 'right');
    el.setAttribute('data-render-style', 'wireframe');
    el.setAttribute('data-minimal', 'true');
    el.setAttribute('data-hover-explode', 'true');
    el.setAttribute('data-grid', 'off');
    document.body.appendChild(el);

    const mounted = mountAll(document);
    expect(mounted).toHaveLength(1);
    const viewer = mounted[0] as RibcageRigViewer;

    const hostEl = el.querySelector<HTMLElement>('.rc-embed-viewport-host')!;
    mockElementRect(el, 720, 460);
    mockElementRect(hostEl, 720, 460);
    await flush(20);
    viewer.resetView();

    expect(viewer.getRenderStyle()).toBe('wireframe');
    expect(viewer.isMinimal()).toBe(true);
    expect(viewer.isHoverExplodeEnabled()).toBe(true);
    expect(viewer.getFloorGridStyle()).toBe('off');

    const rightAngles = parseCameraView('right')!;
    const vp = viewer.getViewport()!;
    expect(vp.isInHomeMode()).toBe(true);
    expect(vp.isInAutoFramingPose()).toBe(true);
    expect(vp.getCameraAngles().azimuth).toBeCloseTo(rightAngles.azimuth, 5);
    expect(vp.getCameraAngles().elevation).toBeCloseTo(rightAngles.elevation, 5);

    const idleFraming = vp.getFramingState();
    const idleCov = vp.getProjectedAssemblyCoverage()!;
    expect(idleCov.allCornersInView).toBe(true);
    expect(idleCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

    // Hovering explodes and smoothly reframes from the 'right' side pose
    el.dispatchEvent(new MouseEvent('pointerenter'));
    stepFrames(4, 36);
    expect(viewer.getExplodeFactor()).toBeGreaterThan(0.2);
    expect(viewer.getExplodeFactor()).toBeLessThan(1);
    expect(vp.getFramingState().orthoHalfH).toBeGreaterThan(idleFraming.orthoHalfH);
    expect(vp.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);

    stepFrames(40, 36);
    expect(viewer.getExplodeFactor()).toBe(1);
    const explodedFraming = vp.getFramingState();
    expect(explodedFraming.orthoHalfH).toBeGreaterThan(idleFraming.orthoHalfH * 1.1);
    expect(explodedFraming.target.y).toBeGreaterThan(idleFraming.target.y + 0.05);
    expect(vp.getCameraAngles().azimuth).toBeCloseTo(rightAngles.azimuth, 5);
    expect(vp.getProjectedAssemblyCoverage()!.allCornersInView).toBe(true);

    // Unhovering collapses and returns cleanly to 'right' idle framing
    el.dispatchEvent(new MouseEvent('pointerleave'));
    stepFrames(45, 36);
    expect(viewer.getExplodeFactor()).toBe(0);
    const returnedFraming = vp.getFramingState();
    expect(returnedFraming.orthoHalfH).toBeCloseTo(idleFraming.orthoHalfH, 4);
    expect(returnedFraming.perspDistance).toBeCloseTo(idleFraming.perspDistance, 4);
    expect(returnedFraming.target.distanceTo(idleFraming.target)).toBeLessThan(1e-4);
    expect(vp.getCameraAngles().azimuth).toBeCloseTo(rightAngles.azimuth, 5);
  });
});
