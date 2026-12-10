import { loadRigSpec, shortDriverName } from '../spec/loader';
import type { RigSpec, ThemeMode, WorldKey } from '../spec/types';
import {
  createEl,
  flattenRigHierarchy,
  markWidgetMounted,
  readSpecSourceFromElement,
  unmarkWidgetMounted,
  type FlattenedRigNode,
} from '../shared/dom';
import { observeHostColorScheme, resolveInitialTheme } from '../shared/theme';
import '../styles/tokens.css';
import './flow.css';

export interface FlowGraphItem {
  name: string;
  summary: string;
}

export interface RibcageFlowGraphOptions {
  spec?: RigSpec | string;
  baseUrl?: string;
  theme?: ThemeMode;
  world?: WorldKey;
  graphs?: Array<string | FlowGraphItem>;
  onThemeChange?: (theme: ThemeMode) => void;
  onWorldChange?: (world: WorldKey) => void;
}

interface WorldMetadata {
  key: WorldKey;
  label: string;
  caption: string;
}

const KNOWN_WORLDS: WorldMetadata[] = [
  {
    key: 'mujoco',
    label: 'MuJoCo',
    caption: 'Physics simulation backend · deterministic step & virtual sensors',
  },
  {
    key: 'real',
    label: 'Real HW',
    caption: 'Live robot hardware backend · WebRTC / UDP transport',
  },
  {
    key: 'replay',
    label: 'Replay',
    caption: 'Deterministic log playback · offline regression & debugging',
  },
];

const SVG_NS = 'http://www.w3.org/2000/svg';

function formatDriverModule(driverPath: string | undefined): string {
  if (!driverPath) return 'no driver bound for world';
  const colonIdx = driverPath.lastIndexOf(':');
  return colonIdx > 0 ? driverPath.slice(0, colonIdx) : driverPath;
}

function deriveControlGraphs(
  nodes: FlattenedRigNode[],
  explicit?: Array<string | FlowGraphItem>,
): FlowGraphItem[] {
  const allInputs: string[] = [];
  const allOutputs: string[] = [];
  for (const node of nodes) {
    const prefix = node.isRoot ? '' : `${node.mountName}.`;
    for (const inp of node.spec.contract?.inputs ?? []) {
      allInputs.push(`${prefix}${inp.port}`);
    }
    for (const out of node.spec.contract?.outputs ?? []) {
      allOutputs.push(`${prefix}${out.port}`);
    }
  }

  const primaryCmd = allInputs[0] ?? 'cmd';
  const defaultSummaries: Record<string, string> = {
    teleop: `joystick → ${primaryCmd}`,
    nav: `${allOutputs.filter((p) => /odom|scan|lidar/i.test(p)).slice(0, 2).join(', ') || allOutputs[0] || 'sensors'} → ${primaryCmd}`,
    policy: `${allOutputs.filter((p) => /camera|odom|scan/i.test(p)).slice(0, 2).join(', ') || allOutputs[0] || 'obs'} → ${primaryCmd}`,
  };

  if (explicit && explicit.length > 0) {
    return explicit.map((entry) => {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        return {
          name: trimmed,
          summary: defaultSummaries[trimmed.toLowerCase()] ?? `consumes contract → ${primaryCmd}`,
        };
      }
      return entry;
    });
  }

  return [
    { name: 'teleop', summary: defaultSummaries.teleop! },
    { name: 'nav', summary: defaultSummaries.nav! },
    { name: 'policy', summary: defaultSummaries.policy! },
  ];
}

function createArrowConnector(isActive: boolean): HTMLElement {
  const wrap = createEl('div', `rc-flow-connector${isActive ? ' is-active' : ''}`);
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 26 16');

  const line = document.createElementNS(SVG_NS, 'line');
  line.setAttribute('x1', '0');
  line.setAttribute('y1', '8');
  line.setAttribute('x2', '20');
  line.setAttribute('y2', '8');

  const tip = document.createElementNS(SVG_NS, 'polygon');
  tip.setAttribute('points', '18,4 25,8 18,12');

  svg.append(line, tip);
  wrap.appendChild(svg);
  return wrap;
}

export class RibcageFlowGraph {
  private readonly container: HTMLElement;
  private readonly options: RibcageFlowGraphOptions;

  private theme: ThemeMode;
  private world: WorldKey;
  private spec: RigSpec | null = null;
  private nodes: FlattenedRigNode[] = [];
  private destroyed = false;
  private loadGeneration = 0;

  private themeBtnEl!: HTMLButtonElement;
  private headerTitleEl!: HTMLElement;
  private bodyHostEl!: HTMLElement;

