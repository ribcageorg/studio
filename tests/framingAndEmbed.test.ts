import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rendererSpyRecords = vi.hoisted(
  () =>
    [] as Array<{
      params: Record<string, unknown> | undefined;
      clearCalls: Array<[unknown, number | undefined]>;
    }>,
);
const rendererSpyState = vi.hoisted(() => ({ enabled: false }));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class InstrumentedWebGLRenderer extends actual.WebGLRenderer {
    constructor(params?: import('three').WebGLRendererParameters) {
      if (rendererSpyState.enabled) {
        const record = {
          params: params as Record<string, unknown> | undefined,
          clearCalls: [] as Array<[unknown, number | undefined]>,
        };
        rendererSpyRecords.push(record);
        return {
          setPixelRatio: vi.fn(),
          setSize: vi.fn(),
          setClearColor: vi.fn((color: unknown, alpha?: number) => {
            record.clearCalls.push([color, alpha]);
          }),
          render: vi.fn(),
          dispose: vi.fn(),
          toneMapping: actual.NoToneMapping,
          toneMappingExposure: 1,
          getContext: () => null,
        } as unknown as InstrumentedWebGLRenderer;
      }
      super(params);
    }
  }
  return {
    ...actual,
    WebGLRenderer: InstrumentedWebGLRenderer,
  };
});

import * as THREE from 'three';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import { parseRigSpecJson } from '../src/spec/loader';
import type { RigSpec } from '../src/spec/types';
import {
  HOME_TARGET_FILL_RATIO,
  StudioViewport,
  computeProjectedBoxFraming,
  measureProjectedBoxCoverage,
} from '../src/studio/StudioViewport';
import { getThemePalette } from '../src/shared/theme';

const DEFAULT_AZIMUTH = Math.PI * 0.25;
const DEFAULT_ELEVATION = 0.48;
const PERSP_FOV_DEG = 38;

function makeBoxRig(name: string, size: [number, number, number], centerZ = size[2] * 0.5): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link: 'base_link',
    base: {
      kind: 'primitives',
      links: ['base_link'],
      bodies: [
        {
          name: `${name}_body`,
          link: 'base_link',
          xyz: [0, 0, centerZ],
          shape: { kind: 'box', size },
        },
      ],
    },
    frames: [
      {
        name: 'top_mount',
        parent: 'base_link',
        xyz: [0, 0, centerZ + size[2] * 0.5],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [],
  };
}

function makeMountedGo2Mid360Spec(): RigSpec {
  const sensor = makeBoxRig('mid360', [0.09, 0.09, 0.08], 0.04);
  const compute = makeBoxRig('jetson_orin', [0.16, 0.12, 0.05], 0.025);
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2_webrtc_compute_mid360',
    root_link: 'base_link',
    base: {
      kind: 'primitives',
      links: ['base_link'],
      bodies: [
        {
          name: 'chassis',
          link: 'base_link',
          xyz: [0, 0, 0.28],
          shape: { kind: 'box', size: [0.7, 0.31, 0.4] },
        },
      ],
    },
    frames: [
      { name: 'back_deck', parent: 'base_link', xyz: [-0.08, 0, 0.48], rpy_deg: [0, 0, 0] },
      { name: 'head_mount', parent: 'base_link', xyz: [0.24, 0, 0.48], rpy_deg: [0, 0, 0] },
    ],
    mounts: [
      {
        name: 'compute',
        parent: 'back_deck',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
        rig: compute,
      },
      {
        name: 'lidar',
        parent: 'head_mount',
        xyz: [0, 0, 0],
        rpy_deg: [0, 0, 0],
        rig: sensor,
      },
    ],
  };
}

