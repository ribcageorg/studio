import type { ThemeMode } from '../spec/types';
import { DATA_PALETTE_SIZE, getThemePalette } from './theme';

export { DATA_PALETTE_SIZE };

const FNV1A_32_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_32_PRIME = 0x01000193;
const UTF8_ENCODER = new TextEncoder();

/**
 * Computes the unsigned 32-bit FNV-1a hash of a string's UTF-8 bytes.
 * Matches Python `fnv1a32` byte-for-byte, including multi-byte UTF-8 sequences.
 */
export function fnv1a32(key: string): number {
  const bytes = UTF8_ENCODER.encode(key);
  let hash = FNV1A_32_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, FNV1A_32_PRIME);
  }
  return hash >>> 0;
}

/**
 * Returns the canonical 12-color Ribcage categorical data palette (`#rrggbb`)
 * for the requested theme mode (defaults to `'dark'`).
 */
export function getDataPalette(theme: ThemeMode = 'dark'): readonly string[] {
  return getThemePalette(theme).data;
}

function resolveDataIndex(key: string | number, length: number): number {
  if (typeof key === 'number') {
    if (!Number.isFinite(key)) {
      return 0;
    }
    return ((Math.trunc(key) % length) + length) % length;
  }
  return fnv1a32(key) % length;
}

/**
 * Deterministically maps a string or numeric key to a CSS `#rrggbb` color from
 * the canonical 12-color Ribcage data palette.
 */
export function colorForKey(key: string | number, theme: ThemeMode = 'dark'): string {
  const palette = getThemePalette(theme).data;
  const idx = resolveDataIndex(key, palette.length);
  return palette[idx]!;
}

/**
 * Deterministically maps a string or numeric key to a 24-bit numeric `0xrrggbb`
 * color (for Three.js materials) from the canonical 12-color Ribcage data palette.
 */
export function colorForKeyHex(key: string | number, theme: ThemeMode = 'dark'): number {
  const paletteHex = getThemePalette(theme).dataHex;
  const idx = resolveDataIndex(key, paletteHex.length);
  return paletteHex[idx]!;
}

/**
 * Deterministically maps a string or numeric key to normalized `[r, g, b, a]`
 * floats in `[0, 1]` matching Python `rc.Color`.
 */
export function colorForKeyRgba(
  key: string | number,
  alpha = 1,
  theme: ThemeMode = 'dark',
): [number, number, number, number] {
  const hex = colorForKeyHex(key, theme);
  const r = ((hex >> 16) & 0xff) / 255;
  const g = ((hex >> 8) & 0xff) / 255;
  const b = (hex & 0xff) / 255;
  const a = Number.isNaN(alpha) ? 1 : Math.min(1, Math.max(0, alpha));
  return [r, g, b, a];
}
