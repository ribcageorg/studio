import type { ThemeMode } from '../spec/types';
import { markWidgetMounted, unmarkWidgetMounted } from '../shared/dom';
import { applyWidgetThemeTokens, clearThemeTokens, readMdColorScheme } from '../shared/theme';

export const DEFAULT_DIAGRAM_REPO = 'https://github.com/ribcageorg/ribcage';
export const DEFAULT_DIAGRAM_BRANCH = 'master';

export type DiagramThemeSetting = ThemeMode | 'auto';
export type DiagramPortDirection = 'out' | 'in';

export interface DiagramCodeChild {
  kind: 'code';
  id: string;
  badge: string;
  file: string;
  link: string;
  accent: string;
  code: string;
}

export interface DiagramViewerChild {
  kind: 'viewer';
  spec: string;
  height: string;
  title: string;
  render: string;
  grid: string;
  tf: string;
  chrome: string;
  border: string;
}

export interface DiagramRowChild {
  kind: 'row';
  parsed: ParsedDiagram;
}

export type DiagramContainerChild = DiagramCodeChild | DiagramViewerChild | DiagramRowChild;

export interface DiagramContainerNode {
  kind: 'container';
  id: string;
  badge: string;
  file: string;
  link: string;
  accent: string;
  border: string;
  children: DiagramContainerChild[];
}

export interface DiagramCodeNode {
  kind: 'code';
  id: string;
  badge: string;
  file: string;
  link: string;
  accent: string;
  border: string;
  code: string;
}

export interface DiagramBoxNode {
  kind: 'node';
  id: string;
  title: string;
  sub: string;
  file: string;
  link: string;
  accent: string;
  border: string;
  subMono: boolean;
}

export type DiagramNode = DiagramContainerNode | DiagramCodeNode | DiagramBoxNode;

export interface DiagramGroup {
  kind: 'group';
  id: string;
  members: string[];
}

export interface DiagramEdgePort {
  name: string;
  dir: DiagramPortDirection;
  link: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  ports: DiagramEdgePort[] | null;
  pierce: boolean;
}

export interface ParsedDiagram {
  nodes: Map<string, DiagramNode>;
  groups: Map<string, DiagramGroup>;
  edges: DiagramEdge[];
}

export interface RibcageDiagramOptions {
  /** Optional DSL source text (falls back to `<script type="text/rc-graph">` or container text). */
  source?: string;
  /** GitHub repository URL used to resolve relative file links (falls back to `data-repo`). */
  repo?: string;
  /** Repository branch used to resolve relative file links (falls back to `data-branch`). */
  branch?: string;
  /** Theme mode: `'dark'`, `'light'`, or `'auto'` (default `'auto'`, falls back to `data-theme`). */
  theme?: DiagramThemeSetting;
  /** Optional callback invoked on the rendered container to mount nested widgets (e.g. `.ribcage-rig-viewer`). */
  mountSubtree?: (root: HTMLElement) => void;
  /** Optional callback fired whenever the resolved theme changes. */
  onThemeChange?: (theme: ThemeMode) => void;
}

const PY_KEYWORDS = new Set([
  'class',
  'def',
  'return',
  'from',
  'import',
  'as',
  'if',
  'elif',
  'else',
  'for',
  'in',
  'while',
  'with',
  'pass',
  'and',
  'or',
  'not',
  'is',
  'lambda',
]);

const PY_CONSTANTS = new Set(['None', 'True', 'False']);

const TOKEN_COLORS: Record<string, string> = {
  out: 'var(--rc-out)',
  in: 'var(--rc-in)',
  tf: 'var(--rc-tf)',
  primary: 'var(--rc-primary)',
  ok: 'var(--rc-ok)',
  danger: 'var(--rc-danger)',
  muted: 'var(--rc-border3)',
};

const FILE_TITLE_RE =
  /^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?:#L\d+(?:-L\d+)?)?$|^[A-Za-z0-9_.-]+\.(?:py|rs|toml|md|sh|json|ya?ml|urdf|js|ts|css)(?:#L\d+(?:-L\d+)?)?$/i;