function mockElementRect(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height });
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('Issue #429: view-projected Home framing math', () => {
  const cases: Array<{
    label: string;
    box: THREE.Box3;
    viewports: Array<{ label: string; width: number; height: number }>;
  }> = [
    {
      label: 'small 10cm sensor (Mid-360 / reSpeaker)',
      box: new THREE.Box3(new THREE.Vector3(-0.05, 0, -0.05), new THREE.Vector3(0.05, 0.08, 0.05)),
      viewports: [
        { label: '1280x720 wide', width: 1280, height: 720 },
        { label: '480x480 square', width: 480, height: 480 },
      ],
    },
    {
      label: 'tall humanoid (G1)',
      box: new THREE.Box3(
        new THREE.Vector3(-0.225, 0, -0.225),
        new THREE.Vector3(0.225, 1.32, 0.225),
      ),
      viewports: [
        { label: '1280x720 wide', width: 1280, height: 720 },
        { label: '480x480 square', width: 480, height: 480 },
      ],
    },
    {
      label: 'quadruped (Go2)',
      box: new THREE.Box3(new THREE.Vector3(-0.35, 0, -0.16), new THREE.Vector3(0.35, 0.56, 0.16)),
      viewports: [
        { label: '1280x720 wide', width: 1280, height: 720 },
        { label: '480x480 square', width: 480, height: 480 },
      ],
    },
  ];

  for (const testCase of cases) {
    for (const vp of testCase.viewports) {
      it(`frames ${testCase.label} at ~72% centered in ${vp.label} (Ortho & Persp)`, () => {
        const aspect = vp.width / vp.height;
        const framing = computeProjectedBoxFraming({
          box: testCase.box,
          aspect,
          azimuth: DEFAULT_AZIMUTH,
          elevation: DEFAULT_ELEVATION,
          fovDeg: PERSP_FOV_DEG,
        });

        const cosEl = Math.cos(DEFAULT_ELEVATION);
        const dir = new THREE.Vector3(
          cosEl * Math.cos(DEFAULT_AZIMUTH),
          Math.sin(DEFAULT_ELEVATION),
          cosEl * Math.sin(DEFAULT_AZIMUTH),
        );

        // Orthographic camera check
        const ortho = new THREE.OrthographicCamera(
          -framing.orthoHalfH * aspect,
          framing.orthoHalfH * aspect,
          framing.orthoHalfH,
          -framing.orthoHalfH,
          framing.orthoNear,
          framing.orthoFar,
        );
        ortho.position.copy(framing.center).addScaledVector(dir, framing.orthoDistance);
        ortho.lookAt(framing.center);
        ortho.updateProjectionMatrix();
        ortho.updateMatrixWorld(true);

        const orthoCov = measureProjectedBoxCoverage(testCase.box, ortho);
        expect(orthoCov.allCornersInView).toBe(true);
        expect(Math.abs(orthoCov.boxCenterNdc.x)).toBeLessThan(1e-5);
        expect(Math.abs(orthoCov.boxCenterNdc.y)).toBeLessThan(1e-5);
        expect(Math.abs(orthoCov.projectedCenterNdc.x)).toBeLessThan(1e-5);
        expect(Math.abs(orthoCov.projectedCenterNdc.y)).toBeLessThan(1e-5);
        expect(orthoCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 4);
        expect(orthoCov.limitingFill).toBeGreaterThanOrEqual(0.68);
        expect(orthoCov.limitingFill).toBeLessThanOrEqual(0.76);

        // Perspective camera check
        const persp = new THREE.PerspectiveCamera(
          PERSP_FOV_DEG,
          aspect,
          framing.perspNear,
          framing.perspFar,
        );
        persp.position.copy(framing.center).addScaledVector(dir, framing.perspDistance);
        persp.lookAt(framing.center);
        persp.updateProjectionMatrix();
        persp.updateMatrixWorld(true);

        const perspCov = measureProjectedBoxCoverage(testCase.box, persp);
        expect(perspCov.allCornersInView).toBe(true);
        expect(Math.abs(perspCov.boxCenterNdc.x)).toBeLessThan(1e-5);
        expect(Math.abs(perspCov.boxCenterNdc.y)).toBeLessThan(1e-5);
        expect(perspCov.limitingFill).toBeGreaterThanOrEqual(0.68);
        expect(perspCov.limitingFill).toBeLessThanOrEqual(0.76);
      });
    }
  }
});

