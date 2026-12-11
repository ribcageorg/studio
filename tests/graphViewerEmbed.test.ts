import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RibcageGraphViewer,
  RibcageWidgets,
  getInstance,
  mountAll,
  unmount,
  type GraphSpecV1,
} from '../src/embed/index';

function makeGo2GraphSpec(): GraphSpecV1 {
  const vec3 = {
    kind: 'struct' as const,
    name: 'ribcage.Vec3',
    fields: [
      { name: 'x', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
      { name: 'y', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
      { name: 'z', ty: { kind: 'primitive' as const, primitive: 'f64' }, nullable: false },
    ],
  };
  const frameId = {
    kind: 'struct' as const,
    name: 'ribcage.FrameId',
    fields: [
      {
        name: 'scope',
        ty: { kind: 'large_list' as const, elem: { kind: 'primitive' as const, primitive: 'utf8' } },
        nullable: false,
      },
      { name: 'name', ty: { kind: 'primitive' as const, primitive: 'utf8' }, nullable: false },
    ],
  };
  const imageSchema = {
    name: 'ribcage.Image',
    fields: [
      { name: 'frame', ty: frameId, nullable: false },
      { name: 'width', ty: { kind: 'primitive' as const, primitive: 'u32' }, nullable: false },
      { name: 'height', ty: { kind: 'primitive' as const, primitive: 'u32' }, nullable: false },
      { name: 'encoding', ty: { kind: 'primitive' as const, primitive: 'utf8' }, nullable: false },
      { name: 'data', ty: { kind: 'primitive' as const, primitive: 'large_binary' }, nullable: false },
    ],
  };
  const cloudSchema = {
    name: 'ribcage.PointCloud',
    fields: [
      { name: 'frame', ty: frameId, nullable: false },
      {
        name: 'xyz',
        ty: {
          kind: 'large_list' as const,
          elem: { kind: 'fixed_size_list' as const, elem: { kind: 'primitive' as const, primitive: 'f32' }, len: 3 },
        },
        nullable: false,
      },
    ],
  };
  const odomSchema = {
    name: 'ribcage.Odometry',
    fields: [
      { name: 'pose', ty: { kind: 'struct' as const, name: 'ribcage.Pose', fields: [] }, nullable: false },
      { name: 'twist', ty: { kind: 'struct' as const, name: 'ribcage.Twist', fields: [] }, nullable: false },
    ],
  };
  const twistSchema = {
    name: 'ribcage.Twist',
    fields: [
      { name: 'linear', ty: vec3, nullable: false },
      { name: 'angular', ty: vec3, nullable: false },
    ],
  };
  const tfSchema = {
    name: 'ribcage.Transform',
    fields: [{ name: 'translation', ty: vec3, nullable: false }],
  };
  return {
    version: 1,
    name: 'go2_autonomy',
    sources: {
      'go2.lidar': {
        id: 'go2.lidar',
        runtime: { kind: 'rust', crate_name: 'ribcage_livox', type_id: 'Mid360Source' },
        tags: ['sensor', 'lidar'],
        outputs: {
          out: {
            name: 'out',
            schema: cloudSchema,
            default_frame: { scope: ['go2', 'lidar'], name: 'mid360' },
          },
        },
      },
      'go2.rgb': {
        id: 'go2.rgb',
        runtime: { kind: 'rust', crate_name: 'ribcage_realsense', type_id: 'D435iSource' },
        tags: ['sensor', 'camera'],
        outputs: {
          out: {
            name: 'out',
            schema: imageSchema,
            default_frame: { scope: ['go2', 'cam'], name: 'color_optical' },
          },
        },
        params: { encoding: 'rgb', width: 640, height: 480 },
      },
    },
    contracts: {
      go2: {
        id: 'go2',
        contract_name: 'Go2Robot',
        streams: {
          lidar: { producer_id: 'go2.lidar', port: 'out' },
          rgb: { producer_id: 'go2.rgb', port: 'out' },
        },
      },
    },
    nodes: {
      point_lio: {
        id: 'point_lio',
        kind: { kind: 'node' },
        runtime: { kind: 'rust', crate_name: 'ribcage_slam', type_id: 'PointLio' },
        tags: ['slam'],
        inputs: {
          scan: { stream: { producer_id: 'go2.lidar', port: 'out' }, policy: { kind: 'trigger' } },
        },
        outputs: {
          odom: { name: 'odom', schema: odomSchema, default_frame: { scope: ['go2'], name: 'odom' } },
          tf_odom: {
            name: 'tf_odom',
            schema: tfSchema,
            parent_frame: { scope: [], name: 'world' },
            child_frame: { scope: ['go2'], name: 'base_link' },
          },
        },
        stateful: true,
        viz_hz: 15,
      },
      detector: {
        id: 'detector',
        kind: { kind: 'node' },
        runtime: { kind: 'python', module: 'autonomy.vision', qualname: 'ObstacleDetector' },
        tags: ['perception', 'gpu'],
        inputs: {
          rgb: { stream: { producer_id: 'go2.rgb', port: 'out' }, policy: { kind: 'trigger' } },
          odom: {
            stream: { producer_id: 'point_lio', port: 'odom' },
            policy: { kind: 'latest', max_age_ns: 100_000_000 },
            allow_none: true,
          },
        },
        outputs: {
          cloud: { name: 'cloud', schema: cloudSchema },
        },
        tf: {
          streams: [{ producer_id: 'point_lio', port: 'tf_odom' }],
          wait_budget_ns: 20_000_000,
          max_staleness_ns: 150_000_000,
        },
        params: { conf_threshold: 0.45 },
        stateful: false,
        viz_hz: 5,
      },
      nav_planner: {
        id: 'nav_planner',
        kind: { kind: 'node' },
        runtime: { kind: 'python', module: 'autonomy.nav', qualname: 'MppiPlanner' },
        inputs: {
          obstacles: { stream: { producer_id: 'detector', port: 'cloud' }, policy: { kind: 'trigger' } },
        },
        outputs: {
          cmd_vel: { name: 'cmd_vel', schema: twistSchema },
        },
        tf: {
          streams: [{ producer_id: 'point_lio', port: 'tf_odom' }],
          wait_budget_ns: 10_000_000,
        },
        stateful: true,
      },
      teleop_ctrl: {
        id: 'teleop_ctrl',
        kind: { kind: 'node' },
        runtime: { kind: 'rust', crate_name: 'ribcage_teleop', type_id: 'JoyToTwist' },
        inputs: {
          joy: { stream: { producer_id: 'ext_joy', port: 'axes' }, policy: { kind: 'latest' }, allow_none: true },
        },
        outputs: {
          cmd_vel: { name: 'cmd_vel', schema: twistSchema },
        },
      },
    },
    gates: [
      {
        id: 'gate_nav',
        control_stream: 'mode_cmd.mode',
        match_value: 'nav',
        initial_active: true,
        member_nodes: ['nav_planner'],
        mux_group: 'drive_mode',
      },
      {
        id: 'gate_teleop',
        control_stream: 'mode_cmd.mode',
        match_value: 'teleop',
        initial_active: false,
        member_nodes: ['teleop_ctrl'],
        mux_group: 'drive_mode',
      },
    ],
    muxes: [
      {
        id: 'cmd_mux',
        output_stream: 'cmd_mux.cmd_vel',
        branches: [
          { gate_id: 'gate_nav', source_stream: 'nav_planner.cmd_vel' },
          { gate_id: 'gate_teleop', source_stream: 'teleop_ctrl.cmd_vel' },
        ],
        output_port: { name: 'cmd_vel', schema: twistSchema },
      },
    ],
    sinks: {
      go2_actuators: {
        id: 'go2_actuators',
        runtime: { kind: 'rust', crate_name: 'ribcage_go2', type_id: 'Go2ActuatorSink' },
        selectors: [{ kind: 'exact', value: 'cmd_mux.cmd_vel' }],
      },
    },
  };
}

function flushMutations(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('RibcageGraphViewer (.ribcage-graph-viewer) embed widget', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.body.removeAttribute('data-theme');
    document.body.classList.remove('dark', 'light');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.classList.remove('dark', 'light');
    vi.restoreAllMocks();
  });

  it('auto-mounts .ribcage-graph-viewer from inline <script type="application/json"> without double-mounting', () => {
    const el = document.createElement('div');
    el.className = 'ribcage-graph-viewer';
    el.setAttribute('data-title', 'Go2 Autonomy Graph');
    el.setAttribute('data-theme', 'dark');
    el.setAttribute('data-height', '520px');
    el.setAttribute('data-compact', 'false');

    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = JSON.stringify(makeGo2GraphSpec());
    el.appendChild(script);
    document.body.appendChild(el);

    const first = mountAll(document);
    expect(first).toHaveLength(1);
    expect(first[0]).toBeInstanceOf(RibcageGraphViewer);
    expect(getInstance(el)).toBe(first[0]);

    // Second mountAll() must not double-mount
    const second = mountAll(document);
    expect(second).toHaveLength(0);

    expect(el.querySelector('.rc-gv-title')?.textContent).toBe('Go2 Autonomy Graph');
    expect(el.style.getPropertyValue('--rc-graph-height')).toBe('520px');
    expect(el.querySelectorAll('.rc-gv-node').length).toBeGreaterThanOrEqual(7);
    expect(el.querySelectorAll('.rc-gv-edge').length).toBeGreaterThanOrEqual(8);
    expect(el.querySelectorAll('.rc-gv-group').length).toBe(2);
    expect(RibcageWidgets.RibcageGraphViewer).toBe(RibcageGraphViewer);

    unmount(el);
    expect(getInstance(el)).toBeUndefined();
    expect(el.getAttribute('data-ribcage-mounted')).toBeNull();
  });

  it('loads graph JSON from data-src and renders error UI on fetch failure', async () => {
    const spec = makeGo2GraphSpec();
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify(spec),
    });
    vi.stubGlobal('fetch', fetchMock);

    const el = document.createElement('div');
    el.className = 'ribcage-graph-viewer';
    el.setAttribute('data-src', '/graphs/go2.graph.json');
    document.body.appendChild(el);

    mountAll(document);
    await flushMutations();

    expect(fetchMock).toHaveBeenCalledWith('/graphs/go2.graph.json');
    expect(el.querySelectorAll('.rc-gv-node').length).toBeGreaterThan(0);
    expect(el.querySelector('.rc-gv-status.is-error')).toBeNull();

    // Now test fetch failure UI
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => '',
    });

    const errEl = document.createElement('div');
    document.body.appendChild(errEl);
    const errViewer = new RibcageGraphViewer(errEl, { src: '/missing.json' });
    await flushMutations();

    const errMsg = errEl.querySelector('.rc-gv-status.is-error');
    expect(errMsg).not.toBeNull();
    expect(errMsg!.textContent).toContain('404');

    errViewer.destroy();
    unmount(el);
  });

  it('supports programmatic setGraph() and reports malformed IR cleanly', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageGraphViewer(el);

    const parsed = viewer.setGraph(makeGo2GraphSpec());
    expect(parsed).not.toBeNull();
    expect(el.querySelectorAll('.rc-gv-node').length).toBeGreaterThan(0);

    // Malformed IR shows clear error status instead of crashing
    const bad = viewer.setGraph('{"version": 99, "name": "bad"}');
    expect(bad).toBeNull();
    expect(el.querySelector('.rc-gv-status.is-error')?.textContent).toContain('version 99');

    viewer.destroy();
  });

  it('supports dark/light/auto theming and syncs with host data-md-color-scheme and .dark class', async () => {
    document.body.setAttribute('data-md-color-scheme', 'slate');

    const el = document.createElement('div');
    el.setAttribute('data-theme', 'auto');
    document.body.appendChild(el);

    const viewer = new RibcageGraphViewer(el, { graph: makeGo2GraphSpec() });
    expect(viewer.getTheme()).toBe('dark');
    expect(el.getAttribute('data-theme')).toBe('dark');
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#0c0d0f');

    // Zensical switches to light ("default")
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushMutations();
    expect(viewer.getTheme()).toBe('light');
    expect(el.getAttribute('data-theme')).toBe('light');
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#ffffff');

    // Host removes data-md-color-scheme and adds `.dark` class on documentElement
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.classList.add('dark');
    await flushMutations();
    expect(viewer.getTheme()).toBe('dark');

    // Explicit theme lock ignores host change
    viewer.setTheme('light');
    expect(viewer.getTheme()).toBe('light');
    document.body.setAttribute('data-md-color-scheme', 'slate');
    await flushMutations();
    expect(viewer.getTheme()).toBe('light');

    viewer.destroy();
  });

  it('toggles LR/TB layout direction and TF dependency edge visibility', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageGraphViewer(el, { graph: makeGo2GraphSpec() });

    expect(viewer.getDirection()).toBe('LR');
    expect(viewer.getShowTf()).toBe(true);
    expect(el.querySelectorAll('.rc-gv-edge-tf').length).toBe(2);

    // Toggle direction via toolbar button
    const dirBtn = el.querySelector<HTMLButtonElement>('button[data-action="direction"]')!;
    dirBtn.click();
    expect(viewer.getDirection()).toBe('TB');
    expect(dirBtn.textContent).toBe('TB');
    expect(el.getAttribute('data-direction')).toBe('TB');

    // Toggle TF edges off
    const tfBtn = el.querySelector<HTMLButtonElement>('button[data-action="tf"]')!;
    expect(tfBtn.hidden).toBe(false);
    expect(tfBtn.getAttribute('aria-pressed')).toBe('true');
    tfBtn.click();
    expect(viewer.getShowTf()).toBe(false);
    expect(tfBtn.getAttribute('aria-pressed')).toBe('false');
    expect(el.querySelectorAll('.rc-gv-edge-tf').length).toBe(0);

    // Toggle TF edges back on
    tfBtn.click();
    expect(viewer.getShowTf()).toBe(true);
    expect(el.querySelectorAll('.rc-gv-edge-tf').length).toBe(2);

    viewer.destroy();
  });

  it('highlights upstream & downstream path on hover and clears on mouseleave', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageGraphViewer(el, { graph: makeGo2GraphSpec() });

    const detectorEl = el.querySelector<SVGGElement>('.rc-gv-node[data-node-id="detector"]')!;
    const go2El = el.querySelector<SVGGElement>('.rc-gv-node[data-node-id="go2"]')!;
    const navEl = el.querySelector<SVGGElement>('.rc-gv-node[data-node-id="nav_planner"]')!;
    const teleopEl = el.querySelector<SVGGElement>('.rc-gv-node[data-node-id="teleop_ctrl"]')!;

    detectorEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));

    expect(el.querySelector('.rc-gv-svg')?.classList.contains('is-hover-active')).toBe(true);
    expect(detectorEl.classList.contains('is-highlighted')).toBe(true);
    // Upstream source (`go2`) and downstream planner (`nav_planner`) are highlighted
    expect(go2El.classList.contains('is-highlighted')).toBe(true);
    expect(navEl.classList.contains('is-highlighted')).toBe(true);
    // Unrelated branch (`teleop_ctrl`) is dimmed
    expect(teleopEl.classList.contains('is-dimmed')).toBe(true);

    detectorEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    expect(el.querySelector('.rc-gv-svg')?.classList.contains('is-hover-active')).toBe(false);
    expect(teleopEl.classList.contains('is-dimmed')).toBe(false);
    expect(go2El.classList.contains('is-highlighted')).toBe(false);

    viewer.destroy();
  });

  it('opens and updates the collapsible inspector on node, port, and edge clicks', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageGraphViewer(el, { graph: makeGo2GraphSpec() });

    const inspector = el.querySelector<HTMLElement>('.rc-gv-inspector')!;
    expect(inspector.hidden).toBe(true);

    // 1. Click a node (`detector`)
    const detectorEl = el.querySelector<SVGGElement>('.rc-gv-node[data-node-id="detector"]')!;
    detectorEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(inspector.hidden).toBe(false);
    expect(inspector.textContent).toContain('detector');
    expect(inspector.textContent).toContain('autonomy.vision.ObstacleDetector');
    expect(inspector.textContent).toContain('conf_threshold');
    expect(inspector.textContent).toContain('0.45');
    expect(inspector.textContent).toContain('5 Hz');
    expect(inspector.textContent).toContain('gpu, perception');
    expect(inspector.textContent).toContain('point_lio.tf_odom');
    expect(inspector.textContent).toContain('20ms');

    // 2. Click a port (`go2` -> `rgb` output)
    const rgbPort = el.querySelector<SVGGElement>(
      '.rc-gv-port[data-node-id="go2"][data-port-name="rgb"]',
    )!;
    rgbPort.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(inspector.hidden).toBe(false);
    expect(inspector.textContent).toContain('OUTPUT PORT');
    expect(inspector.textContent).toContain('Image[RGB, 640x480]');
    expect(inspector.textContent).toContain('go2.cam.color_optical');

    // 3. Click a TF edge
    const tfEdge = el.querySelector<SVGGElement>('.rc-gv-edge-tf')!;
    tfEdge.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(inspector.hidden).toBe(false);
    expect(inspector.textContent).toContain('TF EDGE');
    expect(inspector.textContent).toContain('point_lio.tf_odom');
    expect(inspector.textContent).toContain('Transform');
    expect(inspector.textContent).toContain('world');
    expect(inspector.textContent).toContain('go2.base_link');

    // 4. Close inspector
    const closeBtn = el.querySelector<HTMLButtonElement>('button[data-action="close-inspector"]')!;
    closeBtn.click();
    expect(inspector.hidden).toBe(true);
    expect(viewer.getSelection()).toBeNull();

    viewer.destroy();
    expect(el.innerHTML).toBe('');
  });

  it('supports zoom buttons, fit-to-view, and does not hijack plain wheel scrolling', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const viewer = new RibcageGraphViewer(el, { graph: makeGo2GraphSpec() });

    const initial = viewer.getViewportTransform();
    const zoomInBtn = el.querySelector<HTMLButtonElement>('button[data-action="zoom-in"]')!;
    const zoomOutBtn = el.querySelector<HTMLButtonElement>('button[data-action="zoom-out"]')!;
    const fitBtn = el.querySelector<HTMLButtonElement>('button[data-action="fit"]')!;
    const svg = el.querySelector<SVGSVGElement>('.rc-gv-svg')!;

    // Plain wheel without modifier must NOT zoom
    svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: false }));
    expect(viewer.getViewportTransform().scale).toBeCloseTo(initial.scale, 4);

    // Wheel with ctrlKey DOES zoom
    svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true }));
    expect(viewer.getViewportTransform().scale).toBeGreaterThan(initial.scale);

    // Toolbar buttons zoom and fit
    zoomInBtn.click();
    const zoomedIn = viewer.getViewportTransform().scale;
    zoomOutBtn.click();
    expect(viewer.getViewportTransform().scale).toBeLessThan(zoomedIn);

    fitBtn.click();
    expect(viewer.getViewportTransform().scale).toBeCloseTo(initial.scale, 3);

    viewer.destroy();
  });

  it('mounts frameless and grid-free by default', () => {
    const el = document.createElement('div');
    el.className = 'ribcage-graph-viewer';
    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = JSON.stringify(makeGo2GraphSpec());
    el.appendChild(script);
    document.body.appendChild(el);

    const [viewer] = mountAll(document) as [RibcageGraphViewer];
    expect(viewer).toBeInstanceOf(RibcageGraphViewer);
    expect(viewer.isFramed()).toBe(false);
    expect(viewer.hasGrid()).toBe(false);
    expect(el.classList.contains('is-framed')).toBe(false);
    expect(el.classList.contains('has-grid')).toBe(false);
    expect(el.getAttribute('data-framed')).toBeNull();
    expect(el.getAttribute('data-grid')).toBeNull();

    unmount(el);
  });

  it('supports opt-in data-framed and data-grid via mountAll() attributes and programmatic options', () => {
    // 1. HTML attributes via mountAll() (both enabled)
    const bothEl = document.createElement('div');
    bothEl.className = 'ribcage-graph-viewer';
    bothEl.setAttribute('data-framed', 'true');
    bothEl.setAttribute('data-grid', 'true');
    const s1 = document.createElement('script');
    s1.type = 'application/json';
    s1.textContent = JSON.stringify(makeGo2GraphSpec());
    bothEl.appendChild(s1);

    // 2. HTML attributes independently (grid-only)
    const gridOnlyEl = document.createElement('div');
    gridOnlyEl.className = 'ribcage-graph-viewer';
    gridOnlyEl.setAttribute('data-grid', 'true');
    const s2 = document.createElement('script');
    s2.type = 'application/json';
    s2.textContent = JSON.stringify(makeGo2GraphSpec());
    gridOnlyEl.appendChild(s2);

    document.body.append(bothEl, gridOnlyEl);
    const mounted = mountAll(document);
    expect(mounted).toHaveLength(2);

    const bothViewer = getInstance(bothEl) as RibcageGraphViewer;
    expect(bothViewer.isFramed()).toBe(true);
    expect(bothViewer.hasGrid()).toBe(true);
    expect(bothEl.classList.contains('is-framed')).toBe(true);
    expect(bothEl.classList.contains('has-grid')).toBe(true);
    expect(bothEl.getAttribute('data-framed')).toBe('true');
    expect(bothEl.getAttribute('data-grid')).toBe('true');

    const gridOnlyViewer = getInstance(gridOnlyEl) as RibcageGraphViewer;
    expect(gridOnlyViewer.isFramed()).toBe(false);
    expect(gridOnlyViewer.hasGrid()).toBe(true);
    expect(gridOnlyEl.classList.contains('is-framed')).toBe(false);
    expect(gridOnlyEl.classList.contains('has-grid')).toBe(true);
    expect(gridOnlyEl.getAttribute('data-framed')).toBeNull();
    expect(gridOnlyEl.getAttribute('data-grid')).toBe('true');

    // 3. Programmatic constructor options + runtime toggling
    const progEl = document.createElement('div');
    document.body.appendChild(progEl);
    const progViewer = new RibcageGraphViewer(progEl, {
      graph: makeGo2GraphSpec(),
      framed: true,
      grid: true,
    });
    expect(progViewer.isFramed()).toBe(true);
    expect(progViewer.hasGrid()).toBe(true);
    expect(progEl.classList.contains('is-framed')).toBe(true);
    expect(progEl.classList.contains('has-grid')).toBe(true);
    expect(progEl.getAttribute('data-framed')).toBe('true');
    expect(progEl.getAttribute('data-grid')).toBe('true');

    progViewer.setFramed(false);
    progViewer.setGrid(false);
    expect(progViewer.isFramed()).toBe(false);
    expect(progViewer.hasGrid()).toBe(false);
    expect(progEl.classList.contains('is-framed')).toBe(false);
    expect(progEl.classList.contains('has-grid')).toBe(false);
    expect(progEl.getAttribute('data-framed')).toBeNull();
    expect(progEl.getAttribute('data-grid')).toBeNull();

    // 4. Programmatic false overrides truthy HTML attributes
    const overrideEl = document.createElement('div');
    overrideEl.setAttribute('data-framed', 'true');
    overrideEl.setAttribute('data-grid', 'true');
    document.body.appendChild(overrideEl);
    const overrideViewer = new RibcageGraphViewer(overrideEl, {
      graph: makeGo2GraphSpec(),
      framed: false,
      grid: false,
    });
    expect(overrideViewer.isFramed()).toBe(false);
    expect(overrideViewer.hasGrid()).toBe(false);
    expect(overrideEl.classList.contains('is-framed')).toBe(false);
    expect(overrideEl.classList.contains('has-grid')).toBe(false);
    expect(overrideEl.getAttribute('data-framed')).toBeNull();
    expect(overrideEl.getAttribute('data-grid')).toBeNull();

    overrideViewer.destroy();
    progViewer.destroy();
    unmount(bothEl);
    unmount(gridOnlyEl);
  });
});
