import type { ThemeMode } from '../spec/types';
import { createEl, markWidgetMounted, unmarkWidgetMounted } from '../shared/dom';
import { applyWidgetThemeTokens, readMdColorScheme } from '../shared/theme';
import {
  ansi256ToColor,
  ansiColorToCss,
  isDefaultAnsiStyle,
  parseAnsiSgr,
  renderAnsiToFragment,
  stripAnsi,
  type AnsiColor,
  type AnsiNamedColorIndex,
  type AnsiSpan,
  type AnsiStyle,
} from './ansiSgr';

export type { AnsiColor, AnsiNamedColorIndex, AnsiSpan, AnsiStyle };
export { ansi256ToColor, ansiColorToCss, isDefaultAnsiStyle, parseAnsiSgr, renderAnsiToFragment, stripAnsi };

export type TerminalThemeSetting = ThemeMode | 'auto';

export interface RibcageTerminalOptions {
  /** Raw ANSI text content to render immediately. */
  content?: string;
  /** Optional URL to fetch raw ANSI text from (falls back to `data-src`). */
  src?: string;
  /** Optional title displayed in the subtle header bar (falls back to `data-title`). */
  title?: string;
  /** Optional command label (e.g. `$ ribcage graph ...`, falls back to `data-command`). */
  command?: string;
  /** Theme mode: `'dark'`, `'light'`, or `'auto'` (default `'auto'`, falls back to `data-theme`). */
  theme?: TerminalThemeSetting;
  /**
   * Whether to decode literal `\x1b[...m` / `\033[...m` / `\u001b[...m` sequences
   * when reading DOM-embedded text that contains no raw ESC (`0x1b`) bytes.
   * Defaults to `true` for DOM-extracted content unless `data-unescape="false"`.
   */
  unescapeLiteralEscapes?: boolean;
  /** Optional callback fired whenever the resolved theme changes. */
  onThemeChange?: (theme: ThemeMode) => void;
}

const RAW_ESC_RE = /\x1b|\u009b/;
const LITERAL_SGR_RE = /(?:\\x1b|\\033|\\u001b)(?=\[[0-9;:]*m)/gi;
const COPY_FEEDBACK_MS = 1600;

export function parseTerminalThemeAttribute(
  raw: string | null | undefined,
): TerminalThemeSetting | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'dark' || normalized === 'light' || normalized === 'auto') {
    return normalized;
  }
  return undefined;
}

function detectHostTheme(): ThemeMode {
  const mdTheme = readMdColorScheme();
  if (mdTheme) return mdTheme;

  if (typeof document !== 'undefined') {
    const htmlTheme = document.documentElement?.getAttribute('data-theme')?.trim().toLowerCase();
    if (htmlTheme === 'dark' || htmlTheme === 'light') return htmlTheme;

    const bodyTheme = document.body?.getAttribute('data-theme')?.trim().toLowerCase();
    if (bodyTheme === 'dark' || bodyTheme === 'light') return bodyTheme;

    if (
      document.documentElement?.classList.contains('dark') ||
      document.body?.classList.contains('dark')
    ) {
      return 'dark';
    }
    if (
      document.documentElement?.classList.contains('light') ||
      document.body?.classList.contains('light')
    ) {
      return 'light';
    }
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch {
      // Ignore environments where matchMedia throws
    }
  }

  return 'dark';
}

function observeTerminalHostTheme(onThemeChange: (theme: ThemeMode) => void): () => void {
  if (typeof document === 'undefined') {
    return () => {};
  }

  let lastEmitted: ThemeMode = detectHostTheme();
  const notifyIfChanged = () => {
    const next = detectHostTheme();
    if (next !== lastEmitted) {
      lastEmitted = next;
      onThemeChange(next);
    }
  };

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(notifyIfChanged);
    const config: MutationObserverInit = {
      attributes: true,
      attributeFilter: ['data-md-color-scheme', 'data-theme', 'class'],
    };
    if (document.documentElement) {
      observer.observe(document.documentElement, config);
    }
    if (document.body) {
      observer.observe(document.body, config);
    }
  }

  let mediaQuery: MediaQueryList | null = null;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', notifyIfChanged);
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(notifyIfChanged);
      }
    } catch {
      mediaQuery = null;
    }
  }

  return () => {
    observer?.disconnect();
    observer = null;
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', notifyIfChanged);
      } else if (typeof mediaQuery.removeListener === 'function') {
        mediaQuery.removeListener(notifyIfChanged);
      }
      mediaQuery = null;
    }
  };
}