export function parseDiagramThemeAttribute(
  raw: string | null | undefined,
): DiagramThemeSetting | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'dark' || normalized === 'light' || normalized === 'auto') {
    return normalized;
  }
  return undefined;
}

export function resolveDiagramLink(
  href: string | null | undefined,
  repo: string = DEFAULT_DIAGRAM_REPO,
  branch: string = DEFAULT_DIAGRAM_BRANCH,
): string | null {
  if (!href) return null;
  if (/^https?:\/\//i.test(href) || href.startsWith('#') || href.startsWith('/')) {
    return href;
  }
  const [pathPart = '', hashPart] = href.split('#');
  const hasExt = /\.[a-z0-9]+$/i.test(pathPart);
  const kind = hasExt ? 'blob' : 'tree';
  const base = `${repo.replace(/\/+$/, '')}/${kind}/${branch}/${pathPart.replace(/^\/+/, '')}`;
  return hashPart ? `${base}#${hashPart}` : base;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function dedent(lines: readonly string[]): string {
  const copy = lines.slice();
  let minIndent = Infinity;
  for (const line of copy) {
    if (line.trim().length === 0) continue;
    const m = line.match(/^(\s*)/);
    if (m && m[1]!.length < minIndent) minIndent = m[1]!.length;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  while (copy.length && copy[0]!.trim() === '') copy.shift();
  while (copy.length && copy[copy.length - 1]!.trim() === '') copy.pop();
  return copy.map((l) => l.slice(minIndent)).join('\n');
}

export function highlightDiagramPython(code: string, classLink?: string | null): string {
  const tokenRe =
    /(#[^\n]*)|(@[A-Za-z_][\w.]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)|([()[\]{}:.,])|([|=+\-*/<>]+)/g;

  return code
    .split('\n')
    .map((line) => {
      let out = '';
      let last = 0;
      let expectClassName = false;
      let m: RegExpExecArray | null;
      tokenRe.lastIndex = 0;
      while ((m = tokenRe.exec(line)) !== null) {
        if (m.index > last) out += escapeHtml(line.slice(last, m.index));
        const [full, comment, decorator, str, num, ident, punct, op] = m;
        if (comment) {
          out += `<span class="c1">${escapeHtml(comment)}</span>`;
        } else if (decorator) {
          out += `<span class="nd">${escapeHtml(decorator)}</span>`;
        } else if (str) {
          out += `<span class="s2">${escapeHtml(str)}</span>`;
        } else if (num) {
          out += `<span class="mi">${escapeHtml(num)}</span>`;
        } else if (ident) {
          if (expectClassName) {
            expectClassName = false;
            out += classLink
              ? `<a class="nc rcg-sym" href="${escapeHtml(classLink)}" target="_blank" rel="noopener">${escapeHtml(ident)}</a>`
              : `<span class="nc">${escapeHtml(ident)}</span>`;
          } else if (PY_KEYWORDS.has(ident)) {
            if (ident === 'class' || ident === 'def') expectClassName = true;
            out += `<span class="k">${escapeHtml(ident)}</span>`;
          } else if (PY_CONSTANTS.has(ident)) {
            out += `<span class="kc">${escapeHtml(ident)}</span>`;
          } else if (ident === 'Stream') {
            out += `<span class="rcg-hl-out">${escapeHtml(ident)}</span>`;
          } else if (ident === 'SinkPort') {
            out += `<span class="rcg-hl-in">${escapeHtml(ident)}</span>`;
          } else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident)) {
            out += `<span class="nb">${escapeHtml(ident)}</span>`;
          } else {
            out += `<span class="n">${escapeHtml(ident)}</span>`;
          }
        } else if (punct) {
          out += `<span class="p">${escapeHtml(punct)}</span>`;
        } else if (op) {
          out += `<span class="o">${escapeHtml(op)}</span>`;
        } else {
          out += escapeHtml(full);
        }
        last = tokenRe.lastIndex;
      }
      if (last < line.length) out += escapeHtml(line.slice(last));
      return out;
    })
    .join('\n');
}

function resolveTokenColor(val: string | undefined): string {
  if (!val) return '';
  return TOKEN_COLORS[val] || val;
}

function applyBorderColor(el: HTMLElement, borderVal: string | undefined): void {
  const color = resolveTokenColor(borderVal);
  if (color) el.style.borderColor = color;
}

function parseAttrs(str: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1]!] = m[2]!;
  }
  return attrs;
}

