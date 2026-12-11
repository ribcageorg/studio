import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RibcageTerminal,
  RibcageWidgets,
  ansi256ToColor,
  ansiColorToCss,
  getInstance,
  mountAll,
  parseAnsiSgr,
  renderAnsiToFragment,
  stripAnsi,
  unmount,
} from '../src/embed/index';
import { isWidgetMounted } from '../src/shared/dom';

function flushMutations(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('parseAnsiSgr and stripAnsi', () => {
  it('parses basic attributes, combined SGR params, and individual/full resets', () => {
    const input =
      '\x1b[1;2;3;4;7mALL\x1b[22mNO_INT\x1b[23mNO_IT\x1b[24mNO_UL\x1b[27mPLAIN\x1b[1;31mRED\x1b[39mDEF_FG\x1b[42mBG\x1b[49mDEF_BG\x1b[mRST';
    const spans = parseAnsiSgr(input);

    expect(spans.map((s) => s.text)).toEqual([
      'ALL',
      'NO_INT',
      'NO_IT',
      'NO_UL',
      'PLAIN',
      'RED',
      'DEF_FG',
      'BG',
      'DEF_BG',
      'RST',
    ]);

    expect(spans[0]!.style).toEqual({
      fg: null,
      bg: null,
      bold: true,
      dim: true,
      italic: true,
      underline: true,
      inverse: true,
    });
    expect(spans[1]!.style.bold).toBe(false);
    expect(spans[1]!.style.dim).toBe(false);
    expect(spans[1]!.style.italic).toBe(true);
    expect(spans[2]!.style.italic).toBe(false);
    expect(spans[2]!.style.underline).toBe(true);
    expect(spans[3]!.style.underline).toBe(false);
    expect(spans[3]!.style.inverse).toBe(true);
    expect(spans[4]!.style.inverse).toBe(false);

    expect(spans[5]!.style.bold).toBe(true);
    expect(spans[5]!.style.fg).toEqual({ kind: 'ansi16', index: 1 });
    expect(spans[6]!.style.fg).toBeNull();
    expect(spans[6]!.style.bold).toBe(true);
    expect(spans[7]!.style.bg).toEqual({ kind: 'ansi16', index: 2 });
    expect(spans[8]!.style.bg).toBeNull();
    expect(spans[9]!.style).toEqual({
      fg: null,
      bg: null,
      bold: false,
      dim: false,
      italic: false,
      underline: false,
      inverse: false,
    });
  });

  it('maps 16-color standard & bright fg/bg codes to scoped CSS variables', () => {
    const spans = parseAnsiSgr(
      '\x1b[30;40mA\x1b[37;47mB\x1b[90;100mC\x1b[97;107mD\x1b[0m',
    );
    expect(spans).toHaveLength(4);
    expect(ansiColorToCss(spans[0]!.style.fg!)).toBe('var(--rc-term-ansi-0)');
    expect(ansiColorToCss(spans[0]!.style.bg!)).toBe('var(--rc-term-ansi-0)');
    expect(ansiColorToCss(spans[1]!.style.fg!)).toBe('var(--rc-term-ansi-7)');
    expect(ansiColorToCss(spans[1]!.style.bg!)).toBe('var(--rc-term-ansi-7)');
    expect(ansiColorToCss(spans[2]!.style.fg!)).toBe('var(--rc-term-ansi-8)');
    expect(ansiColorToCss(spans[2]!.style.bg!)).toBe('var(--rc-term-ansi-8)');
    expect(ansiColorToCss(spans[3]!.style.fg!)).toBe('var(--rc-term-ansi-15)');
    expect(ansiColorToCss(spans[3]!.style.bg!)).toBe('var(--rc-term-ansi-15)');
  });

  it('parses 256-color indices (0-15 themed, 16-231 cube, 232-255 grayscale)', () => {
    const spans = parseAnsiSgr(
      '\x1b[38;5;6;48;5;14mT16\x1b[38;5;196;48;5;21mCUBE\x1b[38;5;232;48;5;255mGRAY\x1b[38;5;999mIGN',
    );

    expect(ansiColorToCss(spans[0]!.style.fg!)).toBe('var(--rc-term-ansi-6)');
    expect(ansiColorToCss(spans[0]!.style.bg!)).toBe('var(--rc-term-ansi-14)');

    // 196 = 16 + 5*36 + 0*6 + 0 -> rgb(255, 0, 0); 21 = 16 + 0*36 + 0*6 + 5 -> rgb(0, 0, 255)
    expect(spans[1]!.style.fg).toEqual({ kind: 'rgb', r: 255, g: 0, b: 0 });
    expect(spans[1]!.style.bg).toEqual({ kind: 'rgb', r: 0, g: 0, b: 255 });
    expect(ansiColorToCss(spans[1]!.style.fg!)).toBe('rgb(255, 0, 0)');
    expect(ansiColorToCss(spans[1]!.style.bg!)).toBe('rgb(0, 0, 255)');

    // 232 -> 8, 255 -> 8 + 23*10 = 238
    expect(spans[2]!.style.fg).toEqual({ kind: 'rgb', r: 8, g: 8, b: 8 });
    expect(spans[2]!.style.bg).toEqual({ kind: 'rgb', r: 238, g: 238, b: 238 });
    // Invalid 999 ignored, so style stays identical and text merges into span[2]
    expect(spans[2]!.text).toBe('GRAYIGN');
    expect(ansi256ToColor(-1)).toBeNull();
    expect(ansi256ToColor(256)).toBeNull();
  });

  it('parses 24-bit truecolor (semicolon and colon forms) and clamps channels to 0..255', () => {
    const spans = parseAnsiSgr(
      '\x1b[38;2;255;107;53;48;2;300;0;999mSEMI\x1b[38:2::45:212:191;48:5:240mCOLON\x1b[38:2:10:20:30mSHORT',
    );
    expect(spans).toHaveLength(3);
    expect(spans[0]!.style.fg).toEqual({ kind: 'rgb', r: 255, g: 107, b: 53 });
    expect(spans[0]!.style.bg).toEqual({ kind: 'rgb', r: 255, g: 0, b: 255 });

    expect(spans[1]!.style.fg).toEqual({ kind: 'rgb', r: 45, g: 212, b: 191 });
    expect(spans[1]!.style.bg).toEqual({ kind: 'rgb', r: 88, g: 88, b: 88 });

    expect(spans[2]!.style.fg).toEqual({ kind: 'rgb', r: 10, g: 20, b: 30 });
  });

  it('handles malformed, non-SGR CSI, OSC, partial escapes, and CRLF cleanly', () => {
    const input =
      'line1\r\n\x1b[2K\x1b[?25l\x1b]8;;https://ribcage.dev\x07link\x1b]8;;\x07\x1b[38;2;12m\x1b[31\nline3\x1b[32mok\x1b[31';
    const spans = parseAnsiSgr(input);
    expect(spans.map((s) => s.text).join('')).toBe('line1\nlink\nline3ok');
    expect(spans[spans.length - 1]!.style.fg).toEqual({ kind: 'ansi16', index: 2 });

    expect(stripAnsi(input)).toBe('line1\nlink\nline3ok');
  });

  it('strips ANSI cleanly while preserving Unicode box-drawing characters and line breaks', () => {
    const tree = [
      '\x1b[1;38;2;255;107;53mgo2_mid360\x1b[0m \x1b[90m(unitree_go2)\x1b[0m',
      '\x1b[90m├─\x1b[0m \x1b[35mbase_link\x1b[0m \x1b[90m──▶\x1b[0m \x1b[36mlidar_front\x1b[0m',
      '\x1b[90m└─\x1b[0m \x1b[32m●\x1b[0m \x1b[1mmujoco\x1b[0m \x1b[33m[ready]\x1b[0m',
    ].join('\r\n');

    expect(stripAnsi(tree)).toBe(
      ['go2_mid360 (unitree_go2)', '├─ base_link ──▶ lidar_front', '└─ ● mujoco [ready]'].join(
        '\n',
      ),
    );
  });

  it('renders HTML-like payloads strictly as text nodes (zero XSS injection) and swaps inverse styles', () => {
    const payload =
      '\x1b[31m<script>alert(1)</script><img src=x onerror=alert(2)>\x1b[7;36mINV\x1b[0m';
    const host = document.createElement('code');
    host.appendChild(renderAnsiToFragment(payload));

    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toBe('<script>alert(1)</script><img src=x onerror=alert(2)>INV');

    const spans = host.querySelectorAll<HTMLSpanElement>('span.rc-term-span');
    expect(spans).toHaveLength(2);
    expect(spans[0]!.style.color).toBe('var(--rc-term-ansi-1)');
    expect(spans[1]!.classList.contains('is-inverse')).toBe(true);
    expect(spans[1]!.style.color).toBe('var(--rc-term-bg)');
    expect(spans[1]!.style.backgroundColor).toBe('var(--rc-term-ansi-6)');
  });
});

describe('RibcageTerminal widget and mountAll()', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.body.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-theme');
    document.body.classList.remove('dark', 'light');
    document.documentElement.classList.remove('dark', 'light');
    vi.restoreAllMocks();
  });

  it('mounts .ribcage-terminal from inline <script type="text/plain"> and inline <pre>', () => {
    document.body.innerHTML = `
      <div class="ribcage-terminal" id="t-script" data-title="Rig Tree" data-command="$ python -c 'print(rig)'" data-theme="dark">
        <script type="text/plain">
\x1b[1;36mgo2\x1b[0m
├─ \x1b[35mhead_cam\x1b[0m
</script>
      </div>
      <div class="ribcage-terminal" id="t-pre">
        <pre>\x1b[32mOK\x1b[0m ready</pre>
      </div>
    `;

    const mounted = mountAll(document.body);
    expect(mounted).toHaveLength(2);
    expect(mounted[0]).toBeInstanceOf(RibcageTerminal);
    expect(mounted[1]).toBeInstanceOf(RibcageTerminal);

    const scriptEl = document.getElementById('t-script')!;
    expect(isWidgetMounted(scriptEl)).toBe(true);
    expect(getInstance(scriptEl)).toBe(mounted[0]);
    expect(scriptEl.querySelector('.rc-term-title')?.textContent).toBe('Rig Tree');
    expect(scriptEl.querySelector('.rc-term-command')?.textContent).toBe(
      "$ python -c 'print(rig)'",
    );
    expect(scriptEl.classList.contains('is-compact')).toBe(false);
    expect(scriptEl.querySelector('.rc-term-code')?.textContent).toBe('go2\n├─ head_cam');

    const preEl = document.getElementById('t-pre')!;
    expect(preEl.classList.contains('is-compact')).toBe(true);
    expect(preEl.querySelector('.rc-term-code')?.textContent).toBe('OK ready');

    // Idempotent second mountAll() call
    expect(mountAll(document.body)).toEqual([]);

    unmount(scriptEl);
    unmount(preEl);
    expect(isWidgetMounted(scriptEl)).toBe(false);
    expect(getInstance(scriptEl)).toBeUndefined();
  });

  it('auto-upgrades Markdown <pre><code class="language-ansi"> and Zensical/Pygments wrappers idempotently', () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `
      <pre><code class="language-ansi">\x1b[1;32mPASS\x1b[0m standard fence\n</code></pre>
      <div class="language-ansi highlight">
        <span class="filename">print(graph)</span>
        <pre><span></span><code>\x1b[36mcamera\x1b[0m ──▶ \x1b[33mplanner\x1b[0m\n</code></pre>
      </div>
      <div class="highlight language-ansi" data-command="$ ribcage inspect">
        <pre><code>\\x1b[35mliteral_escaped\\x1b[0m\n</code></pre>
      </div>
    `;
    document.body.appendChild(wrapper);

    const mounted = mountAll(wrapper);
    expect(mounted).toHaveLength(3);

    const terminals = wrapper.querySelectorAll<HTMLElement>('.ribcage-terminal');
    expect(terminals).toHaveLength(3);
    expect(wrapper.querySelectorAll('.language-ansi')).toHaveLength(0);

    expect(terminals[0]!.classList.contains('is-compact')).toBe(true);
    expect(terminals[0]!.querySelector('.rc-term-code')?.textContent).toBe('PASS standard fence');
    expect(
      terminals[0]!.querySelector<HTMLSpanElement>('span.rc-term-span.is-bold')?.style.color,
    ).toBe('var(--rc-term-ansi-2)');

    expect(terminals[1]!.querySelector('.rc-term-title')?.textContent).toBe('print(graph)');
    expect(terminals[1]!.querySelector('.rc-term-code')?.textContent).toBe('camera ──▶ planner');

    expect(terminals[2]!.querySelector('.rc-term-command')?.textContent).toBe('$ ribcage inspect');
    expect(terminals[2]!.querySelector('.rc-term-code')?.textContent).toBe('literal_escaped');
    expect(terminals[2]!.querySelector<HTMLSpanElement>('span.rc-term-span')?.style.color).toBe(
      'var(--rc-term-ansi-5)',
    );

    // Calling mountAll again must not double-mount
    expect(mountAll(wrapper)).toEqual([]);
  });

  it('loads ANSI output via data-src fetch with loading and error states', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const el = document.createElement('div');
    el.className = 'ribcage-terminal';
    el.setAttribute('data-src', '/fixtures/rig.ansi');
    document.body.appendChild(el);

    const [instance] = mountAll(document.body);
    expect(fetchMock).toHaveBeenCalledWith('/fixtures/rig.ansi');

    const statusEl = el.querySelector<HTMLElement>('.rc-term-status')!;
    const bodyEl = el.querySelector<HTMLElement>('.rc-term-body')!;
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toContain('Loading');
    expect(bodyEl.hidden).toBe(true);

    resolveFetch(new Response('\x1b[32mLoaded\x1b[0m OK', { status: 200 }));
    await flushMutations();

    expect(statusEl.hidden).toBe(true);
    expect(bodyEl.hidden).toBe(false);
    expect(el.querySelector('.rc-term-code')?.textContent).toBe('Loaded OK');
    expect((instance as RibcageTerminal).getPlainText()).toBe('Loaded OK');

    // Error state on failed fetch
    fetchMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await (instance as RibcageTerminal).loadSrc('/fixtures/missing.ansi');
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.classList.contains('is-error')).toBe(true);
    expect(statusEl.textContent).toContain('404');

    (instance as RibcageTerminal).destroy();
  });

  it('copies stripAnsi plain text to clipboard and displays Copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const el = document.createElement('div');
    document.body.appendChild(el);
    const term = new RibcageTerminal(el, {
      content: '\x1b[1;36mrig\x1b[0m\n├─ \x1b[35mimu\x1b[0m',
      title: 'Rig',
    });

    const copyBtn = el.querySelector<HTMLButtonElement>('.rc-term-copy')!;
    expect(copyBtn.textContent).toBe('Copy');

    copyBtn.click();
    await flushMutations();

    expect(writeText).toHaveBeenCalledWith('rig\n├─ imu');
    expect(copyBtn.textContent).toBe('Copied');
    expect(copyBtn.classList.contains('is-active')).toBe(true);

    term.destroy();
  });

  it('auto-detects and syncs host theme (data-md-color-scheme, .dark/.light) while respecting pinned themes', async () => {
    document.body.setAttribute('data-md-color-scheme', 'slate');

    const autoEl = document.createElement('div');
    autoEl.setAttribute('data-theme', 'auto');
    const pinnedEl = document.createElement('div');
    pinnedEl.setAttribute('data-theme', 'dark');
    document.body.append(autoEl, pinnedEl);

    const onThemeChange = vi.fn();
    const autoTerm = new RibcageTerminal(autoEl, { content: 'auto', onThemeChange });
    const pinnedTerm = new RibcageTerminal(pinnedEl, { content: 'pinned' });

    expect(autoTerm.getTheme()).toBe('dark');
    expect(autoEl.getAttribute('data-theme')).toBe('dark');
    expect(pinnedTerm.getTheme()).toBe('dark');

    // Switch Zensical scheme to light
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushMutations();

    expect(autoTerm.getTheme()).toBe('light');
    expect(autoEl.getAttribute('data-theme')).toBe('light');
    expect(onThemeChange).toHaveBeenCalledWith('light');
    // Pinned dark terminal remains dark
    expect(pinnedTerm.getTheme()).toBe('dark');

    // Remove Zensical scheme and test `.dark` class fallback
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.classList.add('dark');
    await flushMutations();

    expect(autoTerm.getTheme()).toBe('dark');

    // Programmatic setContent & destroy
    autoTerm.setContent('\x1b[31m<script>x</script>\x1b[0m');
    expect(autoTerm.getContent()).toBe('\x1b[31m<script>x</script>\x1b[0m');
    expect(autoTerm.getPlainText()).toBe('<script>x</script>');
    expect(autoEl.querySelector('script')).toBeNull();

    autoTerm.destroy();
    pinnedTerm.destroy();
    expect(isWidgetMounted(autoEl)).toBe(false);
    expect(autoEl.children.length).toBe(0);
  });

  it('re-exports RibcageTerminal, parseAnsiSgr, and stripAnsi on RibcageWidgets', () => {
    expect(RibcageWidgets.RibcageTerminal).toBe(RibcageTerminal);
    expect(RibcageWidgets.parseAnsiSgr).toBe(parseAnsiSgr);
    expect(RibcageWidgets.stripAnsi).toBe(stripAnsi);
  });

  it('respects prefers-color-scheme in auto mode, data-unescape="false", and setTitle/setCommand', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: light)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    try {
      const container = document.createElement('div');
      container.innerHTML = `
        <div class="highlight">
          <pre><code class="language-ansi" data-unescape="false">literal \\x1b[31mkept\\x1b[0m</code></pre>
        </div>
      `;
      document.body.appendChild(container);

      const mounted = mountAll(container);
      expect(mounted).toHaveLength(1);
      const term = mounted[0] as RibcageTerminal;
      expect(term.getTheme()).toBe('light');
      expect(term.getPlainText()).toBe('literal \\x1b[31mkept\\x1b[0m');
      expect(term.container.classList.contains('is-compact')).toBe(true);

      term.setTitle('Demo');
      expect(term.container.classList.contains('is-compact')).toBe(false);
      expect(term.container.querySelector('.rc-term-title')?.textContent).toBe('Demo');

      term.setCommand('$ ribcage run');
      expect(term.container.querySelector('.rc-term-command')?.textContent).toBe('$ ribcage run');
      expect(term.container.querySelector<HTMLElement>('.rc-term-sep')?.hidden).toBe(false);

      term.setTitle(null);
      term.setCommand(null);
      expect(term.container.classList.contains('is-compact')).toBe(true);

      term.destroy();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
