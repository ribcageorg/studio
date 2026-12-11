import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RERUN_AUTOLOAD,
  DEFAULT_RERUN_HEIGHT,
  DEFAULT_RERUN_LOOP,
  PUBLISHED_RERUN_VIEWER_FALLBACK_URLS,
  PUBLISHED_RERUN_VIEWER_PACKAGE,
  RibcageRerunViewer,
  RibcageWidgets,
  clearRerunViewerModuleCache,
  filenameFromRrdUrl,
  getInstance,
  loadRerunViewerModule,
  mountAll,
  normalizeRerunHeight,
  parseRerunExplicitHeight,
  resolveDefaultRerunViewerModuleUrl,
  resolveRrdUrl,
  resolveRerunAutoloadMode,
  resolveRerunLoopEnabled,
  resolveRerunViewerModuleCandidates,
  resolveRerunViewerModuleUrl,
  unmount,
  withBlueprintLoopMode,
  type RerunBlueprintResult,
  type RerunRecordingOpenEvent,
  type RerunWebViewerInstance,
} from '../src/embed/index';
import { isWidgetMounted } from '../src/shared/dom';

function flushAsync(ms = 15): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface MockIntersectionObserverRecord {
  callback: IntersectionObserverCallback;
  observed: Element[];
  disconnected: boolean;
  trigger: (isIntersecting: boolean, target?: Element) => void;
}