function readBalancedBlock(
  lines: readonly string[],
  startIdx: number,
): { body: string[]; nextIdx: number } {
  const body: string[] = [];
  let depth = 1;
  let i = startIdx;
  while (i < lines.length && depth > 0) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.endsWith('{') && !trimmed.startsWith('#') && !trimmed.startsWith('//')) {
      depth += 1;
    } else if (trimmed === '}') {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
    body.push(line);
    i += 1;
  }
  return { body, nextIdx: i };
}

function parseContainerChildren(lines: readonly string[]): DiagramContainerChild[] {
  const children: DiagramContainerChild[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    i += 1;
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    // code [<id>] ["BADGE"] [attrs...] { ... }
    const codeStart = trimmed.match(/^code(?:\s+([A-Za-z_]\w*))?(?:\s+"([^"]*)")?(.*)\{\s*$/);
    if (codeStart) {
      const [, id, badge, attrStr] = codeStart;
      const attrs = parseAttrs(attrStr || '');
      const { body, nextIdx } = readBalancedBlock(lines, i);
      i = nextIdx;
      children.push({
        kind: 'code',
        id: id || '',
        badge: badge || '',
        file: attrs.file || '',
        link: attrs.link || attrs.file || '',
        accent: attrs.accent || '',
        code: dedent(body),
      });
      continue;
    }

    // viewer "<spec>" [height="280px"] [title="URDF"] [render="wireframe"] [tf="on"] [grid="none"] [chrome="none|full"] [border="tf"]
    const viewerMatch = trimmed.match(/^viewer\s+"([^"]*)"(.*)$/);
    if (viewerMatch) {
      const [, spec = '', attrStr] = viewerMatch;
      const attrs = parseAttrs(attrStr || '');
      children.push({
        kind: 'viewer',
        spec,
        height: attrs.height || '260px',
        title: attrs.title !== undefined ? attrs.title : 'URDF',
        render: attrs.render || 'wireframe',
        grid: attrs.grid || 'none',
        tf: attrs.tf || 'on',
        chrome: attrs.chrome || 'none',
        border: attrs.border || attrs.accent || '',
      });
      continue;
    }

    // row { ...sub-DSL... }
    if (/^row\s*\{\s*$/.test(trimmed)) {
      const { body, nextIdx } = readBalancedBlock(lines, i);
      i = nextIdx;
      children.push({
        kind: 'row',
        parsed: parseDiagramDsl(body.join('\n')),
      });
      continue;
    }
  }
  return children;
}

/**
 * Parse a `<script type="text/rc-graph">` DSL document into typed nodes, groups, and edges.
 */
