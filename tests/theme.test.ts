import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RibcageFlowGraph } from '../src/flow/FlowGraph';
import { mapMdColorSchemeToTheme, resolveInitialTheme } from '../src/shared/theme';
import { parseRigSpecJson } from '../src/spec/loader';
import { RibcageRigViewer } from '../src/viewer/RigViewer';

const FIXTURE_SPEC = parseRigSpecJson(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'), 'utf-8'),
);

function flushMutations(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('theme switching & Zensical [data-md-color-scheme] sync', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-md-color-scheme');
    document.documentElement.removeAttribute('data-theme');
  });

  it('maps Material/Zensical color schemes accurately', () => {
    expect(mapMdColorSchemeToTheme('slate')).toBe('dark');
    expect(mapMdColorSchemeToTheme('default')).toBe('light');
    expect(mapMdColorSchemeToTheme('unknown')).toBeNull();

    document.body.setAttribute('data-md-color-scheme', 'default');
    expect(resolveInitialTheme()).toBe('light');

    document.body.setAttribute('data-md-color-scheme', 'slate');
    expect(resolveInitialTheme()).toBe('dark');
  });

  it('syncs RibcageRigViewer and RibcageFlowGraph when data-md-color-scheme changes', async () => {
    document.body.setAttribute('data-md-color-scheme', 'slate');

    const viewerEl = document.createElement('div');
    const flowEl = document.createElement('div');
    document.body.append(viewerEl, flowEl);

    const viewer = new RibcageRigViewer(viewerEl, { spec: FIXTURE_SPEC });
    const flow = new RibcageFlowGraph(flowEl, { spec: FIXTURE_SPEC });
    await flushMutations();

    expect(viewer.getTheme()).toBe('dark');
    expect(viewerEl.getAttribute('data-theme')).toBe('dark');
    expect(flow.getTheme()).toBe('dark');
    expect(flowEl.getAttribute('data-theme')).toBe('dark');

    // Simulate Zensical toggling to light ("default")
    document.body.setAttribute('data-md-color-scheme', 'default');
    await flushMutations();

    expect(viewer.getTheme()).toBe('light');
    expect(viewerEl.getAttribute('data-theme')).toBe('light');
    expect(flow.getTheme()).toBe('light');
    expect(flowEl.getAttribute('data-theme')).toBe('light');

    // Simulate Zensical toggling back to dark ("slate") on documentElement
    document.body.removeAttribute('data-md-color-scheme');
    document.documentElement.setAttribute('data-md-color-scheme', 'slate');
    await flushMutations();

    expect(viewer.getTheme()).toBe('dark');
    expect(flow.getTheme()).toBe('dark');

    // Local button toggle still works independently
    const themeBtn = viewerEl.querySelector<HTMLButtonElement>('button[data-action="theme"]');
    expect(themeBtn).not.toBeNull();
    themeBtn!.click();
    expect(viewer.getTheme()).toBe('light');
    expect(viewerEl.getAttribute('data-theme')).toBe('light');

    viewer.destroy();
    flow.destroy();
  });

  it('supports viewer explode pin toggle without moving camera on passive hover', async () => {
    const viewerEl = document.createElement('div');
    document.body.appendChild(viewerEl);

    const viewer = new RibcageRigViewer(viewerEl, { spec: FIXTURE_SPEC });
    await flushMutations();

    expect(viewer.isExploded()).toBe(false);
    const anglesBefore = viewer.getOrbitAngles();

    // Passive pointermove should never move the camera
    const canvas = viewerEl.querySelector('canvas')!;
    canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 250, clientY: 180 }));
    expect(viewer.getOrbitAngles()).toEqual(anglesBefore);

    // Clicking EXPLODE button toggles pinned exploded state
    const explodeBtn = viewerEl.querySelector<HTMLButtonElement>('button[data-action="explode"]')!;
    explodeBtn.click();
    expect(viewer.isExploded()).toBe(true);
    expect(explodeBtn.getAttribute('aria-pressed')).toBe('true');

    viewer.destroy();
  });
});
