/**
 * Pure, XSS-safe ANSI SGR parser and stripper for RibcageTerminal.
 *
 * - Supports SGR reset (`0`/empty), bold (`1`), dim (`2`), italic (`3`),
 *   underline (`4`), inverse (`7`), and attribute resets (`22`, `23`, `24`,
 *   `27`, `39`, `49`).
 * - Maps 16 standard & bright ANSI colors (`30-37`, `40-47`, `90-97`,
 *   `100-107`, and 256-color indices `0-15`) to scoped `--rc-term-ansi-0..15`
 *   CSS custom properties derived from Ribcage's canonical design tokens.
 * - Computes 256-color cube (`16-231`), 24-step grayscale (`232-255`), and
 *   24-bit truecolor (`38;2;r;g;b` / `48;2;r;g;b`, including colon-separated
 *   ITU T.416 subparameters) as clamped `rgb(r, g, b)` strings.
 * - Gracefully ignores/strips non-SGR CSI, OSC, 2-byte ESC, malformed, and
 *   truncated escape sequences.
 * - Never injects raw HTML; DOM rendering uses `document.createTextNode`.
 */

export type AnsiNamedColorIndex =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15;

export type AnsiColor =
  | { readonly kind: 'ansi16'; readonly index: AnsiNamedColorIndex }
  | { readonly kind: 'rgb'; readonly r: number; readonly g: number; readonly b: number };

export interface AnsiStyle {
  readonly fg: AnsiColor | null;
  readonly bg: AnsiColor | null;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly inverse: boolean;
}

export interface AnsiSpan {
  readonly text: string;
  readonly style: AnsiStyle;
}

interface MutableAnsiStyle {
  fg: AnsiColor | null;
  bg: AnsiColor | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;
const ESC_CODE = 0x1b;
const CSI_C1_CODE = 0x9b;
const BEL_CODE = 0x07;

function createDefaultStyle(): MutableAnsiStyle {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
  };
}

function cloneStyle(style: MutableAnsiStyle): AnsiStyle {
  return {
    fg: style.fg,
    bg: style.bg,
    bold: style.bold,
    dim: style.dim,
    italic: style.italic,
    underline: style.underline,
    inverse: style.inverse,
  };
}

function colorsEqual(a: AnsiColor | null, b: AnsiColor | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'ansi16' && b.kind === 'ansi16') {
    return a.index === b.index;
  }
  if (a.kind === 'rgb' && b.kind === 'rgb') {
    return a.r === b.r && a.g === b.g && a.b === b.b;
  }
  return false;
}

function stylesEqual(a: AnsiStyle, b: AnsiStyle): boolean {
  return (
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse &&
    colorsEqual(a.fg, b.fg) &&
    colorsEqual(a.bg, b.bg)
  );
}

export function isDefaultAnsiStyle(style: AnsiStyle): boolean {
  return (
    style.fg === null &&
    style.bg === null &&
    !style.bold &&
    !style.dim &&
    !style.italic &&
    !style.underline &&
    !style.inverse
  );
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const int = Math.trunc(value);
  if (int <= 0) return 0;
  if (int >= 255) return 255;
  return int;
}

function parseStrictNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || raw.length === 0) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (ch < 0x30 || ch > 0x39) return null;
  }
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) ? num : null;
}

export function ansi256ToColor(index: number): AnsiColor | null {
  if (!Number.isInteger(index) || index < 0 || index > 255) {
    return null;
  }
  if (index <= 15) {
    return { kind: 'ansi16', index: index as AnsiNamedColorIndex };
  }
  if (index <= 231) {
    const offset = index - 16;
    const rIdx = Math.floor(offset / 36);
    const gIdx = Math.floor((offset % 36) / 6);
    const bIdx = offset % 6;
    return {
      kind: 'rgb',
      r: CUBE_LEVELS[rIdx]!,
      g: CUBE_LEVELS[gIdx]!,
      b: CUBE_LEVELS[bIdx]!,
    };
  }
  const v = 8 + (index - 232) * 10;
  return { kind: 'rgb', r: v, g: v, b: v };
}