export function parseDiagramDsl(source: string): ParsedDiagram {
  const lines = source.split(/\r?\n/);
  const nodes = new Map<string, DiagramNode>();
  const groups = new Map<string, DiagramGroup>();
  const edges: DiagramEdge[] = [];

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    i += 1;
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    // container <id> "BADGE" [attrs...] { ... }
    const contStart = trimmed.match(/^container\s+([A-Za-z_]\w*)\s+"([^"]*)"(.*)\{\s*$/);
    if (contStart) {
      const [, id = '', badge = '', attrStr] = contStart;
      const attrs = parseAttrs(attrStr || '');
      const { body, nextIdx } = readBalancedBlock(lines, i);
      i = nextIdx;
      nodes.set(id, {
        kind: 'container',
        id,
        badge,
        file: attrs.file || '',
        link: attrs.link || attrs.file || '',
        accent: attrs.accent || '',
        border: attrs.border || '',
        children: parseContainerChildren(body),
      });
      continue;
    }

    // code <id> "BADGE" [attrs...] { ... }
    const codeStart = trimmed.match(/^code\s+([A-Za-z_]\w*)\s+"([^"]*)"(.*)\{\s*$/);
    if (codeStart) {
      const [, id = '', badge = '', attrStr] = codeStart;
      const attrs = parseAttrs(attrStr || '');
      const { body, nextIdx } = readBalancedBlock(lines, i);
      i = nextIdx;
      nodes.set(id, {
        kind: 'code',
        id,
        badge,
        file: attrs.file || '',
        link: attrs.link || attrs.file || '',
        accent: attrs.accent || 'out',
        border: attrs.border || '',
        code: dedent(body),
      });
      continue;
    }

    // node <id> "Title" [attrs...]
    const nodeMatch = trimmed.match(/^node\s+([A-Za-z_]\w*)\s+"([^"]*)"(.*)$/);
    if (nodeMatch) {
      const [, id = '', title = '', attrStr = ''] = nodeMatch;
      const attrs = parseAttrs(attrStr);
      nodes.set(id, {
        kind: 'node',
        id,
        title,
        sub: attrs.sub || '',
        file: attrs.file || '',
        link: attrs.link || attrs.file || '',
        accent: attrs.accent || '',
        border: attrs.border || '',
        subMono:
          attrs.mono === 'true' || (attrs.mono !== 'false' && /^[A-Z]/.test(attrs.sub || '')),
      });
      continue;
    }

    // group <id> = a, b, ...
    const groupMatch = trimmed.match(/^group\s+([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (groupMatch) {
      const [, id = '', listStr = ''] = groupMatch;
      const members = listStr
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      groups.set(id, { kind: 'group', id, members });
      continue;
    }

    // Multi-port edge: a -> b [pierce] [ ... ]
    const portsEdgeStart = trimmed.match(
      /^([A-Za-z_]\w*)\s*->\s*([A-Za-z_]\w*)(?:\s+(pierce))?\s*\[\s*$/,
    );
    if (portsEdgeStart) {
      const [, from = '', to = '', pierceFlag] = portsEdgeStart;
      const ports: DiagramEdgePort[] = [];
      while (i < lines.length && lines[i]!.trim() !== ']') {
        const pLine = lines[i]!.trim();
        i += 1;
        if (!pLine || pLine.startsWith('#')) continue;
        const pm = pLine.match(/^([^\s:]+)\s*:\s*(out|in)(.*)$/);
        if (pm) {
          const pAttrs = parseAttrs(pm[3] || '');
          ports.push({
            name: pm[1]!,
            dir: pm[2] as DiagramPortDirection,
            link: pAttrs.link || '',
          });
        }
      }
      if (i < lines.length && lines[i]!.trim() === ']') i += 1;
      edges.push({ from, to, ports, pierce: Boolean(pierceFlag) });
      continue;
    }

    // Simple edge: a -> b ["label"] [pierce]
    const edgeMatch = trimmed.match(
      /^([A-Za-z_]\w*)\s*->\s*([A-Za-z_]\w*)(?:\s+"([^"]*)")?(?:\s+(pierce))?\s*$/,
    );
    if (edgeMatch) {
      const [, from = '', to = '', label, pierceFlag] = edgeMatch;
      edges.push({ from, to, label: label || '', ports: null, pierce: Boolean(pierceFlag) });
    }
  }

  return { nodes, groups, edges };
}

function renderCodeSnippet(codeText: string, linkUrl: string | null): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.className = 'rcg-code-wrap highlight';
  const pre = document.createElement('pre');
  pre.className = 'rcg-pre';
  const codeEl = document.createElement('code');
  codeEl.innerHTML = highlightDiagramPython(codeText, linkUrl);
  pre.appendChild(codeEl);
  wrap.appendChild(pre);
  return wrap;
}

