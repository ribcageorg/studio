import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioViewport } from '../src/studio/StudioViewport';
import {
  VIEW_CUBE_MAX_ELEVATION,
  VIEW_CUBE_POLE_EPSILON,
  VIEW_CUBE_TARGETS,
  ViewCube,
  anglesToCameraDirection,
  normalizeAngle,
  resolveViewCubeAngles,
  shortestAngleDelta,
  snapAzimuthToCardinal,
  type ViewCubeTargetId,
} from '../src/viewer/ViewCube';

const DEG = Math.PI / 180;

function makePointerEvent(
  type: string,
  init: {
    clientX?: number;
    clientY?: number;
    button?: number;
    pointerId?: number;
    bubbles?: boolean;
  } = {},
): Event {
  const evt = new MouseEvent(type, {
    bubbles: init.bubbles ?? true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(evt, 'pointerId', { value: init.pointerId ?? 1 });
  return evt;
}

describe('ViewCube 26-region math & projection', () => {
  it('defines all 26 canonical regions (6 faces, 12 edges, 8 corners) matching ROS +X FWD / +Y LEFT / +Z UP', () => {
    const faces = VIEW_CUBE_TARGETS.filter((t) => t.kind === 'face');
    const edges = VIEW_CUBE_TARGETS.filter((t) => t.kind === 'edge');
    const corners = VIEW_CUBE_TARGETS.filter((t) => t.kind === 'corner');

    expect(VIEW_CUBE_TARGETS).toHaveLength(26);
    expect(faces).toHaveLength(6);
    expect(edges).toHaveLength(12);
    expect(corners).toHaveLength(8);
    expect(new Set(VIEW_CUBE_TARGETS.map((t) => t.id)).size).toBe(26);

    // Canonical ROS Z-up -> Three.js Y-up cardinal face vectors
    const expectedFaceDirs: Record<string, [number, number, number]> = {
      front: [1, 0, 0], // ROS +X FWD
      back: [-1, 0, 0], // ROS -X
      top: [0, 1, 0], // ROS +Z UP
      bottom: [0, -1, 0], // ROS -Z
      left: [0, 0, -1], // ROS +Y LEFT
      right: [0, 0, 1], // ROS -Y
    };

    for (const target of VIEW_CUBE_TARGETS) {
      const { x, y, z } = target.direction;
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6);

      if (target.kind === 'face') {
        const expected = expectedFaceDirs[target.id]!;
        expect([x, y, z]).toEqual(expected);
      }

      const resolved = resolveViewCubeAngles(target.id, 0);
      expect(resolved).not.toBeNull();

      const reconstructed = anglesToCameraDirection(resolved!.azimuth, resolved!.elevation);
      const tol = target.id === 'top' || target.id === 'bottom' ? 0.003 : 1e-6;
      expect(reconstructed.x).toBeCloseTo(x, tol < 1e-4 ? 5 : 2);
      expect(reconstructed.y).toBeCloseTo(y, tol < 1e-4 ? 5 : 2);
      expect(reconstructed.z).toBeCloseTo(z, tol < 1e-4 ? 5 : 2);
    }
  });

  it('computes shortest angular delta across the +/-pi azimuth seam', () => {
    // -170° -> +170° should move -20°, not +340°
    expect(shortestAngleDelta(-170 * DEG, 170 * DEG)).toBeCloseTo(-20 * DEG, 6);
    // +170° -> -170° should move +20°, not -340°
    expect(shortestAngleDelta(170 * DEG, -170 * DEG)).toBeCloseTo(20 * DEG, 6);
    // Wrapping beyond multiple turns still takes shortest path
    expect(shortestAngleDelta(350 * DEG, 10 * DEG)).toBeCloseTo(20 * DEG, 6);
    expect(shortestAngleDelta(10 * DEG, 350 * DEG)).toBeCloseTo(-20 * DEG, 6);
  });

  it('clamps TOP/BOTTOM pole elevation safely and snaps azimuth to nearest cardinal multiple', () => {
    const topFromDefault = resolveViewCubeAngles('top', Math.PI * 0.25)!;
    expect(topFromDefault.elevation).toBeCloseTo(Math.PI / 2 - VIEW_CUBE_POLE_EPSILON, 6);
    expect(topFromDefault.azimuth).toBe(0);

    const topFromRight = resolveViewCubeAngles('top', Math.PI * 0.5 + 0.12)!;
    expect(topFromRight.elevation).toBeCloseTo(VIEW_CUBE_MAX_ELEVATION, 6);
    expect(topFromRight.azimuth).toBeCloseTo(Math.PI / 2, 6);

    const bottomFromLeft = resolveViewCubeAngles('bottom', -Math.PI * 0.5 - 0.1)!;
    expect(bottomFromLeft.elevation).toBeCloseTo(-VIEW_CUBE_MAX_ELEVATION, 6);
    expect(bottomFromLeft.azimuth).toBeCloseTo(-Math.PI / 2, 6);

    expect(snapAzimuthToCardinal(Math.PI - 0.15)).toBeCloseTo(Math.PI, 6);
    expect(snapAzimuthToCardinal(-Math.PI + 0.15)).toBeCloseTo(Math.PI, 6);
  });

  it('shows FRONT/RIGHT/TOP facing the viewer at default isometric angles and never mirrors face text', () => {
    const cube = new ViewCube({
      azimuth: Math.PI * 0.25,
      elevation: 0.48,
      theme: 'dark',
    });

    // All 26 hotspot elements exist with deterministic attributes
    const regions = cube.element.querySelectorAll<SVGPolygonElement>('[data-view-id]');
    expect(regions).toHaveLength(26);

    const visibleIds = Array.from(regions)
      .filter((el) => el.style.display !== 'none')
      .map((el) => el.getAttribute('data-view-id'));

    expect(visibleIds).toContain('front');
    expect(visibleIds).toContain('right');
    expect(visibleIds).toContain('top');
    expect(visibleIds).toContain('front-right-top');
    expect(visibleIds).not.toContain('back');
    expect(visibleIds).not.toContain('left');
    expect(visibleIds).not.toContain('bottom');

    // Verify face text matrix determinant is strictly positive (non-mirrored) across diverse orientations
    const sampleAngles: Array<[number, number]> = [
      [Math.PI * 0.25, 0.48],
      [0, 0],
      [Math.PI, 0],
      [-Math.PI / 2, 0.2],
      [Math.PI / 2, -0.35],
      [0, VIEW_CUBE_MAX_ELEVATION],
      [Math.PI, -VIEW_CUBE_MAX_ELEVATION],
    ];

    for (const [az, el] of sampleAngles) {
      cube.setOrientation(az, el);
      const labels = cube.element.querySelectorAll<SVGTextElement>('[data-view-label]');
      for (const label of labels) {
        if (label.style.display === 'none') continue;
        const tf = label.getAttribute('transform') ?? '';
        const match = tf.match(/matrix\(([^)]+)\)/);
        expect(match).not.toBeNull();
        const [a, b, c, d] = match![1]!.split(/\s+/).map(Number);
        const det = a! * d! - b! * c!;
        expect(det).toBeGreaterThan(0);
      }
    }

    cube.dispose();
  });

  it('disambiguates drag (>= 4px orbits & suppresses snap) vs click (< 4px snaps) and updates hover attributes', () => {
    const onSelectView = vi.fn();
    const onDragStart = vi.fn();
    const onDragOrbit = vi.fn();
    const onDragEnd = vi.fn();
    const onHome = vi.fn();

    const cube = new ViewCube({
      azimuth: Math.PI * 0.25,
      elevation: 0.48,
      callbacks: { onSelectView, onDragStart, onDragOrbit, onDragEnd, onHome },
    });
    document.body.appendChild(cube.element);

    const frontPoly = cube.element.querySelector<SVGPolygonElement>('[data-view-id="front"]')!;
    const cornerPoly = cube.element.querySelector<SVGPolygonElement>(
      '[data-view-id="front-right-top"]',
    )!;
    const homeBtn = cube.element.querySelector<HTMLButtonElement>('[data-view-cube-home="true"]')!;

    // Hovering updates data-view-hovered and root data-hovered-view
    frontPoly.dispatchEvent(makePointerEvent('pointerenter'));
    expect(frontPoly.getAttribute('data-view-hovered')).toBe('true');
    expect(cube.element.getAttribute('data-hovered-view')).toBe('front');

    cornerPoly.dispatchEvent(makePointerEvent('pointerenter'));
    expect(frontPoly.getAttribute('data-view-hovered')).toBeNull();
    expect(cornerPoly.getAttribute('data-view-hovered')).toBe('true');
    expect(cube.element.getAttribute('data-hovered-view')).toBe('front-right-top');

    // Click (< 4px movement) triggers onSelectView once even when browser follows with click
    frontPoly.dispatchEvent(makePointerEvent('pointerdown', { clientX: 50, clientY: 50, pointerId: 2 }));
    window.dispatchEvent(makePointerEvent('pointermove', { clientX: 52, clientY: 51, pointerId: 2 }));
    window.dispatchEvent(makePointerEvent('pointerup', { clientX: 52, clientY: 51, pointerId: 2 }));
    frontPoly.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onSelectView).toHaveBeenCalledTimes(1);
    expect(onSelectView).toHaveBeenCalledWith('front');
    expect(onDragOrbit).not.toHaveBeenCalled();

    // Drag (>= 4px movement) orbits smoothly and suppresses click snap
    cornerPoly.dispatchEvent(makePointerEvent('pointerdown', { clientX: 60, clientY: 60, pointerId: 3 }));
    window.dispatchEvent(makePointerEvent('pointermove', { clientX: 72, clientY: 66, pointerId: 3 }));
    window.dispatchEvent(makePointerEvent('pointermove', { clientX: 80, clientY: 70, pointerId: 3 }));
    window.dispatchEvent(makePointerEvent('pointerup', { clientX: 80, clientY: 70, pointerId: 3 }));
    cornerPoly.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragOrbit).toHaveBeenCalledTimes(2);
    expect(onDragOrbit).toHaveBeenNthCalledWith(1, 12, 6);
    expect(onDragOrbit).toHaveBeenNthCalledWith(2, 8, 4);
    expect(onDragEnd).toHaveBeenCalledTimes(1);
    expect(onSelectView).toHaveBeenCalledTimes(1); // still 1 — drag suppressed snap!

    // Clicking Home button triggers onHome
    homeBtn.click();
    expect(onHome).toHaveBeenCalledTimes(1);

    // Theme switch updates root data-theme cleanly
    cube.setTheme('light');
    expect(cube.getTheme()).toBe('light');
    expect(cube.element.getAttribute('data-theme')).toBe('light');

    cube.dispose();
    expect(document.body.contains(cube.element)).toBe(false);
  });
});

