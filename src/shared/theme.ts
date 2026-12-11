import type { ThemeMode } from '../spec/types';
import rawTokens from './tokens.json';

export type Layer1TokenKey =
  | 'bg0'
  | 'bg1'
  | 'bg2'
  | 'bg3'
  | 'border1'
  | 'border2'
  | 'border3'
  | 'text1'
  | 'text2'
  | 'text3'
  | 'accent1'
  | 'tint1'
  | 'accent2'
  | 'tint2'
  | 'accent3'
  | 'tint3'
  | 'accent4'
  | 'tint4'
  | 'accent5'
  | 'tint5'
  | 'accent6'
  | 'tint6';

export type AxisKey = 'x' | 'y' | 'z';
export type SemanticKey = 'rig' | 'primary' | 'out' | 'in' | 'tf' | 'ok' | 'danger';

export interface ThemeTokenSet {
  scheme: string;
  tokens: Record<Layer1TokenKey, string>;
  axes: Record<AxisKey, string>;
  data: readonly string[];
}

export interface SemanticTokenEntry {
  token: Layer1TokenKey;
  tint?: Layer1TokenKey;
  role: string;
}

export interface DesignTokensDocument {
  $comment?: string;
  schema_version: string;
  themes: Record<ThemeMode, ThemeTokenSet>;
  semantic: Record<SemanticKey, SemanticTokenEntry>;
}

export const DESIGN_TOKENS: DesignTokensDocument = rawTokens as DesignTokensDocument;

export const LAYER1_TOKEN_KEYS: readonly Layer1TokenKey[] = [
  'bg0',
  'bg1',
  'bg2',
  'bg3',
  'border1',
  'border2',
  'border3',
  'text1',
  'text2',
  'text3',
  'accent1',
  'tint1',
  'accent2',
  'tint2',
  'accent3',
  'tint3',
  'accent4',
  'tint4',
  'accent5',
  'tint5',
  'accent6',
  'tint6',
];

export const AXIS_KEYS: readonly AxisKey[] = ['x', 'y', 'z'];
export const DATA_PALETTE_SIZE = 12;
export const SEMANTIC_KEYS: readonly SemanticKey[] = [
  'rig',
  'primary',
  'out',
  'in',
  'tf',
  'ok',
  'danger',
];

export interface ThemePalette {
  theme: ThemeMode;
  scheme: string;

  // Layer 1 CSS tokens
  bg0: string;
  bg1: string;
  bg2: string;
  bg3: string;
  border1: string;
  border2: string;
  border3: string;
  text1: string;
  text2: string;
  text3: string;
  accent1: string;
  tint1: string;
  accent2: string;
  tint2: string;
  accent3: string;
  tint3: string;
  accent4: string;
  tint4: string;
  accent5: string;
  tint5: string;
  accent6: string;
  tint6: string;

  // Layer 1 numeric hex (for Three.js)
  bg0Hex: number;
  bg1Hex: number;
  bg2Hex: number;
  bg3Hex: number;
  border1Hex: number;
  border2Hex: number;
  border3Hex: number;
  text1Hex: number;
  text2Hex: number;
  text3Hex: number;
  accent1Hex: number;
  tint1Hex: number;
  accent2Hex: number;
  tint2Hex: number;
  accent3Hex: number;
  tint3Hex: number;
  accent4Hex: number;
  tint4Hex: number;
  accent5Hex: number;
  tint5Hex: number;
  accent6Hex: number;
  tint6Hex: number;

  // ROS 3D axes
  axes: Record<AxisKey, string>;
  axesHex: Record<AxisKey, number>;

  // Categorical data palette (12 colors, --rc-data-0..--rc-data-11)
  data: readonly string[];
  dataHex: readonly number[];