function renderEntity(
  id: string,
  parsed: ParsedDiagram,
  repo: string,
  branch: string,
): HTMLElement | null {
  const grp = parsed.groups.get(id);
  if (grp) {
    const wrap = document.createElement('div');
    wrap.className = 'rcg-stack';
    for (const mId of grp.members) {
      const child = renderEntity(mId, parsed, repo, branch);
      if (child) wrap.appendChild(child);
    }
    return wrap;
  }

  const item = parsed.nodes.get(id);
  if (!item) return null;

  if (item.kind === 'container') {
    const card = document.createElement('div');
    card.className = 'rcg-container' + (item.accent ? ` rcg-accent--${item.accent}` : '');
    applyBorderColor(card, item.border || item.accent);
    const url = resolveDiagramLink(item.link, repo, branch);

    const head = document.createElement(url ? 'a' : 'div');
    head.className = 'rcg-container-head';
    if (url && head instanceof HTMLAnchorElement) {
      head.href = url;
      head.target = '_blank';
      head.rel = 'noopener';
    }
    head.innerHTML =
      `<span class="rcg-container-badge">${escapeHtml(item.badge)}</span>` +
      (item.file
        ? `<span class="rcg-file">${escapeHtml(item.file)}${url ? ' <span class="rcg-ext" aria-hidden="true">↗</span>' : ''}</span>`
        : '');
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'rcg-container-body';
    for (const ch of item.children) {
      if (ch.kind === 'code') {
        const codeUrl = resolveDiagramLink(ch.link, repo, branch) || url;
        if (ch.badge) {
          const subCard = document.createElement('div');
          subCard.className = 'rcg-code-card';
          const subHead = document.createElement(codeUrl ? 'a' : 'div');
          subHead.className = 'rcg-code-head';
          if (codeUrl && subHead instanceof HTMLAnchorElement) {
            subHead.href = codeUrl;
            subHead.target = '_blank';
            subHead.rel = 'noopener';
          }
          subHead.innerHTML =
            `<span class="rcg-badge">${escapeHtml(ch.badge)}</span>` +
            (ch.file
              ? `<span class="rcg-file">${escapeHtml(ch.file)}${codeUrl ? ' <span class="rcg-ext" aria-hidden="true">↗</span>' : ''}</span>`
              : '');
          subCard.appendChild(subHead);
          subCard.appendChild(renderCodeSnippet(ch.code, codeUrl));
          body.appendChild(subCard);
        } else {
          const codeBox = document.createElement('div');
          codeBox.className = 'rcg-inline-code';
          codeBox.appendChild(renderCodeSnippet(ch.code, codeUrl));
          body.appendChild(codeBox);
        }
      } else if (ch.kind === 'viewer') {
        const vWrap = document.createElement('div');
        vWrap.className = 'rcg-viewer-slot' + (ch.chrome === 'none' ? ' rcg-viewer--clean' : '');
        applyBorderColor(vWrap, ch.border);
        const viewer = document.createElement('div');
        viewer.className = 'ribcage-rig-viewer';
        viewer.dataset.spec = ch.spec;
        if (ch.title) viewer.dataset.title = ch.title;
        viewer.dataset.renderStyle = ch.render;
        viewer.dataset.wheelZoom = 'modifier';
        viewer.dataset.tf = ch.tf;
        viewer.dataset.grid = ch.grid;
        viewer.dataset.camera = 'ortho';
        viewer.dataset.height = ch.height;
        vWrap.appendChild(viewer);
        body.appendChild(vWrap);
      } else if (ch.kind === 'row') {
        const subGrid = buildDiagramGrid(ch.parsed, repo, branch);
        subGrid.classList.add('rcg-subgrid');
        body.appendChild(subGrid);
      }
    }
    card.appendChild(body);
    return card;
  }

  if (item.kind === 'code') {
    const card = document.createElement('div');
    card.className = `rcg-code-card rcg-accent--${item.accent || 'out'}`;
    applyBorderColor(card, item.border);
    const url = resolveDiagramLink(item.link, repo, branch);

    const head = document.createElement(url ? 'a' : 'div');
    head.className = 'rcg-code-head';
    if (url && head instanceof HTMLAnchorElement) {
      head.href = url;
      head.target = '_blank';
      head.rel = 'noopener';
    }
    head.innerHTML =
      `<span class="rcg-badge">${escapeHtml(item.badge)}</span>` +
      (item.file
        ? `<span class="rcg-file">${escapeHtml(item.file)}${url ? ' <span class="rcg-ext" aria-hidden="true">↗</span>' : ''}</span>`
        : '');
    card.appendChild(head);
    card.appendChild(renderCodeSnippet(item.code, url));
    return card;
  }

  const url = resolveDiagramLink(item.link, repo, branch);
  const box = document.createElement(url ? 'a' : 'div');
  box.className =
    'rcg-node' +
    (url ? ' rcg-node--linked' : '') +
    (item.accent ? ` rcg-accent--${item.accent}` : '');
  applyBorderColor(box, item.border || item.accent);
  if (url && box instanceof HTMLAnchorElement) {
    box.href = url;
    box.target = '_blank';
    box.rel = 'noopener';
  }
  const extHtml = url ? '<span class="rcg-ext rcg-ext--corner" aria-hidden="true">↗</span>' : '';
  const titleHtml = `<span class="rcg-title">${escapeHtml(item.title)}</span>`;
  const subHtml = item.sub
    ? `<span class="rcg-sub${item.subMono ? ' rcg-sub--mono' : ''}">${escapeHtml(item.sub)}</span>`
    : '';
  const fileHtml = item.file ? `<span class="rcg-node-file">${escapeHtml(item.file)}</span>` : '';
  box.innerHTML = extHtml + titleHtml + subHtml + fileHtml;
  return box;
}