export function ansiColorToCss(color: AnsiColor): string {
  if (color.kind === 'ansi16') {
    return `var(--rc-term-ansi-${color.index})`;
  }
  return `rgb(${clampByte(color.r)}, ${clampByte(color.g)}, ${clampByte(color.b)})`;
}

function parseColonExtendedColor(subparts: string[]): AnsiColor | null {
  // subparts[0] is '38' or '48'
  const mode = parseStrictNonNegativeInt(subparts[1]);
  if (mode === 5) {
    const idx = parseStrictNonNegativeInt(subparts[2]);
    return idx === null ? null : ansi256ToColor(idx);
  }
  if (mode === 2) {
    // Support both ITU T.416 `38:2:<colorspace>:r:g:b` (len >= 6)
    // and common shorthand `38:2:r:g:b` (len === 5).
    const offset = subparts.length >= 6 ? 3 : 2;
    const r = parseStrictNonNegativeInt(subparts[offset]);
    const g = parseStrictNonNegativeInt(subparts[offset + 1]);
    const b = parseStrictNonNegativeInt(subparts[offset + 2]);
    if (r === null || g === null || b === null) return null;
    return { kind: 'rgb', r: clampByte(r), g: clampByte(g), b: clampByte(b) };
  }
  return null;
}

function resetStyle(style: MutableAnsiStyle): void {
  style.fg = null;
  style.bg = null;
  style.bold = false;
  style.dim = false;
  style.italic = false;
  style.underline = false;
  style.inverse = false;
}

function applySgrParams(params: string, style: MutableAnsiStyle): void {
  if (params.length === 0) {
    resetStyle(style);
    return;
  }

  // Only digits, semicolons, and colons are valid SGR parameters.
  for (let i = 0; i < params.length; i += 1) {
    const ch = params.charCodeAt(i);
    const isDigit = ch >= 0x30 && ch <= 0x39;
    if (!isDigit && ch !== 0x3b && ch !== 0x3a) {
      return;
    }
  }

  const tokens = params.split(';');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length === 0) {
      resetStyle(style);
      continue;
    }

    if (token.includes(':')) {
      const subparts = token.split(':');
      const head = parseStrictNonNegativeInt(subparts[0]);
      if (head === 38 || head === 48) {
        const parsed = parseColonExtendedColor(subparts);
        if (parsed) {
          if (head === 38) style.fg = parsed;
          else style.bg = parsed;
        }
      } else if (head === 4) {
        // Underline style subparameter (`4:0` off, `4:1..5` on)
        const mode = parseStrictNonNegativeInt(subparts[1]);
        if (mode === 0) style.underline = false;
        else if (mode !== null && mode >= 1 && mode <= 5) style.underline = true;
      }
      continue;
    }

    const code = parseStrictNonNegativeInt(token);
    if (code === null) continue;

    if (code === 0) {
      resetStyle(style);
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 3) {
      style.italic = true;
    } else if (code === 4) {
      style.underline = true;
    } else if (code === 7) {
      style.inverse = true;
    } else if (code === 22) {
      style.bold = false;
      style.dim = false;
    } else if (code === 23) {
      style.italic = false;
    } else if (code === 24) {
      style.underline = false;
    } else if (code === 27) {
      style.inverse = false;
    } else if (code >= 30 && code <= 37) {
      style.fg = { kind: 'ansi16', index: (code - 30) as AnsiNamedColorIndex };
    } else if (code === 39) {
      style.fg = null;
    } else if (code >= 40 && code <= 47) {
      style.bg = { kind: 'ansi16', index: (code - 40) as AnsiNamedColorIndex };
    } else if (code === 49) {
      style.bg = null;
    } else if (code >= 90 && code <= 97) {
      style.fg = { kind: 'ansi16', index: (code - 90 + 8) as AnsiNamedColorIndex };
    } else if (code >= 100 && code <= 107) {
      style.bg = { kind: 'ansi16', index: (code - 100 + 8) as AnsiNamedColorIndex };
    } else if (code === 38 || code === 48) {
      const mode = parseStrictNonNegativeInt(tokens[i + 1]);
      if (mode === 5) {
        if (i + 2 < tokens.length) {
          const idx = parseStrictNonNegativeInt(tokens[i + 2]);
          const parsed = idx === null ? null : ansi256ToColor(idx);
          if (parsed) {
            if (code === 38) style.fg = parsed;
            else style.bg = parsed;
          }
          i += 2;
        } else {
          // Truncated `38;5`
          i = tokens.length;
        }
      } else if (mode === 2) {
        if (i + 4 < tokens.length) {
          const r = parseStrictNonNegativeInt(tokens[i + 2]);
          const g = parseStrictNonNegativeInt(tokens[i + 3]);
          const b = parseStrictNonNegativeInt(tokens[i + 4]);
          if (r !== null && g !== null && b !== null) {
            const color: AnsiColor = {
              kind: 'rgb',
              r: clampByte(r),
              g: clampByte(g),
              b: clampByte(b),
            };
            if (code === 38) style.fg = color;
            else style.bg = color;
          }
          i += 4;
        } else {
          // Truncated `38;2;...`
          i = tokens.length;
        }
      }
    }
  }
}

