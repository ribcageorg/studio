// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioViewport } from '../src/studio/StudioViewport';
import type { RigSpec } from '../src/spec/types';

function makeMountedTestSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'render_test_rig',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base'],
      bodies: [
        {
          name: 'chassis',
          link: 'base',
          xyz: [0, 0, 0.1],
          shape: { kind: 'box', size: [0.4, 0.3, 0.2] },
        },
      ],
    },
    frames: [
      {
        name: 'top_mount',
        parent: 'base',
        xyz: [0, 0, 0.2],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [
      {
        name: 'sensor',
        parent: 'top_mount',
        xyz: [0, 0, 0.05],
        rpy_deg: [0, 0, 0],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'lidar_unit',
          root_link: 'lidar_base',
          base: {
            kind: 'primitives',
            links: ['lidar_base'],
            bodies: [
              {
                name: 'lidar_body',
                link: 'lidar_base',
                xyz: [0, 0, 0.04],
                shape: { kind: 'cylinder', radius: 0.05, height: 0.08 },
              },
            ],
          },
          frames: [],
          mounts: [],
        },
      },
    ],
  };
}

function setupDeterministicRaf(startTime = 1000) {
  let fakeNow = startTime;
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  let totalScheduled = 0;
  let totalCancelled = 0;

  vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextId++;
    totalScheduled += 1;
    pending.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    if (pending.delete(id)) {
      totalCancelled += 1;
    }
  });

  const stepFrame = (dtMs = 16): number => {
    const entries = Array.from(pending.entries());
    pending.clear();
    fakeNow += dtMs;
    for (const [, cb] of entries) {
      cb(fakeNow);
    }
    return entries.length;
  };

  const stepFrames = (count: number, dtMs = 16): number => {
    let executed = 0;
    for (let i = 0; i < count; i++) {
      executed += stepFrame(dtMs);
    }
    return executed;
  };

  return {
    pending,
    stepFrame,
    stepFrames,
    advanceNow(ms: number) {
      fakeNow += ms;
    },
    getTotalScheduled: () => totalScheduled,
    getTotalCancelled: () => totalCancelled,
  };
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('StudioViewport on-demand dirty-flag rendering (#480)', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders initial frame on interactive viewport and stops scheduling rAF once idle', async () => {
    const raf = setupDeterministicRaf(1000);
    const onRenderFrame = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);

    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
      callbacks: { onRenderFrame },
    });

    // Initial mount queues exactly 1 rAF
    expect(raf.pending.size).toBe(1);
    expect(onRenderFrame).toHaveBeenCalledTimes(0);

    // Stepping 1 frame draws once and goes idle (0 pending rAFs)
    expect(raf.stepFrame()).toBe(1);
    expect(onRenderFrame).toHaveBeenCalledTimes(1);
    expect(raf.pending.size).toBe(0);

    // Further idle ticks execute 0 callbacks
    expect(raf.stepFrames(10)).toBe(0);
    expect(onRenderFrame).toHaveBeenCalledTimes(1);

    // Loading a spec schedules a single settled frame, then stops
    await viewport.setSpec(makeMountedTestSpec(), { resetCamera: true });
    expect(raf.pending.size).toBe(1);
    expect(raf.stepFrame()).toBe(1);
    expect(onRenderFrame).toHaveBeenCalledTimes(2);
    expect(raf.pending.size).toBe(0);
    expect(raf.stepFrames(5)).toBe(0);

    // Enabling snap preview does not cause an infinite idle rAF loop
    viewport.setSnapPreviewActive(true);
    expect(raf.pending.size).toBe(1);
    expect(raf.stepFrame()).toBe(1);
    expect(raf.pending.size).toBe(0);
    viewport.setSnapPreviewActive(false);
    expect(raf.stepFrame()).toBe(1);
    expect(raf.pending.size).toBe(0);

    viewport.destroy();
  });

  it('coalesces multiple requestRender() and state mutations into a single rAF and returns to idle', async () => {
    const raf = setupDeterministicRaf(2000);
    const onRenderFrame = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);

    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
      callbacks: { onRenderFrame },
    });
    await viewport.setSpec(makeMountedTestSpec(), { resetCamera: true });
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);
    onRenderFrame.mockClear();
    const scheduledBefore = raf.getTotalScheduled();

    // Burst of distinct visual mutations in the same tick
    viewport.requestRender();
    viewport.requestRender();
    viewport.setTheme('light');
    viewport.setRenderStyle('shaded');
    viewport.setFloorGridStyle('off');
    viewport.setTfMode('all');
    viewport.setCameraProjection('persp');
    viewport.setGizmoMode('rotate');
    viewport.setSelection({ kind: 'frame', name: 'top_mount' });
    window.dispatchEvent(new Event('resize'));

    // All coalesced into ONE rAF
    expect(raf.pending.size).toBe(1);
    expect(raf.getTotalScheduled() - scheduledBefore).toBe(1);

    expect(raf.stepFrame()).toBe(1);
    expect(onRenderFrame).toHaveBeenCalledTimes(1);
    expect(raf.pending.size).toBe(0);

    // Synchronous renderOnce() renders immediately and cancels any redundant queued non-animation rAF
    viewport.requestRender();
    expect(raf.pending.size).toBe(1);
    viewport.renderOnce();
    expect(onRenderFrame).toHaveBeenCalledTimes(2);
    expect(raf.pending.size).toBe(0);
    expect(raf.getTotalCancelled()).toBeGreaterThanOrEqual(1);

    viewport.destroy();
  });

  it('keeps ticking rAF across active explode and camera animations until settled, then stops', async () => {
    const raf = setupDeterministicRaf(3000);
    const onRenderFrame = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);

    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
      callbacks: { onRenderFrame },
    });
    await viewport.setSpec(makeMountedTestSpec(), { resetCamera: true });
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);
    onRenderFrame.mockClear();

    // 1. Smooth explode animation ticks across multiple frames until settled
    viewport.setExploded(true, { immediate: false });
    expect(raf.pending.size).toBe(1);

    raf.stepFrames(2, 32);
    expect(viewport.getExplodeFactor()).toBeGreaterThan(0.1);
    expect(viewport.getExplodeFactor()).toBeLessThan(1);
    expect(raf.pending.size).toBe(1);

    raf.stepFrames(40, 32);
    expect(viewport.getExplodeFactor()).toBe(1);
    expect(raf.pending.size).toBe(0);

    // 2. Smooth camera transition ticks until settled, then stops
    const rendersBeforeCam = onRenderFrame.mock.calls.length;
    expect(viewport.snapToView('front', { immediate: false })).toBe(true);
    expect(raf.pending.size).toBe(1);

    raf.stepFrames(3, 40);
    expect(raf.pending.size).toBe(1);
    expect(onRenderFrame.mock.calls.length).toBeGreaterThan(rendersBeforeCam);

    raf.stepFrames(20, 40);
    expect(raf.pending.size).toBe(0);

    // Idle after both animations complete
    const settledRenders = onRenderFrame.mock.calls.length;
    expect(raf.stepFrames(10, 16)).toBe(0);
    expect(onRenderFrame).toHaveBeenCalledTimes(settledRenders);

    viewport.destroy();
  });

  it('pauses rAF on document.hidden, resumes cleanly on visibility restore, and removes listener on destroy()', async () => {
    const raf = setupDeterministicRaf(4000);
    const onRenderFrame = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);

    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');

    const viewport = new StudioViewport(host, {
      readOnly: false,
      theme: 'dark',
      callbacks: { onRenderFrame },
    });
    await viewport.setSpec(makeMountedTestSpec(), { resetCamera: true });
    raf.stepFrame();
    expect(raf.pending.size).toBe(0);
    onRenderFrame.mockClear();

    // Start an active explode animation, then hide the tab mid-animation
    viewport.setExploded(true, { immediate: false });
    expect(raf.pending.size).toBe(1);
    raf.stepFrame(32);
    const factorBeforeHide = viewport.getExplodeFactor();
    expect(factorBeforeHide).toBeGreaterThan(0);
    expect(factorBeforeHide).toBeLessThan(1);
    expect(raf.pending.size).toBe(1);

    // Tab becomes hidden -> cancels pending rAF and ignores new requestRender() schedules
    setDocumentHidden(true);
    expect(raf.pending.size).toBe(0);
    viewport.setTheme('light');
    viewport.requestRender();
    expect(raf.pending.size).toBe(0);

    // Simulate long time hidden (10 seconds); dt must remain clamped on restore
    raf.advanceNow(10_000);
    expect(raf.stepFrames(5, 16)).toBe(0);
    expect(viewport.getExplodeFactor()).toBe(factorBeforeHide);

    // Tab becomes visible again -> schedules 1 rAF and resumes smoothly with clamped dt
    setDocumentHidden(false);
    expect(raf.pending.size).toBe(1);
    raf.stepFrame(16);
    const factorAfterOneVisibleFrame = viewport.getExplodeFactor();
    expect(factorAfterOneVisibleFrame).toBeGreaterThan(factorBeforeHide);
    // Clamped dt (16ms, not 10_000ms) means it should not jump straight to 1 in a single frame
    expect(factorAfterOneVisibleFrame).toBeLessThan(0.95);

    // Finishes animating and stops rAF
    raf.stepFrames(40, 32);
    expect(viewport.getExplodeFactor()).toBe(1);
    expect(raf.pending.size).toBe(0);

    // When idle & hidden, dirty mutations defer until visible
    onRenderFrame.mockClear();
    setDocumentHidden(true);
    viewport.setRenderStyle('wireframe');
    expect(raf.pending.size).toBe(0);
    setDocumentHidden(false);
    expect(raf.pending.size).toBe(1);
    raf.stepFrame(16);
    expect(onRenderFrame).toHaveBeenCalledTimes(1);
    expect(raf.pending.size).toBe(0);

    // destroy() cleans up visibilitychange listener and ignores subsequent visibility events
    viewport.destroy();
    expect(
      removeListenerSpy.mock.calls.some(([type]) => type === 'visibilitychange'),
    ).toBe(true);

    onRenderFrame.mockClear();
    setDocumentHidden(true);
    setDocumentHidden(false);
    expect(raf.pending.size).toBe(0);
    expect(onRenderFrame).toHaveBeenCalledTimes(0);
  });
});
