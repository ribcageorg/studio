import { RibcageGraphViewer } from '../embed/GraphViewerEmbed';
import { GraphSpecParseError, parseGraphSpecJson, type ParsedGraph } from '../graph';
import { createEl } from '../shared/dom';
import type { ThemeMode } from '../spec/types';
import {
  GRAPH_SAMPLES,
  findGraphSample,
  getDefaultGraphSample,
  type GraphSampleEntry,
} from './graphSamples';

export type GraphSourceState =
  | { kind: 'sample'; sampleId: string; title: string; filename: string }
  | { kind: 'url'; url: string; title: string; filename: string }
  | { kind: 'file'; filename: string; title: string }
  | { kind: 'paste'; title: string; filename: string };

export interface GraphWorkspaceLoadResult {
  ok: boolean;
  graph?: ParsedGraph;
  error?: string;
}

export interface GraphWorkspaceOptions {
  theme: ThemeMode;
  initialSampleId?: string | null;
  initialGraphUrl?: string | null;
  fetchImpl?: typeof fetch;
  copyText?: (text: string) => Promise<void>;
  onToast?: (message: string, opts?: { variant?: 'default' | 'error'; durationMs?: number }) => void;
  onGraphChange?: (state: { graph: ParsedGraph | null; source: GraphSourceState | null }) => void;
}

function sanitizeGraphFilename(nameOrFile: string): string {
  const trimmed = nameOrFile.trim();
  if (!trimmed) return 'graph.graph.json';
  if (/\.graph\.json$/i.test(trimmed)) return trimmed;
  if (/\.json$/i.test(trimmed)) return trimmed;
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return `${safe || 'graph'}.graph.json`;
}

