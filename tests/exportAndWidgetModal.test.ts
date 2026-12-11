import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import { parseRigSpecJson } from '../src/spec/loader';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import {
  buildWidgetEmbedAttributes,
  buildWidgetEmbedSnippet,
  createDefaultWidgetEmbedConfig,
  defaultSpecUrlForRig,
} from '../src/studio/widgetPreviewModal';

const FIXTURE_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);
const FIXTURE_SPEC = parseRigSpecJson(FIXTURE_RAW);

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

describe('Widget embed HTML snippet builder (pure)', () => {
  it('omits all default attributes and emits only data-spec for default config', () => {
    const cfg = createDefaultWidgetEmbedConfig('./go2_mid360.rig.json');
    expect(buildWidgetEmbedAttributes(cfg)).toEqual([['data-spec', './go2_mid360.rig.json']]);
    expect(buildWidgetEmbedSnippet(cfg)).toBe(
      '<div class="ribcage-rig-viewer" data-spec="./go2_mid360.rig.json"></div>',
    );
  });

  it('handles data-minimal chrome defaults and individual chrome overrides cleanly', () => {
    // Under minimal=true, chrome defaults flip to false -> omitted when false
    const minimalCfg = {
      ...createDefaultWidgetEmbedConfig('./rig.rig.json'),
      minimal: true,
      toolbar: false,
      viewcube: false,
      home: false,
      hint: false,
      showTitle: false,
    };
    expect(buildWidgetEmbedAttributes(minimalCfg)).toEqual([
      ['data-spec', './rig.rig.json'],
      ['data-minimal', 'true'],
    ]);
    expect(buildWidgetEmbedSnippet(minimalCfg)).toBe(
      '<div class="ribcage-rig-viewer" data-spec="./rig.rig.json" data-minimal="true"></div>',
    );

    // Overriding toolbar=true and home=true under minimal=true emits only those overrides
    const minimalOverride = {
      ...minimalCfg,
      toolbar: true,
      home: true,
    };
    expect(buildWidgetEmbedAttributes(minimalOverride)).toEqual([
      ['data-spec', './rig.rig.json'],
      ['data-minimal', 'true'],
      ['data-toolbar', 'true'],
      ['data-home', 'true'],
    ]);

    // Under minimal=false, disabling viewcube & hint emits explicit "false"
    const fullOverride = {
      ...createDefaultWidgetEmbedConfig('./rig.rig.json'),
      viewcube: false,
      hint: false,
    };
    expect(buildWidgetEmbedAttributes(fullOverride)).toEqual([
      ['data-spec', './rig.rig.json'],
      ['data-viewcube', 'false'],
      ['data-hint', 'false'],
    ]);
  });

  it('handles data-showcase defaults and non-default rendering/camera/wheel attributes', () => {
    const showcaseCfg = {
      ...createDefaultWidgetEmbedConfig('./bot.rig.json'),
      render: 'wireframe' as const,
      tf: 'all' as const,
      grid: 'off' as const,
      camera: 'persp' as const,
      cameraView: 'front' as const,
      showcase: true,
      hoverExplode: true,
      callouts: true,
      wheelZoom: 'always' as const,
    };
    // hoverExplode & callouts match showcase=true -> omitted
    expect(buildWidgetEmbedAttributes(showcaseCfg)).toEqual([
      ['data-spec', './bot.rig.json'],
      ['data-render', 'wireframe'],
      ['data-tf', 'all'],
      ['data-grid', 'off'],
      ['data-camera', 'persp'],
      ['data-camera-view', 'front'],
      ['data-showcase', 'true'],
      ['data-wheel-zoom', 'always'],
    ]);

    // Overriding callouts=false while showcase=true emits data-callouts="false"
    const showcaseNoCallouts = { ...showcaseCfg, callouts: false };
    expect(buildWidgetEmbedAttributes(showcaseNoCallouts)).toContainEqual([
      'data-callouts',
      'false',
    ]);

    const snippet = buildWidgetEmbedSnippet(showcaseNoCallouts);
    expect(snippet).toContain('class="ribcage-rig-viewer"');
    expect(snippet).toContain('data-render="wireframe"');
    expect(snippet).toContain('data-camera-view="front"');
    expect(snippet).toContain('data-showcase="true"');
    expect(snippet).toContain('data-callouts="false"');
    expect(snippet).not.toContain('data-hover-explode');
  });

  it('normalizes rig names into spec URLs and escapes attribute characters', () => {
    expect(defaultSpecUrlForRig('SO-101 Desk Rig')).toBe('./so-101_desk_rig.rig.json');
    expect(defaultSpecUrlForRig('   ')).toBe('./rig.rig.json');
    const cfg = createDefaultWidgetEmbedConfig('./rigs/a"b&c.rig.json');
    expect(buildWidgetEmbedSnippet(cfg)).toContain('data-spec="./rigs/a&quot;b&amp;c.rig.json"');
  });
});

