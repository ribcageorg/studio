import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DIAGRAM_BRANCH,
  DEFAULT_DIAGRAM_REPO,
  RibcageDiagram,
  RibcageRigViewer,
  RibcageWidgets,
  getInstance,
  highlightDiagramPython,
  linkCodeBlockFilenames,
  mountAll,
  parseDiagramDsl,
  resolveDiagramLink,
  unmount,
} from '../src/embed/index';
import { isWidgetMounted } from '../src/shared/dom';

const FIXTURE_SPEC_RAW = fs.readFileSync(
  path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'),
  'utf-8',
);

function flushAsync(ms = 15): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('RibcageDiagram DSL parser, link resolver & Python highlighter', () => {
  it('resolves relative file/dir links, anchors, root paths, and absolute URLs', () => {
    expect(resolveDiagramLink('')).toBeNull();
    expect(resolveDiagramLink('https://example.com/a')).toBe('https://example.com/a');
    expect(resolveDiagramLink('#section')).toBe('#section');
    expect(resolveDiagramLink('/docs/ref')).toBe('/docs/ref');

    expect(resolveDiagramLink('rigs/go2.py#L63-L75')).toBe(
      `${DEFAULT_DIAGRAM_REPO}/blob/${DEFAULT_DIAGRAM_BRANCH}/rigs/go2.py#L63-L75`,
    );
    expect(resolveDiagramLink('hardware/go2/rust/src')).toBe(
      `${DEFAULT_DIAGRAM_REPO}/tree/${DEFAULT_DIAGRAM_BRANCH}/hardware/go2/rust/src`,
    );
    expect(
      resolveDiagramLink('src/main.rs#L10', 'https://github.com/acme/bot/', 'dev'),
    ).toBe('https://github.com/acme/bot/blob/dev/src/main.rs#L10');
  });

  it('highlights Python snippets with Stream/SinkPort accents, class links, and HTML escaping', () => {
    const html = highlightDiagramPython(
      [
        '@rc.rig',
        'class Go2Contract(rc.Contract):',
        '    odom: rc.Stream[Odometry]',
        '    cmd_vel: rc.SinkPort[Twist] # <unsafe>',
      ].join('\n'),
      'https://github.com/ribcageorg/ribcage/blob/master/contracts.py',
    );

    expect(html).toContain('<span class="nd">@rc.rig</span>');
    expect(html).toContain(
      '<a class="nc rcg-sym" href="https://github.com/ribcageorg/ribcage/blob/master/contracts.py" target="_blank" rel="noopener">Go2Contract</a>',
    );
    expect(html).toContain('<span class="rcg-hl-out">Stream</span>');
    expect(html).toContain('<span class="rcg-hl-in">SinkPort</span>');
    expect(html).toContain('&lt;unsafe&gt;');
    expect(html).not.toContain('<unsafe>');
  });

  it('parses node, code, container, viewer, row, group, simple & multi-port edges', () => {
    const dsl = `
      # Comment line
      node mujoco "MuJoCo Driver" sub="MujocoGo2WebRtc" file="hardware/go2/mujoco.py" link="hardware/go2/mujoco.py#L926"
      node real "Real World Driver" sub="unitree driver" file="hardware/go2/rust/src" mono="false"

      container rig "RIG" file="rigs/go2.py" link="rigs/go2.py#L63-L75" accent="primary" {
        code {
          @rc.rig(category="quadruped")
          class Go2Rig(rc.Rig):
              pass
        }
        viewer "../../assets/specs/go2_webrtc.rig.json" height="250px" title="URDF" render="wireframe" tf="on" grid="none" chrome="none" border="tf"
        code contract "CONTRACT" file="hardware/go2/contracts.py" accent="out" {
          class Go2Contract(rc.Contract):
              odom: rc.Stream[Odometry]
              cmd_vel: rc.SinkPort[Twist]
        }
        row {
          node tracker "TargetTracker" sub="rc.Node" accent="out"
          node limiter "clamp_twist" sub="@rc.node" accent="in"
          tracker -> limiter "raw_cmd"
        }
      }

      code standalone "SCRIPT" file="demo.py" {
        def run():
            return True
      }

      node graphs "Control Graphs" sub="utilize contract"

      group drivers = mujoco, real
      drivers -> rig "satisfy" pierce
      rig -> graphs pierce [
        odom: out link="hardware/go2/contracts.py#L40"
        cmd_vel: in
      ]
    `;

    const parsed = parseDiagramDsl(dsl);
    expect(parsed.nodes.size).toBe(5);
    expect(parsed.groups.get('drivers')?.members).toEqual(['mujoco', 'real']);
    expect(parsed.edges).toHaveLength(2);

    const mujoco = parsed.nodes.get('mujoco');
    expect(mujoco?.kind === 'node' && mujoco.subMono).toBe(true);
    const real = parsed.nodes.get('real');
    expect(real?.kind === 'node' && real.subMono).toBe(false);

    const rig = parsed.nodes.get('rig');
    expect(rig?.kind).toBe('container');
    if (rig?.kind === 'container') {
      expect(rig.children.map((c) => c.kind)).toEqual(['code', 'viewer', 'code', 'row']);
      const viewerChild = rig.children[1];
      expect(viewerChild?.kind).toBe('viewer');
      if (viewerChild?.kind === 'viewer') {
        expect(viewerChild.spec).toBe('../../assets/specs/go2_webrtc.rig.json');
        expect(viewerChild.height).toBe('250px');
        expect(viewerChild.border).toBe('tf');
        expect(viewerChild.chrome).toBe('none');
      }
      const rowChild = rig.children[3];
      expect(rowChild?.kind).toBe('row');
      if (rowChild?.kind === 'row') {
        expect(rowChild.parsed.nodes.size).toBe(2);
        expect(rowChild.parsed.edges).toEqual([
          { from: 'tracker', to: 'limiter', label: 'raw_cmd', ports: null, pierce: false },
        ]);
      }
    }

    expect(parsed.edges[0]).toEqual({
      from: 'drivers',
      to: 'rig',
      label: 'satisfy',
      ports: null,
      pierce: true,
    });
    expect(parsed.edges[1]).toEqual({
      from: 'rig',
      to: 'graphs',
      pierce: true,
      ports: [
        { name: 'odom', dir: 'out', link: 'hardware/go2/contracts.py#L40' },
        { name: 'cmd_vel', dir: 'in', link: '' },
      ],
    });
  });

  it('handles empty or malformed DSL without throwing', () => {
    const empty = parseDiagramDsl('   \n# only comments\n// another comment\n');
    expect(empty.nodes.size).toBe(0);
    expect(empty.groups.size).toBe(0);
    expect(empty.edges).toHaveLength(0);

    const malformed = parseDiagramDsl('unknown directive ???\na ->\ncontainer broken {');
    expect(malformed.nodes.size).toBe(0);
    expect(malformed.edges).toHaveLength(0);
  });
});