function installMockIntersectionObserver(): MockIntersectionObserverRecord[] {
  const records: MockIntersectionObserverRecord[] = [];
  class MockIO implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = '160px 0px';
    readonly thresholds = [0];
    private readonly rec: MockIntersectionObserverRecord;

    constructor(cb: IntersectionObserverCallback) {
      const rec: MockIntersectionObserverRecord = {
        callback: cb,
        observed: [],
        disconnected: false,
        trigger: (isIntersecting: boolean, target?: Element) => {
          const el = target ?? rec.observed[0];
          if (!el || rec.disconnected) return;
          cb(
            [
              {
                isIntersecting,
                target: el,
                intersectionRatio: isIntersecting ? 1 : 0,
                boundingClientRect: el.getBoundingClientRect(),
                intersectionRect: el.getBoundingClientRect(),
                rootBounds: null,
                time: Date.now(),
              } as IntersectionObserverEntry,
            ],
            this,
          );
        },
      };
      this.rec = rec;
      records.push(rec);
    }

    observe(target: Element): void {
      this.rec.observed.push(target);
    }
    unobserve(): void {}
    disconnect(): void {
      this.rec.disconnected = true;
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', MockIO);
  return records;
}

describe('RibcageRerunViewer attribute & URL resolution utilities', () => {
  afterEach(() => {
    delete (window as unknown as { RIBCAGE_RERUN_VIEWER_URL?: string }).RIBCAGE_RERUN_VIEWER_URL;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    clearRerunViewerModuleCache();
  });

  it('resolves data-rrd URLs safely and rejects missing or unsafe protocols', () => {
    expect(
      resolveRrdUrl(
        '../../../assets/rrd/demo.rrd',
        'https://ribcage.org/ribcage/tutorials/go2/ch02/',
      ),
    ).toBe('https://ribcage.org/ribcage/assets/rrd/demo.rrd');
    expect(
      resolveRrdUrl(
        '../../assets/rrd/demo.rrd',
        'https://ribcage.org/ribcage/tutorials/go2/ch02.html',
      ),
    ).toBe('https://ribcage.org/ribcage/assets/rrd/demo.rrd');
    expect(resolveRrdUrl('blob:https://ribcage.org/1234', 'https://ribcage.org/')).toBe(
      'blob:https://ribcage.org/1234',
    );
    expect(() => resolveRrdUrl('', 'https://ribcage.org/')).toThrow(/Missing required/);
    expect(() => resolveRrdUrl('javascript:alert(1)', 'https://ribcage.org/')).toThrow(
      /Unsupported URL protocol/,
    );
  });

  it('normalizes data-height values and extracts download filenames', () => {
    expect(parseRerunExplicitHeight(null)).toBeNull();
    expect(parseRerunExplicitHeight('460')).toBe('460px');
    expect(parseRerunExplicitHeight('480px')).toBe('480px');
    expect(parseRerunExplicitHeight('60vh')).toBe('60vh');
    expect(parseRerunExplicitHeight('calc(100vh)')).toBeNull();
    expect(normalizeRerunHeight(undefined)).toBe(DEFAULT_RERUN_HEIGHT);
    expect(normalizeRerunHeight('520')).toBe('520px');

    expect(filenameFromRrdUrl('https://ribcage.org/assets/rrd/go2%20demo.rrd')).toBe('go2 demo.rrd');
    expect(filenameFromRrdUrl('https://ribcage.org/')).toBe('recording.rrd');
  });

  it('parses data-autoload / data-load precedence and data-loop defaults & opt-out', () => {
    const el = document.createElement('div');
    expect(resolveRerunAutoloadMode(el)).toBe(DEFAULT_RERUN_AUTOLOAD);
    expect(resolveRerunLoopEnabled(el)).toBe(DEFAULT_RERUN_LOOP);

    el.setAttribute('data-load', 'click');
    expect(resolveRerunAutoloadMode(el)).toBe('click');
    el.setAttribute('data-autoload', 'eager');
    expect(resolveRerunAutoloadMode(el)).toBe('eager');
    el.setAttribute('data-autoload', 'invalid-mode');
    expect(resolveRerunAutoloadMode(el)).toBe('viewport');

    for (const falsy of ['false', '0', 'off', 'no', 'FALSE']) {
      el.setAttribute('data-loop', falsy);
      expect(resolveRerunLoopEnabled(el)).toBe(false);
    }
    for (const truthy of ['true', '1', 'on', 'yes', 'all', 'ALL']) {
      el.setAttribute('data-loop', truthy);
      expect(resolveRerunLoopEnabled(el)).toBe(true);
    }
    el.setAttribute('data-loop', 'unrecognized');
    expect(resolveRerunLoopEnabled(el)).toBe(true);
  });

  it('resolves local vendor bundle relative to ribcage-widgets.js in both vendor/ and js/ layouts', () => {
    // Unified bundle under assets/vendor/ribcage-widgets/ribcage-widgets.js (root & subpath)
    expect(
      resolveDefaultRerunViewerModuleUrl(
        'https://ribcage.org/assets/vendor/ribcage-widgets/ribcage-widgets.js',
        'https://ribcage.org/tutorials/go2/ch02/',
      ),
    ).toBe('https://ribcage.org/assets/vendor/rerun-web-viewer/index.js');

    expect(
      resolveDefaultRerunViewerModuleUrl(
        '../../../assets/vendor/ribcage-widgets/ribcage-widgets.js',
        'https://ribcage.org/ribcage/tutorials/go2/ch02/index.html',
      ),
    ).toBe('https://ribcage.org/ribcage/assets/vendor/rerun-web-viewer/index.js');

    // Bundle under assets/js/ribcage-widgets.js or legacy assets/js/rerun-embed.js
    expect(
      resolveDefaultRerunViewerModuleUrl(
        '../../assets/js/ribcage-widgets.js',
        'https://ribcage.org/ribcage/tutorials/ch02/',
      ),
    ).toBe('https://ribcage.org/ribcage/assets/vendor/rerun-web-viewer/index.js');

    expect(
      resolveDefaultRerunViewerModuleUrl(
        'https://ribcage.org/assets/js/rerun-embed.js',
        'https://ribcage.org/tutorials/ch02/',
      ),
    ).toBe('https://ribcage.org/assets/vendor/rerun-web-viewer/index.js');

    // Fallback with no script src
    expect(resolveDefaultRerunViewerModuleUrl('', 'https://ribcage.org/ribcage/')).toBe(
      'https://ribcage.org/ribcage/assets/vendor/rerun-web-viewer/index.js',
    );
  });

  it('builds candidate list with local-first + CDN fallbacks, and keeps explicit overrides exclusive', () => {
    const el = document.createElement('div');
    const defaultCandidates = resolveRerunViewerModuleCandidates(
      el,
      'https://ribcage.org/tutorials/ch02/',
      'https://ribcage.org/assets/vendor/ribcage-widgets/ribcage-widgets.js',
    );
    expect(defaultCandidates).toHaveLength(1 + PUBLISHED_RERUN_VIEWER_FALLBACK_URLS.length);
    expect(defaultCandidates[0]).toEqual({
      url: 'https://ribcage.org/assets/vendor/rerun-web-viewer/index.js',
      baseUrl: null,
      source: 'local',
    });
    expect(defaultCandidates[1]?.source).toBe('cdn');
    expect(defaultCandidates[1]?.url).toContain(PUBLISHED_RERUN_VIEWER_PACKAGE);
    expect(defaultCandidates[1]?.baseUrl).toBe(
      `https://cdn.jsdelivr.net/npm/${PUBLISHED_RERUN_VIEWER_PACKAGE}/`,
    );

    el.setAttribute('data-viewer-module', 'https://cdn.example.com/custom-mod/index.js');
    expect(resolveRerunViewerModuleUrl(el, 'https://ribcage.org/')).toBe(
      'https://cdn.example.com/custom-mod/index.js',
    );
    el.setAttribute('data-viewer-url', 'https://cdn.example.com/preferred/index.js');
    const overrideCandidates = resolveRerunViewerModuleCandidates(el, 'https://ribcage.org/');
    expect(overrideCandidates).toEqual([
      {
        url: 'https://cdn.example.com/preferred/index.js',
        baseUrl: null,
        source: 'override',
      },
    ]);
  });

  it('updates blueprint loop_mode cleanly while preserving existing blueprint entries', () => {
    const bp = {
      '/viewport': { layout: '3d' },
      '/time_panel': { TimePanelBlueprint: { state: 'Collapsed', loop_mode: 'Off' } },
    };
    const looped = withBlueprintLoopMode(bp, true);
    expect(looped).not.toBeNull();
    expect(looped?.['/viewport']).toEqual({ layout: '3d' });
    expect(
      ((looped?.['/time_panel'] as Record<string, unknown>).TimePanelBlueprint as Record<string, unknown>)
        .loop_mode,
    ).toBe('All');
    expect(
      ((looped?.['/time_panel'] as Record<string, unknown>).TimePanelBlueprint as Record<string, unknown>)
        .state,
    ).toBe('Collapsed');

    // Already matching -> null
    expect(withBlueprintLoopMode(looped, true)).toBeNull();
    const unlooped = withBlueprintLoopMode(looped, false);
    expect(
      ((unlooped?.['/time_panel'] as Record<string, unknown>).TimePanelBlueprint as Record<string, unknown>)
        .loop_mode,
    ).toBe('Off');
  });
});

describe('RibcageRerunViewer runtime lifecycle, lazy loading, error/retry, controls & theme sync', () => {
  beforeEach(() => {
    clearRerunViewerModuleCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
    clearRerunViewerModuleCache();
  });

  it('never fetches or imports Rerun on pages without .ribcage-rrd-viewer or before viewport/click trigger', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const importer = vi.fn();

    // Page without any .ribcage-rrd-viewer
    document.body.innerHTML = '<div class="plain-content">Hello</div>';
    expect(mountAll(document)).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Page with viewport-lazy .ribcage-rrd-viewer: should NOT import until intersecting
    const ioRecords = installMockIntersectionObserver();
    const el = document.createElement('div');
    el.className = 'ribcage-rrd-viewer';
    el.setAttribute('data-rrd', 'https://ribcage.org/assets/rrd/ch02.rrd');
    el.setAttribute('data-title', 'Chapter 2');
    el.setAttribute('data-height', '420');
    el.setAttribute('data-caption', 'MuJoCo run');
    document.body.appendChild(el);

    const startMock = vi.fn().mockResolvedValue(undefined);
    const stopMock = vi.fn();
    let openHandler: ((ev: RerunRecordingOpenEvent) => void) | undefined;
    const setBlueprintMock = vi.fn().mockResolvedValue({ blueprintId: 'bp-2' });
    const getBlueprintMock = vi.fn().mockResolvedValue({
      blueprint: { '/time_panel': { TimePanelBlueprint: { loop_mode: 'Off' } } },
      blueprintId: 'bp-1',
      recording: 'Recording:go2:rec-1',
    } satisfies RerunBlueprintResult);

    class FakeWebViewer implements RerunWebViewerInstance {
      start = startMock;
      stop = stopMock;
      on(event: string, listener: (ev: RerunRecordingOpenEvent) => void) {
        if (event === 'recording_open') openHandler = listener;
      }
      getBlueprint = getBlueprintMock;
      setBlueprint = setBlueprintMock;
      getState = vi.fn().mockResolvedValue({ loading: [] });
    }

    importer.mockResolvedValue({ WebViewer: FakeWebViewer });

    const viewer = new RibcageRerunViewer(el, {
      moduleImporter: importer,
      detectGraphicsSupport: () => ({ supported: true, reason: null }),
      pageHref: 'https://ribcage.org/tutorials/go2/ch02/',
      scriptSrc: 'https://ribcage.org/assets/vendor/ribcage-widgets/ribcage-widgets.js',
    });

    expect(viewer.getState()).toBe('idle');
    expect(el.querySelector('.ribcage-rrd-title')?.textContent).toBe('Chapter 2');
    expect(el.querySelector('.ribcage-rrd-overlay-caption')?.textContent).toBe('MuJoCo run');
    expect((el.querySelector('.ribcage-rrd-stage') as HTMLElement).style.height).toBe('420px');
    expect(importer).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ioRecords).toHaveLength(1);

    // Trigger intersection -> loads lazily
    ioRecords[0]!.trigger(true);
    await flushAsync();

    expect(ioRecords[0]!.disconnected).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith('https://ribcage.org/assets/rrd/ch02.rrd', {
      method: 'HEAD',
    });
    expect(importer).toHaveBeenCalledWith(
      'https://ribcage.org/assets/vendor/rerun-web-viewer/index.js',
    );
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(viewer.getState()).toBe('ready');

    // Simulate recording_open -> updates badge and applies loop_mode="All"
    openHandler?.({ applicationId: 'go2_demo', recordingId: 'rec-1' });
    await flushAsync();
    expect(el.querySelector('.ribcage-rrd-status')?.textContent).toBe('Loaded: go2_demo');
    expect(setBlueprintMock).toHaveBeenCalledTimes(1);
    const [bpArg] = setBlueprintMock.mock.calls[0]!;
    expect(bpArg['/time_panel'].TimePanelBlueprint.loop_mode).toBe('All');

    // Unload stops viewer and returns to idle
    const unloadBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent === 'Unload',
    )!;
    expect(unloadBtn.hidden).toBe(false);
    unloadBtn.click();
    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(viewer.getState()).toBe('idle');
    expect(viewer.getViewer()).toBeNull();

    viewer.destroy();
    expect(isWidgetMounted(el)).toBe(false);
  });

  it('supports click-to-load, error/retry UX, CDN fallback, and fullscreen button', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404, statusText: 'Not Found' }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const startMock = vi.fn().mockResolvedValue(undefined);
    const stopMock = vi.fn();
    class FakeWebViewer implements RerunWebViewerInstance {
      start = startMock;
      stop = stopMock;
    }

    // First local import fails -> falls back to published jsDelivr CDN
    const importer = vi
      .fn()
      .mockRejectedValueOnce(new Error('404 local missing'))
      .mockResolvedValue({ WebViewer: FakeWebViewer });

    const el = document.createElement('div');
    el.className = 'ribcage-rrd-viewer';
    el.setAttribute('data-rrd', 'https://ribcage.org/assets/rrd/demo.rrd');
    el.setAttribute('data-autoload', 'click');
    el.setAttribute('data-loop', 'false');
    document.body.appendChild(el);

    const requestFsMock = vi.fn().mockResolvedValue(undefined);
    el.requestFullscreen = requestFsMock;

    const viewer = new RibcageRerunViewer(el, {
      moduleImporter: importer,
      detectGraphicsSupport: () => ({ supported: true, reason: null }),
      pageHref: 'https://ribcage.org/',
      scriptSrc: 'https://ribcage.org/assets/vendor/ribcage-widgets/ribcage-widgets.js',
    });

    expect(viewer.loopEnabled).toBe(false);
    expect(viewer.getState()).toBe('idle');
    const loadBtn = el.querySelector<HTMLButtonElement>('.ribcage-rrd-btn--primary')!;
    expect(loadBtn.textContent).toBe('Load 3D Viewer');

    // First click fails on 404 HEAD probe -> error state with Retry button
    loadBtn.click();
    await flushAsync();
    expect(viewer.getState()).toBe('error');
    expect(loadBtn.textContent).toBe('Retry 3D Viewer');
    expect(el.querySelector('.ribcage-rrd-error-box')?.textContent).toContain('HTTP 404');

    // Retry click succeeds via CDN fallback
    loadBtn.click();
    await flushAsync();
    expect(viewer.getState()).toBe('ready');
    expect(importer).toHaveBeenCalledTimes(2);
    expect(importer.mock.calls[1]![0]).toBe(PUBLISHED_RERUN_VIEWER_FALLBACK_URLS[0]);
    expect(startMock).toHaveBeenCalledWith(
      'https://ribcage.org/assets/rrd/demo.rrd',
      expect.any(HTMLElement),
      expect.objectContaining({
        baseUrl: `https://cdn.jsdelivr.net/npm/${PUBLISHED_RERUN_VIEWER_PACKAGE}/`,
        theme: 'dark',
      }),
    );

    // Fullscreen button invokes requestFullscreen and reacts to fullscreenchange
    const fsBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent === 'Fullscreen',
    )!;
    expect(fsBtn.hidden).toBe(false);
    fsBtn.click();
    expect(requestFsMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: el });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(fsBtn.textContent).toBe('Exit fullscreen');

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(fsBtn.textContent).toBe('Fullscreen');

    viewer.destroy();
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it('syncs theme with data-md-color-scheme and handles mountAll idempotency & unsupported WebGL', async () => {
    document.body.setAttribute('data-md-color-scheme', 'slate');

    const el = document.createElement('div');
    el.className = 'ribcage-rrd-viewer';
    el.setAttribute('data-rrd', 'https://ribcage.org/assets/rrd/sample.rrd');
    el.setAttribute('data-autoload', 'click');
    document.body.appendChild(el);

    const mounted1 = mountAll(document);
    expect(mounted1).toHaveLength(1);
    expect(mounted1[0]).toBeInstanceOf(RibcageRerunViewer);
    expect(getInstance(el)).toBe(mounted1[0]);

    // Idempotent second call mounts nothing new
    expect(mountAll(document)).toHaveLength(0);

    const instance = mounted1[0] as RibcageRerunViewer;
    // In jsdom, canvas webgl context is unavailable -> unsupported state, loadBtn hidden
    expect(instance.getState()).toBe('unsupported');
    expect(el.getAttribute('data-theme')).toBe('dark');

    // Toggle Zensical color scheme to light ("default")
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushAsync();
    expect(instance.getTheme()).toBe('light');
    expect(el.getAttribute('data-theme')).toBe('light');

    // Explicit programmatic setTheme
    instance.setTheme('dark');
    expect(instance.getTheme()).toBe('dark');
    expect(el.getAttribute('data-theme')).toBe('dark');

    unmount(el);
    expect(getInstance(el)).toBeUndefined();
    expect(isWidgetMounted(el)).toBe(false);

    // Exported on RibcageWidgets namespace
    expect(RibcageWidgets.RibcageRerunViewer).toBe(RibcageRerunViewer);
  });

  it('rejects explicit override without falling back to CDN mirrors', async () => {
    const importer = vi.fn().mockRejectedValue(new Error('override unreachable'));
    await expect(
      loadRerunViewerModule(
        [{ url: 'https://custom.example.com/index.js', baseUrl: null, source: 'override' }],
        importer,
      ),
    ).rejects.toThrow('override unreachable');
    expect(importer).toHaveBeenCalledTimes(1);
  });
});