interface EscapeScanResult {
  readonly nextIndex: number;
  readonly sgrParams: string | null;
}

function scanCsi(input: string, paramStart: number): EscapeScanResult {
  const len = input.length;
  let j = paramStart;

  // Parameter bytes: 0x30..0x3F (`0-9:;<=>?`)
  while (j < len) {
    const ch = input.charCodeAt(j);
    if (ch >= 0x30 && ch <= 0x3f) {
      j += 1;
    } else {
      break;
    }
  }
  const paramEnd = j;

  // Intermediate bytes: 0x20..0x2F
  while (j < len) {
    const ch = input.charCodeAt(j);
    if (ch >= 0x20 && ch <= 0x2f) {
      j += 1;
    } else {
      break;
    }
  }
  const hasIntermediates = j > paramEnd;

  // Final byte: 0x40..0x7E
  if (j < len) {
    const finalCh = input.charCodeAt(j);
    if (finalCh >= 0x40 && finalCh <= 0x7e) {
      const isSgr = finalCh === 0x6d && !hasIntermediates; // 'm'
      return {
        nextIndex: j + 1,
        sgrParams: isSgr ? input.slice(paramStart, paramEnd) : null,
      };
    }
  }

  // Malformed or truncated CSI: discard collected prefix without consuming invalid byte
  return {
    nextIndex: j,
    sgrParams: null,
  };
}

function scanOsc(input: string, contentStart: number): number {
  const len = input.length;
  let j = contentStart;
  while (j < len) {
    const ch = input.charCodeAt(j);
    if (ch === BEL_CODE) {
      return j + 1;
    }
    if (ch === ESC_CODE && j + 1 < len && input.charCodeAt(j + 1) === 0x5c) {
      // ST: ESC \
      return j + 2;
    }
    j += 1;
  }
  // Unterminated OSC at end of input
  return len;
}

function scanEscape(input: string, start: number): EscapeScanResult {
  const len = input.length;
  const first = input.charCodeAt(start);

  if (first === CSI_C1_CODE) {
    return scanCsi(input, start + 1);
  }

  // ESC at very end of input -> strip
  if (start + 1 >= len) {
    return { nextIndex: len, sgrParams: null };
  }

  const next = input.charCodeAt(start + 1);
  if (next === 0x5b) {
    // ESC [ -> CSI
    return scanCsi(input, start + 2);
  }
  if (next === 0x5d) {
    // ESC ] -> OSC
    return { nextIndex: scanOsc(input, start + 2), sgrParams: null };
  }
  if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
    // Character set designation: ESC ( X, etc.
    return { nextIndex: Math.min(len, start + 3), sgrParams: null };
  }
  if (next >= 0x40 && next <= 0x7e) {
    // Standard 2-byte ESC sequence
    return { nextIndex: start + 2, sgrParams: null };
  }
  // Lone/malformed ESC: discard ESC only
  return { nextIndex: start + 1, sgrParams: null };
}

