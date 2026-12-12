import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThemePalette } from '../src/shared/theme';
import { parseRigSpecJson } from '../src/spec/loader';
import type { RigSpec } from '../src/spec/types';
import {
  RibcageStudioApp,
  dataUrlToBlob,
  sanitizeExportPngFilename,
} from '../src/studio/StudioApp';
import { StudioViewport } from '../src/studio/StudioViewport';

const FIXTURE_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);
const FIXTURE_SPEC = parseRigSpecJson(FIXTURE_RAW);

// Minimal valid 1x1 transparent PNG base64
const FAKE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function flushAsync(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockStudioFetch(): typeof fetch {
  const catalogPayload = {
    schema_version: 'ribcage.studio.catalog.v1',
    entries: [
      {
        id: 'go2_mid360',
        name: FIXTURE_SPEC.name,
        category: 'quadruped',
        maker: 'Unitree',
        description: 'Unitree Go2 with Livox Mid-360',
        role: 'base',
        spec: './go2_mid360.rig.json',
      },
    ],
  };

  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('catalog.json') || url.includes('/api/catalog')) {
      return new Response(JSON.stringify(catalogPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('go2_mid360.rig.json')) {
      return new Response(FIXTURE_RAW, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  }) as unknown as typeof fetch;
}

function makeMountedTestSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'capture_test_rig',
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

interface CaptureRenderSnapshot {
  pixelRatio: number;
  width: number;
  height: number;
  backgroundHex: number | null;
  clearColorHex: number;
  clearAlpha: number;
  gizmoHelperVisible: boolean;
  rosAxesVisible: boolean;
  hoverRosAxesVisible: boolean;
  tetherVisible: boolean;
  catalogPreviewVisible: boolean;
  snapGuidesVisible: boolean;
  floorReticleVisible: boolean;
  tfTreeVisible: boolean;
}

function createCaptureMockRenderer(opts?: { dpr?: number; width?: number; height?: number }) {
  let pixelRatio = opts?.dpr ?? 1;
  let width = opts?.width ?? 800;
  let height = opts?.height ?? 600;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 0;
  const snapshots: CaptureRenderSnapshot[] = [];

  const mock = {
    autoClear: true,
    capabilities: { isWebGL2: false },
    extensions: { has: () => false },
    getContext: () => null,
    getPixelRatio: () => pixelRatio,
    setPixelRatio: vi.fn((next: number) => {
      pixelRatio = next;
    }),
    getSize: (target: THREE.Vector2) => target.set(width, height),
    setSize: vi.fn((w: number, h: number) => {
      width = w;
      height = h;
    }),
    getClearColor: (target: THREE.Color) => target.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: vi.fn((color: THREE.ColorRepresentation, alpha?: number) => {
      clearColor.set(color);
      if (alpha !== undefined) clearAlpha = alpha;
    }),
    render: vi.fn((scene: THREE.Scene) => {
      const gizmoHelper = scene.getObjectByName('studio:transform_controls_helper');
      const rosAxes = scene.getObjectByName('studio:ros_axes');
      const hoverRosAxes = scene.getObjectByName('studio:hover_ros_axes');
      const catalogPreview = scene.getObjectByName('studio:catalog_drag_preview');
      const snapGuides = scene.getObjectByName('studio:snap_guides');
      const floorReticle = scene.getObjectByName('studio:floor_drop_reticle');
      const bg = scene.background instanceof THREE.Color ? scene.background.getHex() : null;
      snapshots.push({
        pixelRatio,
        width,
        height,
        backgroundHex: bg,
        clearColorHex: clearColor.getHex(),
        clearAlpha,
        gizmoHelperVisible: Boolean(gizmoHelper?.visible),
        rosAxesVisible: Boolean(rosAxes?.visible),
        hoverRosAxesVisible: Boolean(hoverRosAxes?.visible),
        tetherVisible: Boolean((scene as unknown as { __tetherGroup?: THREE.Group }).__tetherGroup?.visible),
        catalogPreviewVisible: Boolean(catalogPreview?.visible),
        snapGuidesVisible: Boolean(snapGuides?.visible),
        floorReticleVisible: Boolean(floorReticle?.visible),
        tfTreeVisible: Boolean((scene as unknown as { __tfTreeGroup?: THREE.Group }).__tfTreeGroup?.visible),
      });
    }),
    dispose: vi.fn(),
    snapshots,
    getState: () => ({
      pixelRatio,
      width,
      height,
      clearColorHex: clearColor.getHex(),
      clearAlpha,
    }),
  };

  return mock;
}

describe('PNG export filename sanitization & data URL conversion', () => {
  it('sanitizes rig names safely with rig.png fallback', () => {
    expect(sanitizeExportPngFilename('go2_mid360')).toBe('go2_mid360.png');
    expect(sanitizeExportPngFilename('Unitree Go2 / Mid-360!')).toBe('Unitree_Go2_Mid-360.png');
    expect(sanitizeExportPngFilename('my-rig.png')).toBe('my-rig.png');
    expect(sanitizeExportPngFilename('MY_RIG.PNG')).toBe('MY_RIG.png');
    expect(sanitizeExportPngFilename('../evil/path')).toBe('evil_path.png');
    expect(sanitizeExportPngFilename('   ')).toBe('rig.png');
    expect(sanitizeExportPngFilename('!!!...---')).toBe('rig.png');
    expect(sanitizeExportPngFilename('')).toBe('rig.png');
    expect(sanitizeExportPngFilename(null)).toBe('rig.png');
    expect(sanitizeExportPngFilename(undefined)).toBe('rig.png');
  });

  it('converts a base64 PNG data URL into a PNG Blob with valid PNG magic bytes', async () => {
    const blob = dataUrlToBlob(FAKE_PNG_DATA_URL);
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBeGreaterThan(8);
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.readAsArrayBuffer(blob);
    });
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

describe('Studio Export ▾ dropdown PNG action (#598)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('includes Export Image (PNG) in Export ▾ menu, invokes capture, downloads <rig-name>.png, and shows toast', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: { ...FIXTURE_SPEC, name: 'Go2 Mid-360 / Lab' },
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    const trigger = rootEl.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!;
    expect(trigger.title).toContain('PNG');

    const menu = rootEl.querySelector<HTMLElement>('[data-export-menu="true"]')!;
    const pngItem = menu.querySelector<HTMLButtonElement>('[data-action="export-png"]')!;
    expect(pngItem).not.toBeNull();
    expect(pngItem.textContent).toContain('Export Image (PNG)');
    expect(pngItem.textContent).toContain('PNG');
    expect(pngItem.disabled).toBe(false);

    const captureSpy = vi
      .spyOn(app.getViewport(), 'capturePngDataUrl')
      .mockReturnValue(FAKE_PNG_DATA_URL);

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn((_obj: Blob | MediaSource) => 'blob:png-export-test');
    const revokeObjectUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlSpy,
    });

    const downloaded: Array<{ download: string; href: string }> = [];
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloaded.push({ download: this.download, href: this.href });
      });

    try {
      trigger.click();
      expect(menu.hidden).toBe(false);

      pngItem.click();
      expect(menu.hidden).toBe(true);
      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      const passedBlob = createObjectUrlSpy.mock.calls[0]?.[0] as Blob;
      expect(passedBlob).toBeInstanceOf(Blob);
      expect(passedBlob.type).toBe('image/png');
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(downloaded).toEqual([
        { download: 'Go2_Mid-360_Lab.png', href: 'blob:png-export-test' },
      ]);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:png-export-test');

      const toast = rootEl.querySelector<HTMLElement>('.studio-toast')!;
      expect(toast.classList.contains('is-visible')).toBe(true);
      expect(toast.classList.contains('is-error')).toBe(false);
      expect(toast.textContent).toContain('Downloaded Go2_Mid-360_Lab.png');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: origCreateObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: origRevokeObjectUrl,
      });
      app.destroy();
    }
  });

  it('guards gracefully when no spec is loaded or WebGL capture returns null / throws', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: FIXTURE_SPEC,
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    // Case 1: capture returns null
    vi.spyOn(app.getViewport(), 'capturePngDataUrl').mockReturnValue(null);
    expect(app.exportImagePng()).toBe(false);
    const toast = rootEl.querySelector<HTMLElement>('.studio-toast')!;
    expect(toast.classList.contains('is-visible')).toBe(true);
    expect(toast.classList.contains('is-error')).toBe(true);

    // Case 2: capture throws
    vi.spyOn(app.getViewport(), 'capturePngDataUrl').mockImplementation(() => {
      throw new Error('WebGL context lost');
    });
    expect(() => app.exportImagePng()).not.toThrow();
    expect(app.exportImagePng()).toBe(false);
    expect(toast.classList.contains('is-error')).toBe(true);

    // Case 3: no spec loaded -> menu button disabled and exportImagePng returns false
    const internalApp = app as unknown as {
      spec: RigSpec | null;
      syncToolbarButtons: () => void;
    };
    internalApp.spec = null;
    internalApp.syncToolbarButtons();
    const pngItem = rootEl.querySelector<HTMLButtonElement>('[data-action="export-png"]')!;
    expect(pngItem.disabled).toBe(true);
    expect(app.exportImagePng()).toBe(false);

    app.destroy();
  });
});

