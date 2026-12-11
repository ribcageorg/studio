import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AXIS_KEYS,
  DATA_PALETTE_SIZE,
  DESIGN_TOKENS,
  LAYER1_TOKEN_KEYS,
  SEMANTIC_KEYS,
  applyThemeTokens,
  clearThemeTokens,
  getThemeCssVariables,
  getThemePalette,
  mapMdColorSchemeToTheme,
  resolveInitialTheme,
} from '../src/shared/theme';
import { parseRigSpecJson } from '../src/spec/loader';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';

const FIXTURE_SPEC = parseRigSpecJson(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'), 'utf-8'),
);

function flushMutations(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('theme switching & Zensical [data-md-color-scheme] sync', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
  });

  it('maps Material/Zensical color schemes accurately', () => {
    expect(mapMdColorSchemeToTheme('slate')).toBe('dark');
    expect(mapMdColorSchemeToTheme('default')).toBe('light');
    expect(mapMdColorSchemeToTheme('unknown')).toBeNull();

    document.body.setAttribute('data-md-color-scheme', 'default');
    expect(resolveInitialTheme()).toBe('light');

    document.body.setAttribute('data-md-color-scheme', 'slate');
    expect(resolveInitialTheme()).toBe('dark');
  });

  it('syncs RibcageRigViewer when data-md-color-scheme changes', async () => {
    document.body.setAttribute('data-md-color-scheme', 'slate');

    const viewerEl = document.createElement('div');
    document.body.append(viewerEl);

    const viewer = new RibcageRigViewer(viewerEl, { spec: FIXTURE_SPEC });
    await flushMutations();

    expect(viewer.getTheme()).toBe('dark');
    expect(viewerEl.getAttribute('data-theme')).toBe('dark');

    // Simulate Zensical toggling to light ("default")
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushMutations();

    expect(viewer.getTheme()).toBe('light');
    expect(viewerEl.getAttribute('data-theme')).toBe('light');

    // Simulate Zensical toggling back to dark ("slate") on documentElement
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.setAttribute('data-md-color-scheme', 'slate');
    await flushMutations();

    expect(viewer.getTheme()).toBe('dark');

    // Programmatic setTheme() still works independently (e.g. from host page toggle)
    viewer.setTheme('light');
    expect(viewer.getTheme()).toBe('light');
    expect(viewerEl.getAttribute('data-theme')).toBe('light');

    viewer.destroy();
  });

  it('supports viewer explode pin toggle without moving camera on passive hover', async () => {
    const viewerEl = document.createElement('div');
    document.body.appendChild(viewerEl);

    const viewer = new RibcageRigViewer(viewerEl, { spec: FIXTURE_SPEC });
    await flushMutations();

    expect(viewer.isExploded()).toBe(false);
    const anglesBefore = viewer.getOrbitAngles();

    // Passive pointermove should never move the camera
    const canvas = viewerEl.querySelector('canvas')!;
    canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 250, clientY: 180 }));
    expect(viewer.getOrbitAngles()).toEqual(anglesBefore);

    // Clicking EXPLODE button toggles pinned exploded state
    const explodeBtn = viewerEl.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    explodeBtn.click();
    expect(viewer.isExploded()).toBe(true);
    expect(explodeBtn.getAttribute('aria-pressed')).toBe('true');

    viewer.destroy();
  });
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('canonical design/tokens.json (ribcage.theme.v1) 2-layer palette & zero stray hexes', () => {
  it('validates tokens.json schema completeness, Dark/Light key symmetry, and #rrggbb format', () => {
    expect(DESIGN_TOKENS.schema_version).toBe('ribcage.theme.v1');
    expect(Object.keys(DESIGN_TOKENS.themes).sort()).toEqual(['dark', 'light']);
    expect(DESIGN_TOKENS.themes.dark.scheme).toBe('slate');
    expect(DESIGN_TOKENS.themes.light.scheme).toBe('default');

    const hexRe = /^#[0-9a-f]{6}$/;
    const darkKeys = Object.keys(DESIGN_TOKENS.themes.dark.tokens).sort();
    const lightKeys = Object.keys(DESIGN_TOKENS.themes.light.tokens).sort();
    expect(darkKeys).toEqual([...LAYER1_TOKEN_KEYS].sort());
    expect(lightKeys).toEqual(darkKeys);

    for (const mode of ['dark', 'light'] as const) {
      const theme = DESIGN_TOKENS.themes[mode];
      for (const k of LAYER1_TOKEN_KEYS) {
        expect(theme.tokens[k]).toMatch(hexRe);
      }
      expect(Object.keys(theme.axes).sort()).toEqual([...AXIS_KEYS].sort());
      for (const axis of AXIS_KEYS) {
        expect(theme.axes[axis]).toMatch(hexRe);
      }
      expect(Array.isArray(theme.data)).toBe(true);
      expect(theme.data).toHaveLength(DATA_PALETTE_SIZE);
      for (const color of theme.data) {
        expect(color).toMatch(hexRe);
      }
    }

    expect(Object.keys(DESIGN_TOKENS.semantic).sort()).toEqual([...SEMANTIC_KEYS].sort());
    for (const alias of SEMANTIC_KEYS) {
      const spec = DESIGN_TOKENS.semantic[alias];
      expect(LAYER1_TOKEN_KEYS).toContain(spec.token);
      if (spec.tint !== undefined) {
        expect(LAYER1_TOKEN_KEYS).toContain(spec.tint);
      }
    }
  });

  it('derives complete Layer-1 and Layer-2 semantic palettes for Dark and Light modes', () => {
    const dark = getThemePalette('dark');
    const light = getThemePalette('light');

    // Canonical Dark checks
    expect(dark.bg0).toBe('#0c0d0f');
    expect(dark.bg0Hex).toBe(0x0c0d0f);
    expect(dark.rig).toBe('#ecebe6');
    expect(dark.rigHex).toBe(0xecebe6);
    expect(dark.primary).toBe('#ff6b35');
    expect(dark.primaryTint).toBe('#2b1710');
    expect(dark.out).toBe('#2dd4bf');
    expect(dark.outTint).toBe('#0f2624');
    expect(dark.in).toBe('#fbbf24');
    expect(dark.inTint).toBe('#29200e');
    expect(dark.tf).toBe('#a78bfa');
    expect(dark.tfHex).toBe(0xa78bfa);
    expect(dark.tfTint).toBe('#1e1830');
    expect(dark.ok).toBe('#4ade80');
    expect(dark.okHex).toBe(0x4ade80);
    expect(dark.danger).toBe('#f87171');
    expect(dark.dangerHex).toBe(0xf87171);
    expect(dark.axes).toEqual({ x: '#f87171', y: '#4ade80', z: '#60a5fa' });
    expect(dark.axesHex).toEqual({ x: 0xf87171, y: 0x4ade80, z: 0x60a5fa });
    expect(dark.data).toEqual([
      '#2dd4bf',
      '#ff6b35',
      '#a78bfa',
      '#4ade80',
      '#fbbf24',
      '#60a5fa',
      '#f472b6',
      '#f87171',
      '#38bdf8',
      '#a3e635',
      '#fb923c',
      '#818cf8',
    ]);
    expect(dark.dataHex).toEqual([
      0x2dd4bf,
      0xff6b35,
      0xa78bfa,
      0x4ade80,
      0xfbbf24,
      0x60a5fa,
      0xf472b6,
      0xf87171,
      0x38bdf8,
      0xa3e635,
      0xfb923c,
      0x818cf8,
    ]);

    // Canonical Light checks
    expect(light.bg0).toBe('#ffffff');
    expect(light.bg0Hex).toBe(0xffffff);
    expect(light.rig).toBe('#111317');
    expect(light.rigHex).toBe(0x111317);
    expect(light.primary).toBe('#d9480f');
    expect(light.primaryTint).toBe('#fff3ed');
    expect(light.out).toBe('#0f766e');
    expect(light.outTint).toBe('#eefcfa');
    expect(light.in).toBe('#b45309');
    expect(light.inTint).toBe('#fffbeb');
    expect(light.tf).toBe('#6d28d9');
    expect(light.tfHex).toBe(0x6d28d9);
    expect(light.tfTint).toBe('#f5f3ff');
    expect(light.ok).toBe('#15803d');
    expect(light.okHex).toBe(0x15803d);
    expect(light.danger).toBe('#dc2626');
    expect(light.dangerHex).toBe(0xdc2626);
    expect(light.axes).toEqual({ x: '#dc2626', y: '#16a34a', z: '#2563eb' });
    expect(light.axesHex).toEqual({ x: 0xdc2626, y: 0x16a34a, z: 0x2563eb });
    expect(light.data).toEqual([
      '#0f766e',
      '#d9480f',
      '#6d28d9',
      '#15803d',
      '#b45309',
      '#2563eb',
      '#db2777',
      '#dc2626',
      '#0284c7',
      '#4d7c0f',
      '#ea580c',
      '#4f46e5',
    ]);
    expect(light.dataHex).toEqual([
      0x0f766e,
      0xd9480f,
      0x6d28d9,
      0x15803d,
      0xb45309,
      0x2563eb,
      0xdb2777,
      0xdc2626,
      0x0284c7,
      0x4d7c0f,
      0xea580c,
      0x4f46e5,
    ]);
  });

  it('injects all Layer-1, axis, and Layer-2 semantic CSS custom properties onto roots', () => {
    const el = document.createElement('div');
    applyThemeTokens(el, 'dark');

    const darkVars = getThemeCssVariables('dark');
    for (const [prop, value] of Object.entries(darkVars)) {
      expect(el.style.getPropertyValue(prop)).toBe(value);
    }
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#0c0d0f');
    expect(el.style.getPropertyValue('--rc-rig')).toBe('#ecebe6');
    expect(el.style.getPropertyValue('--rc-primary')).toBe('#ff6b35');
    expect(el.style.getPropertyValue('--rc-tf')).toBe('#a78bfa');
    expect(el.style.getPropertyValue('--rc-axis-z')).toBe('#60a5fa');
    for (let i = 0; i < DATA_PALETTE_SIZE; i += 1) {
      expect(el.style.getPropertyValue(`--rc-data-${i}`)).toBe(DESIGN_TOKENS.themes.dark.data[i]);
    }

    applyThemeTokens(el, 'light');
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#ffffff');
    expect(el.style.getPropertyValue('--rc-rig')).toBe('#111317');
    expect(el.style.getPropertyValue('--rc-primary')).toBe('#d9480f');
    expect(el.style.getPropertyValue('--rc-tf')).toBe('#6d28d9');
    expect(el.style.getPropertyValue('--rc-axis-x')).toBe('#dc2626');
    for (let i = 0; i < DATA_PALETTE_SIZE; i += 1) {
      expect(el.style.getPropertyValue(`--rc-data-${i}`)).toBe(DESIGN_TOKENS.themes.light.data[i]);
    }

    clearThemeTokens(el);
    expect(el.style.getPropertyValue('--rc-data-0')).toBe('');
    expect(el.style.getPropertyValue('--rc-data-11')).toBe('');

    // Verify generated src/styles/tokens.css exposes all --rc-data-0..--rc-data-11 tokens
    const tokensCss = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/tokens.css'),
      'utf-8',
    );
    for (let i = 0; i < DATA_PALETTE_SIZE; i += 1) {
      expect(tokensCss).toContain(`--rc-data-${i}: ${DESIGN_TOKENS.themes.dark.data[i]};`);
      expect(tokensCss).toContain(`--rc-data-${i}: ${DESIGN_TOKENS.themes.light.data[i]};`);
    }

    // Widgets also inject CSS custom properties onto their root elements
    const viewerEl = document.createElement('div');
    document.body.appendChild(viewerEl);
    const viewer = new RibcageRigViewer(viewerEl, { spec: FIXTURE_SPEC, theme: 'light' });
    expect(viewerEl.style.getPropertyValue('--rc-primary')).toBe('#d9480f');
    expect(viewerEl.style.getPropertyValue('--rc-out')).toBe('#0f766e');
    expect(viewerEl.style.getPropertyValue('--rc-in')).toBe('#b45309');
    viewer.destroy();
    viewerEl.remove();
  });

  it('contains zero stray hardcoded hex colors in handwritten src/ CSS and TS files', () => {
    const srcDir = path.resolve(__dirname, '../src');
    const files = walkFiles(srcDir);
    const violations: string[] = [];

    // Match CSS hex colors (#abc, #aabbcc, #aabbccdd) and JS 24-bit color literals (0xrrggbb)
    const cssHexRe = /#[0-9a-fA-F]{3,8}\b/g;
    const jsColorHexRe = /\b0x[0-9a-fA-F]{6}\b/g;

    for (const file of files) {
      const rel = path.relative(srcDir, file).replace(/\\/g, '/');
      if (rel === 'shared/tokens.json' || rel === 'styles/tokens.css') {
        continue;
      }
      if (!rel.endsWith('.css') && !rel.endsWith('.ts')) {
        continue;
      }
      const raw = fs.readFileSync(file, 'utf-8');
      // Strip block & line comments so issue numbers like `#363` or `#8042` aren't flagged
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');

      const cssMatches = stripped.match(cssHexRe) ?? [];
      for (const m of cssMatches) {
        violations.push(`${rel}: ${m}`);
      }
      const jsMatches = stripped.match(jsColorHexRe) ?? [];
      for (const m of jsMatches) {
        violations.push(`${rel}: ${m}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
