import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DRIVER_ENVS,
  RibcageRigViewer,
  mountAll,
  parseDriverEnvsAttribute,
  unmount,
} from '../src/embed/index';
import type { RigSpec } from '../src/spec/types';

function makeShowcaseSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links: ['base', 'front_camera'],
      bodies: [
        {
          name: 'chassis',
          link: 'base',
          xyz: [0, 0, 0.28],
          shape: { kind: 'box', size: [0.56, 0.24, 0.14] },
        },
      ],
    },
    frames: [
      { name: 'top_deck', parent: 'base', xyz: [0.0, 0, 0.36], rpy_deg: [0, 0, 0] },
      { name: 'front_camera', parent: 'base', xyz: [0.24, 0, 0.34], rpy_deg: [0, 0, 0] },
    ],
    contract: {
      name: 'Go2WebRtcContract',
      inputs: [{ port: 'cmd_vel', type: 'Twist' }],
      outputs: [
        { port: 'odom', type: 'Pose' },
        { port: 'front_camera', type: 'Image' },
      ],
    },
    drivers: {
      mujoco: 'hardware.go2.mujoco:MujocoGo2WebRtc',
      real: 'hardware.go2.webrtc:RealGo2WebRtc',
      replay: 'ribcage.replay:ReplayDriver',
      toy: 'ribcage.toy:ToyDriver',
    },
    mounts: [
      {
        name: 'compute',
        parent: 'top_deck',
        xyz: [0, 0, 0.04],
        rpy_deg: [0, 0, 0],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'go2_compute',
          root_link: 'go2_compute_base',
          base: {
            kind: 'primitives',
            links: ['go2_compute_base', 'lidar_mount'],
            bodies: [
              {
                name: 'compute_bracket',
                link: 'go2_compute_base',
                xyz: [0, 0, 0.02],
                shape: { kind: 'box', size: [0.18, 0.12, 0.04] },
              },
            ],
          },
          frames: [
            { name: 'lidar_mount', parent: 'go2_compute_base', xyz: [0.06, 0, 0.05], rpy_deg: [0, 0, 0] },
          ],
          drivers: {},
          mounts: [
            {
              name: 'lidar',
              parent: 'lidar_mount',
              xyz: [0, 0, 0.03],
              rpy_deg: [0, 0, 0],
              rig: {
                schema_version: 'rig.spec.v1',
                name: 'mid360',
                root_link: 'mid360_base',
                base: {
                  kind: 'primitives',
                  links: ['mid360_base'],
                  bodies: [
                    {
                      name: 'lidar_body',
                      link: 'mid360_base',
                      xyz: [0, 0, 0.03],
                      shape: { kind: 'cylinder', radius: 0.035, height: 0.06 },
                    },
                  ],
                },
                frames: [],
                mounts: [],
                contract: {
                  name: 'Mid360Contract',
                  inputs: [],
                  outputs: [{ port: 'scan', type: 'PointCloud' }],
                },
                drivers: {
                  mujoco: {
                    target: 'hardware.mid360.mujoco:MujocoMid360Sensor',
                    kwargs: { hz: 10 },
                  },
                  replay: 'ribcage.replay:ReplayDriver',
                },
              },
            },
          ],
        },
      },
      {
        name: 'audio',
        parent: 'front_camera',
        xyz: [-0.04, 0, 0.05],
        rpy_deg: [0, 0, 0],
        rig: {
          schema_version: 'rig.spec.v1',
          name: 'respeaker',
          root_link: 'respeaker_base',
          base: {
            kind: 'primitives',
            links: ['respeaker_base'],
            bodies: [
              {
                name: 'mic_array',
                link: 'respeaker_base',
                xyz: [0, 0, 0.01],
                shape: { kind: 'cylinder', radius: 0.03, height: 0.02 },
              },
            ],
          },
          frames: [],
          mounts: [],
          contract: {
            name: 'AudioContract',
            inputs: [{ port: 'tts', type: 'AudioChunk' }],
            outputs: [{ port: 'mic', type: 'AudioChunk' }],
          },
          drivers: {
            real: 'hardware.respeaker.real:RealReSpeaker',
            toy: 'hardware.respeaker.toy:ToyReSpeaker',
          },
        },
      },
    ],
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function mockRect(el: HTMLElement, rect: Partial<DOMRect>): void {
  const full = {
    x: rect.left ?? 0,
    y: rect.top ?? 0,
    left: rect.left ?? 0,
    top: rect.top ?? 0,
    right: rect.right ?? (rect.left ?? 0) + (rect.width ?? 0),
    bottom: rect.bottom ?? (rect.top ?? 0) + (rect.height ?? 0),
    width: rect.width ?? 0,
    height: rect.height ?? 0,
    toJSON: () => ({}),
  } as DOMRect;
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => full,
  });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: full.width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: full.height });
}