describe('StudioViewport.capturePngDataUrl (#598)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('hides 3D gizmo & interactive overlays during capture, applies dark/light bg0, upsamples DPR, and restores state', () => {
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 600 });
    document.body.appendChild(host);

    const vp = new StudioViewport(host, {
      theme: 'dark',
      transparentBackground: true,
      paused: true,
    });
    const spec = makeMountedTestSpec();
    vp.setSpec(spec);
    vp.setSelection({ kind: 'mount', name: 'sensor', mountPath: ['sensor'] });

    const internal = vp as unknown as {
      renderer: THREE.WebGLRenderer | null;
      scene: THREE.Scene & { __tetherGroup?: THREE.Group; __tfTreeGroup?: THREE.Group };
      canvasEl: HTMLCanvasElement;
      transformControls: { getHelper: () => THREE.Object3D } | null;
      rosAxesGroup: THREE.Group;
      hoverRosAxesGroup: THREE.Group;
      tetherGroup: THREE.Group;
      catalogDragPreviewGroup: THREE.Group;
      snapGuidesGroup: THREE.Group;
      floorDropReticle: THREE.Group | null;
      tfTreeGroup: THREE.Group;
    };

    const mockRenderer = createCaptureMockRenderer({ dpr: 1, width: 900, height: 600 });
    internal.renderer = mockRenderer as unknown as THREE.WebGLRenderer;
    internal.scene.__tetherGroup = internal.tetherGroup;
    internal.scene.__tfTreeGroup = internal.tfTreeGroup;

    // Simulate active interactive chrome before capture
    const gizmoHelper = internal.transformControls?.getHelper();
    expect(gizmoHelper).toBeTruthy();
    gizmoHelper!.visible = true;
    internal.rosAxesGroup.visible = true;
    internal.hoverRosAxesGroup.visible = true;
    internal.tetherGroup.visible = true;
    internal.catalogDragPreviewGroup.visible = true;
    internal.snapGuidesGroup.visible = true;
    if (internal.floorDropReticle) internal.floorDropReticle.visible = true;
    internal.tfTreeGroup.visible = true;

    const toDataUrlSpy = vi
      .spyOn(internal.canvasEl, 'toDataURL')
      .mockReturnValue(FAKE_PNG_DATA_URL);

    // 1. Dark mode capture (with transparentBackground=true -> must still use opaque dark bg0)
    const darkPalette = getThemePalette('dark');
    const darkPng = vp.capturePngDataUrl();
    expect(darkPng).toBe(FAKE_PNG_DATA_URL);
    expect(toDataUrlSpy).toHaveBeenCalledWith('image/png');
    expect(mockRenderer.snapshots.length).toBe(2);

    const captureFrame = mockRenderer.snapshots[0]!;
    const restoreFrame = mockRenderer.snapshots[1]!;

    // Capture frame: 2x crisp DPR, opaque dark bg0, all interactive 3D chrome hidden
    expect(captureFrame.pixelRatio).toBe(2);
    expect(captureFrame.width).toBe(900);
    expect(captureFrame.height).toBe(600);
    expect(captureFrame.backgroundHex).toBe(darkPalette.bg0Hex);
    expect(captureFrame.clearColorHex).toBe(darkPalette.bg0Hex);
    expect(captureFrame.clearAlpha).toBe(1);
    expect(captureFrame.gizmoHelperVisible).toBe(false);
    expect(captureFrame.rosAxesVisible).toBe(false);
    expect(captureFrame.hoverRosAxesVisible).toBe(false);
    expect(captureFrame.tetherVisible).toBe(false);
    expect(captureFrame.catalogPreviewVisible).toBe(false);
    expect(captureFrame.snapGuidesVisible).toBe(false);
    expect(captureFrame.floorReticleVisible).toBe(false);
    expect(captureFrame.tfTreeVisible).toBe(false); // default tfMode === 'auto' hides selection TF overlays

    // Restore frame: back to DPR 1, transparent background restored, all interactive chrome restored
    expect(restoreFrame.pixelRatio).toBe(1);
    expect(restoreFrame.backgroundHex).toBeNull();
    expect(restoreFrame.clearAlpha).toBe(0);
    expect(restoreFrame.gizmoHelperVisible).toBe(true);
    expect(restoreFrame.rosAxesVisible).toBe(true);
    expect(restoreFrame.hoverRosAxesVisible).toBe(true);
    expect(restoreFrame.tetherVisible).toBe(true);
    expect(restoreFrame.catalogPreviewVisible).toBe(true);
    expect(restoreFrame.snapGuidesVisible).toBe(true);
    expect(restoreFrame.floorReticleVisible).toBe(true);
    expect(restoreFrame.tfTreeVisible).toBe(true);

    // 2. Light mode with TF mode enabled -> light bg0 & TF tree preserved
    mockRenderer.snapshots.length = 0;
    vp.setTheme('light');
    vp.setTfMode('all');
    const lightPalette = getThemePalette('light');
    const lightPng = vp.capturePngDataUrl();
    expect(lightPng).toBe(FAKE_PNG_DATA_URL);
    expect(mockRenderer.snapshots.length).toBe(2);
    const lightCaptureFrame = mockRenderer.snapshots[0]!;
    expect(lightCaptureFrame.backgroundHex).toBe(lightPalette.bg0Hex);
    expect(lightCaptureFrame.clearColorHex).toBe(lightPalette.bg0Hex);
    expect(lightCaptureFrame.clearAlpha).toBe(1);
    expect(lightCaptureFrame.gizmoHelperVisible).toBe(false);
    expect(lightCaptureFrame.tfTreeVisible).toBe(true); // tfMode === 'all' preserved!

    vp.destroy();
  });

  it('restores gizmo visibility, background, and renderer state even if canvas.toDataURL throws', () => {
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 500 });
    document.body.appendChild(host);

    const vp = new StudioViewport(host, { theme: 'dark', paused: true });
    vp.setSpec(makeMountedTestSpec());
    vp.setSelection({ kind: 'mount', name: 'sensor', mountPath: ['sensor'] });

    const internal = vp as unknown as {
      renderer: THREE.WebGLRenderer | null;
      canvasEl: HTMLCanvasElement;
      transformControls: { getHelper: () => THREE.Object3D } | null;
      rosAxesGroup: THREE.Group;
    };

    const mockRenderer = createCaptureMockRenderer({ dpr: 1, width: 800, height: 500 });
    internal.renderer = mockRenderer as unknown as THREE.WebGLRenderer;

    const gizmoHelper = internal.transformControls!.getHelper();
    gizmoHelper.visible = true;
    internal.rosAxesGroup.visible = true;

    vi.spyOn(internal.canvasEl, 'toDataURL').mockImplementation(() => {
      throw new Error('SecurityError: tainted canvas');
    });

    expect(() => vp.capturePngDataUrl()).toThrow('SecurityError: tainted canvas');

    // All interactive state & renderer state must be restored in finally
    expect(gizmoHelper.visible).toBe(true);
    expect(internal.rosAxesGroup.visible).toBe(true);
    expect(mockRenderer.getState().pixelRatio).toBe(1);
    expect(mockRenderer.getState().width).toBe(800);
    expect(mockRenderer.getState().height).toBe(500);
    // Fresh capture frame + recovery repaint frame
    expect(mockRenderer.snapshots.length).toBe(2);
    expect(mockRenderer.snapshots[0]!.gizmoHelperVisible).toBe(false);
    expect(mockRenderer.snapshots[1]!.gizmoHelperVisible).toBe(true);

    vp.destroy();
  });

  it('returns null cleanly when renderer is unavailable or viewport is destroyed', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const vp = new StudioViewport(host, { theme: 'dark', paused: true });
    // In jsdom, WebGLRenderer creation fails so renderer is null
    expect(vp.capturePngDataUrl()).toBeNull();
    vp.destroy();
    expect(vp.capturePngDataUrl()).toBeNull();
  });
});