describe('StudioViewport ViewCube integration, smooth animation & cancellation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('animates across +/-pi wrap along shortest path, recenters orbitTarget, and cancels on manual orbit', () => {
    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const viewport = new StudioViewport(host, { theme: 'dark' });

    const internal = viewport as unknown as {
      azimuth: number;
      elevation: number;
      orbitTarget: THREE.Vector3;
      baseOrbitTarget: THREE.Vector3;
      orbitRadius: number;
      baseOrbitRadius: number;
      camera: THREE.OrthographicCamera;
      stepCameraAnimation: (now: number) => boolean;
      cameraAnim: unknown;
    };

    // Place camera near -170° azimuth with an off-center orbitTarget
    internal.baseOrbitTarget.set(0.2, 0.35, -0.1);
    internal.orbitTarget.set(2.5, 1.4, -1.8);
    internal.baseOrbitRadius = 3.2;
    internal.orbitRadius = 3.2;
    internal.azimuth = -170 * DEG;
    internal.elevation = 0.25;

    // Snap to BACK (+180°) — shortest path from -170° is -10°, NOT +350°!
    expect(viewport.snapToView('back')).toBe(true);
    expect(internal.cameraAnim).not.toBeNull();

    // Advance halfway (120ms of 240ms)
    fakeNow = 1120;
    internal.stepCameraAnimation(fakeNow);
    const midAngles = viewport.getCameraAngles();
    // Ease-out cubic at t=0.5 is 0.875 -> azimuth should be around -178.75° (moving negative from -170°)
    expect(midAngles.azimuth).toBeLessThan(-170 * DEG);
    expect(midAngles.azimuth).toBeGreaterThan(-181 * DEG);
    // orbitTarget is actively interpolating toward baseOrbitTarget
    expect(internal.orbitTarget.x).toBeLessThan(2.5);
    expect(internal.orbitTarget.x).toBeGreaterThan(0.2);

    // Finish animation (240ms)
    fakeNow = 1250;
    internal.stepCameraAnimation(fakeNow);
    expect(internal.cameraAnim).toBeNull();
    expect(Math.abs(normalizeAngle(viewport.getCameraAngles().azimuth))).toBeCloseTo(Math.PI, 5);
    expect(viewport.getCameraAngles().elevation).toBeCloseTo(0, 5);
    expect(internal.orbitTarget.distanceTo(internal.baseOrbitTarget)).toBeLessThan(1e-6);

    // Start another animation to FRONT, then manually orbit on canvas -> must cancel animation!
    fakeNow = 2000;
    expect(viewport.snapToView('front')).toBe(true);
    expect(internal.cameraAnim).not.toBeNull();

    const canvas = host.querySelector<HTMLCanvasElement>('.studio-viewport-canvas')!;
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    canvas.dispatchEvent(makePointerEvent('pointerdown', { clientX: 100, clientY: 100, pointerId: 9 }));
    expect(internal.cameraAnim).toBeNull();
    window.dispatchEvent(makePointerEvent('pointermove', { clientX: 120, clientY: 105, pointerId: 9 }));
    window.dispatchEvent(makePointerEvent('pointerup', { clientX: 120, clientY: 105, pointerId: 9 }));

    // Subsequent step should NOT move the camera back toward 'front'
    const afterManual = viewport.getCameraAngles();
    fakeNow = 2300;
    expect(internal.stepCameraAnimation(fakeNow)).toBe(false);
    expect(viewport.getCameraAngles()).toEqual(afterManual);

    // Wheel zoom also cancels an in-progress snap animation
    fakeNow = 2400;
    expect(viewport.snapToView('right')).toBe(true);
    expect(internal.cameraAnim).not.toBeNull();
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    expect(internal.cameraAnim).toBeNull();

    // Clicking TOP face snaps safely to gimbal-free pole elevation & cardinal azimuth
    fakeNow = 2600;
    expect(viewport.snapToView('top')).toBe(true);
    fakeNow = 2900;
    internal.stepCameraAnimation(fakeNow);
    expect(viewport.getCameraAngles().elevation).toBeCloseTo(VIEW_CUBE_MAX_ELEVATION, 5);
    const topAz = viewport.getCameraAngles().azimuth;
    expect(Math.abs(Math.sin(topAz * 2))).toBeLessThan(1e-5); // multiple of pi/2

    // Home reset restores default isometric angles, baseOrbitTarget, baseOrbitRadius, and zoom=1.0
    internal.orbitTarget.set(4, 2, -3);
    internal.orbitRadius = 7.5;
    internal.camera.zoom = 2.4;
    fakeNow = 3000;
    viewport.snapToHome();
    fakeNow = 3260;
    internal.stepCameraAnimation(fakeNow);

    const homeAngles = viewport.getCameraAngles();
    expect(homeAngles.azimuth).toBeCloseTo(Math.PI * 0.25, 5);
    expect(homeAngles.elevation).toBeCloseTo(0.48, 5);
    expect(homeAngles.orbitRadius).toBeCloseTo(3.2, 5);
    expect(internal.camera.zoom).toBeCloseTo(1.0, 5);
    expect(internal.orbitTarget.distanceTo(internal.baseOrbitTarget)).toBeLessThan(1e-6);

    // Syncing theme updates embedded ViewCube and dispose() removes it cleanly
    viewport.setTheme('light');
    const cubeEl = host.querySelector<HTMLElement>('[data-view-cube="true"]');
    expect(cubeEl).not.toBeNull();
    expect(cubeEl!.getAttribute('data-theme')).toBe('light');

    // Verify invalid viewId returns false safely
    expect(viewport.snapToView('not-a-view' as ViewCubeTargetId)).toBe(false);

    viewport.dispose();
    expect(host.querySelector('[data-view-cube="true"]')).toBeNull();
  });

  it('supports immediate snapToView across all 26 regions and drag-to-orbit directly on the ViewCube', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const viewport = new StudioViewport(host, { theme: 'dark' });

    for (const target of VIEW_CUBE_TARGETS) {
      expect(viewport.snapToView(target.id, { immediate: true })).toBe(true);
      const { azimuth, elevation } = viewport.getCameraAngles();
      const dir = anglesToCameraDirection(azimuth, elevation);
      const precision = target.id === 'top' || target.id === 'bottom' ? 2 : 5;
      expect(dir.x).toBeCloseTo(target.direction.x, precision);
      expect(dir.y).toBeCloseTo(target.direction.y, precision);
      expect(dir.z).toBeCloseTo(target.direction.z, precision);
    }

    // Dragging directly on a ViewCube region orbits StudioViewport's camera
    viewport.snapToHome({ immediate: true });
    const before = viewport.getCameraAngles();
    const frontPoly = host.querySelector<SVGPolygonElement>('[data-view-id="front"]')!;
    frontPoly.dispatchEvent(makePointerEvent('pointerdown', { clientX: 200, clientY: 80, pointerId: 11 }));
    window.dispatchEvent(makePointerEvent('pointermove', { clientX: 230, clientY: 95, pointerId: 11 }));
    window.dispatchEvent(makePointerEvent('pointerup', { clientX: 230, clientY: 95, pointerId: 11 }));

    const after = viewport.getCameraAngles();
    expect(after.azimuth).toBeLessThan(before.azimuth);
    expect(after.elevation).toBeGreaterThan(before.elevation);

    viewport.dispose();
  });
});