function filenameFromUrl(url: string, fallbackName: string): string {
  try {
    const clean = url.split(/[?#]/)[0] ?? '';
    const last = clean.split('/').filter(Boolean).pop();
    if (last && /\.json$/i.test(last)) return last;
  } catch {
    // Fall back below
  }
  return sanitizeGraphFilename(fallbackName);
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof GraphSpecParseError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function formatSampleMeta(sample: GraphSampleEntry): string {
  const parts = [`${sample.nodeCount} nodes`, `${sample.edgeCount} edges`];
  if (sample.tfEdgeCount > 0) parts.push(`${sample.tfEdgeCount} TF`);
  if (sample.gateCount > 0) parts.push(`${sample.gateCount} gates`);
  if (sample.muxCount > 0) parts.push(`${sample.muxCount} mux`);
  return parts.join(' · ');
}

function formatParsedSummary(parsed: ParsedGraph): string {
  const parts = [`${parsed.nodes.length} nodes`, `${parsed.edges.length} edges`];
  if (parsed.stats.tfEdgeCount > 0) parts.push(`${parsed.stats.tfEdgeCount} TF`);
  if (parsed.stats.gateCount > 0) parts.push(`${parsed.stats.gateCount} gates`);
  if (parsed.stats.muxCount > 0) parts.push(`${parsed.stats.muxCount} mux`);
  return parts.join(' · ');
}

async function defaultCopyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

export class GraphWorkspace {
  private readonly root: HTMLElement;
  private readonly options: GraphWorkspaceOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly copyTextImpl: (text: string) => Promise<void>;

  private theme: ThemeMode;
  private destroyed = false;
  private loadGeneration = 0;
  private dragDepth = 0;

  private activeGraph: ParsedGraph | null = null;
  private activeJson: string | null = null;
  private activeSource: GraphSourceState | null = null;

  private viewer!: RibcageGraphViewer;
  private viewerHostEl!: HTMLElement;
  private sampleButtons = new Map<string, HTMLButtonElement>();
  private externalSourceCardEl!: HTMLElement;
  private bannerEl!: HTMLElement;
  private bannerTextEl!: HTMLElement;
  private dropOverlayEl!: HTMLElement;
  private fileInputEl!: HTMLInputElement;
  private modalHostEl!: HTMLElement;
  private pasteModalOpen = false;

  private readonly handleDragEnter = (e: DragEvent): void => {
    if (!this.hasFilePayload(e)) return;
    e.preventDefault();
    this.dragDepth += 1;
    this.setDropOverlayVisible(true);
  };

  private readonly handleDragOver = (e: DragEvent): void => {
    if (!this.hasFilePayload(e)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    if (this.dragDepth <= 0) {
      this.dragDepth = 1;
      this.setDropOverlayVisible(true);
    }
  };

  private readonly handleDragLeave = (e: DragEvent): void => {
    if (this.dragDepth <= 0) return;
    e.preventDefault();
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) {
      this.setDropOverlayVisible(false);
    }
  };

  private readonly handleDrop = (e: DragEvent): void => {
    e.preventDefault();
    this.dragDepth = 0;
    this.setDropOverlayVisible(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    void this.loadFromFile(file);
  };

  constructor(root: HTMLElement, options: GraphWorkspaceOptions) {
    this.root = root;
    this.options = options;
    this.theme = options.theme;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.copyTextImpl = options.copyText ?? defaultCopyText;

    this.buildDom();
    this.bindDragAndDrop();
    this.initializeInitialGraph();
  }

  private buildDom(): void {
    this.root.innerHTML = '';
    this.root.classList.add('studio-graph-workspace');
    this.root.setAttribute('data-graph-workspace', 'true');

    // Left Sidebar: Sample graphs + quick open/paste panel
    const sidebar = createEl('aside', 'studio-pane studio-pane-left studio-graph-sidebar');
    sidebar.setAttribute('aria-label', 'Sample graphs');

    const sidebarHead = createEl('div', 'studio-graph-sidebar-head');
    sidebarHead.append(
      createEl('span', 'studio-graph-sidebar-title', 'Sample Graphs'),
      createEl('span', 'studio-graph-sidebar-count', String(GRAPH_SAMPLES.length)),
    );

    const sidebarBody = createEl('div', 'studio-pane-body studio-graph-sidebar-body');

    this.externalSourceCardEl = createEl('div', 'studio-graph-external-card');
    this.externalSourceCardEl.hidden = true;
    sidebarBody.appendChild(this.externalSourceCardEl);

    const sampleList = createEl('div', 'studio-graph-sample-list');
    sampleList.setAttribute('role', 'list');
    for (const sample of GRAPH_SAMPLES) {
      const card = createEl('button', 'studio-graph-sample-card');
      card.type = 'button';
      card.setAttribute('role', 'listitem');
      card.setAttribute('data-sample-id', sample.id);
      card.setAttribute('aria-pressed', 'false');

      const titleRow = createEl('div', 'studio-graph-sample-head');
      titleRow.append(createEl('span', 'studio-graph-sample-title', sample.title));

      const subtitleEl = createEl('div', 'studio-graph-sample-subtitle', sample.subtitle);
      const descEl = createEl('div', 'studio-graph-sample-desc', sample.description);
      const metaEl = createEl('div', 'studio-graph-sample-meta', formatSampleMeta(sample));

      const tagsRow = createEl('div', 'studio-graph-sample-tags');
      for (const tag of sample.tags) {
        tagsRow.appendChild(createEl('span', 'studio-graph-tag', tag));
      }

      card.append(titleRow, subtitleEl, descEl, metaEl, tagsRow);
      card.addEventListener('click', () => {
        this.selectSample(sample.id, { notify: true });
      });

      this.sampleButtons.set(sample.id, card);
      sampleList.appendChild(card);
    }
    sidebarBody.appendChild(sampleList);

    // Quick-load drop/paste card at bottom of sidebar
    const loadPanel = createEl('div', 'studio-graph-load-panel');
    loadPanel.append(
      createEl('div', 'studio-graph-load-title', 'Inspect Your Graph'),
      createEl(
        'div',
        'studio-graph-load-hint',
        'Drop any GraphSpec v1 .json from g.export_ir_json() anywhere in this workspace.',
      ),
    );
    const loadActions = createEl('div', 'studio-graph-load-actions');
    const sidebarOpenBtn = createEl('button', 'st-btn is-sm', 'Open .json');
    sidebarOpenBtn.type = 'button';
    sidebarOpenBtn.setAttribute('data-action', 'graph-sidebar-open-file');
    sidebarOpenBtn.addEventListener('click', () => this.triggerOpenFile());

    const sidebarPasteBtn = createEl('button', 'st-btn is-sm is-accent', 'Paste JSON');
    sidebarPasteBtn.type = 'button';
    sidebarPasteBtn.setAttribute('data-action', 'graph-sidebar-paste-json');
    sidebarPasteBtn.addEventListener('click', () => this.openPasteModal());

    loadActions.append(sidebarOpenBtn, sidebarPasteBtn);
    loadPanel.appendChild(loadActions);

    sidebar.append(sidebarHead, sidebarBody, loadPanel);

    // Main stage pane hosting RibcageGraphViewer
    const stageWrap = createEl('main', 'studio-graph-stage-wrap');

    this.bannerEl = createEl('div', 'studio-graph-banner');
    this.bannerEl.setAttribute('data-graph-banner', 'true');
    this.bannerEl.setAttribute('role', 'status');
    this.bannerEl.setAttribute('aria-live', 'polite');
    this.bannerEl.hidden = true;

    this.bannerTextEl = createEl('span', 'studio-graph-banner-text', '');
    const bannerDismissBtn = createEl('button', 'st-btn is-sm studio-graph-banner-close', '×');
    bannerDismissBtn.type = 'button';
    bannerDismissBtn.setAttribute('aria-label', 'Dismiss message');
    bannerDismissBtn.addEventListener('click', () => this.clearBanner());
    this.bannerEl.append(this.bannerTextEl, bannerDismissBtn);

    this.viewerHostEl = createEl('div', 'studio-graph-viewer-host');
    this.viewer = new RibcageGraphViewer(this.viewerHostEl, {
      theme: this.theme,
      direction: 'LR',
      framed: true,
      grid: true,
      height: '100%',
    });

    stageWrap.append(this.bannerEl, this.viewerHostEl);

    // Hidden file picker input
    this.fileInputEl = document.createElement('input');
    this.fileInputEl.type = 'file';
    this.fileInputEl.accept = '.json,application/json';
    this.fileInputEl.hidden = true;
    this.fileInputEl.setAttribute('data-graph-file-input', 'true');
    this.fileInputEl.addEventListener('change', () => {
      const file = this.fileInputEl.files?.[0];
      this.fileInputEl.value = '';
      if (!file) return;
      void this.loadFromFile(file);
    });

    // Drag-and-drop overlay
    this.dropOverlayEl = createEl('div', 'studio-graph-drop-overlay');
    this.dropOverlayEl.setAttribute('data-graph-drop-overlay', 'true');
    this.dropOverlayEl.hidden = true;
    const dropBox = createEl('div', 'studio-graph-drop-box');
    dropBox.append(
      createEl('div', 'studio-graph-drop-title', 'DROP GRAPHSPEC V1 .JSON FILE'),
      createEl(
        'div',
        'studio-graph-drop-sub',
        'Validates with parseGraphSpecJson · Invalid files keep your current graph intact',
      ),
    );
    this.dropOverlayEl.appendChild(dropBox);

    // Modal host for Paste JSON dialog
    this.modalHostEl = createEl('div', 'studio-graph-modal-host');

    this.root.append(sidebar, stageWrap, this.fileInputEl, this.dropOverlayEl, this.modalHostEl);
  }

  private bindDragAndDrop(): void {
    this.root.addEventListener('dragenter', this.handleDragEnter);
    this.root.addEventListener('dragover', this.handleDragOver);
    this.root.addEventListener('dragleave', this.handleDragLeave);
    this.root.addEventListener('drop', this.handleDrop);
  }

  private hasFilePayload(e: DragEvent): boolean {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    const types = Array.from(dt.types ?? []);
    return types.includes('Files') || types.includes('application/json');
  }

  private setDropOverlayVisible(visible: boolean): void {
    this.dropOverlayEl.hidden = !visible;
    this.root.classList.toggle('is-drag-over', visible);
  }

  private initializeInitialGraph(): void {
    const initialUrl = this.options.initialGraphUrl?.trim();
    if (initialUrl) {
      void this.loadFromUrl(initialUrl, { notify: false });
      return;
    }

    const requestedSample = this.options.initialSampleId?.trim();
    if (requestedSample) {
      const found = findGraphSample(requestedSample);
      if (found) {
        this.applySample(found, false);
        return;
      }
      const fallback = getDefaultGraphSample();
      this.applySample(fallback, false);
      this.showBanner(
        `Sample graph "${requestedSample}" was not found — showing ${fallback.title}.`,
        'error',
      );
      return;
    }

    this.applySample(getDefaultGraphSample(), false);
  }

  private applySample(sample: GraphSampleEntry, notify: boolean): void {
    this.loadGeneration += 1;
    const parsed = this.viewer.setGraph(sample.spec);
    if (!parsed) return;

    this.activeGraph = parsed;
    this.activeJson = JSON.stringify(sample.spec, null, 2);
    this.activeSource = {
      kind: 'sample',
      sampleId: sample.id,
      title: sample.title,
      filename: sample.filename,
    };
    this.clearBanner();
    this.syncSidebarState();
    this.options.onGraphChange?.({ graph: this.activeGraph, source: this.activeSource });
    if (notify) {
      this.options.onToast?.(`Loaded sample: ${sample.title}`);
    }
  }

  private syncSidebarState(): void {
    const activeSampleId =
      this.activeSource?.kind === 'sample' ? this.activeSource.sampleId : null;

    for (const [id, btn] of this.sampleButtons) {
      const selected = id === activeSampleId;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    }

    if (this.activeSource && this.activeSource.kind !== 'sample' && this.activeGraph) {
      this.externalSourceCardEl.hidden = false;
      this.externalSourceCardEl.innerHTML = '';
      const kindLabel =
        this.activeSource.kind === 'file'
          ? 'FILE'
          : this.activeSource.kind === 'url'
            ? 'URL'
            : 'PASTED';
      const head = createEl('div', 'studio-graph-external-head');
      head.append(
        createEl('span', 'studio-graph-external-badge', kindLabel),
        createEl('span', 'studio-graph-external-title', this.activeSource.title),
      );
      const meta = createEl(
        'div',
        'studio-graph-external-meta',
        formatParsedSummary(this.activeGraph),
      );
      this.externalSourceCardEl.append(head, meta);
      if (this.activeSource.kind === 'url') {
        const urlEl = createEl('div', 'studio-graph-external-sub', this.activeSource.url);
        urlEl.title = this.activeSource.url;
        this.externalSourceCardEl.appendChild(urlEl);
      } else if (this.activeSource.kind === 'file') {
        const fileEl = createEl('div', 'studio-graph-external-sub', this.activeSource.filename);
        fileEl.title = this.activeSource.filename;
        this.externalSourceCardEl.appendChild(fileEl);
      }
    } else {
      this.externalSourceCardEl.hidden = true;
      this.externalSourceCardEl.innerHTML = '';
    }
  }

  private showBanner(message: string, variant: 'info' | 'error'): void {
    this.bannerTextEl.textContent = message;
    this.bannerEl.classList.toggle('is-error', variant === 'error');
    this.bannerEl.setAttribute('role', variant === 'error' ? 'alert' : 'status');
    this.bannerEl.hidden = false;
  }

  private clearBanner(): void {
    this.bannerEl.hidden = true;
    this.bannerEl.classList.remove('is-error');
    this.bannerTextEl.textContent = '';
  }

  public selectSample(sampleId: string, opts?: { notify?: boolean }): boolean {
    const sample = findGraphSample(sampleId);
    if (!sample) return false;
    this.applySample(sample, opts?.notify ?? false);
    return true;
  }

  public loadFromJsonText(
    rawText: string,
    source:
      | { kind: 'file'; filename: string }
      | { kind: 'paste' }
      | { kind: 'url'; url: string },
    opts?: { notify?: boolean },
  ): GraphWorkspaceLoadResult {
    let parsedObj: unknown;
    let parsedGraph: ParsedGraph;
    try {
      parsedObj = JSON.parse(rawText);
      parsedGraph = parseGraphSpecJson(parsedObj);
    } catch (err) {
      const error =
        err instanceof GraphSpecParseError
          ? err.message
          : `Invalid GraphSpec JSON: ${formatErrorMessage(err)}`;
      this.showBanner(error, 'error');
      if (opts?.notify !== false) {
        this.options.onToast?.(error, { variant: 'error' });
      }
      return { ok: false, error };
    }

    this.loadGeneration += 1;
    const loaded = this.viewer.setGraph(parsedObj);
    if (!loaded) {
      const error = 'Failed to render validated GraphSpec v1.';
      this.showBanner(error, 'error');
      return { ok: false, error };
    }

    this.activeGraph = loaded;
    this.activeJson = JSON.stringify(parsedObj, null, 2);
    if (source.kind === 'file') {
      this.activeSource = {
        kind: 'file',
        filename: sanitizeGraphFilename(source.filename),
        title: loaded.name || source.filename,
      };
    } else if (source.kind === 'url') {
      this.activeSource = {
        kind: 'url',
        url: source.url,
        title: loaded.name || filenameFromUrl(source.url, 'graph'),
        filename: filenameFromUrl(source.url, loaded.name),
      };
    } else {
      this.activeSource = {
        kind: 'paste',
        title: loaded.name || 'Pasted GraphSpec',
        filename: sanitizeGraphFilename(loaded.name || 'pasted_graph'),
      };
    }

    this.clearBanner();
    this.syncSidebarState();
    this.options.onGraphChange?.({ graph: this.activeGraph, source: this.activeSource });
    if (opts?.notify !== false) {
      this.options.onToast?.(`Loaded graph: ${loaded.name} (${formatParsedSummary(loaded)})`);
    }
    return { ok: true, graph: parsedGraph };
  }

  public async loadFromFile(file: File): Promise<GraphWorkspaceLoadResult> {
    try {
      const text = await readFileText(file);
      if (this.destroyed) {
        return { ok: false, error: 'Graph workspace was destroyed.' };
      }
      return this.loadFromJsonText(text, { kind: 'file', filename: file.name }, { notify: true });
    } catch (err) {
      const error = `Could not read "${file.name}": ${formatErrorMessage(err)}`;
      this.showBanner(error, 'error');
      this.options.onToast?.(error, { variant: 'error' });
      return { ok: false, error };
    }
  }

  public async loadFromUrl(
    url: string,
    opts?: { notify?: boolean },
  ): Promise<GraphWorkspaceLoadResult> {
    const trimmed = url.trim();
    if (!trimmed) {
      const error = 'Graph URL is empty.';
      this.showBanner(error, 'error');
      return { ok: false, error };
    }

    const gen = ++this.loadGeneration;
    this.showBanner(`Loading GraphSpec from ${trimmed}…`, 'info');

    try {
      const res = await this.fetchImpl(trimmed);
      if (this.destroyed || gen !== this.loadGeneration) {
        return { ok: false, error: 'Load superseded.' };
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText || 'request failed'}`.trim());
      }
      const text = await res.text();
      if (this.destroyed || gen !== this.loadGeneration) {
        return { ok: false, error: 'Load superseded.' };
      }
      return this.loadFromJsonText(text, { kind: 'url', url: trimmed }, { notify: opts?.notify });
    } catch (err) {
      if (this.destroyed || gen !== this.loadGeneration) {
        return { ok: false, error: 'Load superseded.' };
      }
      const error = `Failed to load graph from ${trimmed}: ${formatErrorMessage(err)}`;
      this.showBanner(error, 'error');
      if (opts?.notify !== false) {
        this.options.onToast?.(error, { variant: 'error' });
      }
      return { ok: false, error };
    }
  }

  public triggerOpenFile(): void {
    this.fileInputEl.click();
  }

  public openPasteModal(): void {
    if (this.destroyed) return;
    this.pasteModalOpen = true;
    this.renderPasteModal();
  }

  public closePasteModal(): void {
    this.pasteModalOpen = false;
    this.modalHostEl.innerHTML = '';
  }

  public isPasteModalOpen(): boolean {
    return this.pasteModalOpen;
  }

  private renderPasteModal(): void {
    this.modalHostEl.innerHTML = '';
    if (!this.pasteModalOpen) return;

    const backdrop = createEl('div', 'studio-modal-backdrop');
    backdrop.setAttribute('data-graph-paste-backdrop', 'true');
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closePasteModal();
    });

    const modal = createEl('div', 'studio-modal studio-graph-paste-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Paste GraphSpec v1 JSON');
    modal.setAttribute('data-modal', 'graph-paste');

    const head = createEl('div', 'studio-modal-head');
    const closeBtn = createEl('button', 'st-btn is-sm', '× Close (Esc)');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-action', 'modal-close');
    closeBtn.addEventListener('click', () => this.closePasteModal());
    head.append(createEl('span', 'studio-modal-title', 'PASTE GRAPHSPEC V1 JSON'), closeBtn);

    const body = createEl('div', 'studio-modal-body');
    const hint = createEl(
      'div',
      'studio-modal-hint',
      'Paste JSON exported from g.export_ir_json() (GraphSpec v1). Live validation runs as you type; invalid input keeps your current graph intact.',
    );

    const textarea = createEl('textarea', 'studio-code-area studio-graph-paste-area');
    textarea.spellcheck = false;
    textarea.placeholder =
      '{\n  "version": 1,\n  "name": "my_robot_graph",\n  "sources": {},\n  "nodes": {},\n  "sinks": {},\n  "contracts": {}\n}';
    textarea.setAttribute('data-graph-paste-input', 'true');
    textarea.setAttribute('aria-label', 'GraphSpec v1 JSON input');

    const validationEl = createEl(
      'div',
      'studio-graph-paste-validation',
      'Paste GraphSpec v1 JSON to validate.',
    );
    validationEl.setAttribute('data-graph-paste-status', 'true');
    validationEl.setAttribute('role', 'status');
    validationEl.setAttribute('aria-live', 'polite');

    body.append(hint, textarea, validationEl);

    const foot = createEl('div', 'studio-modal-foot');
    const footLeft = createEl('div', 'studio-graph-paste-foot-left');
    const useCurrentBtn = createEl('button', 'st-btn is-sm', 'Load Current JSON');
    useCurrentBtn.type = 'button';
    useCurrentBtn.setAttribute('data-action', 'graph-paste-load-current');
    useCurrentBtn.disabled = !this.activeJson;

    const clearBtn = createEl('button', 'st-btn is-sm', 'Clear');
    clearBtn.type = 'button';
    clearBtn.setAttribute('data-action', 'graph-paste-clear');

    footLeft.append(useCurrentBtn, clearBtn);

    const footRight = createEl('div', 'studio-modal-foot-right');
    const cancelBtn = createEl('button', 'st-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.closePasteModal());

    const submitBtn = createEl('button', 'st-btn is-accent', 'Load Graph');
    submitBtn.type = 'button';
    submitBtn.setAttribute('data-action', 'graph-paste-submit');
    submitBtn.disabled = true;

    footRight.append(cancelBtn, submitBtn);
    foot.append(footLeft, footRight);

    const validateLive = (): { valid: boolean; error?: string; parsed?: ParsedGraph } => {
      const raw = textarea.value.trim();
      validationEl.classList.remove('is-valid', 'is-error');
      if (!raw) {
        validationEl.textContent = 'Paste GraphSpec v1 JSON to validate.';
        submitBtn.disabled = true;
        return { valid: false };
      }
      try {
        const parsedObj = JSON.parse(raw);
        const parsed = parseGraphSpecJson(parsedObj);
        validationEl.classList.add('is-valid');
        validationEl.textContent = `Valid GraphSpec v1 · "${parsed.name}" · ${formatParsedSummary(parsed)}`;
        submitBtn.disabled = false;
        return { valid: true, parsed };
      } catch (err) {
        const msg =
          err instanceof GraphSpecParseError
            ? err.message
            : `Invalid JSON: ${formatErrorMessage(err)}`;
        validationEl.classList.add('is-error');
        validationEl.textContent = msg;
        submitBtn.disabled = true;
        return { valid: false, error: msg };
      }
    };

    textarea.addEventListener('input', () => {
      validateLive();
    });

    useCurrentBtn.addEventListener('click', () => {
      if (!this.activeJson) return;
      textarea.value = this.activeJson;
      validateLive();
      textarea.focus();
    });

    clearBtn.addEventListener('click', () => {
      textarea.value = '';
      validateLive();
      textarea.focus();
    });

    submitBtn.addEventListener('click', () => {
      const check = validateLive();
      if (!check.valid) return;
      const res = this.loadFromJsonText(textarea.value, { kind: 'paste' }, { notify: true });
      if (res.ok) {
        this.closePasteModal();
      } else if (res.error) {
        validationEl.classList.remove('is-valid');
        validationEl.classList.add('is-error');
        validationEl.textContent = res.error;
      }
    });

    modal.append(head, body, foot);
    backdrop.appendChild(modal);
    this.modalHostEl.appendChild(backdrop);
    textarea.focus();
  }

  public async copyCurrentJson(): Promise<boolean> {
    if (!this.activeJson) {
      this.options.onToast?.('No graph loaded to copy.', { variant: 'error' });
      return false;
    }
    try {
      await this.copyTextImpl(this.activeJson);
      this.options.onToast?.(`Copied ${this.activeSource?.filename ?? 'graph.json'} to clipboard`);
      return true;
    } catch (err) {
      this.options.onToast?.(`Copy failed: ${formatErrorMessage(err)}`, { variant: 'error' });
      return false;
    }
  }

  public downloadCurrentJson(): boolean {
    if (!this.activeJson) {
      this.options.onToast?.('No graph loaded to download.', { variant: 'error' });
      return false;
    }
    const filename = sanitizeGraphFilename(
      this.activeSource?.filename ?? this.activeGraph?.name ?? 'graph',
    );
    try {
      const blob = new Blob([this.activeJson], { type: 'application/json;charset=utf-8' });
      const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(blob)
        : `data:application/json;charset=utf-8,${encodeURIComponent(this.activeJson)}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      if (url.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
      this.options.onToast?.(`Downloaded ${filename}`);
      return true;
    } catch (err) {
      this.options.onToast?.(`Download failed: ${formatErrorMessage(err)}`, { variant: 'error' });
      return false;
    }
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this.viewer.setTheme(theme);
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public getViewer(): RibcageGraphViewer {
    return this.viewer;
  }

  public getActiveGraph(): ParsedGraph | null {
    return this.activeGraph;
  }

  public getActiveJson(): string | null {
    return this.activeJson;
  }

  public getSource(): GraphSourceState | null {
    return this.activeSource;
  }

  public onShown(): void {
    if (this.destroyed) return;
    this.viewer.fitInitialView();
  }

  public handleEscape(): boolean {
    if (this.pasteModalOpen) {
      this.closePasteModal();
      return true;
    }
    if (this.viewer.getSelection() !== null) {
      this.viewer.clearSelection();
      return true;
    }
    return false;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.loadGeneration += 1;
    this.closePasteModal();
    this.root.removeEventListener('dragenter', this.handleDragEnter);
    this.root.removeEventListener('dragover', this.handleDragOver);
    this.root.removeEventListener('dragleave', this.handleDragLeave);
    this.root.removeEventListener('drop', this.handleDrop);
    this.viewer.destroy();
    this.root.innerHTML = '';
  }
}