function renderEdge(
  edge: DiagramEdge,
  parsed: ParsedDiagram,
  repo: string,
  branch: string,
): HTMLDivElement {
  const fromGroup = parsed.groups.get(edge.from);
  const fromIsGroup = Boolean(fromGroup && fromGroup.members.length > 1);
  const fromItem = parsed.nodes.get(edge.from);
  const toItem = parsed.nodes.get(edge.to);
  const touchesContainer =
    (fromItem && fromItem.kind === 'container') || (toItem && toItem.kind === 'container');

  if (edge.ports && edge.ports.length > 0) {
    const col = document.createElement('div');
    col.className =
      'rcg-ports' +
      (touchesContainer ? ' rcg-ports--bottom' : '') +
      (edge.pierce ? ' rcg-ports--pierce' : '');
    for (const p of edge.ports) {
      const url = resolveDiagramLink(p.link, repo, branch);
      const row = document.createElement(url ? 'a' : 'div');
      row.className = `rcg-port rcg-port--${p.dir}`;
      if (url && row instanceof HTMLAnchorElement) {
        row.href = url;
        row.target = '_blank';
        row.rel = 'noopener';
      }
      const label = document.createElement('span');
      label.className = 'rcg-port-label';
      label.textContent = p.name;
      const line = document.createElement('div');
      line.className = `rcg-arrow rcg-arrow--${p.dir === 'in' ? 'left' : 'right'}`;
      row.appendChild(label);
      row.appendChild(line);
      col.appendChild(row);
    }
    return col;
  }

  const join = document.createElement('div');
  join.className =
    'rcg-join' +
    (touchesContainer ? ' rcg-join--bottom' : '') +
    (edge.pierce ? ' rcg-join--pierce' : '');
  join.setAttribute('aria-hidden', 'true');
  if (fromIsGroup) {
    const bracket = document.createElement('div');
    bracket.className = 'rcg-bracket';
    join.appendChild(bracket);
  }
  const stem = document.createElement('div');
  stem.className = 'rcg-stem';
  if (edge.label) {
    const lbl = document.createElement('span');
    lbl.className = 'rcg-edge-label';
    lbl.textContent = edge.label;
    stem.appendChild(lbl);
  }
  const arrow = document.createElement('div');
  arrow.className = 'rcg-arrow rcg-arrow--right';
  stem.appendChild(arrow);
  join.appendChild(stem);
  return join;
}

