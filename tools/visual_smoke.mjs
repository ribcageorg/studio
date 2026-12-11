#!/usr/bin/env node
/**
 * Reusable headless Snap Chromium visual smoke & idle-rAF verifier for Ribcage Studio.
 *
 * - Zero npm dependencies (uses Node built-in HTTP + WebSocket CDP + Chromium <canvas>).
 * - Stages Chromium --user-data-dir and temp panels under ~/snap/chromium/common/<unique>
 *   for Snap AppArmor compatibility, cleaning up temporary staging files on exit.
 * - Captures multiple labeled views into a single contact-sheet PNG.
 * - Asserts 0 console.error messages, 0 uncaught page errors, and idle rAF === 0.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_VIEWS = [
  { label: 'Default · CAD + Grid (Dark)', path: '/?theme=dark&render=cad&grid=on' },
  { label: 'Light Theme · CAD + Grid', path: '/?theme=light&render=cad&grid=on' },
  { label: 'Shaded Style · Perspective', path: '/?theme=dark&render=shaded&camera=persp' },
  { label: 'Exploded Assembly · TF All', path: '/?theme=dark&render=cad&exploded=1&tf=all' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'application/octet-stream',
  '.urdf': 'application/xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.dae': 'model/vnd.collada+xml',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function printHelp() {
  console.log(`Usage: node tools/visual_smoke.mjs [options]

Headless Snap Chromium visual smoke test for Ribcage Studio.
Captures labeled panels into one contact-sheet PNG and verifies 0 console/page
errors plus 0 idle requestAnimationFrame callbacks after settle.

Options:
  --out <path>           Final contact-sheet PNG path
                         (default: ~/snap/chromium/common/ribcage-visual-smoke-<ts>.png)
  --dir <path>           Static directory to serve (default: ./dist)
  --url <url>            Base URL of an already-running server (skips static server)
  --view <label=path>    Add a panel to capture (repeatable); overrides default 4 views
                         Example: --view "Wireframe=/?render=wireframe&theme=dark"
  --viewport <WxH>       Browser viewport size (default: 1280x720)
  --tile-width <px>      Panel width on contact sheet in px (default: 960)
  --cols <n>             Columns in contact sheet grid (default: 2)
  --settle-ms <ms>       Wait time after rig load before capture/idle check (default: 500)
  --idle-ms <ms>         Idle window for rAF regression check in ms (default: 700)
  --max-idle-raf <n>     Max allowed rAF calls during idle window (default: 0)
  --skip-idle-check      Skip the interactive idle rAF assertion
  --chrome <path>        Chromium binary (default: $CHROME_BIN or /snap/bin/chromium)
  --timeout-ms <ms>      Per-view readiness timeout in ms (default: 30000)
  -h, --help             Show this help message
`);
}

function parsePositiveInt(raw, flagName) {
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flagName} requires a positive integer (got "${raw}")`);
  }
  return n;
}

function parseNonNegativeInt(raw, flagName) {
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${flagName} requires a non-negative integer (got "${raw}")`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    out: null,
    dir: path.join(REPO_ROOT, 'dist'),
    url: null,
    views: [],
    width: 1280,
    height: 720,
    tileWidth: 960,
    cols: 2,
    settleMs: 500,
    idleMs: 700,
    maxIdleRaf: 0,
    skipIdleCheck: false,
    chrome: process.env.CHROME_BIN || '/snap/bin/chromium',
    timeoutMs: 30_000,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    const nextVal = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--out':
        opts.out = path.resolve(nextVal());
        break;
      case '--dir':
        opts.dir = path.resolve(nextVal());
        break;
      case '--url':
        opts.url = nextVal();
        break;
      case '--view': {
        const spec = nextVal();
        const eqIdx = spec.indexOf('=');
        if (eqIdx <= 0) {
          opts.views.push({ label: spec, path: spec });
        } else {
          opts.views.push({
            label: spec.slice(0, eqIdx).trim(),
            path: spec.slice(eqIdx + 1).trim(),
          });
        }
        break;
      }
      case '--viewport': {
        const raw = nextVal();
        const m = /^(\d+)x(\d+)$/i.exec(raw);
        if (!m) {
          throw new Error(`--viewport must be WxH (e.g. 1280x720), got "${raw}"`);
        }
        opts.width = parsePositiveInt(m[1], '--viewport width');
        opts.height = parsePositiveInt(m[2], '--viewport height');
        break;
      }
      case '--tile-width':
        opts.tileWidth = parsePositiveInt(nextVal(), '--tile-width');
        break;
      case '--cols':
        opts.cols = parsePositiveInt(nextVal(), '--cols');
        break;
      case '--settle-ms':
        opts.settleMs = parseNonNegativeInt(nextVal(), '--settle-ms');
        break;
      case '--idle-ms':
        opts.idleMs = parsePositiveInt(nextVal(), '--idle-ms');
        break;
      case '--max-idle-raf':
        opts.maxIdleRaf = parseNonNegativeInt(nextVal(), '--max-idle-raf');
        break;
      case '--skip-idle-check':
        opts.skipIdleCheck = true;
        break;
      case '--chrome':
        opts.chrome = nextVal();
        break;
      case '--timeout-ms':
        opts.timeoutMs = parsePositiveInt(nextVal(), '--timeout-ms');
        break;
      default:
        throw new Error(`Unknown argument: ${arg} (run with --help for usage)`);
    }
  }

  if (opts.views.length === 0) {
    opts.views = DEFAULT_VIEWS.map((v) => ({ ...v }));
  }

  return opts;
}

function getSnapCommonDir() {
  return path.join(os.homedir(), 'snap', 'chromium', 'common');
}

function makeTimestampSlug() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const resolvedRoot = path.resolve(rootDir);
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        let pathname = decodeURIComponent(reqUrl.pathname);
        if (pathname === '/' || pathname.endsWith('/')) {
          pathname += 'index.html';
        }
        const candidate = path.resolve(resolvedRoot, `.${pathname}`);
        if (
          candidate !== resolvedRoot &&
          !candidate.startsWith(`${resolvedRoot}${path.sep}`)
        ) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Forbidden');
          return;
        }
        fs.stat(candidate, (statErr, stats) => {
          if (statErr || !stats.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end(`Not found: ${pathname}`);
            return;
          }
          const ext = path.extname(candidate).toLowerCase();
          const contentType = MIME_TYPES[ext] || 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
          });
          fs.createReadStream(candidate).pipe(res);
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(err));
      }
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral HTTP port'));
        return;
      }
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function launchChromium({ chromeBin, userDataDir, width, height, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-gpu-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ];

    const proc = spawn(chromeBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      reject(
        new Error(
          `Timed out waiting for Chromium DevTools endpoint after ${timeoutMs}ms.\nStderr:\n${stderrBuf}`,
        ),
      );
    }, timeoutMs);

    proc.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch Chromium (${chromeBin}): ${err.message}`));
    });

    proc.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Chromium exited before DevTools became ready (code=${code}, signal=${signal}).\nStderr:\n${stderrBuf}`,
        ),
      );
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S+)/.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          proc,
          browserWsUrl: match[1],
          debugPort: Number.parseInt(match[2], 10),
        });
      }
    });
  });
}

async function resolvePageWsUrl(debugPort, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          return page.webSocketDebuggerUrl;
        }
      }
    } catch {
      // Retry until DevTools HTTP endpoint responds
    }
    await sleep(100);
  }
  throw new Error(`Timed out resolving Chromium page target on port ${debugPort}`);
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener(
        'error',
        (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'connection failed'}`)),
        { once: true },
      );
      ws.addEventListener('close', () => {
        for (const [, entry] of this.pending) {
          entry.reject(new Error('CDP WebSocket closed unexpectedly'));
        }
        this.pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) {
              fn(msg.params || {});
            }
          }
        }
      });
    });
  }

  on(method, handler) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP session is not open (method=${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown evaluation exception';
      throw new Error(`Page evaluate error: ${desc}`);
    }
    return res.result?.value;
  }

  close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRemoteObject(arg) {
  if (!arg) return '';
  if (arg.description) return arg.description;
  if ('value' in arg) return String(arg.value);
  return arg.type || '';
}

function resolveViewUrl(baseUrl, viewPath) {
  if (/^https?:\/\//i.test(viewPath)) {
    return viewPath;
  }
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const normalizedPath = viewPath.startsWith('/') ? viewPath : `/${viewPath}`;
  return `${normalizedBase}${normalizedPath}`;
}

async function waitForStudioReady(cdp, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(() => {
      const app = window.__ribcageStudio;
      const banner = document.querySelector('[data-loading-banner="true"]');
      const bannerVisible = Boolean(banner && banner.classList.contains('is-visible'));
      const canvas = document.querySelector('canvas');
      if (!app) {
        return {
          isStudio: false,
          ready: document.readyState === 'complete',
          hasCanvas: Boolean(canvas),
        };
      }
      const vp = typeof app.getViewport === 'function' ? app.getViewport() : null;
      const spec = vp && typeof vp.getSpec === 'function' ? vp.getSpec() : null;
      return {
        isStudio: true,
        ready: Boolean(spec && !bannerVisible && canvas),
        hasSpec: Boolean(spec),
        bannerVisible,
      };
    })()`);
    if (state && state.ready) {
      return state;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for Studio viewport & initial rig to finish loading (${timeoutMs}ms)`);
}

async function measureIdleRaf(cdp, idleMs) {
  return await cdp.evaluate(
    `(async () => {
      const origRaf = window.requestAnimationFrame.bind(window);
      let scheduled = 0;
      let fired = 0;
      window.requestAnimationFrame = (cb) => {
        scheduled += 1;
        return origRaf((ts) => {
          fired += 1;
          cb(ts);
        });
      };
      try {
        await new Promise((resolve) => setTimeout(resolve, ${JSON.stringify(idleMs)}));
      } finally {
        window.requestAnimationFrame = origRaf;
      }
      return { scheduled, fired, idleMs: ${JSON.stringify(idleMs)} };
    })()`,
    { awaitPromise: true },
  );
}

async function compositeContactSheet(cdp, { panels, viewportWidth, viewportHeight, tileWidth, cols, idleRafSummary, errorCount }) {
  const effectiveCols = Math.max(1, Math.min(cols, panels.length));
  const rows = Math.ceil(panels.length / effectiveCols);
  const tileHeight = Math.round((tileWidth * viewportHeight) / viewportWidth);

  const margin = 20;
  const gap = 16;
  const headerHeight = 52;
  const captionHeight = 32;
  const sheetWidth = margin * 2 + effectiveCols * tileWidth + (effectiveCols - 1) * gap;
  const sheetHeight =
    margin * 2 + headerHeight + rows * (tileHeight + captionHeight) + (rows - 1) * gap;

  const loadPromise = cdp.waitForEvent('Page.loadEventFired', 10_000).catch(() => {});
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await loadPromise;

  const payload = {
    panels: panels.map((p) => ({
      label: p.label,
      path: p.path,
      dataUrl: `data:image/png;base64,${p.pngBase64}`,
    })),
    sheetWidth,
    sheetHeight,
    tileWidth,
    tileHeight,
    effectiveCols,
    margin,
    gap,
    headerHeight,
    captionHeight,
    subtitle: `${panels.length} panels · ${viewportWidth}×${viewportHeight} · ${idleRafSummary} · ${errorCount} errors · ${new Date().toISOString()}`,
  };

  const dataUrl = await cdp.evaluate(
    `(async () => {
      const cfg = ${JSON.stringify(payload)};
      const canvas = document.createElement('canvas');
      canvas.width = cfg.sheetWidth;
      canvas.height = cfg.sheetHeight;
      const ctx = canvas.getContext('2d');

      // Background
      ctx.fillStyle = '#0d1016';
      ctx.fillRect(0, 0, cfg.sheetWidth, cfg.sheetHeight);

      // Header bar
      ctx.fillStyle = '#141923';
      ctx.fillRect(0, 0, cfg.sheetWidth, cfg.headerHeight);
      ctx.fillStyle = '#263042';
      ctx.fillRect(0, cfg.headerHeight - 1, cfg.sheetWidth, 1);

      ctx.fillStyle = '#f1f5f9';
      ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textBaseline = 'middle';
      ctx.fillText('RIBCAGE STUDIO · VISUAL SMOKE CONTACT SHEET', cfg.margin, cfg.headerHeight / 2 - 1);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(cfg.subtitle, cfg.sheetWidth - cfg.margin, cfg.headerHeight / 2);
      ctx.textAlign = 'left';

      const loadImage = (src) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to decode panel PNG'));
        img.src = src;
      });

      const images = await Promise.all(cfg.panels.map((p) => loadImage(p.dataUrl)));

      for (let idx = 0; idx < cfg.panels.length; idx += 1) {
        const p = cfg.panels[idx];
        const img = images[idx];
        const col = idx % cfg.effectiveCols;
        const row = Math.floor(idx / cfg.effectiveCols);
        const x = cfg.margin + col * (cfg.tileWidth + cfg.gap);
        const y = cfg.margin + cfg.headerHeight + row * (cfg.tileHeight + cfg.captionHeight + cfg.gap);

        // Panel frame + caption bar
        ctx.fillStyle = '#161c27';
        ctx.fillRect(x, y, cfg.tileWidth, cfg.captionHeight);

        ctx.fillStyle = '#e2e8f0';
        ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(p.label, x + 10, y + cfg.captionHeight / 2);

        ctx.fillStyle = '#64748b';
        ctx.font = '400 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(p.path, x + cfg.tileWidth - 10, y + cfg.captionHeight / 2);
        ctx.textAlign = 'left';

        ctx.drawImage(img, x, y + cfg.captionHeight, cfg.tileWidth, cfg.tileHeight);

        // Crisp 1px border around panel
        ctx.strokeStyle = '#2a3548';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cfg.tileWidth - 1, cfg.tileHeight + cfg.captionHeight - 1);
      }

      return canvas.toDataURL('image/png');
    })()`,
    { awaitPromise: true },
  );

  const prefix = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) {
    throw new Error('Failed to composite contact-sheet PNG via Chromium canvas');
  }
  return {
    buffer: Buffer.from(dataUrl.slice(prefix.length), 'base64'),
    sheetWidth,
    sheetHeight,
  };
}

async function stopChromium(proc, cdp) {
  if (!proc) return;
  const waitExit = (ms) =>
    proc.exitCode !== null
      ? Promise.resolve(true)
      : Promise.race([
          new Promise((resolve) => proc.once('exit', () => resolve(true))),
          sleep(ms).then(() => proc.exitCode !== null),
        ]);

  if (cdp) {
    try {
      await Promise.race([cdp.send('Browser.close'), sleep(1000)]);
    } catch {
      // ignore if session already closed
    }
    if (await waitExit(1500)) return;
  }

  const killGroup = (signal) => {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      try {
        proc.kill(signal);
      } catch {
        // ignore
      }
    }
  };

  if (proc.exitCode === null) {
    killGroup('SIGTERM');
    if (!(await waitExit(2000)) && proc.exitCode === null) {
      killGroup('SIGKILL');
      await waitExit(500);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.url) {
    const indexHtml = path.join(opts.dir, 'index.html');
    if (!fs.existsSync(indexHtml)) {
      console.error(
        `ERROR: Missing built Studio bundle at ${indexHtml}.\n` +
          `Run "npm run build" (or "./tools/check") first, or pass --dir <path> / --url <url>.`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const snapCommon = getSnapCommonDir();
  fs.mkdirSync(snapCommon, { recursive: true });

  const outPath =
    opts.out || path.join(snapCommon, `ribcage-visual-smoke-${makeTimestampSlug()}.png`);
  const stagingDir = path.join(
    snapCommon,
    `ribcage-smoke-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  const userDataDir = path.join(stagingDir, 'profile');
  const panelsDir = path.join(stagingDir, 'panels');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(panelsDir, { recursive: true });

  let staticServer = null;
  let chromeProc = null;
  let cdp = null;

  const cleanup = async () => {
    try {
      await stopChromium(chromeProc, cdp);
    } catch {
      // ignore
    }
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    try {
      await staticServer?.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(stagingDir, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 100,
      });
    } catch {
      // ignore
    }
  };

  const onSignal = async (signal) => {
    await cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const consoleErrors = [];
  const pageErrors = [];
  const logErrors = [];
  let currentViewLabel = 'startup';

  try {
    let baseUrl = opts.url;
    if (!baseUrl) {
      staticServer = await startStaticServer(opts.dir);
      baseUrl = staticServer.baseUrl;
    }

    const launched = await launchChromium({
      chromeBin: opts.chrome,
      userDataDir,
      width: opts.width,
      height: opts.height,
      timeoutMs: opts.timeoutMs,
    });
    chromeProc = launched.proc;

    const pageWsUrl = await resolvePageWsUrl(launched.debugPort, opts.timeoutMs);
    cdp = new CdpSession(pageWsUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map(formatRemoteObject).join(' ');
        consoleErrors.push(`[${currentViewLabel}] ${text}`);
      }
    });

    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const desc = details.exception?.description || details.text || 'Uncaught exception';
      pageErrors.push(`[${currentViewLabel}] ${desc}`);
    });

    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry;
      if (!entry || entry.level !== 'error') return;
      const entryUrl = String(entry.url || '');
      // Static dist/ mode intentionally probes /api/catalog before falling back to ./catalog/catalog.json,
      // and Chromium requests /favicon.ico automatically. Ignore only those two expected 404 probes.
      if (
        entry.source === 'network' &&
        (/\/api\/catalog(?:\?|$)/.test(entryUrl) || /\/favicon\.ico(?:\?|$)/.test(entryUrl))
      ) {
        return;
      }
      const urlSuffix = entryUrl ? ` [${entryUrl}]` : '';
      logErrors.push(`[${currentViewLabel}] (${entry.source || 'log'}) ${entry.text || ''}${urlSuffix}`);
    });

    const capturedPanels = [];
    let idleRafResult = null;

    for (let i = 0; i < opts.views.length; i += 1) {
      const view = opts.views[i];
      currentViewLabel = view.label;
      const targetUrl = resolveViewUrl(baseUrl, view.path);

      // Clear storage between views so each view's URL params apply cleanly
      if (i > 0) {
        try {
          await cdp.evaluate('window.localStorage?.clear?.()', { awaitPromise: false });
        } catch {
          // ignore if previous origin was about:blank
        }
      }

      const loadDone = cdp.waitForEvent('Page.loadEventFired', opts.timeoutMs);
      await cdp.send('Page.navigate', { url: targetUrl });
      await loadDone;

      const readyState = await waitForStudioReady(cdp, opts.timeoutMs);

      // Allow initial dirty frame(s) and layout to settle cleanly
      await cdp.evaluate(
        `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
      );
      if (opts.settleMs > 0) {
        await sleep(opts.settleMs);
      }

      // Verify idle rAF loop stops on the default interactive Studio view
      if (i === 0 && !opts.skipIdleCheck && readyState.isStudio) {
        idleRafResult = await measureIdleRaf(cdp, opts.idleMs);
      }

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const panelFile = path.join(panelsDir, `panel-${i}.png`);
      fs.writeFileSync(panelFile, Buffer.from(shot.data, 'base64'));
      capturedPanels.push({
        label: view.label,
        path: view.path,
        pngBase64: shot.data,
      });
    }

    currentViewLabel = 'contact-sheet';
    const totalErrorCount = consoleErrors.length + pageErrors.length + logErrors.length;
    const idleRafSummary = idleRafResult
      ? `idle rAF: ${idleRafResult.scheduled} sched / ${idleRafResult.fired} fired (${idleRafResult.idleMs}ms)`
      : 'idle rAF: skipped';

    const { buffer, sheetWidth, sheetHeight } = await compositeContactSheet(cdp, {
      panels: capturedPanels,
      viewportWidth: opts.width,
      viewportHeight: opts.height,
      tileWidth: opts.tileWidth,
      cols: opts.cols,
      idleRafSummary,
      errorCount: totalErrorCount,
    });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buffer);

    console.log(`Visual smoke contact sheet: ${outPath} (${sheetWidth}x${sheetHeight})`);
    console.log(`Panels captured: ${capturedPanels.length}`);
    for (const p of capturedPanels) {
      console.log(`  - ${p.label} (${p.path})`);
    }
    if (idleRafResult) {
      console.log(
        `Idle rAF check (${idleRafResult.idleMs}ms): scheduled=${idleRafResult.scheduled}, fired=${idleRafResult.fired}, maxAllowed=${opts.maxIdleRaf}`,
      );
    }
    console.log(
      `Errors: console.error=${consoleErrors.length}, pageerror=${pageErrors.length}, browserLogError=${logErrors.length}`,
    );

    const failures = [];
    if (consoleErrors.length > 0) {
      failures.push(`console.error (${consoleErrors.length}):\n  ${consoleErrors.join('\n  ')}`);
    }
    if (pageErrors.length > 0) {
      failures.push(`pageerror (${pageErrors.length}):\n  ${pageErrors.join('\n  ')}`);
    }
    if (logErrors.length > 0) {
      failures.push(`browser log errors (${logErrors.length}):\n  ${logErrors.join('\n  ')}`);
    }
    if (idleRafResult && idleRafResult.scheduled > opts.maxIdleRaf) {
      failures.push(
        `Idle rAF regression: scheduled ${idleRafResult.scheduled} rAF calls (fired ${idleRafResult.fired}) during ${idleRafResult.idleMs}ms idle window (expected <= ${opts.maxIdleRaf})`,
      );
    }

    if (failures.length > 0) {
      console.error(`\nVISUAL SMOKE FAILED:\n${failures.join('\n\n')}`);
      process.exitCode = 1;
    } else {
      console.log('visual_smoke ok');
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(`visual_smoke error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exitCode = 1;
});