  // Layer 2 semantic aliases (resolved via tokens.json semantic map)
  rig: string;
  rigHex: number;
  primary: string;
  primaryHex: number;
  primaryTint: string;
  primaryTintHex: number;
  out: string;
  outHex: number;
  outTint: string;
  outTintHex: number;
  in: string;
  inHex: number;
  inTint: string;
  inTintHex: number;
  tf: string;
  tfHex: number;
  tfTint: string;
  tfTintHex: number;
  ok: string;
  okHex: number;
  okTint: string;
  okTintHex: number;
  danger: string;
  dangerHex: number;
  dangerTint: string;
  dangerTintHex: number;

  // Convenience / backwards-compatible fields derived strictly from Layer 1 & 2
  bgHex: number;
  bgCss: string;
  inkHex: number;
  inkCss: string;
  dimInkHex: number;
  tealHex: number;
  tealCss: string;
  amberHex: number;
  amberCss: string;
  guideHex: number;
}

export function parseHexColor(hex: string): number {
  const normalized = hex.startsWith('#') ? hex.slice(1) : hex;
  return Number.parseInt(normalized, 16);
}

function buildPalette(mode: ThemeMode): ThemePalette {
  const themeEntry = DESIGN_TOKENS.themes[mode];
  const t = themeEntry.tokens;
  const a = themeEntry.axes;
  const sem = DESIGN_TOKENS.semantic;

  const resolveToken = (key: SemanticKey): string => t[sem[key].token];
  const resolveTint = (key: Exclude<SemanticKey, 'rig'>): string => {
    const tintKey = sem[key].tint;
    return tintKey ? t[tintKey] : t[sem[key].token];
  };

  const rig = resolveToken('rig');
  const primary = resolveToken('primary');
  const primaryTint = resolveTint('primary');
  const out = resolveToken('out');
  const outTint = resolveTint('out');
  const inColor = resolveToken('in');
  const inTint = resolveTint('in');
  const tf = resolveToken('tf');
  const tfTint = resolveTint('tf');
  const ok = resolveToken('ok');
  const okTint = resolveTint('ok');
  const danger = resolveToken('danger');
  const dangerTint = resolveTint('danger');

  const bg0Hex = parseHexColor(t.bg0);
  const rigHex = parseHexColor(rig);
  const outHex = parseHexColor(out);
  const inHex = parseHexColor(inColor);
  const tfHex = parseHexColor(tf);
  const data = Object.freeze([...themeEntry.data]);
  const dataHex = Object.freeze(data.map((hex) => parseHexColor(hex)));

  return {
    theme: mode,
    scheme: themeEntry.scheme,

    bg0: t.bg0,
    bg1: t.bg1,
    bg2: t.bg2,
    bg3: t.bg3,
    border1: t.border1,
    border2: t.border2,
    border3: t.border3,
    text1: t.text1,
    text2: t.text2,
    text3: t.text3,
    accent1: t.accent1,
    tint1: t.tint1,
    accent2: t.accent2,
    tint2: t.tint2,
    accent3: t.accent3,
    tint3: t.tint3,
    accent4: t.accent4,
    tint4: t.tint4,
    accent5: t.accent5,
    tint5: t.tint5,
    accent6: t.accent6,
    tint6: t.tint6,

    bg0Hex,
    bg1Hex: parseHexColor(t.bg1),
    bg2Hex: parseHexColor(t.bg2),
    bg3Hex: parseHexColor(t.bg3),
    border1Hex: parseHexColor(t.border1),
    border2Hex: parseHexColor(t.border2),
    border3Hex: parseHexColor(t.border3),
    text1Hex: parseHexColor(t.text1),
    text2Hex: parseHexColor(t.text2),
    text3Hex: parseHexColor(t.text3),
    accent1Hex: parseHexColor(t.accent1),
    tint1Hex: parseHexColor(t.tint1),
    accent2Hex: parseHexColor(t.accent2),
    tint2Hex: parseHexColor(t.tint2),
    accent3Hex: parseHexColor(t.accent3),
    tint3Hex: parseHexColor(t.tint3),
    accent4Hex: parseHexColor(t.accent4),
    tint4Hex: parseHexColor(t.tint4),
    accent5Hex: parseHexColor(t.accent5),
    tint5Hex: parseHexColor(t.tint5),
    accent6Hex: parseHexColor(t.accent6),
    tint6Hex: parseHexColor(t.tint6),

    axes: { x: a.x, y: a.y, z: a.z },
    axesHex: {
      x: parseHexColor(a.x),
      y: parseHexColor(a.y),
      z: parseHexColor(a.z),
    },
    data,
    dataHex,

    rig,
    rigHex,
    primary,
    primaryHex: parseHexColor(primary),
    primaryTint,
    primaryTintHex: parseHexColor(primaryTint),
    out,
    outHex,
    outTint,
    outTintHex: parseHexColor(outTint),
    in: inColor,
    inHex,
    inTint,
    inTintHex: parseHexColor(inTint),
    tf,
    tfHex,
    tfTint,
    tfTintHex: parseHexColor(tfTint),
    ok,
    okHex: parseHexColor(ok),
    okTint,
    okTintHex: parseHexColor(okTint),
    danger,
    dangerHex: parseHexColor(danger),
    dangerTint,
    dangerTintHex: parseHexColor(dangerTint),

    bgHex: bg0Hex,
    bgCss: t.bg0,
    inkHex: rigHex,
    inkCss: rig,
    dimInkHex: parseHexColor(t.text3),
    tealHex: outHex,
    tealCss: out,
    amberHex: inHex,
    amberCss: inColor,
    guideHex: tfHex,
  };
}