describe('Issue #443: opt-in hover-explode, device callouts, driver badges, and SVG leaders', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('keeps default .ribcage-rig-viewer behavior completely unchanged when opt-in attributes are omitted', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, { spec: makeShowcaseSpec(), lazy: false });
    await flush();

    expect(viewer.isHoverExplodeEnabled()).toBe(false);
    expect(viewer.isCalloutsEnabled()).toBe(false);
    expect(viewer.getDriverEnvs()).toEqual([...DEFAULT_DRIVER_ENVS]);
    expect(el.querySelector('.rc-cards-layer')).toBeNull();
    expect(el.querySelector('.rc-viewer-leaders')).toBeNull();
    expect(el.querySelectorAll('.rc-rig-card')).toHaveLength(0);

    // Hovering should NOT trigger explode when hoverExplode is false
    el.dispatchEvent(new MouseEvent('pointerenter'));
    expect(viewer.getViewport()?.isExploded()).toBe(false);
    expect(viewer.isExploded()).toBe(false);

    viewer.destroy();
  });

  it('parses data-hover-explode, data-callouts, data-driver-envs, and data-showcase with explicit overrides via mountAll()', async () => {
    expect(parseDriverEnvsAttribute(null)).toBeUndefined();
    expect(parseDriverEnvsAttribute('   ')).toBeUndefined();
    expect(parseDriverEnvsAttribute('none')).toEqual([]);
    expect(parseDriverEnvsAttribute(' MuJoCo, real , mujoco , Replay ')).toEqual([
      'mujoco',
      'real',
      'replay',
    ]);

    const specJson = JSON.stringify(makeShowcaseSpec());

    // 1. data-showcase="true" enables both hoverExplode and callouts
    const el1 = document.createElement('div');
    el1.className = 'ribcage-rig-viewer';
    el1.setAttribute('data-showcase', 'true');
    el1.setAttribute('data-spec', specJson);

    // 2. data-showcase="true" + explicit data-hover-explode="false" override
    const el2 = document.createElement('div');
    el2.className = 'ribcage-rig-viewer';
    el2.setAttribute('data-showcase', 'true');
    el2.setAttribute('data-hover-explode', 'false');
    el2.setAttribute('data-spec', specJson);

    // 3. data-showcase="true" + explicit data-callouts="false" override
    const el3 = document.createElement('div');
    el3.className = 'ribcage-rig-viewer';
    el3.setAttribute('data-showcase', 'true');
    el3.setAttribute('data-callouts', 'false');
    el3.setAttribute('data-spec', specJson);

    // 4. Custom data-driver-envs
    const el4 = document.createElement('div');
    el4.className = 'ribcage-rig-viewer';
    el4.setAttribute('data-callouts', 'true');
    el4.setAttribute('data-driver-envs', 'mujoco,real,replay,toy');
    el4.setAttribute('data-spec', specJson);

    document.body.append(el1, el2, el3, el4);
    const mounted = mountAll(document);
    await flush();

    expect(mounted).toHaveLength(4);
    const [v1, v2, v3, v4] = mounted as RibcageRigViewer[];

    expect(v1!.isHoverExplodeEnabled()).toBe(true);
    expect(v1!.isCalloutsEnabled()).toBe(true);
    expect(v1!.getDriverEnvs()).toEqual(['mujoco', 'real']);

    expect(v2!.isHoverExplodeEnabled()).toBe(false);
    expect(v2!.isCalloutsEnabled()).toBe(true);
    expect(el2.classList.contains('is-callouts-always')).toBe(true);

    expect(v3!.isHoverExplodeEnabled()).toBe(true);
    expect(v3!.isCalloutsEnabled()).toBe(false);
    expect(el3.querySelector('.rc-cards-layer')).toBeNull();

    expect(v4!.isHoverExplodeEnabled()).toBe(false);
    expect(v4!.isCalloutsEnabled()).toBe(true);
    expect(v4!.getDriverEnvs()).toEqual(['mujoco', 'real', 'replay', 'toy']);

    unmount(el1);
    unmount(el2);
    unmount(el3);
    unmount(el4);
  });

  it('renders root + mounted sub-rig cards, passive mount cleanly, outputs/inputs topics, and MuJoCo/Real badges (excluding toy/replay by default)', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, {
      spec: makeShowcaseSpec(),
      callouts: true,
      lazy: false,
    });
    await flush();

    const leftCards = el.querySelectorAll('.rc-cards-col.is-left .rc-rig-card');
    const rightCards = el.querySelectorAll('.rc-cards-col.is-right .rc-rig-card');
    expect(leftCards).toHaveLength(1);
    expect(rightCards).toHaveLength(3); // compute (passive), compute/lidar (mid360), audio (respeaker)

    // Root card: go2 — has both MuJoCo and Real, excludes replay & toy
    const rootCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key=""]')!;
    expect(rootCard).not.toBeNull();
    expect(rootCard.querySelector('.rc-card-name')?.textContent).toBe('go2');
    expect(rootCard.querySelector('.rc-card-role')?.textContent).toBe('ROOT');

    const rootBadges = Array.from(rootCard.querySelectorAll<HTMLElement>('.rc-driver-badge'));
    expect(rootBadges.map((b) => b.getAttribute('data-driver-env'))).toEqual(['mujoco', 'real']);
    expect(rootBadges.map((b) => b.textContent?.trim())).toEqual(['MuJoCo', 'Real']);
    expect(rootBadges.map((b) => b.getAttribute('data-present'))).toEqual(['true', 'true']);

    const outRows = Array.from(rootCard.querySelectorAll<HTMLElement>('.rc-port-row.is-out'));
    expect(outRows.map((r) => r.getAttribute('data-port-name'))).toEqual(['odom', 'front_camera']);
    expect(outRows[0]!.textContent).toContain('→');
    expect(outRows[0]!.textContent).toContain('odom');
    expect(outRows[0]!.textContent).toContain('Pose');

    const inRows = Array.from(rootCard.querySelectorAll<HTMLElement>('.rc-port-row.is-in'));
    expect(inRows.map((r) => r.getAttribute('data-port-name'))).toEqual(['cmd_vel']);
    expect(inRows[0]!.textContent).toContain('←');
    expect(inRows[0]!.textContent).toContain('cmd_vel');
    expect(inRows[0]!.textContent).toContain('Twist');

    // Passive mechanical mount: go2_compute — no contract, no drivers -> clean passive card without noisy chrome
    const passiveCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="compute"]')!;
    expect(passiveCard).not.toBeNull();
    expect(passiveCard.classList.contains('is-passive')).toBe(true);
    expect(passiveCard.querySelector('.rc-card-role')?.textContent).toBe('MOUNT · compute');
    expect(passiveCard.querySelectorAll('.rc-driver-badge')).toHaveLength(0);
    expect(passiveCard.querySelector('.rc-card-ports')).toBeNull();

    // MuJoCo-only nested sub-rig: compute/lidar (mid360)
    const lidarCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="compute/lidar"]')!;
    expect(lidarCard).not.toBeNull();
    expect(lidarCard.querySelector('.rc-card-name')?.textContent).toBe('mid360');
    expect(lidarCard.querySelector('.rc-card-role')?.textContent).toBe('MOUNT · compute/lidar');
    const lidarBadges = Array.from(lidarCard.querySelectorAll<HTMLElement>('.rc-driver-badge'));
    expect(lidarBadges.map((b) => [b.getAttribute('data-driver-env'), b.getAttribute('data-present')])).toEqual([
      ['mujoco', 'true'],
      ['real', 'false'],
    ]);
    expect(lidarCard.querySelector('.rc-port-row.is-out')?.textContent).toContain('scan');
    expect(lidarCard.querySelector('.rc-port-row.is-out')?.textContent).toContain('PointCloud');

    // Real-only sub-rig: audio (respeaker)
    const audioCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="audio"]')!;
    expect(audioCard).not.toBeNull();
    const audioBadges = Array.from(audioCard.querySelectorAll<HTMLElement>('.rc-driver-badge'));
    expect(audioBadges.map((b) => [b.getAttribute('data-driver-env'), b.getAttribute('data-present')])).toEqual([
      ['mujoco', 'false'],
      ['real', 'true'],
    ]);

    viewer.destroy();
  });

  it('smoothly animates hover-explode on pointerenter/leave, settles cleanly, and honors pinned Explode toggle', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    let rafCounter = 1;
    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafCounter++;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const stepFrames = (count: number, dtMs = 32) => {
      for (let i = 0; i < count; i++) {
        const batch = rafQueue.splice(0, rafQueue.length);
        fakeNow += dtMs;
        for (const cb of batch) cb(fakeNow);
      }
    };

    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, {
      spec: makeShowcaseSpec(),
      showcase: true,
      lazy: false,
    });
    await flush();

    // Idle state: assembled, callout reveal progress 0
    expect(viewer.isExploded()).toBe(false);
    expect(viewer.getExplodeFactor()).toBe(0);
    expect(el.style.getPropertyValue('--rc-explode-progress')).toBe('0.0000');

    // Hovering enters -> viewport smoothly animates explode factor toward 1
    el.dispatchEvent(new MouseEvent('pointerenter'));
    expect(viewer.isExploded()).toBe(false); // unpinned
    expect(viewer.getViewport()?.isExploded()).toBe(true); // active explode target = 1

    stepFrames(3, 40);
    const midFactor = viewer.getExplodeFactor();
    expect(midFactor).toBeGreaterThan(0.2);
    expect(midFactor).toBeLessThan(1.0);

    stepFrames(30, 40);
    expect(viewer.getExplodeFactor()).toBe(1);
    expect(parseFloat(el.style.getPropertyValue('--rc-explode-progress'))).toBeCloseTo(1, 3);
    // Settled in readOnly mode: no further RAF queued (low power idle)
    expect(rafQueue).toHaveLength(0);

    // Leaving pointer -> smoothly animates back to 0
    el.dispatchEvent(new MouseEvent('pointerleave'));
    expect(viewer.getViewport()?.isExploded()).toBe(false);
    stepFrames(3, 40);
    expect(viewer.getExplodeFactor()).toBeLessThan(0.8);
    expect(viewer.getExplodeFactor()).toBeGreaterThan(0);

    stepFrames(35, 40);
    expect(viewer.getExplodeFactor()).toBe(0);
    expect(rafQueue).toHaveLength(0);

    // Pinning EXPLODE via button stays exploded even after pointer leave
    const explodeBtn = el.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    explodeBtn.click();
    expect(viewer.isExploded()).toBe(true);
    expect(explodeBtn.getAttribute('aria-pressed')).toBe('true');
    stepFrames(35, 40);
    expect(viewer.getExplodeFactor()).toBe(1);

    el.dispatchEvent(new MouseEvent('pointerenter'));
    el.dispatchEvent(new MouseEvent('pointerleave'));
    stepFrames(15, 40);
    expect(viewer.getExplodeFactor()).toBe(1);
    expect(viewer.isExploded()).toBe(true);

    // Unpinning returns to 0
    explodeBtn.click();
    expect(viewer.isExploded()).toBe(false);
    stepFrames(35, 40);
    expect(viewer.getExplodeFactor()).toBe(0);

    viewer.destroy();
  });

  it('syncs bidirectional hover between callout cards and StudioViewport and draws orthogonal SVG leader paths', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, {
      spec: makeShowcaseSpec(),
      callouts: true,
      lazy: false,
    });
    await flush();

    // Give stage, viewport host, and cards realistic desktop bounding rects
    const stageEl = el.querySelector<HTMLElement>('.rc-embed-stage')!;
    const viewportHostEl = el.querySelector<HTMLElement>('.rc-embed-viewport-host')!;
    mockRect(stageEl, { left: 0, top: 0, width: 960, height: 480 });
    mockRect(viewportHostEl, { left: 0, top: 0, width: 960, height: 480 });

    const rootCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key=""]')!;
    const lidarCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="compute/lidar"]')!;
    const computeCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="compute"]')!;
    const audioCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="audio"]')!;

    mockRect(rootCard, { left: 12, top: 140, width: 238, height: 180 });
    mockRect(computeCard, { left: 710, top: 110, width: 238, height: 56 });
    mockRect(lidarCard, { left: 710, top: 180, width: 238, height: 120 });
    mockRect(audioCard, { left: 710, top: 315, width: 238, height: 115 });

    viewer.renderOnce();

    // Orthogonal SVG leader paths (M x y L mx y L mx cy L cx cy) are generated for every rig
    const lidarPath = el.querySelector<SVGPathElement>(
      '.rc-leader-path[data-rig-key="compute/lidar"]',
    )!;
    expect(lidarPath).not.toBeNull();
    const d = lidarPath.getAttribute('d') ?? '';
    expect(d).toMatch(/^M -?\d+\.\d -?\d+\.\d L -?\d+\.\d -?\d+\.\d L -?\d+\.\d -?\d+\.\d L -?\d+\.\d -?\d+\.\d$/);
    expect(lidarPath.style.visibility).toBe('visible');

    // 1. Card -> 3D viewport hover sync
    lidarCard.dispatchEvent(new MouseEvent('pointerenter'));
    expect(viewer.getHoveredRigId()).toBe('compute/lidar');
    expect(viewer.getViewport()?.getHoveredRigKey()).toBe('compute/lidar');
    expect(lidarCard.classList.contains('is-highlighted')).toBe(true);
    expect(rootCard.classList.contains('is-dimmed')).toBe(true);
    expect(lidarPath.classList.contains('is-highlighted')).toBe(true);

    lidarCard.dispatchEvent(new MouseEvent('pointerleave'));
    expect(viewer.getHoveredRigId()).toBeNull();
    expect(viewer.getViewport()?.getHoveredRigKey()).toBeNull();
    expect(lidarCard.classList.contains('is-highlighted')).toBe(false);
    expect(rootCard.classList.contains('is-dimmed')).toBe(false);

    // 2. 3D viewport -> callout card hover sync
    viewer.getViewport()!.setHoveredRigKey('');
    expect(rootCard.classList.contains('is-highlighted')).toBe(true);
    expect(lidarCard.classList.contains('is-dimmed')).toBe(true);
    expect(computeCard.classList.contains('is-dimmed')).toBe(true);

    viewer.getViewport()!.setHoveredRigKey(null);
    expect(rootCard.classList.contains('is-highlighted')).toBe(false);
    expect(lidarCard.classList.contains('is-dimmed')).toBe(false);

    viewer.destroy();
  });

  it('triggers hover-explode when hovering a callout card even if paused, and renders custom data-driver-envs badges', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    let rafCounter = 1;
    let fakeNow = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafCounter++;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const el = document.createElement('div');
    document.body.appendChild(el);

    const viewer = new RibcageRigViewer(el, {
      spec: makeShowcaseSpec(),
      showcase: true,
      driverEnvs: ['mujoco', 'real', 'replay', 'toy'],
      lazy: false,
    });
    await flush();

    // Verify custom driverEnvs renders all 4 badges on root card
    const rootCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key=""]')!;
    const badges = Array.from(rootCard.querySelectorAll<HTMLElement>('.rc-driver-badge'));
    expect(badges.map((b) => b.textContent?.trim())).toEqual(['MuJoCo', 'Real', 'Replay', 'Toy']);
    expect(badges.map((b) => b.getAttribute('data-present'))).toEqual([
      'true',
      'true',
      'true',
      'true',
    ]);

    // Pause viewport (low-power / idle), then hover a callout card -> smoothly animates explode
    viewer.pause();
    expect(viewer.isPaused()).toBe(true);
    const lidarCard = el.querySelector<HTMLElement>('.rc-rig-card[data-rig-key="compute/lidar"]')!;
    lidarCard.dispatchEvent(new MouseEvent('pointerenter'));
    expect(viewer.getHoveredRigId()).toBe('compute/lidar');

    for (let i = 0; i < 30; i++) {
      const batch = rafQueue.splice(0, rafQueue.length);
      fakeNow += 40;
      for (const cb of batch) cb(fakeNow);
    }
    expect(viewer.getExplodeFactor()).toBe(1);
    expect(rafQueue).toHaveLength(0);

    // Leaving card smoothly returns to 0 and stops RAF again
    lidarCard.dispatchEvent(new MouseEvent('pointerleave'));
    for (let i = 0; i < 35; i++) {
      const batch = rafQueue.splice(0, rafQueue.length);
      fakeNow += 40;
      for (const cb of batch) cb(fakeNow);
    }
    expect(viewer.getExplodeFactor()).toBe(0);
    expect(rafQueue).toHaveLength(0);

    viewer.destroy();
  });
});
