import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGraphSpecJson } from '../src/graph';
import {
  DEFAULT_GRAPH_SAMPLE_ID,
  GRAPH_SAMPLES,
  findGraphSample,
} from '../src/studio/graphSamples';
import { GraphWorkspace } from '../src/studio/GraphWorkspace';
import { RibcageStudioApp, parseStudioViewMode } from '../src/studio/StudioApp';

function makeMinimalValidGraphSpec(name = 'custom_test_graph') {
  return {
    version: 1,
    name,
    sources: {
      cam: {
        id: 'cam',
        runtime: { kind: 'builtin' },
        outputs: {
          image: {
            name: 'image',
            schema: {
              name: 'Image',
              fields: [{ name: 'width', ty: { kind: 'primitive', primitive: 'u32' } }],
            },
          },
        },
      },
    },
    nodes: {
      detector: {
        id: 'detector',
        kind: { kind: 'node' },
        runtime: { kind: 'python', module: 'demo.det', qualname: 'Detector' },
        inputs: {
          image: {
            stream: { producer_id: 'cam', port: 'image' },
            policy: { kind: 'trigger' },
          },
        },
        outputs: {
          detections: {
            name: 'detections',
            schema: {
              name: 'Detections',
              fields: [{ name: 'count', ty: { kind: 'primitive', primitive: 'u32' } }],
            },
          },
        },
      },
    },
    sinks: {
      logger: {
        id: 'logger',
        runtime: { kind: 'builtin' },
        selectors: [{ kind: 'exact', value: 'detector/detections' }],
      },
    },
    contracts: {},
  };
}

function makeFakeFetchForCatalogAndGraphs(extraRoutes: Record<string, { ok: boolean; status: number; body: string }> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = extraRoutes[url];
    if (route) {
      return {
        ok: route.ok,
        status: route.status,
        statusText: route.ok ? 'OK' : 'Not Found',
        text: async () => route.body,
        json: async () => JSON.parse(route.body),
      } as unknown as Response;
    }
    if (url.includes('catalog.json')) {
      const payload = { version: 1, entries: [] };
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      } as unknown as Response;
    }
    return {
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => 'Not Found',
      json: async () => ({}),
    } as unknown as Response;
  });
}

describe('Bundled GraphSpec v1 sample registry', () => {
  it('bundles all 4 real Go2/RealSense GraphSpec v1 samples and parses every one cleanly', () => {
    expect(GRAPH_SAMPLES.map((s) => s.id)).toEqual([
      'go2_ch05_obstacle_avoidance',
      'go2_ch06_patrol_and_follow',
      'go2_ch07_multi_go2',
      'realsense_rgbd_imu',
    ]);

    for (const sample of GRAPH_SAMPLES) {
      const parsed = parseGraphSpecJson(sample.spec);
      expect(parsed.version).toBe(1);
      expect(parsed.nodes.length).toBeGreaterThan(0);
      expect(parsed.edges.length).toBeGreaterThan(0);
      expect(sample.nodeCount).toBe(parsed.nodes.length);
      expect(sample.edgeCount).toBe(parsed.edges.length);
      expect(sample.tfEdgeCount).toBe(parsed.stats.tfEdgeCount);
      expect(sample.url).toBe(`./graphs/${sample.filename}`);
    }

    const ch06 = findGraphSample('go2_ch06_patrol_and_follow');
    expect(ch06?.gateCount).toBeGreaterThan(0);
    expect(ch06?.muxCount).toBeGreaterThan(0);
  });

  it('resolves sample IDs, hyphenated aliases, short names, and filenames', () => {
    expect(findGraphSample('go2_ch05_obstacle_avoidance')?.id).toBe('go2_ch05_obstacle_avoidance');
    expect(findGraphSample('patrol-and-follow')?.id).toBe('go2_ch06_patrol_and_follow');
    expect(findGraphSample('ch07')?.id).toBe('go2_ch07_multi_go2');
    expect(findGraphSample('realsense_rgbd_imu.graph.json')?.id).toBe('realsense_rgbd_imu');
    expect(findGraphSample('nonexistent_graph')).toBeNull();
    expect(findGraphSample('')).toBeNull();
  });
});

