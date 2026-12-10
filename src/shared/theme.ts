import type { ThemeMode } from '../spec/types';

export interface ThemePalette {
  theme: ThemeMode;
  bgHex: number;
  bgCss: string;
  inkHex: number;
  inkCss: string;
  tealHex: number;
  tealCss: string;
  amberHex: number;
  amberCss: string;
  dimInkHex: number;
  dimTealHex: number;
  guideHex: number;
}

const DARK_PALETTE: ThemePalette = {
  theme: 'dark',
  bgHex: 0x0d0d0d,
  bgCss: '#0d0d0d',
  inkHex: 0xe8e2d4,
  inkCss: '#e8e2d4',
  tealHex: 0x5eead4,
  tealCss: '#5eead4',
  amberHex: 0xfbbf24,
  amberCss: '#fbbf24',
  dimInkHex: 0x55524b,
  dimTealHex: 0x265951,
  guideHex: 0x5eead4,
};

const LIGHT_PALETTE: ThemePalette = {
  theme: 'light',
  bgHex: 0xffffff,
  bgCss: '#ffffff',
  inkHex: 0x141414,
  inkCss: '#141414',
  tealHex: 0x0f766e,
  tealCss: '#0f766e',
  amberHex: 0xb45309,
  amberCss: '#b45309',
  dimInkHex: 0xbcb8b0,
  dimTealHex: 0x8dbab6,
  guideHex: 0x0f766e,
};

export function getThemePalette(theme: ThemeMode): ThemePalette {
  return theme === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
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