export function buildDiagramGrid(
  parsed: ParsedDiagram,
  repo: string = DEFAULT_DIAGRAM_REPO,
  branch: string = DEFAULT_DIAGRAM_BRANCH,
): HTMLDivElement {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const e of parsed.edges) {
    if (!seen.has(e.from)) {
      seen.add(e.from);
      orderedIds.push(e.from);
    }
    if (!seen.has(e.to)) {
      seen.add(e.to);
      orderedIds.push(e.to);
    }
  }
  if (orderedIds.length === 0) {
    for (const id of parsed.nodes.keys()) orderedIds.push(id);
  }

  const edgeByPair = new Map<string, DiagramEdge>();
  for (const e of parsed.edges) {
    edgeByPair.set(`${e.from}->${e.to}`, e);
  }

  const grid = document.createElement('div');
  grid.className = 'rcg-grid';
  const colTracks: string[] = [];
  const hasAnyContainer = orderedIds.some((id) => {
    const it = parsed.nodes.get(id);
    return it && it.kind === 'container';
  });

  for (let idx = 0; idx < orderedIds.length; idx += 1) {
    const id = orderedIds[idx]!;
    const entity = renderEntity(id, parsed, repo, branch);
    if (entity) {
      const item = parsed.nodes.get(id);
      const isContainer = Boolean(item && item.kind === 'container');
      if (hasAnyContainer && !isContainer) {
        entity.classList.add('rcg-node--bottom');
      }
      grid.appendChild(entity);
      if (isContainer) {
        colTracks.push('minmax(360px, 1fr)');
      } else if (item && item.kind === 'code') {
        colTracks.push('minmax(280px, 1fr)');
      } else {
        colTracks.push('max-content');
      }
    }
    if (idx + 1 < orderedIds.length) {
      const nextId = orderedIds[idx + 1]!;
      const edge = edgeByPair.get(`${id}->${nextId}`);
      if (edge) {
        grid.appendChild(renderEdge(edge, parsed, repo, branch));
        const hasPorts = Boolean(edge.ports && edge.ports.length > 0);
        colTracks.push(hasPorts ? '96px' : '82px');
      }
    }
  }

  grid.style.gridTemplateColumns = colTracks.join(' ');
  return grid;
}

/**
 * Turn titled fenced code block headers (`.md-typeset .highlight > .filename`)
 * whose text looks like a repository file path into clickable GitHub source links.
 */
export function linkCodeBlockFilenames(
  root: ParentNode = document,
  repo: string = DEFAULT_DIAGRAM_REPO,
  branch: string = DEFAULT_DIAGRAM_BRANCH,
): number {
  let linkedCount = 0;
  const targets: HTMLElement[] = [];
  if (root instanceof HTMLElement && root.matches('.md-typeset .highlight > .filename')) {
    targets.push(root);
  }
  root.querySelectorAll<HTMLElement>('.md-typeset .highlight > .filename').forEach((el) => {
    targets.push(el);
  });

  for (const el of targets) {
    if (el.dataset.rcFileLinked === '1') continue;
    el.dataset.rcFileLinked = '1';
    const raw = (el.textContent || '').trim();
    if (!FILE_TITLE_RE.test(raw)) continue;

    const url = resolveDiagramLink(raw, repo, branch);
    if (!url) continue;

    const displayPath = raw.split('#')[0] || raw;
    const a = document.createElement('a');
    a.className = 'rc-code-file-link';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.innerHTML =
      `<span>${escapeHtml(displayPath)}</span>` +
      `<span class="rcg-ext" aria-hidden="true">↗</span>`;

    el.textContent = '';
    el.classList.add('rc-filename-linked');
    el.appendChild(a);
    linkedCount += 1;
  }

  return linkedCount;
}

function detectDiagramHostTheme(): ThemeMode {
  const mdTheme = readMdColorScheme();
  if (mdTheme) return mdTheme;

  if (typeof document !== 'undefined') {
    const htmlTheme = document.documentElement?.getAttribute('data-theme')?.trim().toLowerCase();
    if (htmlTheme === 'dark' || htmlTheme === 'light') return htmlTheme;

    const bodyTheme = document.body?.getAttribute('data-theme')?.trim().toLowerCase();
    if (bodyTheme === 'dark' || bodyTheme === 'light') return bodyTheme;
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
    } catch {
      // Ignore environments where matchMedia throws.
    }
  }
  return 'dark';
}

