import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { getInstance, mountAll, unmount } from '../src/embed/index';
import {
  RibcageRigViewer,
  parseCameraAttribute,
  parseCameraView,
} from '../src/embed/RigViewerEmbed';
import { RibcageFlowGraph } from '../src/flow/FlowGraph';
import { applyWidgetThemeTokens, getThemePalette } from '../src/shared/theme';
import { parseRigSpecJson } from '../src/spec/loader';
import { buildLineArtRigVisual } from '../src/viewer/lineArt';

const FIXTURE_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);
const FIXTURE_SPEC = parseRigSpecJson(FIXTURE_RAW);

function flush(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEmbedElement(attrs: Record<string, string> = {}): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'ribcage-rig-viewer';
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  const script = document.createElement('script');
  script.type = 'application/json';
  script.textContent = FIXTURE_RAW;
  el.appendChild(script);
  document.body.appendChild(el);
  return el;
}

describe('Issue #455: global hover-style wireframe contrast & state differentiation', () => {
  it('renders crisp hover-style wireframe in both Dark and Light themes while keeping highlighted, dimmed, and ghosted distinct', async () => {
    const dark = getThemePalette('dark');
    const light = getThemePalette('light');
    const visual = await buildLineArtRigVisual(FIXTURE_SPEC, 'root', false, dark, {
      renderStyle: 'wireframe',
    });

    let fillMesh: THREE.Mesh | null = null;
    let wireMesh: THREE.Mesh | null = null;
    let edgeLines: THREE.LineSegments | null = null;
    visual.group.traverse((obj) => {
      const role = obj.userData?.partRole;
      if (role === 'fill' && (obj as THREE.Mesh).isMesh && !fillMesh) {
        fillMesh = obj as THREE.Mesh;
      }
      if (role === 'wireframe' && (obj as THREE.Mesh).isMesh && !wireMesh) {
        wireMesh = obj as THREE.Mesh;
      }
      if (role === 'edges_soft' && (obj as THREE.LineSegments).isLineSegments && !edgeLines) {
        edgeLines = obj as THREE.LineSegments;
      }
    });

    expect(fillMesh).not.toBeNull();
    expect(wireMesh).not.toBeNull();
    expect(edgeLines).not.toBeNull();

    const wireMat = wireMesh!.material as THREE.MeshBasicMaterial;
    const edgeMat = edgeLines!.material as THREE.LineBasicMaterial;

    for (const palette of [dark, light]) {
      visual.applyStyle(palette, 'normal', 'wireframe');
      const normalFillMat = fillMesh!.material as THREE.MeshStandardMaterial;
      const normalFillOpacity = normalFillMat.opacity;
      const normalWireOpacity = wireMat.opacity;
      const normalEdgeOpacity = edgeMat.opacity;
      const normalEdgeColor = edgeMat.color.clone();

      // Normal wireframe adopts the sharper hover-style clarity
      expect(normalFillMat.transparent).toBe(true);
      expect(normalFillMat.depthWrite).toBe(false);
      expect(normalFillOpacity).toBeGreaterThanOrEqual(0.1);
      expect(normalFillOpacity).toBeLessThanOrEqual(0.16);
      expect(wireMesh!.visible).toBe(true);
      expect(wireMat.wireframe).toBe(true);
      expect(normalWireOpacity).toBeGreaterThanOrEqual(0.2);
      expect(edgeLines!.visible).toBe(true);
      expect(normalEdgeOpacity).toBeGreaterThanOrEqual(0.84);
      expect(normalEdgeColor.getHex()).toBe(palette.text1Hex);

      // Highlighted remains clearly stronger and primary-accented
      visual.applyStyle(palette, 'highlighted', 'wireframe');
      expect(normalFillMat.opacity).toBeGreaterThan(normalFillOpacity);
      expect(wireMat.opacity).toBeGreaterThan(normalWireOpacity);
      expect(edgeMat.opacity).toBeGreaterThan(normalEdgeOpacity);
      expect(edgeMat.color.getHex()).not.toBe(normalEdgeColor.getHex());

      // Dimmed remains noticeably recessed below normal
      visual.applyStyle(palette, 'dimmed', 'wireframe');
      expect(normalFillMat.opacity).toBeLessThan(normalFillOpacity);
      expect(wireMat.opacity).toBeLessThan(normalWireOpacity);
      expect(edgeMat.opacity).toBeLessThan(normalEdgeOpacity);

      // Ghosted remains extra-transparent X-ray
      visual.applyStyle(palette, 'ghosted', 'wireframe');
      expect(normalFillMat.opacity).toBeLessThanOrEqual(0.08);
      expect(wireMat.opacity).toBeLessThanOrEqual(0.12);
      expect(edgeMat.opacity).toBeLessThanOrEqual(0.15);
    }

    visual.dispose();
  });
});