function normalizeLineEndings(input: string): string {
  return input.includes('\r') ? input.replace(/\r\n?/g, '\n') : input;
}

/**
 * Parses ANSI SGR escape sequences into structured styled text spans.
 * Adjacent text runs with identical styles are merged.
 */
export function parseAnsiSgr(input: string): AnsiSpan[] {
  if (!input) return [];
  const normalized = normalizeLineEndings(input);
  const len = normalized.length;
  const style = createDefaultStyle();
  const spans: AnsiSpan[] = [];

  let textStart = 0;
  let i = 0;

  const pushText = (chunk: string) => {
    if (chunk.length === 0) return;
    const snapshot = cloneStyle(style);
    const prev = spans[spans.length - 1];
    if (prev && stylesEqual(prev.style, snapshot)) {
      spans[spans.length - 1] = { text: prev.text + chunk, style: prev.style };
    } else {
      spans.push({ text: chunk, style: snapshot });
    }
  };

  while (i < len) {
    const ch = normalized.charCodeAt(i);
    if (ch === ESC_CODE || ch === CSI_C1_CODE) {
      if (i > textStart) {
        pushText(normalized.slice(textStart, i));
      }
      const scanned = scanEscape(normalized, i);
      if (scanned.sgrParams !== null) {
        applySgrParams(scanned.sgrParams, style);
      }
      i = scanned.nextIndex;
      textStart = i;
    } else {
      i += 1;
    }
  }

  if (textStart < len) {
    pushText(normalized.slice(textStart));
  }

  return spans;
}

/**
 * Strips ANSI SGR, CSI, OSC, and malformed escape sequences, returning clean
 * plain text suitable for clipboard copy while preserving line breaks and
 * Unicode characters.
 */
export function stripAnsi(input: string): string {
  if (!input) return '';
  const normalized = normalizeLineEndings(input);
  const len = normalized.length;
  let out = '';
  let textStart = 0;
  let i = 0;

  while (i < len) {
    const ch = normalized.charCodeAt(i);
    if (ch === ESC_CODE || ch === CSI_C1_CODE) {
      if (i > textStart) {
        out += normalized.slice(textStart, i);
      }
      const scanned = scanEscape(normalized, i);
      i = scanned.nextIndex;
      textStart = i;
    } else {
      i += 1;
    }
  }

  if (textStart < len) {
    out += normalized.slice(textStart);
  }
  return out;
}

/**
 * Renders parsed ANSI spans into a DocumentFragment using strictly safe DOM
 * APIs (`createElement`, `createTextNode`) with zero raw `innerHTML`.
 */
export function renderAnsiToFragment(input: string, doc: Document = document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  const spans = parseAnsiSgr(input);

  for (const span of spans) {
    const { style, text } = span;
    if (isDefaultAnsiStyle(style)) {
      fragment.appendChild(doc.createTextNode(text));
      continue;
    }

    const el = doc.createElement('span');
    const classes = ['rc-term-span'];
    if (style.bold) classes.push('is-bold');
    if (style.dim) classes.push('is-dim');
    if (style.italic) classes.push('is-italic');
    if (style.underline) classes.push('is-underline');
    if (style.inverse) classes.push('is-inverse');
    el.className = classes.join(' ');

    if (style.inverse) {
      el.style.color = style.bg ? ansiColorToCss(style.bg) : 'var(--rc-term-bg)';
      el.style.backgroundColor = style.fg ? ansiColorToCss(style.fg) : 'var(--rc-term-fg)';
    } else {
      if (style.fg) {
        el.style.color = ansiColorToCss(style.fg);
      }
      if (style.bg) {
        el.style.backgroundColor = ansiColorToCss(style.bg);
      }
    }

    el.appendChild(doc.createTextNode(text));
    fragment.appendChild(el);
  }

  return fragment;
}