function observeDiagramHostTheme(onThemeChange: (theme: ThemeMode) => void): () => void {
  if (typeof document === 'undefined') {
    return () => {};
  }

  let lastEmitted: ThemeMode = detectDiagramHostTheme();
  const notifyIfChanged = () => {
    const next = detectDiagramHostTheme();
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
      attributeFilter: ['data-md-color-scheme', 'data-theme'],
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

export class RibcageDiagram {
  readonly element: HTMLElement;
  readonly repo: string;
  readonly branch: string;
  readonly parsed: ParsedDiagram;

  private readonly onThemeChangeCallback: ((theme: ThemeMode) => void) | undefined;
  private themeSetting: DiagramThemeSetting;
  private activeTheme: ThemeMode;
  private stopThemeObserver: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;

  constructor(container: HTMLElement, options: RibcageDiagramOptions = {}) {
    this.element = container;
    this.element.classList.add('rc-graph');
    markWidgetMounted(this.element);

    this.onThemeChangeCallback = options.onThemeChange;
    this.repo = (options.repo ?? container.dataset.repo ?? '').trim() || DEFAULT_DIAGRAM_REPO;
    this.branch = (options.branch ?? container.dataset.branch ?? '').trim() || DEFAULT_DIAGRAM_BRANCH;

    this.themeSetting =
      options.theme ?? parseDiagramThemeAttribute(container.getAttribute('data-theme')) ?? 'auto';
    this.activeTheme =
      this.themeSetting === 'auto' ? detectDiagramHostTheme() : this.themeSetting;

    this.applyTheme(this.activeTheme, false);

    const script = container.querySelector<HTMLScriptElement>('script[type="text/rc-graph"]');
    const rawSource = options.source ?? (script ? script.textContent : container.textContent) ?? '';
    const trimmed = rawSource.trim();

    if (trimmed) {
      this.parsed = parseDiagramDsl(rawSource);
      const grid = buildDiagramGrid(this.parsed, this.repo, this.branch);
      container.innerHTML = '';
      container.appendChild(grid);
      container.dataset.rcGraphMounted = '1';
      this.syncOverflowAttribute();
      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver(() => {
          if (!this.destroyed) {
            this.syncOverflowAttribute();
          }
        });
        this.resizeObserver.observe(this.element);
        this.resizeObserver.observe(grid);
      }
      options.mountSubtree?.(this.element);
    } else {
      this.parsed = { nodes: new Map(), groups: new Map(), edges: [] };
      container.dataset.rcGraphMounted = '1';
    }

    if (this.themeSetting === 'auto') {
      this.stopThemeObserver = observeDiagramHostTheme((next) => {
        if (!this.destroyed && this.themeSetting === 'auto') {
          this.applyTheme(next, true);
        }
      });
    }
  }

  getTheme(): ThemeMode {
    return this.activeTheme;
  }

  setTheme(setting: DiagramThemeSetting): void {
    if (this.destroyed) return;
    this.themeSetting = setting;
    if (setting === 'auto') {
      if (!this.stopThemeObserver) {
        this.stopThemeObserver = observeDiagramHostTheme((next) => {
          if (!this.destroyed && this.themeSetting === 'auto') {
            this.applyTheme(next, true);
          }
        });
      }
      this.applyTheme(detectDiagramHostTheme(), true);
    } else {
      this.stopThemeObserver?.();
      this.stopThemeObserver = null;
      this.applyTheme(setting, true);
    }
  }

  private applyTheme(theme: ThemeMode, notify: boolean): void {
    const changed = theme !== this.activeTheme;
    this.activeTheme = theme;
    this.element.setAttribute('data-theme', theme);
    applyWidgetThemeTokens(this.element, theme);
    if (notify && changed) {
      this.onThemeChangeCallback?.(theme);
    }
  }

  private syncOverflowAttribute(): void {
    if (this.element.scrollWidth > this.element.clientWidth + 1) {
      this.element.dataset.overflow = 'true';
    } else {
      delete this.element.dataset.overflow;
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.stopThemeObserver?.();
    this.stopThemeObserver = null;
    delete this.element.dataset.rcGraphMounted;
    delete this.element.dataset.overflow;
    clearThemeTokens(this.element);
    unmarkWidgetMounted(this.element);
  }
}