const DARK_PALETTE: ThemePalette = buildPalette('dark');
const LIGHT_PALETTE: ThemePalette = buildPalette('light');

export function getThemePalette(theme: ThemeMode): ThemePalette {
  return theme === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
}

export function getThemeCssVariables(theme: ThemeMode): Record<string, string> {
  const themeEntry = DESIGN_TOKENS.themes[theme];
  const vars: Record<string, string> = {};
  for (const key of LAYER1_TOKEN_KEYS) {
    vars[`--rc-${key}`] = themeEntry.tokens[key];
  }
  for (const axis of AXIS_KEYS) {
    vars[`--rc-axis-${axis}`] = themeEntry.axes[axis];
  }
  for (let i = 0; i < themeEntry.data.length; i += 1) {
    const val = themeEntry.data[i];
    if (val !== undefined) {
      vars[`--rc-data-${i}`] = val;
    }
  }
  for (const alias of SEMANTIC_KEYS) {
    const spec = DESIGN_TOKENS.semantic[alias];
    vars[`--rc-${alias}`] = themeEntry.tokens[spec.token];
    if (spec.tint) {
      vars[`--rc-${alias}-tint`] = themeEntry.tokens[spec.tint];
    }
  }
  return vars;
}

/**
 * Injects canonical 2-layer `--rc-*` custom properties onto an element root
 * directly from `tokens.json` so standalone apps and embedded widgets always
 * stay in exact sync with the canonical token schema.
 */
export function applyThemeTokens(el: HTMLElement | null | undefined, theme: ThemeMode): ThemePalette {
  const palette = getThemePalette(theme);
  if (el?.style) {
    const vars = getThemeCssVariables(theme);
    for (const [prop, value] of Object.entries(vars)) {
      el.style.setProperty(prop, value);
    }
  }
  return palette;
}

/**
 * Clears inline `--rc-*` properties previously stamped onto a widget root so
 * host-provided `tokens.css` rules remain authoritative.
 */
export function clearThemeTokens(el: HTMLElement | null | undefined): void {
  if (!el?.style) return;
  const vars = getThemeCssVariables('dark');
  for (const prop of Object.keys(vars)) {
    el.style.removeProperty(prop);
  }
}