describe('Studio URL routing, view switching, and theme synchronization', () => {
  const originalHref = window.location.href;
  let activeApp: RibcageStudioApp | null = null;
  let rootEl: HTMLElement | null = null;

  afterEach(() => {
    activeApp?.destroy();
    activeApp = null;
    rootEl?.remove();
    rootEl = null;
    window.history.replaceState(null, '', originalHref);
    vi.restoreAllMocks();
  });

  it('parses ?view=, ?graph=, and ?graphUrl= query params accurately', () => {
    expect(parseStudioViewMode(new URLSearchParams(''))).toBe('rig');
    expect(parseStudioViewMode(new URLSearchParams('view=rig'))).toBe('rig');
    expect(parseStudioViewMode(new URLSearchParams('view=graph'))).toBe('graph');
    expect(parseStudioViewMode(new URLSearchParams('graph=go2_ch06_patrol_and_follow'))).toBe(
      'graph',
    );
    expect(parseStudioViewMode(new URLSearchParams('graphUrl=./graphs/realsense_rgbd_imu.graph.json'))).toBe(
      'graph',
    );
    expect(parseStudioViewMode(new URLSearchParams('view=rig&graph=ch06'))).toBe('rig');
  });

  it('switches cleanly between Rig Builder and Graph Viewer, suspends 3D viewport, syncs theme and URL while preserving existing rig params', () => {
    window.history.replaceState(null, '', '/studio/?preset=go2_webrtc&tab=hierarchy&theme=light');
    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const fetchMock = makeFakeFetchForCatalogAndGraphs();
    activeApp = new RibcageStudioApp(rootEl, {
      initialTheme: 'light',
      initialView: 'rig',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const rigTab = rootEl.querySelector<HTMLButtonElement>('[data-workspace-view="rig"]')!;
    const graphTab = rootEl.querySelector<HTMLButtonElement>('[data-workspace-view="graph"]')!;
    const rigControls = rootEl.querySelector<HTMLElement>('.studio-toolbar-center [data-toolbar-mode="rig"]')!;
    const graphControls = rootEl.querySelector<HTMLElement>('.studio-toolbar-center [data-toolbar-mode="graph"]')!;
    const rigWorkspace = rootEl.querySelector<HTMLElement>('.studio-workspace')!;
    const graphWorkspaceEl = rootEl.querySelector<HTMLElement>('.studio-graph-workspace')!;

    expect(activeApp.getView()).toBe('rig');
    expect(rigTab.getAttribute('aria-selected')).toBe('true');
    expect(graphTab.getAttribute('aria-selected')).toBe('false');
    expect(rigControls.hidden).toBe(false);
    expect(graphControls.hidden).toBe(true);
    expect(rigWorkspace.hidden).toBe(false);
    expect(graphWorkspaceEl.hidden).toBe(true);
    expect(activeApp.getViewport().isWorkspaceHidden()).toBe(false);

    // Switch to Graph Viewer via top-bar tab
    graphTab.click();

    expect(activeApp.getView()).toBe('graph');
    expect(rigTab.getAttribute('aria-selected')).toBe('false');
    expect(graphTab.getAttribute('aria-selected')).toBe('true');
    expect(rigControls.hidden).toBe(true);
    expect(graphControls.hidden).toBe(false);
    expect(rigWorkspace.hidden).toBe(true);
    expect(graphWorkspaceEl.hidden).toBe(false);
    expect(activeApp.getViewport().isWorkspaceHidden()).toBe(true);
    expect(activeApp.getViewport().isPaused()).toBe(true);

    const gw = activeApp.getGraphWorkspace()!;
    expect(gw).not.toBeNull();
    expect(gw.getTheme()).toBe('light');
    expect(gw.getViewer().getTheme()).toBe('light');
    expect(gw.getActiveGraph()?.name).toBe(DEFAULT_GRAPH_SAMPLE_ID);

    // URL updated with view=graph&graph=... while preserving preset & tab & theme
    const paramsOnGraph = new URLSearchParams(window.location.search);
    expect(paramsOnGraph.get('view')).toBe('graph');
    expect(paramsOnGraph.get('graph')).toBe(DEFAULT_GRAPH_SAMPLE_ID);
    expect(paramsOnGraph.get('preset')).toBe('go2_webrtc');
    expect(paramsOnGraph.get('tab')).toBe('hierarchy');
    expect(paramsOnGraph.get('theme')).toBe('light');

    // Toggle theme button in top bar -> syncs both Studio and RibcageGraphViewer
    const themeBtn = Array.from(rootEl.querySelectorAll<HTMLButtonElement>('.studio-toolbar button')).find(
      (b) => b.textContent === 'DARK MODE' || b.textContent === 'WHITE MODE',
    )!;
    themeBtn.click();
    expect(activeApp.getTheme()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(gw.getViewer().getTheme()).toBe('dark');
    expect(new URLSearchParams(window.location.search).get('theme')).toBe('dark');

    // Switch back to Rig Builder -> resumes 3D viewport and cleans graph query params while keeping preset/tab
    rigTab.click();
    expect(activeApp.getView()).toBe('rig');
    expect(rigWorkspace.hidden).toBe(false);
    expect(graphWorkspaceEl.hidden).toBe(true);
    expect(activeApp.getViewport().isWorkspaceHidden()).toBe(false);
    expect(activeApp.getViewport().isPaused()).toBe(false);

    const paramsBackOnRig = new URLSearchParams(window.location.search);
    expect(paramsBackOnRig.get('view')).toBeNull();
    expect(paramsBackOnRig.get('graph')).toBeNull();
    expect(paramsBackOnRig.get('preset')).toBe('go2_webrtc');
    expect(paramsBackOnRig.get('tab')).toBe('hierarchy');
  });

  it('starts directly in Graph Viewer for ?graph=<sample-id> and ?graphUrl=<url> without running 3D viewport', async () => {
    const customSpec = makeMinimalValidGraphSpec('remote_fleet_graph');
    const fetchMock = makeFakeFetchForCatalogAndGraphs({
      'https://example.org/fleet.graph.json': {
        ok: true,
        status: 200,
        body: JSON.stringify(customSpec),
      },
    });

    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    activeApp = new RibcageStudioApp(rootEl, {
      initialView: 'graph',
      initialGraphUrl: 'https://example.org/fleet.graph.json',
      syncUrl: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(activeApp.getView()).toBe('graph');
    expect(activeApp.getViewport().isWorkspaceHidden()).toBe(true);
    expect(activeApp.getViewport().isPaused()).toBe(true);

    // Wait for async fetch to settle
    await vi.waitFor(() => {
      expect(activeApp?.getGraphWorkspace()?.getActiveGraph()?.name).toBe('remote_fleet_graph');
    });

    expect(activeApp.getGraphWorkspace()?.getSource()?.kind).toBe('url');
    expect(rootEl.querySelector('[data-graph-badge="true"]')?.textContent).toBe('remote_fleet_graph');
  });
});

describe('GraphWorkspace interactions: samples, Paste JSON, Drag-and-Drop / Open File, Copy & Download', () => {
  let hostEl: HTMLElement | null = null;
  let workspace: GraphWorkspace | null = null;

  afterEach(() => {
    workspace?.destroy();
    workspace = null;
    hostEl?.remove();
    hostEl = null;
    vi.restoreAllMocks();
  });

  it('switches between bundled samples via sidebar cards', () => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const toasts: string[] = [];

    workspace = new GraphWorkspace(hostEl, {
      theme: 'dark',
      onToast: (msg) => toasts.push(msg),
    });

    expect(workspace.getActiveGraph()?.name).toBe('go2_ch05_obstacle_avoidance');

    const ch06Btn = hostEl.querySelector<HTMLButtonElement>(
      '[data-sample-id="go2_ch06_patrol_and_follow"]',
    )!;
    ch06Btn.click();

    expect(workspace.getActiveGraph()?.name).toBe('go2_ch06_patrol_and_follow');
    expect(ch06Btn.getAttribute('aria-pressed')).toBe('true');
    expect(hostEl.querySelectorAll('.rc-gv-node').length).toBeGreaterThan(0);
    expect(toasts.some((t) => t.includes('Go2 Patrol & Follow'))).toBe(true);
  });

  it('validates Paste JSON live, rejects invalid JSON/GraphSpec without blanking previous graph, and loads valid JSON', () => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);

    workspace = new GraphWorkspace(hostEl, { theme: 'dark' });
    const initialGraphName = workspace.getActiveGraph()!.name;
    const initialNodeCount = hostEl.querySelectorAll('.rc-gv-node').length;
    expect(initialNodeCount).toBeGreaterThan(0);

    workspace.openPasteModal();
    expect(workspace.isPasteModalOpen()).toBe(true);

    const textarea = hostEl.querySelector<HTMLTextAreaElement>('[data-graph-paste-input="true"]')!;
    const statusEl = hostEl.querySelector<HTMLElement>('[data-graph-paste-status="true"]')!;
    const submitBtn = hostEl.querySelector<HTMLButtonElement>('[data-action="graph-paste-submit"]')!;

    // Invalid JSON syntax
    textarea.value = '{ invalid json';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(statusEl.classList.contains('is-error')).toBe(true);
    expect(statusEl.textContent).toContain('Invalid JSON');
    expect(submitBtn.disabled).toBe(true);

    // Valid JSON but unsupported GraphSpec version
    textarea.value = JSON.stringify({ version: 99, name: 'bad_version' });
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(statusEl.classList.contains('is-error')).toBe(true);
    expect(submitBtn.disabled).toBe(true);

    // Previously loaded valid graph is preserved intact
    expect(workspace.getActiveGraph()?.name).toBe(initialGraphName);
    expect(hostEl.querySelectorAll('.rc-gv-node').length).toBe(initialNodeCount);

    // Valid GraphSpec v1 JSON -> enables Load Graph and updates viewer
    const validSpec = makeMinimalValidGraphSpec('pasted_perception_pipeline');
    textarea.value = JSON.stringify(validSpec, null, 2);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(statusEl.classList.contains('is-valid')).toBe(true);
    expect(statusEl.textContent).toContain('pasted_perception_pipeline');
    expect(submitBtn.disabled).toBe(false);

    submitBtn.click();
    expect(workspace.isPasteModalOpen()).toBe(false);
    expect(workspace.getActiveGraph()?.name).toBe('pasted_perception_pipeline');
    expect(workspace.getSource()?.kind).toBe('paste');
  });

  it('handles file drops and invalid file uploads while preserving the previously loaded valid graph', async () => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const errors: string[] = [];

    workspace = new GraphWorkspace(hostEl, {
      theme: 'dark',
      onToast: (msg, opts) => {
        if (opts?.variant === 'error') errors.push(msg);
      },
    });

    const initialName = workspace.getActiveGraph()!.name;

    // Invalid file via loadFromFile (mirrors drop & <input type="file">)
    const badFile = new File(['not valid json!!!'], 'broken.json', { type: 'application/json' });
    const badRes = await workspace.loadFromFile(badFile);
    expect(badRes.ok).toBe(false);
    expect(errors.length).toBeGreaterThan(0);

    const banner = hostEl.querySelector<HTMLElement>('[data-graph-banner="true"]')!;
    expect(banner.hidden).toBe(false);
    expect(banner.classList.contains('is-error')).toBe(true);

    // Previous valid graph stays intact
    expect(workspace.getActiveGraph()?.name).toBe(initialName);
    expect(hostEl.querySelectorAll('.rc-gv-node').length).toBeGreaterThan(0);

    // Valid file via drop event
    const goodSpec = makeMinimalValidGraphSpec('dropped_robot_graph');
    const goodFile = new File([JSON.stringify(goodSpec)], 'dropped_robot.graph.json', {
      type: 'application/json',
    });

    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [goodFile], types: ['Files'] },
    });
    hostEl.dispatchEvent(dropEvent);

    await vi.waitFor(() => {
      expect(workspace?.getActiveGraph()?.name).toBe('dropped_robot_graph');
    });
    expect(workspace.getSource()).toEqual({
      kind: 'file',
      filename: 'dropped_robot.graph.json',
      title: 'dropped_robot_graph',
    });
    expect(banner.hidden).toBe(true);
  });

  it('preserves previously loaded valid graph when loadFromUrl fails', async () => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const fetchMock = makeFakeFetchForCatalogAndGraphs({});

    workspace = new GraphWorkspace(hostEl, {
      theme: 'dark',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const beforeName = workspace.getActiveGraph()!.name;
    const res = await workspace.loadFromUrl('https://example.org/missing.graph.json');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('HTTP 404');
    expect(workspace.getActiveGraph()?.name).toBe(beforeName);
    expect(hostEl.querySelector<HTMLElement>('[data-graph-banner="true"]')?.hidden).toBe(false);
  });

  it('supports Copy JSON and Download JSON actions for the active graph', async () => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    const copied: string[] = [];
    const toasts: string[] = [];

    workspace = new GraphWorkspace(hostEl, {
      theme: 'dark',
      copyText: async (text) => {
        copied.push(text);
      },
      onToast: (msg) => toasts.push(msg),
    });

    const copyOk = await workspace.copyCurrentJson();
    expect(copyOk).toBe(true);
    expect(copied.length).toBe(1);
    const reparsed = parseGraphSpecJson(copied[0]!);
    expect(reparsed.name).toBe('go2_ch05_obstacle_avoidance');

    // Stub URL.createObjectURL / revokeObjectURL & anchor click (jsdom omits createObjectURL)
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createUrlMock = vi.fn(() => 'blob:mock-graph-json');
    const revokeUrlMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createUrlMock,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeUrlMock,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      const downloadOk = workspace.downloadCurrentJson();
      expect(downloadOk).toBe(true);
      expect(createUrlMock).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeUrlMock).toHaveBeenCalledWith('blob:mock-graph-json');
      expect(
        toasts.some((t) => t.includes('Downloaded go2_ch05_obstacle_avoidance.graph.json')),
      ).toBe(true);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: origCreate,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: origRevoke,
      });
    }
  });
});
