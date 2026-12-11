import { describe, expect, it } from 'vitest';
import {
  DATA_PALETTE_SIZE,
  colorForKey,
  colorForKeyHex,
  colorForKeyRgba,
  fnv1a32,
  getDataPalette,
} from '../src/shared/colors';
import {
  DATA_PALETTE_SIZE as EMBED_DATA_PALETTE_SIZE,
  RibcageWidgets,
  colorForKey as embedColorForKey,
  colorForKeyHex as embedColorForKeyHex,
  colorForKeyRgba as embedColorForKeyRgba,
  fnv1a32 as embedFnv1a32,
  getDataPalette as embedGetDataPalette,
} from '../src/embed/index';

const DARK_PALETTE = [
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
] as const;

const LIGHT_PALETTE = [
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
] as const;

describe('shared 12-color data palette & deterministic colorForKey()', () => {
  it('exposes the canonical 12-color dark and light palettes', () => {
    expect(DATA_PALETTE_SIZE).toBe(12);
    expect(getDataPalette()).toEqual(DARK_PALETTE);
    expect(getDataPalette('dark')).toEqual(DARK_PALETTE);
    expect(getDataPalette('light')).toEqual(LIGHT_PALETTE);
  });

  it('matches exact cross-language FNV-1a 32-bit hashes and dark palette parity vectors', () => {
    const vectors: Array<[string, number, number, string]> = [
      ['target', 0x32608848, 0, '#2dd4bf'],
      ['trail', 0x76556943, 3, '#4ade80'],
      ['go2_1', 0xbdeaea27, 3, '#4ade80'],
      ['go2_2', 0xbeeaebba, 2, '#a78bfa'],
      ['lidar', 0x574ddf75, 9, '#a3e635'],
      ['odom', 0xefa1b0fa, 10, '#fb923c'],
      ['camera', 0x9ebe984e, 2, '#a78bfa'],
      ['planner/path', 0x37147f93, 7, '#f87171'],
    ];

    for (const [key, expectedHash, expectedIdx, expectedHex] of vectors) {
      const hash = fnv1a32(key);
      expect(hash).toBe(expectedHash);
      expect(hash % DATA_PALETTE_SIZE).toBe(expectedIdx);
      expect(colorForKey(key)).toBe(expectedHex);
      expect(colorForKey(key, 'dark')).toBe(expectedHex);
    }
  });

  it('hashes empty and multi-byte UTF-8 strings byte-for-byte identically to Python UTF-8 FNV-1a', () => {
    const utf8Vectors: Array<[string, number, number]> = [
      ['', 0x811c9dc5, 1],
      ['café', 0xa82b5049, 1],
      ['ロボット', 0x30bc9b9b, 3],
      ['🤖', 0xaa0df0be, 10],
    ];

    for (const [key, expectedHash, expectedIdx] of utf8Vectors) {
      const hash = fnv1a32(key);
      expect(hash).toBe(expectedHash);
      expect(hash % DATA_PALETTE_SIZE).toBe(expectedIdx);
      expect(colorForKey(key, 'dark')).toBe(DARK_PALETTE[expectedIdx]);
      expect(colorForKey(key, 'light')).toBe(LIGHT_PALETTE[expectedIdx]);
    }
  });

  it('maps keys to the light data palette when theme is light', () => {
    expect(colorForKey('target', 'light')).toBe('#0f766e');
    expect(colorForKey('trail', 'light')).toBe('#15803d');
    expect(colorForKey('go2_2', 'light')).toBe('#6d28d9');
    expect(colorForKey('lidar', 'light')).toBe('#4d7c0f');
    expect(colorForKey('odom', 'light')).toBe('#ea580c');
    expect(colorForKey('planner/path', 'light')).toBe('#dc2626');
  });

  it('indexes deterministically for integers, wrapping, negatives, floats, large ints, and non-finite values', () => {
    for (let i = 0; i < DATA_PALETTE_SIZE; i += 1) {
      expect(colorForKey(i, 'dark')).toBe(DARK_PALETTE[i]);
      expect(colorForKey(i, 'light')).toBe(LIGHT_PALETTE[i]);
      expect(colorForKey(i + DATA_PALETTE_SIZE, 'dark')).toBe(DARK_PALETTE[i]);
      expect(colorForKey(i + DATA_PALETTE_SIZE * 5, 'light')).toBe(LIGHT_PALETTE[i]);
    }

    // Negative integers wrap cleanly into [0, 11]
    expect(colorForKey(-1)).toBe(DARK_PALETTE[11]);
    expect(colorForKey(-12)).toBe(DARK_PALETTE[0]);
    expect(colorForKey(-13)).toBe(DARK_PALETTE[11]);
    expect(colorForKey(-0)).toBe(DARK_PALETTE[0]);

    // Fractional numbers truncate toward zero before modulo
    expect(colorForKey(3.9)).toBe(DARK_PALETTE[3]);
    expect(colorForKey(-1.9)).toBe(DARK_PALETTE[11]);

    // Large safe integers
    expect(colorForKey(Number.MAX_SAFE_INTEGER)).toBe(
      DARK_PALETTE[((Number.MAX_SAFE_INTEGER % 12) + 12) % 12],
    );
    expect(colorForKey(-Number.MAX_SAFE_INTEGER)).toBe(
      DARK_PALETTE[((-Number.MAX_SAFE_INTEGER % 12) + 12) % 12],
    );

    // Non-finite values fall back safely without returning undefined
    expect(colorForKey(Number.NaN)).toBe(DARK_PALETTE[0]);
    expect(colorForKey(Number.POSITIVE_INFINITY)).toBe(DARK_PALETTE[0]);
    expect(colorForKey(Number.NEGATIVE_INFINITY)).toBe(DARK_PALETTE[0]);
  });

  it('returns Three.js numeric hex and normalized RGBA floats matching rc.Color', () => {
    expect(colorForKeyHex('target')).toBe(0x2dd4bf);
    expect(colorForKeyHex('target', 'light')).toBe(0x0f766e);
    expect(colorForKeyHex('trail')).toBe(0x4ade80);
    expect(colorForKeyHex(1)).toBe(0xff6b35);
    expect(colorForKeyHex(-1, 'light')).toBe(0x4f46e5);

    // Default alpha = 1
    expect(colorForKeyRgba('target')).toEqual([0x2d / 255, 0xd4 / 255, 0xbf / 255, 1]);
    // Custom alpha + theme
    expect(colorForKeyRgba('target', 0.4, 'light')).toEqual([
      0x0f / 255,
      0x76 / 255,
      0x6e / 255,
      0.4,
    ]);
    expect(colorForKeyRgba('trail', 0.25, 'dark')).toEqual([
      0x4a / 255,
      0xde / 255,
      0x80 / 255,
      0.25,
    ]);
    // Alpha clamping
    expect(colorForKeyRgba(0, -0.5)[3]).toBe(0);
    expect(colorForKeyRgba(0, 1.5)[3]).toBe(1);
    expect(colorForKeyRgba(0, Number.NaN)[3]).toBe(1);
  });

  it('re-exports data palette helpers from the public embed entrypoint and RibcageWidgets', () => {
    expect(EMBED_DATA_PALETTE_SIZE).toBe(DATA_PALETTE_SIZE);
    expect(embedFnv1a32).toBe(fnv1a32);
    expect(embedGetDataPalette).toBe(getDataPalette);
    expect(embedColorForKey).toBe(colorForKey);
    expect(embedColorForKeyHex).toBe(colorForKeyHex);
    expect(embedColorForKeyRgba).toBe(colorForKeyRgba);

    expect(RibcageWidgets.DATA_PALETTE_SIZE).toBe(DATA_PALETTE_SIZE);
    expect(RibcageWidgets.fnv1a32).toBe(fnv1a32);
    expect(RibcageWidgets.getDataPalette).toBe(getDataPalette);
    expect(RibcageWidgets.colorForKey).toBe(colorForKey);
    expect(RibcageWidgets.colorForKeyHex).toBe(colorForKeyHex);
    expect(RibcageWidgets.colorForKeyRgba).toBe(colorForKeyRgba);
  });
});