function readHostThemeMode(): ThemeMode | null {
  const mdTheme = readMdColorScheme();
  if (mdTheme) return mdTheme;
  if (typeof document !== 'undefined') {
    const docTheme =
      document.documentElement?.getAttribute('data-theme')?.trim().toLowerCase() ??
      document.body?.getAttribute('data-theme')?.trim().toLowerCase();
    if (docTheme === 'dark' || docTheme === 'light') {
      return docTheme;
    }
  }
  return null;
}

function hasHostCssTokens(el: HTMLElement | null | undefined): boolean {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  const candidates: Array<HTMLElement | null | undefined> = [
    el.parentElement,
    document.body,
    document.documentElement,
  ];
  for (const target of candidates) {
    if (!target || target === el) continue;
    try {
      if (window.getComputedStyle(target).getPropertyValue('--rc-bg0').trim().length > 0) {
        return true;
      }
    } catch {
      // Ignore environments where getComputedStyle cannot inspect a node
    }
  }
  return false;
}

/**
 * Applies `--rc-*` custom properties to an embedded widget root while keeping
 * host-provided `tokens.css` authoritative whenever the host defines `--rc-*`
 * tokens matching the widget's active theme.
 */
export function applyWidgetThemeTokens(
  el: HTMLElement | null | undefined,
  theme: ThemeMode,
): ThemePalette {
  const hostTheme = readHostThemeMode();
  if (hasHostCssTokens(el) && (hostTheme === null || hostTheme === theme)) {
    clearThemeTokens(el);
    return getThemePalette(theme);
  }
  return applyThemeTokens(el, theme);
}

export function mapMdColorSchemeToTheme(scheme: string | null | undefined): ThemeMode | null {
  if (!scheme) return null;
  const normalized = scheme.trim().toLowerCase();
  if (normalized === 'slate' || normalized === 'dark') return 'dark';
  if (normalized === 'default' || normalized === 'light') return 'light';
  return null;
}

export function readMdColorScheme(): ThemeMode | null {
  if (typeof document === 'undefined') return null;
  const bodyScheme = document.body?.getAttribute('data-md-color-scheme');
  const fromBody = mapMdColorSchemeToTheme(bodyScheme);
  if (fromBody) return fromBody;
  const htmlScheme = document.documentElement?.getAttribute('data-md-color-scheme');
  return mapMdColorSchemeToTheme(htmlScheme);
}

export function resolveInitialTheme(
  explicit?: ThemeMode,
  container?: HTMLElement,
): ThemeMode {
  if (explicit === 'dark' || explicit === 'light') {
    return explicit;
  }
  const attr = container?.getAttribute('data-theme')?.trim().toLowerCase();
  if (attr === 'dark' || attr === 'light') {
    return attr;
  }
  const mdTheme = readMdColorScheme();
  if (mdTheme) {
    return mdTheme;
  }
  if (typeof document !== 'undefined') {
    const docTheme =
      document.documentElement?.getAttribute('data-theme')?.trim().toLowerCase() ??
      document.body?.getAttribute('data-theme')?.trim().toLowerCase();
    if (docTheme === 'dark' || docTheme === 'light') {
      return docTheme;
    }
  }
  return 'dark';
}

/**
 * Watches Zensical / Material for MkDocs `[data-md-color-scheme]` attribute
 * changes on `document.body` and `document.documentElement`.
 */
export function observeHostColorScheme(
  onThemeChange: (theme: ThemeMode) => void,
): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {};
  }

  let lastEmitted: ThemeMode | null = readMdColorScheme();
  const handleMutation = () => {
    const detected = readMdColorScheme();
    if (detected && detected !== lastEmitted) {
      lastEmitted = detected;
      onThemeChange(detected);
    }
  };

  const observer = new MutationObserver(handleMutation);
  const config: MutationObserverInit = {
    attributes: true,
    attributeFilter: ['data-md-color-scheme'],
  };

  if (document.documentElement) {
    observer.observe(document.documentElement, config);
  }
  if (document.body) {
    observer.observe(document.body, config);
  }

  return () => observer.disconnect();
}