describe('RibcageDiagram rendering, unified mountAll() nested viewer mounting, theme sync & destroy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
  });

  it('renders complete architecture diagram DOM and mounts nested .ribcage-rig-viewer in one mountAll() pass', async () => {
    // Mock fetch so nested RibcageRigViewer can load the fixture spec cleanly
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(FIXTURE_SPEC_RAW, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const el = document.createElement('div');
    el.className = 'rc-graph';
    el.dataset.repo = 'https://github.com/ribcageorg/ribcage';
    el.dataset.branch = 'master';
    el.innerHTML = `
      <script type="text/rc-graph">
        node mujoco "MuJoCo Driver" sub="MujocoGo2WebRtc" file="hardware/go2/mujoco.py"
        node real "Real World Driver" sub="Unitree Go2"
        container rig "RIG" file="rigs/go2.py" link="rigs/go2.py#L63-L75" {
          code {
            class Go2Rig(rc.Rig):
                urdf = robots.go2
          }
          viewer "https://ribcage.org/assets/specs/go2_mid360.rig.json" height="240px" title="URDF" render="wireframe" tf="on" grid="none" chrome="none" border="tf"
          row {
            node a "NodeA" accent="out"
            node b "NodeB" accent="in"
            a -> b "stream"
          }
        }
        node graphs "Control Graphs" sub="utilize contract"
        group drivers = mujoco, real
        drivers -> rig "satisfy"
        rig -> graphs [
          odom: out
          cmd_vel: in
        ]
      </script>
    `;
    document.body.appendChild(el);

    const mounted = mountAll(document);
    // Single pass mounts BOTH RibcageDiagram and the nested RibcageRigViewer!
    expect(mounted).toHaveLength(2);
    expect(mounted[0]).toBeInstanceOf(RibcageDiagram);
    expect(mounted[1]).toBeInstanceOf(RibcageRigViewer);
    expect(getInstance(el)).toBe(mounted[0]);

    const nestedViewerEl = el.querySelector<HTMLElement>('.ribcage-rig-viewer')!;
    expect(nestedViewerEl).not.toBeNull();
    expect(getInstance(nestedViewerEl)).toBe(mounted[1]);
    expect(isWidgetMounted(nestedViewerEl)).toBe(true);
    expect(nestedViewerEl.dataset.spec).toBe('https://ribcage.org/assets/specs/go2_mid360.rig.json');
    expect(nestedViewerEl.dataset.renderStyle).toBe('wireframe');
    expect(nestedViewerEl.dataset.wheelZoom).toBe('modifier');
    expect(nestedViewerEl.dataset.camera).toBe('ortho');

    // Second mountAll() is strictly idempotent (zero double-mounting)
    expect(mountAll(document)).toHaveLength(0);

    // Verify rendered structural classes
    expect(el.querySelector('.rcg-grid')).not.toBeNull();
    expect(el.querySelector('.rcg-stack')).not.toBeNull();
    expect(el.querySelector('.rcg-bracket')).not.toBeNull();
    expect(el.querySelector('.rcg-edge-label')?.textContent).toBe('satisfy');
    expect(el.querySelector('.rcg-viewer-slot.rcg-viewer--clean')).not.toBeNull();
    expect(el.querySelector('.rcg-subgrid')).not.toBeNull();
    expect(el.querySelector('.rcg-port--out .rcg-port-label')?.textContent).toBe('odom');
    expect(el.querySelector('.rcg-port--in .rcg-port-label')?.textContent).toBe('cmd_vel');
    expect(el.querySelector<HTMLAnchorElement>('a.rcg-container-head')?.href).toBe(
      'https://github.com/ribcageorg/ribcage/blob/master/rigs/go2.py#L63-L75',
    );

    unmount(nestedViewerEl);
    unmount(el);
    expect(isWidgetMounted(el)).toBe(false);
    expect(isWidgetMounted(nestedViewerEl)).toBe(false);
  });

  it('syncs theme with data-md-color-scheme and disconnects ResizeObserver on destroy()', async () => {
    let disconnected = false;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    document.body.setAttribute('data-md-color-scheme', 'slate');

    const el = document.createElement('div');
    el.className = 'rc-graph';
    el.innerHTML = `<script type="text/rc-graph">
      node a "Alpha"
      node b "Beta"
      a -> b "edge"
    </script>`;
    document.body.appendChild(el);

    const diagram = new RibcageDiagram(el);
    expect(diagram.getTheme()).toBe('dark');
    expect(el.getAttribute('data-theme')).toBe('dark');
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#0c0d0f');

    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushAsync();
    expect(diagram.getTheme()).toBe('light');
    expect(el.getAttribute('data-theme')).toBe('light');
    expect(el.style.getPropertyValue('--rc-bg0')).toBe('#ffffff');

    diagram.setTheme('dark');
    expect(diagram.getTheme()).toBe('dark');

    diagram.destroy();
    expect(disconnected).toBe(true);
    expect(isWidgetMounted(el)).toBe(false);
    expect(el.dataset.rcGraphMounted).toBeUndefined();

    // Subsequent host theme changes after destroy do not mutate element
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushAsync();
    expect(el.getAttribute('data-theme')).toBe('dark');

    expect(RibcageWidgets.RibcageDiagram).toBe(RibcageDiagram);
  });

  it('links titled code block filenames idempotently inside .md-typeset', () => {
    document.body.innerHTML = `
      <div class="md-typeset">
        <div class="highlight">
          <span class="filename">rigs/go2.py#L63-L77</span>
          <pre><code>pass</code></pre>
        </div>
        <div class="highlight">
          <span class="filename">Not a file path</span>
          <pre><code>pass</code></pre>
        </div>
      </div>
    `;

    expect(linkCodeBlockFilenames(document)).toBe(1);
    const link = document.querySelector<HTMLAnchorElement>('.filename a.rc-code-file-link');
    expect(link).not.toBeNull();
    expect(link?.href).toBe('https://github.com/ribcageorg/ribcage/blob/master/rigs/go2.py#L63-L77');
    expect(link?.textContent).toContain('rigs/go2.py');

    // Second invocation is idempotent
    expect(linkCodeBlockFilenames(document)).toBe(0);
  });
});