describe('Issue #455: minimal embed chrome omission & configurable viewer defaults', () => {
  afterEach(() => {
    document.querySelectorAll<HTMLElement>('.ribcage-rig-viewer, .ribcage-flow-graph').forEach((el) => {
      unmount(el);
    });
    document.body.innerHTML = '';
    document.head.querySelectorAll('style[data-test-host-tokens]').forEach((s) => s.remove());
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
  });

  it('omits toolbar, footer bar, hint, ViewCube, Home, and title DOM nodes cleanly in minimal mode', async () => {
    const el = createEmbedElement({
      'data-minimal': 'true',
      'data-title': 'Hidden Unless Explicit',
      'data-render': 'wireframe',
      'data-tf': 'auto',
      'data-grid': 'dots',
      'data-camera': 'persp',
      'data-camera-view': 'front',
    });

    const mounted = mountAll(document);
    expect(mounted).toHaveLength(1);
    const viewer = getInstance(el) as RibcageRigViewer;
    await flush();

    expect(viewer.isMinimal()).toBe(true);
    expect(viewer.getChromeOptions()).toEqual({
      showToolbar: false,
      showViewCube: false,
      showHome: false,
      showHint: false,
      showTitle: false,
    });

    // Disabled chrome DOM is completely omitted (never rendered & hidden)
    expect(el.querySelector('[role="toolbar"]')).toBeNull();
    expect(el.querySelector('.rc-embed-controls')).toBeNull();
    expect(el.querySelector('.rc-embed-overlay-bar')).toBeNull();
    expect(el.querySelector('.rc-viewer-hint')).toBeNull();
    expect(el.querySelector('[data-view-cube="true"]')).toBeNull();
    expect(el.querySelector('[data-view-cube-home="true"]')).toBeNull();
    expect(el.querySelector('[data-embed-title="true"]')).toBeNull();
    expect(el.querySelector('canvas')).not.toBeNull();

    // Configurable defaults propagated cleanly to StudioViewport
    const vp = viewer.getViewport()!;
    expect(viewer.getRenderStyle()).toBe('wireframe');
    expect(vp.getRenderStyle()).toBe('wireframe');
    expect(viewer.getTfMode()).toBe('auto');
    expect(vp.getTfMode()).toBe('auto');
    // Legacy 'dots' attribute maps cleanly to simplified 'grid' mode
    expect(viewer.getFloorGridStyle()).toBe('grid');
    expect(vp.getFloorGridStyle()).toBe('grid');
    expect(viewer.getCameraProjection()).toBe('persp');
    expect(vp.getCameraProjection()).toBe('persp');

    // Initial camera view applied on framing and preserved on resetView()
    const frontAngles = parseCameraView('front')!;
    expect(vp.getCameraAngles().azimuth).toBeCloseTo(frontAngles.azimuth, 4);
    expect(vp.getCameraAngles().elevation).toBeCloseTo(frontAngles.elevation, 4);

    // Programmatic setters work with zero toolbar DOM
    viewer.setRenderStyle('cad');
    viewer.setTfMode('all');
    viewer.setCameraProjection('ortho');
    viewer.setExploded(true, { immediate: true });
    viewer.resetView();
    expect(vp.getRenderStyle()).toBe('cad');
    expect(vp.getTfMode()).toBe('all');
    expect(vp.getCameraProjection()).toBe('ortho');
    expect(vp.getCameraAngles().azimuth).toBeCloseTo(frontAngles.azimuth, 4);
    expect(vp.getCameraAngles().elevation).toBeCloseTo(frontAngles.elevation, 4);
  });

  it('supports granular chrome overrides both on top of minimal mode and standalone', async () => {
    // 1. minimal + toolbar + show-title only
    const el1 = createEmbedElement({
      'data-minimal': 'true',
      'data-toolbar': 'true',
      'data-title': 'Explicit Minimal Title',
      'data-show-title': 'true',
    });
    mountAll(el1);
    await flush();
    expect(el1.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(el1.querySelector('[data-embed-title="true"]')?.textContent).toBe('Explicit Minimal Title');
    expect(el1.querySelector('.rc-viewer-hint')).toBeNull();
    expect(el1.querySelector('[data-view-cube="true"]')).toBeNull();
    expect(el1.querySelector('[data-view-cube-home="true"]')).toBeNull();

    // 2. minimal + viewcube without home button
    const el2 = createEmbedElement({
      'data-minimal': 'true',
      'data-viewcube': 'true',
    });
    mountAll(el2);
    await flush();
    expect(el2.querySelector('[data-view-cube="true"]')).not.toBeNull();
    expect(el2.querySelector('[data-view-cube-home="true"]')).toBeNull();
    expect(el2.querySelector('[role="toolbar"]')).toBeNull();

    // 3. minimal + standalone home button without ViewCube
    const el3 = createEmbedElement({
      'data-minimal': 'true',
      'data-home': 'true',
      'data-camera-angles': '35,25',
    });
    mountAll(el3);
    await flush();
    const viewer3 = getInstance(el3) as RibcageRigViewer;
    const vp3 = viewer3.getViewport()!;
    expect(el3.querySelector('[data-view-cube="true"]')).toBeNull();
    const standaloneHome = el3.querySelector<HTMLButtonElement>('[data-view-cube-home="true"]');
    expect(standaloneHome).not.toBeNull();
    const expectedAngles = parseCameraView('35,25')!;
    expect(vp3.getCameraAngles().azimuth).toBeCloseTo(expectedAngles.azimuth, 4);
    expect(vp3.getCameraAngles().elevation).toBeCloseTo(expectedAngles.elevation, 4);

    // 4. non-minimal standalone overrides (disable hint & home only)
    const el4 = createEmbedElement({
      'data-hint': 'false',
      'data-home': 'false',
    });
    mountAll(el4);
    await flush();
    expect(el4.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(el4.querySelector('[data-view-cube="true"]')).not.toBeNull();
    expect(el4.querySelector('.rc-viewer-hint')).toBeNull();
    expect(el4.querySelector('[data-view-cube-home="true"]')).toBeNull();
  });

  it('parses camera projection + view presets cleanly and preserves backward-compatible defaults', async () => {
    expect(parseCameraAttribute('ortho')).toEqual({ projection: 'ortho' });
    expect(parseCameraAttribute('persp')).toEqual({ projection: 'persp' });
    expect(parseCameraAttribute('persp:top').projection).toBe('persp');
    expect(parseCameraAttribute('persp:top').view?.elevation).toBeGreaterThan(1.4);
    expect(parseCameraAttribute('ortho:35,25').projection).toBe('ortho');
    expect(parseCameraAttribute('ortho:35,25').view?.azimuth).toBeCloseTo((35 * Math.PI) / 180, 5);
    expect(parseCameraAttribute('ortho:35,25').view?.elevation).toBeCloseTo((25 * Math.PI) / 180, 5);
    expect(parseCameraAttribute('iso').projection).toBeUndefined();
    expect(parseCameraAttribute('iso').view).toBeDefined();

    // Combined data-camera="persp:left" + JS option aliases (render/tf/grid)
    const el = createEmbedElement({ 'data-camera': 'persp:left' });
    const viewer = new RibcageRigViewer(el, {
      spec: FIXTURE_SPEC,
      render: 'wireframe',
      tf: true,
      grid: 'off',
      lazy: false,
    });
    await flush();

    expect(viewer.getRenderStyle()).toBe('wireframe');
    expect(viewer.getTfMode()).toBe('all');
    expect(viewer.getFloorGridStyle()).toBe('off');
    expect(viewer.getCameraProjection()).toBe('persp');
    const leftAngles = parseCameraView('left')!;
    expect(viewer.getOrbitAngles().azimuth).toBeCloseTo(leftAngles.azimuth, 4);
    expect(viewer.getOrbitAngles().elevation).toBeCloseTo(leftAngles.elevation, 4);

    // Non-minimal default keeps full chrome intact
    expect(el.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(el.querySelector('.rc-viewer-hint')).not.toBeNull();
    expect(el.querySelector('[data-view-cube="true"]')).not.toBeNull();
    expect(el.querySelector('[data-view-cube-home="true"]')).not.toBeNull();
    viewer.destroy();
  });
});

describe('Issue #455: embed CSS token hygiene', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.querySelectorAll('style[data-test-host-tokens]').forEach((s) => s.remove());
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
  });

  it('does not import tokens.css from embed bundle sources while keeping tokens.css in standalone main.ts', () => {
    const embedSources = [
      '../src/embed/index.ts',
      '../src/embed/RigViewerEmbed.ts',
      '../src/flow/FlowGraph.ts',
    ];
    for (const rel of embedSources) {
      const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf-8');
      expect(src).not.toMatch(/styles\/tokens\.css/);
    }
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf-8');
    expect(mainSrc).toMatch(/styles\/tokens\.css/);
  });

  it('keeps dist/embed/ribcage-widgets.css free of global :root and [data-md-color-scheme] rules when built', () => {
    const distCssPath = path.resolve(__dirname, '../dist/embed/ribcage-widgets.css');
    if (!fs.existsSync(distCssPath)) {
      return;
    }
    const css = fs.readFileSync(distCssPath, 'utf-8');
    expect(css.length).toBeGreaterThan(0);
    expect(css).not.toMatch(/:root\b/);
    expect(css).not.toMatch(/\[data-md-color-scheme/);
  });

  it('respects host-defined --rc-* CSS custom properties when present and falls back to inline tokens standalone', () => {
    // Host defines custom --rc-bg0 / --rc-primary via tokens.css
    const hostStyle = document.createElement('style');
    hostStyle.setAttribute('data-test-host-tokens', 'true');
    hostStyle.textContent = ':root { --rc-bg0: rgb(1, 2, 3); --rc-primary: rgb(10, 20, 30); }';
    document.head.appendChild(hostStyle);

    const flowEl = document.createElement('div');
    document.body.appendChild(flowEl);
    const flow = new RibcageFlowGraph(flowEl, { spec: FIXTURE_SPEC, theme: 'dark' });

    // Host tokens remain authoritative (no inline override clobbering host --rc-primary)
    expect(flowEl.style.getPropertyValue('--rc-primary')).toBe('');

    // Explicit theme mismatch against host scheme applies inline tokens so widget can diverge cleanly
    document.body.setAttribute('data-md-color-scheme', 'slate');
    applyWidgetThemeTokens(flowEl, 'light');
    expect(flowEl.style.getPropertyValue('--rc-primary')).toBe('#d9480f');

    // Switching back to matching host scheme clears inline overrides so host CSS wins again
    applyWidgetThemeTokens(flowEl, 'dark');
    expect(flowEl.style.getPropertyValue('--rc-primary')).toBe('');

    flow.destroy();
  });
});