describe('Issue #429: StudioViewport Home framing integration', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('tightly frames a ~10cm sensor (Mid-360 / reSpeaker) in wide & square viewports, Ortho & Persp', async () => {
    const sensorSpec = makeBoxRig('mid360', [0.1, 0.1, 0.08], 0.04);
    const host = document.createElement('div');
    document.body.appendChild(host);
    mockElementRect(host, 1280, 720);

    const viewport = new StudioViewport(host, { theme: 'dark', cameraProjection: 'ortho' });
    await viewport.setSpec(sensorSpec, { resetCamera: true });

    // Wide 1280x720 Ortho
    const wideOrtho = viewport.getProjectedAssemblyCoverage()!;
    expect(wideOrtho).not.toBeNull();
    expect(wideOrtho.allCornersInView).toBe(true);
    expect(Math.abs(wideOrtho.boxCenterNdc.x)).toBeLessThan(1e-4);
    expect(Math.abs(wideOrtho.boxCenterNdc.y)).toBeLessThan(1e-4);
    expect(wideOrtho.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(wideOrtho.limitingFill).toBeLessThanOrEqual(0.76);
    // Must NOT be shrunk by the legacy 0.32m half-height clamp
    expect(viewport.getFramingState().orthoHalfH).toBeLessThan(0.15);

    // Wide 1280x720 Persp
    viewport.setCameraProjection('persp');
    const widePersp = viewport.getProjectedAssemblyCoverage()!;
    expect(widePersp.allCornersInView).toBe(true);
    expect(Math.abs(widePersp.boxCenterNdc.x)).toBeLessThan(1e-4);
    expect(Math.abs(widePersp.boxCenterNdc.y)).toBeLessThan(1e-4);
    expect(widePersp.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(widePersp.limitingFill).toBeLessThanOrEqual(0.76);

    // Square 480x480 Persp & Ortho via snapToHome
    mockElementRect(host, 480, 480);
    viewport.snapToHome({ immediate: true });
    const sqPersp = viewport.getProjectedAssemblyCoverage()!;
    expect(sqPersp.allCornersInView).toBe(true);
    expect(sqPersp.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(sqPersp.limitingFill).toBeLessThanOrEqual(0.76);

    viewport.setCameraProjection('ortho');
    const sqOrtho = viewport.getProjectedAssemblyCoverage()!;
    expect(sqOrtho.allCornersInView).toBe(true);
    expect(sqOrtho.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(sqOrtho.limitingFill).toBeLessThanOrEqual(0.76);

    viewport.dispose();
  });

  it('frames mounted Go2+Mid360 by actual unexploded bounds when unexploded, and exploded bounds only when exploded', async () => {
    const spec = makeMountedGo2Mid360Spec();
    const host = document.createElement('div');
    document.body.appendChild(host);
    mockElementRect(host, 1280, 720);

    const viewport = new StudioViewport(host, {
      theme: 'dark',
      exploded: false,
      cameraProjection: 'ortho',
    });
    await viewport.setSpec(spec, { resetCamera: true });

    const unexplodedBounds = viewport.computeCurrentAssemblyBounds();
    const unexplodedCenter = unexplodedBounds.getCenter(new THREE.Vector3());
    const unexplodedState = viewport.getFramingState();
    const unexplodedCov = viewport.getProjectedAssemblyCoverage()!;

    // Target equals actual unexploded AABB center (not pulled up by hypothetical exploded offsets)
    expect(unexplodedState.target.distanceTo(unexplodedCenter)).toBeLessThan(1e-5);
    expect(unexplodedCov.allCornersInView).toBe(true);
    expect(Math.abs(unexplodedCov.boxCenterNdc.x)).toBeLessThan(1e-4);
    expect(Math.abs(unexplodedCov.boxCenterNdc.y)).toBeLessThan(1e-4);
    expect(unexplodedCov.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(unexplodedCov.limitingFill).toBeLessThanOrEqual(0.76);

    // Explode immediately and press Home -> framing must recompute to the exploded bounds
    viewport.setExploded(true, { immediate: true });
    viewport.snapToHome({ immediate: true });

    const explodedBounds = viewport.computeCurrentAssemblyBounds();
    const explodedCenter = explodedBounds.getCenter(new THREE.Vector3());
    const explodedState = viewport.getFramingState();
    const explodedCov = viewport.getProjectedAssemblyCoverage()!;

    expect(explodedCenter.y).toBeGreaterThan(unexplodedCenter.y + 0.05);
    expect(explodedState.target.distanceTo(explodedCenter)).toBeLessThan(1e-5);
    expect(explodedState.orthoHalfH).toBeGreaterThan(unexplodedState.orthoHalfH);
    expect(explodedCov.allCornersInView).toBe(true);
    expect(explodedCov.limitingFill).toBeGreaterThanOrEqual(0.68);
    expect(explodedCov.limitingFill).toBeLessThanOrEqual(0.76);

    // Unexplode and snap Home -> restores exact tight unexploded framing
    viewport.setExploded(false, { immediate: true });
    viewport.snapToHome({ immediate: true });
    const restoredState = viewport.getFramingState();
    expect(restoredState.target.distanceTo(unexplodedCenter)).toBeLessThan(1e-5);
    expect(restoredState.orthoHalfH).toBeCloseTo(unexplodedState.orthoHalfH, 5);

    viewport.dispose();
  });

  it('frames tall humanoid (G1) cleanly across wide 1280x720 and square 480x480 in Ortho & Persp', async () => {
    const g1Spec = makeBoxRig('g1', [0.45, 0.45, 1.32], 0.66);
    const host = document.createElement('div');
    document.body.appendChild(host);

    for (const [w, h] of [
      [1280, 720],
      [480, 480],
    ] as const) {
      mockElementRect(host, w, h);
      const viewport = new StudioViewport(host, { theme: 'light', cameraProjection: 'ortho' });
      await viewport.setSpec(g1Spec, { resetCamera: true });

      const orthoCov = viewport.getProjectedAssemblyCoverage()!;
      expect(orthoCov.allCornersInView).toBe(true);
      expect(Math.abs(orthoCov.boxCenterNdc.x)).toBeLessThan(1e-4);
      expect(Math.abs(orthoCov.boxCenterNdc.y)).toBeLessThan(1e-4);
      expect(orthoCov.limitingFill).toBeGreaterThanOrEqual(0.68);
      expect(orthoCov.limitingFill).toBeLessThanOrEqual(0.76);

      viewport.setCameraProjection('persp');
      const perspCov = viewport.getProjectedAssemblyCoverage()!;
      expect(perspCov.allCornersInView).toBe(true);
      expect(Math.abs(perspCov.boxCenterNdc.x)).toBeLessThan(1e-4);
      expect(Math.abs(perspCov.boxCenterNdc.y)).toBeLessThan(1e-4);
      expect(perspCov.limitingFill).toBeGreaterThanOrEqual(0.68);
      expect(perspCov.limitingFill).toBeLessThanOrEqual(0.76);

      viewport.dispose();
    }
  });
});

describe('Issue #429: borderless transparent .ribcage-rig-viewer embed defaults', () => {
  const FIXTURE_SPEC = parseRigSpecJson(
    fs.readFileSync(path.resolve(__dirname, '../fixtures/go2_mid360.rig.json'), 'utf-8'),
  );

  afterEach(() => {
    rendererSpyState.enabled = false;
    rendererSpyRecords.length = 0;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('configures transparent WebGL canvas (scene.background === null, clearAlpha 0) in embed mode and preserves it across setTheme()', async () => {
    rendererSpyState.enabled = true;
    rendererSpyRecords.length = 0;

    // 1. Embed RibcageRigViewer -> transparentBackground: true
    const embedHost = document.createElement('div');
    document.body.appendChild(embedHost);
    const viewer = new RibcageRigViewer(embedHost, { spec: FIXTURE_SPEC, theme: 'dark' });
    await flush();

    const embedVp = viewer.getViewport()!;
    expect(embedVp).not.toBeNull();
    expect(embedVp.isTransparentBackground()).toBe(true);

    const embedInternal = embedVp as unknown as { scene: THREE.Scene };
    expect(embedInternal.scene.background).toBeNull();
    expect(rendererSpyRecords[0]!.params?.alpha).toBe(true);
    expect(rendererSpyRecords[0]!.clearCalls[0]).toEqual([0, 0]);

    // Preserved across light & dark theme switches
    embedVp.setTheme('light');
    expect(embedInternal.scene.background).toBeNull();
    expect(rendererSpyRecords[0]!.clearCalls.at(-1)).toEqual([0, 0]);

    embedVp.setTheme('dark');
    expect(embedInternal.scene.background).toBeNull();
    expect(rendererSpyRecords[0]!.clearCalls.at(-1)).toEqual([0, 0]);

    viewer.destroy();

    // 2. Full StudioViewport (readOnly: false) -> opaque background by default
    const studioHost = document.createElement('div');
    document.body.appendChild(studioHost);
    const studioVp = new StudioViewport(studioHost, { theme: 'dark' });
    expect(studioVp.isTransparentBackground()).toBe(false);

    const studioInternal = studioVp as unknown as { scene: THREE.Scene };
    expect(studioInternal.scene.background).toBeInstanceOf(THREE.Color);
    expect(rendererSpyRecords[1]!.params?.alpha).toBe(false);
    expect(rendererSpyRecords[1]!.clearCalls[0]).toEqual([getThemePalette('dark').bg0Hex, 1]);

    studioVp.setTheme('light');
    expect(studioInternal.scene.background).toBeInstanceOf(THREE.Color);
    expect(rendererSpyRecords[1]!.clearCalls.at(-1)).toEqual([getThemePalette('light').bg0Hex, 1]);

    studioVp.dispose();
  });

  it('keeps outer border/background on .ribcage-flow-graph while defaulting .ribcage-rig-viewer to borderless transparent CSS', () => {
    const widgetsCss = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/widgets.css'),
      'utf-8',
    );
    const viewerCss = fs.readFileSync(
      path.resolve(__dirname, '../src/viewer/viewer.css'),
      'utf-8',
    );

    // .ribcage-flow-graph keeps its card border & background in widgets.css
    expect(widgetsCss).toMatch(/\.ribcage-flow-graph\s*\{[^}]*border:\s*1px solid var\(--rc-border1\)/);
    expect(widgetsCss).toMatch(/\.ribcage-flow-graph\s*\{[^}]*background:\s*var\(--rc-bg0\)/);
    // Shared selector in widgets.css does NOT apply border or opaque bg to .ribcage-rig-viewer
    expect(widgetsCss).not.toMatch(/\.ribcage-rig-viewer,\s*\.ribcage-flow-graph\s*\{[^}]*border:\s*1px/);

    // viewer.css makes .ribcage-rig-viewer, .rc-embed-stage, and .studio-viewport-stage borderless & transparent by default
    expect(viewerCss).toMatch(/\.ribcage-rig-viewer\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;/);
    expect(viewerCss).toMatch(/\.rc-embed-stage\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;/);
    expect(viewerCss).toMatch(
      /\.ribcage-rig-viewer \.studio-viewport-stage\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;/,
    );
  });
});