  // Dynamic Column-1 nodes (only these update when switching world tabs)
  private worldTabButtons = new Map<WorldKey, HTMLButtonElement>();
  private worldCaptionEl: HTMLElement | null = null;
  private driverListEl: HTMLElement | null = null;

  private stopThemeObserver: (() => void) | null = null;

  constructor(container: HTMLElement, options: RibcageFlowGraphOptions = {}) {
    this.container = container;
    this.options = options;

    markWidgetMounted(container);
    this.container.classList.add('ribcage-flow-graph');
    this.theme = resolveInitialTheme(options.theme, container);
    this.world =
      options.world ??
      (container.getAttribute('data-world')?.trim() as WorldKey) ??
      'mujoco';

    const specSource = options.spec ?? readSpecSourceFromElement(container);

    this.buildShellDom();
    this.applyThemeAttribute();

    this.stopThemeObserver = observeHostColorScheme((nextTheme) => {
      if (!this.destroyed && nextTheme !== this.theme) {
        this.setTheme(nextTheme);
      }
    });

    if (specSource) {
      void this.setSpec(specSource);
    } else {
      this.showStatus('No rig.spec.v1 source provided (set data-spec or options.spec).', true);
    }
  }

  private buildShellDom(): void {
    this.container.innerHTML = '';

    const header = createEl('div', 'rc-flow-header');
    const titleGroup = createEl('div', 'rc-flow-title-group');
    this.headerTitleEl = createEl('span', 'rc-flow-title', 'WORLD → RIG → CONTRACT → GRAPH');
    const subtitle = createEl('span', 'rc-flow-subtitle', 'HARDWARE ABSTRACTION PIPELINE');
    titleGroup.append(this.headerTitleEl, subtitle);

    const controls = createEl('div', 'rc-flow-controls');
    this.themeBtnEl = createEl('button', 'rc-btn');
    this.themeBtnEl.type = 'button';
    this.themeBtnEl.setAttribute('data-action', 'theme');
    this.themeBtnEl.addEventListener('click', () => {
      this.setTheme(this.theme === 'dark' ? 'light' : 'dark');
    });
    controls.appendChild(this.themeBtnEl);

    header.append(titleGroup, controls);
    this.bodyHostEl = createEl('div', 'rc-flow-body-host');
    this.container.append(header, this.bodyHostEl);
    this.updateThemeButtonLabel();
  }

  private showStatus(message: string, isError = false): void {
    this.bodyHostEl.innerHTML = '';
    const msg = createEl('div', `rc-status-msg${isError ? ' is-error' : ''}`, message);
    this.bodyHostEl.appendChild(msg);
  }