/**
 * Strips a single outer fence/script newline at start and/or end without
 * altering leading indentation on the first content line.
 */
export function normalizeEmbeddedTerminalText(raw: string): string {
  return raw.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

/**
 * Decodes literal `\x1b[...m`, `\033[...m`, or `\u001b[...m` escape prefixes
 * ONLY when no raw ESC bytes are present, so documentation snippets showing
 * raw ANSI output alongside literal examples are never mangled.
 */
export function decodeLiteralAnsiEscapes(raw: string): string {
  if (!raw || RAW_ESC_RE.test(raw)) {
    return raw;
  }
  return raw.replace(LITERAL_SGR_RE, '\x1b');
}

function readInlineTerminalContent(container: HTMLElement): string | null {
  const script = container.querySelector<HTMLScriptElement>('script[type="text/plain"]');
  if (script && script.textContent !== null) {
    return normalizeEmbeddedTerminalText(script.textContent);
  }
  const code = container.querySelector<HTMLElement>('pre code');
  if (code && code.textContent !== null) {
    return normalizeEmbeddedTerminalText(code.textContent);
  }
  const pre = container.querySelector<HTMLElement>('pre');
  if (pre && pre.textContent !== null) {
    return normalizeEmbeddedTerminalText(pre.textContent);
  }
  const standaloneCode = container.querySelector<HTMLElement>('code');
  if (standaloneCode && standaloneCode.textContent !== null) {
    return normalizeEmbeddedTerminalText(standaloneCode.textContent);
  }
  const text = container.textContent;
  if (text && text.trim().length > 0) {
    return normalizeEmbeddedTerminalText(text);
  }
  return null;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    return ok;
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export class RibcageTerminal {
  public readonly container: HTMLElement;
  private readonly options: RibcageTerminalOptions;
  private themeSetting: TerminalThemeSetting;
  private theme: ThemeMode;
  private title: string | null;
  private command: string | null;
  private rawContent = '';
  private destroyed = false;
  private loadToken = 0;

  private headerEl: HTMLDivElement | null = null;
  private metaEl: HTMLDivElement | null = null;
  private titleEl: HTMLSpanElement | null = null;
  private sepEl: HTMLSpanElement | null = null;
  private commandEl: HTMLSpanElement | null = null;
  private copyBtnEl: HTMLButtonElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private codeEl: HTMLElement | null = null;

  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  private stopThemeObserver: (() => void) | null = null;

  constructor(container: HTMLElement, options: RibcageTerminalOptions = {}) {
    this.container = container;
    this.options = options;

    const inlineContent =
      options.content !== undefined ? options.content : readInlineTerminalContent(container);
    const src = options.src ?? container.getAttribute('data-src')?.trim() ?? undefined;
    const unescapeAttr = container.getAttribute('data-unescape')?.trim().toLowerCase();
    const shouldUnescape =
      options.unescapeLiteralEscapes ?? (unescapeAttr !== 'false' && options.content === undefined);

    this.title =
      (options.title !== undefined ? options.title : container.getAttribute('data-title'))?.trim() ||
      null;
    this.command =
      (options.command !== undefined
        ? options.command
        : container.getAttribute('data-command')
      )?.trim() || null;

    this.themeSetting =
      options.theme ?? parseTerminalThemeAttribute(container.getAttribute('data-theme')) ?? 'auto';
    this.theme = this.themeSetting === 'auto' ? detectHostTheme() : this.themeSetting;

    this.container.classList.add('ribcage-terminal');
    markWidgetMounted(container);

    this.buildDom();
    this.applyThemeState();
    this.syncThemeObserver();

    if (options.content !== undefined) {
      const content = shouldUnescape ? decodeLiteralAnsiEscapes(options.content) : options.content;
      this.applyContent(content);
    } else if (src) {
      void this.loadSrc(src);
    } else if (inlineContent !== null) {
      const content = shouldUnescape ? decodeLiteralAnsiEscapes(inlineContent) : inlineContent;
      this.applyContent(content);
    } else {
      this.applyContent('');
    }
  }

  private buildDom(): void {
    this.container.replaceChildren();

    const header = createEl('div', 'rc-term-header');
    const meta = createEl('div', 'rc-term-meta');
    const titleEl = createEl('span', 'rc-term-title');
    const sepEl = createEl('span', 'rc-term-sep', '·');
    sepEl.setAttribute('aria-hidden', 'true');
    const commandEl = createEl('span', 'rc-term-command');

    meta.append(titleEl, sepEl, commandEl);

    const actions = createEl('div', 'rc-term-actions');
    const copyBtn = createEl('button', 'rc-btn rc-term-copy', 'Copy');
    copyBtn.type = 'button';
    copyBtn.setAttribute('aria-label', 'Copy terminal output');
    copyBtn.addEventListener('click', this.handleCopyClick);
    actions.appendChild(copyBtn);

    header.append(meta, actions);

    const status = createEl('div', 'rc-status-msg rc-term-status');
    status.hidden = true;

    const body = createEl('div', 'rc-term-body');
    const pre = createEl('pre', 'rc-term-pre');
    const code = createEl('code', 'rc-term-code');
    pre.appendChild(code);
    body.appendChild(pre);

    this.container.append(header, status, body);

    this.headerEl = header;
    this.metaEl = meta;
    this.titleEl = titleEl;
    this.sepEl = sepEl;
    this.commandEl = commandEl;
    this.copyBtnEl = copyBtn;
    this.statusEl = status;
    this.bodyEl = body;
    this.codeEl = code;

    this.updateHeader();
  }

  private updateHeader(): void {
    const hasTitle = Boolean(this.title);
    const hasCommand = Boolean(this.command);
    const isCompact = !hasTitle && !hasCommand;

    this.container.classList.toggle('is-compact', isCompact);
    this.headerEl?.classList.toggle('is-compact', isCompact);

    if (this.metaEl) {
      this.metaEl.hidden = isCompact;
    }
    if (this.titleEl) {
      this.titleEl.textContent = this.title ?? '';
      this.titleEl.hidden = !hasTitle;
    }
    if (this.sepEl) {
      this.sepEl.hidden = !(hasTitle && hasCommand);
    }
    if (this.commandEl) {
      this.commandEl.textContent = this.command ?? '';
      this.commandEl.hidden = !hasCommand;
    }
  }

  private setStatus(message: string | null, isError = false): void {
    if (!this.statusEl || !this.bodyEl) return;
    if (message === null) {
      this.statusEl.textContent = '';
      this.statusEl.classList.remove('is-error');
      this.statusEl.hidden = true;
      this.bodyEl.hidden = false;
      return;
    }
    this.statusEl.textContent = message;
    this.statusEl.classList.toggle('is-error', isError);
    this.statusEl.hidden = false;
    this.bodyEl.hidden = true;
  }

  private applyContent(ansiText: string): void {
    this.rawContent = ansiText;
    this.setStatus(null);
    if (this.codeEl) {
      const doc = this.container.ownerDocument ?? document;
      this.codeEl.replaceChildren(renderAnsiToFragment(ansiText, doc));
    }
    if (this.copyBtnEl) {
      this.copyBtnEl.disabled = false;
    }
  }

  private applyThemeState(): void {
    this.container.setAttribute('data-theme', this.theme);
    this.container.setAttribute('data-theme-mode', this.themeSetting);
    applyWidgetThemeTokens(this.container, this.theme);
  }

  private syncThemeObserver(): void {
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;

    if (this.themeSetting !== 'auto') {
      return;
    }

    this.stopThemeObserver = observeTerminalHostTheme((nextTheme) => {
      if (this.destroyed || this.themeSetting !== 'auto' || nextTheme === this.theme) {
        return;
      }
      this.theme = nextTheme;
      this.applyThemeState();
      this.options.onThemeChange?.(nextTheme);
      this.container.dispatchEvent(
        new CustomEvent('ribcage:theme-change', { detail: { theme: nextTheme }, bubbles: true }),
      );
    });
  }

  private readonly handleCopyClick = (): void => {
    void this.copyPlainText();
  };

  public async copyPlainText(): Promise<boolean> {
    if (this.destroyed) return false;
    const plain = stripAnsi(this.rawContent);
    const copied = await copyTextToClipboard(plain);
    if (!this.destroyed && this.copyBtnEl) {
      if (this.copyResetTimer !== null) {
        clearTimeout(this.copyResetTimer);
      }
      this.copyBtnEl.textContent = copied ? 'Copied' : 'Copy failed';
      this.copyBtnEl.classList.toggle('is-active', copied);
      this.copyBtnEl.setAttribute('data-copied', copied ? 'true' : 'false');
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = null;
        if (!this.destroyed && this.copyBtnEl) {
          this.copyBtnEl.textContent = 'Copy';
          this.copyBtnEl.classList.remove('is-active');
          this.copyBtnEl.removeAttribute('data-copied');
        }
      }, COPY_FEEDBACK_MS);
    }
    return copied;
  }

  public setContent(ansiText: string): void {
    if (this.destroyed) return;
    this.loadToken += 1;
    this.applyContent(ansiText);
  }

  public getContent(): string {
    return this.rawContent;
  }

  public getPlainText(): string {
    return stripAnsi(this.rawContent);
  }

  public async loadSrc(url: string): Promise<void> {
    if (this.destroyed) return;
    const token = ++this.loadToken;
    if (this.copyBtnEl) {
      this.copyBtnEl.disabled = true;
    }
    this.setStatus('Loading terminal output…', false);

    try {
      const response = await fetch(url);
      if (this.destroyed || token !== this.loadToken) return;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const text = await response.text();
      if (this.destroyed || token !== this.loadToken) return;
      this.applyContent(text);
    } catch (err) {
      if (this.destroyed || token !== this.loadToken) return;
      const reason = err instanceof Error ? err.message : String(err);
      this.setStatus(`Failed to load terminal output: ${reason}`, true);
    }
  }

  public setTheme(theme: TerminalThemeSetting): void {
    if (this.destroyed) return;
    this.themeSetting = theme;
    const nextResolved: ThemeMode = theme === 'auto' ? detectHostTheme() : theme;
    const changed = nextResolved !== this.theme;
    this.theme = nextResolved;
    this.applyThemeState();
    this.syncThemeObserver();
    if (changed) {
      this.options.onThemeChange?.(nextResolved);
      this.container.dispatchEvent(
        new CustomEvent('ribcage:theme-change', { detail: { theme: nextResolved }, bubbles: true }),
      );
    }
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public setTitle(title: string | null): void {
    if (this.destroyed) return;
    this.title = title?.trim() || null;
    this.updateHeader();
  }

  public setCommand(command: string | null): void {
    if (this.destroyed) return;
    this.command = command?.trim() || null;
    this.updateHeader();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadToken += 1;

    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
    if (this.copyBtnEl) {
      this.copyBtnEl.removeEventListener('click', this.handleCopyClick);
    }
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;

    this.container.replaceChildren();
    this.headerEl = null;
    this.metaEl = null;
    this.titleEl = null;
    this.sepEl = null;
    this.commandEl = null;
    this.copyBtnEl = null;
    this.statusEl = null;
    this.bodyEl = null;
    this.codeEl = null;

    unmarkWidgetMounted(this.container);
  }
}