describe('Studio Export dropdown menu, cleaned top bar, live Widget Preview modal & HUD layout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('consolidates Export buttons into Export ▾ dropdown, removes Snap button & Widgets link, and keeps snapEnabled=true', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: FIXTURE_SPEC,
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    // Snap toolbar button & Widgets ↗ link are gone; default 5mm/5° snapping remains enabled
    const toolbar = rootEl.querySelector<HTMLElement>('.studio-toolbar')!;
    expect(toolbar.textContent).not.toContain('Snap 5mm');
    expect(toolbar.textContent).not.toContain('Widgets');
    expect(toolbar.querySelector('a[href*="widgets.html"]')).toBeNull();
    expect(app.getViewport().isSnapEnabled()).toBe(true);

    // Import button and consolidated Export ▾ dropdown trigger sit cleanly in toolbar
    expect(toolbar.querySelector('[data-action="import-rig"]')).not.toBeNull();
    const exportTrigger = toolbar.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!;
    expect(exportTrigger).not.toBeNull();
    expect(exportTrigger.textContent).toContain('Export');
    expect(exportTrigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(exportTrigger.disabled).toBe(false);

    // Menu starts hidden and contains all 4 actions with preserved data-action="export-urdf"
    const menu = rootEl.querySelector<HTMLElement>('[data-export-menu="true"]')!;
    expect(menu).not.toBeNull();
    expect(menu.getAttribute('role')).toBe('menu');
    expect(menu.hidden).toBe(true);

    const pyItem = menu.querySelector<HTMLButtonElement>('[data-action="export-python"]')!;
    const urdfItem = menu.querySelector<HTMLButtonElement>('[data-action="export-urdf"]')!;
    const jsonItem = menu.querySelector<HTMLButtonElement>('[data-action="export-json"]')!;
    const widgetItem = menu.querySelector<HTMLButtonElement>('[data-action="export-widget"]')!;
    expect(pyItem.textContent).toContain('Copy as Python');
    expect(urdfItem.textContent).toContain('Export URDF');
    expect(jsonItem.textContent).toContain('Export .rig.json');
    expect(widgetItem.textContent).toContain('Embed Widget');

    // Open menu on click
    exportTrigger.click();
    expect(menu.hidden).toBe(false);
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('true');

    // Close menu on Escape
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('false');

    // Open menu again, then close on outside click
    exportTrigger.click();
    expect(menu.hidden).toBe(false);
    document.body.click();
    expect(menu.hidden).toBe(true);
    expect(exportTrigger.getAttribute('aria-expanded')).toBe('false');

    // Clicking each menu action closes the menu and opens the right modal
    const actions: Array<{ btn: HTMLButtonElement; modal: string }> = [
      { btn: pyItem, modal: 'python' },
      { btn: urdfItem, modal: 'urdf' },
      { btn: jsonItem, modal: 'export' },
      { btn: widgetItem, modal: 'widget' },
    ];
    for (const { btn, modal } of actions) {
      exportTrigger.click();
      expect(menu.hidden).toBe(false);
      btn.click();
      expect(menu.hidden).toBe(true);
      expect(rootEl.querySelector(`[data-modal="${modal}"]`)).not.toBeNull();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(rootEl.querySelector(`[data-modal="${modal}"]`)).toBeNull();
    }

    app.destroy();
  });

  it('opens live Widget Preview modal, updates HTML snippet on control changes, copies HTML, and disposes viewer cleanly', async () => {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    const destroySpy = vi.spyOn(RibcageRigViewer.prototype, 'destroy');

    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: FIXTURE_SPEC,
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    // Open Embed Widget… modal from Export menu
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!.click();
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-widget"]')!.click();
    await flushAsync();

    const modal = rootEl.querySelector<HTMLElement>('[data-modal="widget"]')!;
    expect(modal).not.toBeNull();

    const previewHost = modal.querySelector<HTMLElement>('[data-widget-preview-host="true"]')!;
    expect(previewHost.querySelector('.ribcage-rig-viewer')).not.toBeNull();

    const snippetEl = modal.querySelector<HTMLElement>('[data-widget-snippet="true"]')!;
    expect(snippetEl.textContent).toBe(
      `<div class="ribcage-rig-viewer" data-spec="${defaultSpecUrlForRig(FIXTURE_SPEC.name)}"></div>`,
    );

    const destroyCountBefore = destroySpy.mock.calls.length;

    // Toggle data-minimal -> updates chrome checkboxes to false and remounts (disposing prior viewer)
    const minimalCheckbox = modal.querySelector<HTMLInputElement>('[data-widget-attr="data-minimal"]')!;
    const toolbarCheckbox = modal.querySelector<HTMLInputElement>('[data-widget-attr="data-toolbar"]')!;
    const viewcubeCheckbox = modal.querySelector<HTMLInputElement>('[data-widget-attr="data-viewcube"]')!;
    expect(toolbarCheckbox.checked).toBe(true);
    expect(viewcubeCheckbox.checked).toBe(true);

    minimalCheckbox.checked = true;
    minimalCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(toolbarCheckbox.checked).toBe(false);
    expect(viewcubeCheckbox.checked).toBe(false);
    expect(snippetEl.textContent).toContain('data-minimal="true"');
    expect(snippetEl.textContent).not.toContain('data-toolbar');
    expect(destroySpy.mock.calls.length).toBeGreaterThan(destroyCountBefore);

    // Override data-toolbar back to true under minimal -> emits data-toolbar="true"
    toolbarCheckbox.checked = true;
    toolbarCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(snippetEl.textContent).toContain('data-toolbar="true"');

    // Change data-render to wireframe and data-camera-view to top
    const renderSelect = modal.querySelector<HTMLSelectElement>('[data-widget-attr="data-render"]')!;
    renderSelect.value = 'wireframe';
    renderSelect.dispatchEvent(new Event('change', { bubbles: true }));

    const viewSelect = modal.querySelector<HTMLSelectElement>('[data-widget-attr="data-camera-view"]')!;
    viewSelect.value = 'top';
    viewSelect.dispatchEvent(new Event('change', { bubbles: true }));

    expect(snippetEl.textContent).toContain('data-render="wireframe"');
    expect(snippetEl.textContent).toContain('data-camera-view="top"');

    // Copy HTML writes live snippet to clipboard
    const copyBtn = modal.querySelector<HTMLButtonElement>('[data-action="widget-copy-html"]')!;
    copyBtn.click();
    await flushAsync();
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrite.mock.calls[0]?.[0]).toBe(snippetEl.textContent);

    // Reset Defaults restores clean minimal snippet
    modal.querySelector<HTMLButtonElement>('[data-action="widget-reset"]')!.click();
    expect(minimalCheckbox.checked).toBe(false);
    expect(toolbarCheckbox.checked).toBe(true);
    expect(renderSelect.value).toBe('shaded');
    expect(snippetEl.textContent).toBe(
      `<div class="ribcage-rig-viewer" data-spec="${defaultSpecUrlForRig(FIXTURE_SPEC.name)}"></div>`,
    );

    // Closing via Escape disposes active RibcageRigViewer cleanly
    const countBeforeEsc = destroySpy.mock.calls.length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(rootEl.querySelector('[data-modal="widget"]')).toBeNull();
    expect(destroySpy.mock.calls.length).toBe(countBeforeEsc + 1);

    // Reopen and close via backdrop click -> also disposes cleanly
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!.click();
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-widget"]')!.click();
    await flushAsync();
    const countBeforeBackdrop = destroySpy.mock.calls.length;
    const backdrop = rootEl.querySelector<HTMLElement>('.studio-modal-backdrop')!;
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(rootEl.querySelector('[data-modal="widget"]')).toBeNull();
    expect(destroySpy.mock.calls.length).toBe(countBeforeBackdrop + 1);

    app.destroy();
  });

  it('wraps axes legend, viewport bar, and ViewCube in a non-overlapping top flex overlay', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: FIXTURE_SPEC,
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    const topOverlay = rootEl.querySelector<HTMLElement>('.studio-viewport-top-overlay')!;
    expect(topOverlay).not.toBeNull();
    const topHud = topOverlay.querySelector<HTMLElement>('.studio-viewport-top-hud')!;
    expect(topHud).not.toBeNull();
    expect(topHud.querySelector('.studio-viewport-axes-legend')).not.toBeNull();
    expect(topHud.querySelector('.studio-viewport-bar')).not.toBeNull();
    const viewCubeSlot = topOverlay.querySelector<HTMLElement>('.studio-viewport-viewcube-slot')!;
    expect(viewCubeSlot).not.toBeNull();
    expect(viewCubeSlot.querySelector('.studio-view-cube')).not.toBeNull();

    const studioCss = fs.readFileSync(path.resolve(__dirname, '../src/studio/studio.css'), 'utf-8');
    expect(studioCss).toMatch(
      /\.studio-viewport-top-hud\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*justify-content:\s*space-between;/,
    );
    expect(studioCss).toMatch(/\.studio-viewport-top-overlay\s*\{[^}]*pointer-events:\s*none;/);
    expect(studioCss).toMatch(/\.studio-viewport-control\s*\{[^}]*pointer-events:\s*auto;/);

    app.destroy();
  });

  it('opens Export Python modal defaulting to Class mode, switches between Class and Script, updates hint/line count, and copies active mode', async () => {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });

    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTheme: 'dark',
      initialSpec: FIXTURE_SPEC,
      fetchImpl: createMockStudioFetch(),
    });
    await flushAsync();

    // Open Copy as Python modal from Export menu
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-menu"]')!.click();
    rootEl.querySelector<HTMLButtonElement>('[data-action="export-python"]')!.click();

    const modal = rootEl.querySelector<HTMLElement>('[data-modal="python"]')!;
    expect(modal).not.toBeNull();

    const toggleGroup = modal.querySelector<HTMLElement>('[data-python-mode-toggle="true"]')!;
    expect(toggleGroup).not.toBeNull();
    const classBtn = toggleGroup.querySelector<HTMLButtonElement>('[data-python-mode="class"]')!;
    const scriptBtn = toggleGroup.querySelector<HTMLButtonElement>('[data-python-mode="script"]')!;
    const area = modal.querySelector<HTMLTextAreaElement>('.studio-code-area')!;
    const hint = modal.querySelector<HTMLElement>('.studio-modal-hint')!;
    const meta = modal.querySelector<HTMLElement>('.studio-modal-foot .studio-section-meta')!;
    const copyBtn = modal.querySelector<HTMLButtonElement>('[data-action="python-copy"]')!;

    // Defaults to Class mode
    expect(classBtn.getAttribute('aria-pressed')).toBe('true');
    expect(classBtn.classList.contains('is-active')).toBe(true);
    expect(scriptBtn.getAttribute('aria-pressed')).toBe('false');
    expect(scriptBtn.classList.contains('is-active')).toBe(false);
    expect(area.value).toContain('@rc.rig(');
    expect(area.value).toContain('class ');
    expect(hint.textContent).toContain('@rc.rig');
    const classCode = area.value;
    expect(meta.textContent).toContain(`${classCode.split('\n').length - 1} lines`);
    expect(meta.textContent).toContain('class');

    // Copy Python copies Class mode code
    copyBtn.click();
    await flushAsync();
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrite.mock.calls[0]?.[0]).toBe(classCode);

    // Switch to Script mode
    scriptBtn.click();
    expect(scriptBtn.getAttribute('aria-pressed')).toBe('true');
    expect(scriptBtn.classList.contains('is-active')).toBe(true);
    expect(classBtn.getAttribute('aria-pressed')).toBe('false');
    expect(classBtn.classList.contains('is-active')).toBe(false);
    const scriptCode = area.value;
    expect(scriptCode).not.toBe(classCode);
    expect(scriptCode).not.toContain('@rc.rig(');
    expect(scriptCode).toContain('rig = ');
    expect(hint.textContent).toContain('Rig.to_python_code()');
    expect(meta.textContent).toContain(`${scriptCode.split('\n').length - 1} lines`);
    expect(meta.textContent).toContain('script');

    // Copy Python copies Script mode code
    copyBtn.click();
    await flushAsync();
    expect(clipboardWrite).toHaveBeenCalledTimes(2);
    expect(clipboardWrite.mock.calls[1]?.[0]).toBe(scriptCode);

    // Switch back to Class mode
    classBtn.click();
    expect(classBtn.getAttribute('aria-pressed')).toBe('true');
    expect(area.value).toBe(classCode);
    expect(hint.textContent).toContain('@rc.rig');
    expect(meta.textContent).toContain(`${classCode.split('\n').length - 1} lines`);

    copyBtn.click();
    await flushAsync();
    expect(clipboardWrite).toHaveBeenCalledTimes(3);
    expect(clipboardWrite.mock.calls[2]?.[0]).toBe(classCode);

    app.destroy();
  });
});