  public async setSpec(source: RigSpec | string): Promise<void> {
    const gen = ++this.loadGeneration;
    this.showStatus('Loading rig.spec.v1...');

    try {
      const loaded = await loadRigSpec(source, { baseUrl: this.options.baseUrl });
      if (this.destroyed || gen !== this.loadGeneration) return;
      this.spec = loaded.spec;
      this.nodes = flattenRigHierarchy(loaded.spec);
      this.renderFullPipeline();
    } catch (err) {
      if (this.destroyed || gen !== this.loadGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Error loading rig spec: ${msg}`, true);
    }
  }

  private getAvailableWorlds(): WorldMetadata[] {
    const map = new Map<string, WorldMetadata>();
    for (const w of KNOWN_WORLDS) {
      map.set(w.key, w);
    }
    for (const node of this.nodes) {
      for (const k of Object.keys(node.spec.drivers ?? {})) {
        if (!map.has(k)) {
          map.set(k, {
            key: k,
            label: k,
            caption: `Custom driver target (${k})`,
          });
        }
      }
    }
    return Array.from(map.values());
  }

  private renderFullPipeline(): void {
    if (!this.spec) return;

    this.bodyHostEl.innerHTML = '';
    this.worldTabButtons.clear();

    const grid = createEl('div', 'rc-flow-grid');

    // Column 1: World / Drivers (swaps per world)
    const worldCol = createEl('section', 'rc-flow-col');
    worldCol.setAttribute('data-column', 'world');
    const worldHead = createEl('div', 'rc-flow-col-head');
    worldHead.append(
      createEl('span', 'rc-flow-col-title', '1 · World / Drivers'),
      createEl('span', 'rc-flow-col-tag is-swaps', 'SWAPS PER WORLD'),
    );
    const worldBody = createEl('div', 'rc-flow-col-body');

    const tabsEl = createEl('div', 'rc-world-tabs');
    tabsEl.setAttribute('role', 'tablist');
    const worlds = this.getAvailableWorlds();
    if (!worlds.some((w) => w.key === this.world) && worlds[0]) {
      this.world = worlds[0].key;
    }

    for (const w of worlds) {
      const tab = createEl('button', 'rc-world-tab', w.label);
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('data-world-tab', w.key);
      tab.setAttribute('aria-selected', String(w.key === this.world));
      tab.addEventListener('click', () => {
        this.setWorld(w.key);
      });
      this.worldTabButtons.set(w.key, tab);
      tabsEl.appendChild(tab);
    }

    this.worldCaptionEl = createEl('div', 'rc-world-caption');
    this.driverListEl = createEl('div', 'rc-driver-list');
    this.driverListEl.setAttribute('data-slot', 'drivers');

    worldBody.append(tabsEl, this.worldCaptionEl, this.driverListEl);
    worldCol.append(worldHead, worldBody);

    // Column 2: Rig (unchanged across worlds)
    const rigCol = this.buildRigColumn(this.spec);

    // Column 3: Contract (unchanged across worlds)
    const contractCol = this.buildContractColumn();

    // Column 4: Control Graphs (unchanged across worlds)
    const graphsCol = this.buildGraphsColumn();

    grid.append(
      worldCol,
      createArrowConnector(true),
      rigCol,
      createArrowConnector(false),
      contractCol,
      createArrowConnector(false),
      graphsCol,
    );

    this.bodyHostEl.appendChild(grid);
    this.updateDriversOnly();
  }

  private buildRigColumn(root: RigSpec): HTMLElement {
    const col = createEl('section', 'rc-flow-col');
    col.setAttribute('data-column', 'rig');

    const head = createEl('div', 'rc-flow-col-head');
    head.append(
      createEl('span', 'rc-flow-col-title', '2 · Rig'),
      createEl('span', 'rc-flow-col-tag', 'UNCHANGED'),
    );

    const body = createEl('div', 'rc-flow-col-body');
    const rigBox = createEl('div', 'rc-rig-box');
    rigBox.appendChild(createEl('div', 'rc-rig-main-name', root.name));

    const rootLinkRow = createEl('div', 'rc-rig-kv');
    rootLinkRow.append('root_link', createEl('strong', undefined, root.root_link));

    const baseRow = createEl('div', 'rc-rig-kv');
    baseRow.append('geometry', createEl('strong', undefined, root.base.kind));

    const framesRow = createEl('div', 'rc-rig-kv');
    framesRow.append(
      'tf frames',
      createEl('strong', undefined, String(root.frames.length + 1)),
    );

    rigBox.append(rootLinkRow, baseRow, framesRow);
    body.appendChild(rigBox);

    const subNodes = this.nodes.filter((n) => !n.isRoot);
    if (subNodes.length > 0) {
      const mountsWrap = createEl('div', 'rc-mount-badges');
      for (const sub of subNodes) {
        const badge = createEl('div', 'rc-mount-badge');
        const label = createEl('span', undefined, `+ ${sub.mountName} (${sub.spec.name})`);
        const parent = createEl('span', 'rc-mount-badge-parent', `@ ${sub.parentFrame}`);
        badge.append(label, parent);
        mountsWrap.appendChild(badge);
      }
      body.appendChild(mountsWrap);
    }

    col.append(head, body);
    return col;
  }

  private buildContractColumn(): HTMLElement {
    const col = createEl('section', 'rc-flow-col');
    col.setAttribute('data-column', 'contract');

    const head = createEl('div', 'rc-flow-col-head');
    head.append(
      createEl('span', 'rc-flow-col-title', '3 · Contract'),
      createEl('span', 'rc-flow-col-tag', 'UNCHANGED'),
    );

    const body = createEl('div', 'rc-flow-col-body');

    for (const node of this.nodes) {
      const contract = node.spec.contract;
      if (!contract) continue;

      const group = createEl('div', `rc-contract-group${node.isRoot ? '' : ' is-subrig'}`);
      const cHead = createEl('div', 'rc-contract-head');
      cHead.append(
        createEl('span', 'rc-contract-name', contract.name),
        createEl('span', 'rc-contract-owner', node.isRoot ? node.spec.name : `${node.mountName}`),
      );
      group.appendChild(cHead);

      for (const inp of contract.inputs) {
        const row = createEl('div', 'rc-flow-port is-in');
        const label = createEl('span', 'rc-flow-port-label');
        label.append(createEl('span', 'rc-flow-port-dir', '← IN'), inp.port);
        row.append(label, createEl('span', 'rc-flow-port-type', inp.type));
        group.appendChild(row);
      }

      for (const out of contract.outputs) {
        const row = createEl('div', 'rc-flow-port is-out');
        const label = createEl('span', 'rc-flow-port-label');
        label.append(createEl('span', 'rc-flow-port-dir', '→ OUT'), out.port);
        row.append(label, createEl('span', 'rc-flow-port-type', out.type));
        group.appendChild(row);
      }

      body.appendChild(group);
    }

    col.append(head, body);
    return col;
  }

  private buildGraphsColumn(): HTMLElement {
    const col = createEl('section', 'rc-flow-col');
    col.setAttribute('data-column', 'graphs');

    const head = createEl('div', 'rc-flow-col-head');
    head.append(
      createEl('span', 'rc-flow-col-title', '4 · Control Graphs'),
      createEl('span', 'rc-flow-col-tag', 'UNCHANGED'),
    );

    const body = createEl('div', 'rc-flow-col-body');
    const list = createEl('div', 'rc-graph-list');

    const attrGraphs = this.container
      .getAttribute('data-graphs')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const graphs = deriveControlGraphs(
      this.nodes,
      this.options.graphs ?? (attrGraphs && attrGraphs.length > 0 ? attrGraphs : undefined),
    );

    for (const g of graphs) {
      const card = createEl('div', 'rc-graph-card');
      const top = createEl('div', 'rc-graph-top');
      top.append(
        createEl('span', 'rc-graph-name', g.name),
        createEl('span', 'rc-graph-kind', 'rc.Graph'),
      );
      card.append(top, createEl('div', 'rc-graph-wiring', g.summary));
      list.appendChild(card);
    }

    body.appendChild(list);
    col.append(head, body);
    return col;
  }

  /**
   * Swaps ONLY the World/Driver bindings inside Column 1.
   * Columns 2 (Rig), 3 (Contract), and 4 (Control Graphs) remain untouched.
   */
  private updateDriversOnly(): void {
    if (!this.driverListEl || !this.worldCaptionEl) return;

    this.container.setAttribute('data-world', this.world);
    for (const [key, btn] of this.worldTabButtons.entries()) {
      btn.setAttribute('aria-selected', String(key === this.world));
    }

    const meta = this.getAvailableWorlds().find((w) => w.key === this.world);
    this.worldCaptionEl.textContent = meta?.caption ?? `Driver bindings for "${this.world}"`;

    this.driverListEl.innerHTML = '';
    for (const node of this.nodes) {
      const driverPath = node.spec.drivers?.[this.world];
      const item = createEl('div', `rc-driver-item${node.isRoot ? '' : ' is-subrig'}`);
      item.setAttribute('data-driver-rig', node.spec.name);

      const rigRow = createEl('div', 'rc-driver-rig');
      const rigLabel = node.isRoot ? node.spec.name : `+ ${node.mountName} (${node.spec.name})`;
      rigRow.append(
        createEl('span', 'rc-driver-rig-name', rigLabel),
        createEl('span', undefined, this.world.toUpperCase()),
      );

      item.append(
        rigRow,
        createEl('div', 'rc-driver-class', shortDriverName(driverPath)),
        createEl('div', 'rc-driver-module', formatDriverModule(driverPath)),
      );
      this.driverListEl.appendChild(item);
    }
  }

  public setWorld(world: WorldKey): void {
    if (this.world === world && this.driverListEl?.childElementCount) {
      return;
    }
    this.world = world;
    this.updateDriversOnly();
    this.options.onWorldChange?.(world);
    this.container.dispatchEvent(
      new CustomEvent('ribcage:world-change', { detail: { world }, bubbles: true }),
    );
  }

  public getWorld(): WorldKey {
    return this.world;
  }

  private applyThemeAttribute(): void {
    this.container.setAttribute('data-theme', this.theme);
  }

  private updateThemeButtonLabel(): void {
    if (!this.themeBtnEl) return;
    this.themeBtnEl.textContent = this.theme === 'dark' ? 'WHITE' : 'DARK';
    this.themeBtnEl.setAttribute(
      'aria-label',
      `Switch flow graph to ${this.theme === 'dark' ? 'white' : 'dark'} theme`,
    );
  }

  public setTheme(theme: ThemeMode): void {
    this.theme = theme;
    this.applyThemeAttribute();
    this.updateThemeButtonLabel();
    this.options.onThemeChange?.(theme);
    this.container.dispatchEvent(
      new CustomEvent('ribcage:theme-change', { detail: { theme }, bubbles: true }),
    );
  }

  public getTheme(): ThemeMode {
    return this.theme;
  }

  public destroy(): void {
    this.destroyed = true;
    this.stopThemeObserver?.();
    this.worldTabButtons.clear();
    unmarkWidgetMounted(this.container);
  }
}
