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
import {
  FLOOR_CROSS_MAJOR_ARM,
  FLOOR_CROSS_MINOR_ARM,
  FLOOR_CROSS_ORIGIN_ARM,
  FLOOR_DOT_MAJOR_EVERY,
  FLOOR_DOT_MAJOR_RADIUS,
  FLOOR_DOT_MAJOR_SIZE,
  FLOOR_DOT_MAJOR_STEP,
  FLOOR_DOT_MINOR_FADE_INNER,
  FLOOR_DOT_MINOR_RADIUS,
  FLOOR_DOT_MINOR_SIZE,
  FLOOR_DOT_MINOR_STEP,
  FLOOR_FADE_INNER_RADIUS,
  FLOOR_MAJOR_EVERY,
  FLOOR_MAJOR_STEP,
  FLOOR_MINOR_STEP,
  FLOOR_RADIUS,
  createStudioFloorGrid,
  radialFade,
} from '../src/studio/floorGrid';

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
    expect(widgetsCss).toMatch(/\.ribcage-flow-graph\s*\{[^}]*border:\s*1px solid var\(--rc-border1[,)]/);
    expect(widgetsCss).toMatch(/\.ribcage-flow-graph\s*\{[^}]*background:\s*var\(--rc-bg0[,)]/);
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

describe('Issue #442: floor grid visibility, 0.25m/0.5m resolution, and 5x5 two-tier sharp square dots', () => {
  const srgbLuminance = (c: THREE.Color): number => {
    const s = c.clone().convertLinearToSRGB();
    return 0.2126 * s.r + 0.7152 * s.g + 0.0722 * s.b;
  };

  it('uses a plateaued radial fade (1.0 across core workspace, smooth fade to 0 at outer edge)', () => {
    expect(FLOOR_FADE_INNER_RADIUS).toBeGreaterThanOrEqual(1.2);
    expect(FLOOR_FADE_INNER_RADIUS).toBeLessThanOrEqual(1.5);
    expect(radialFade(0, 0, FLOOR_RADIUS)).toBe(1);
    expect(radialFade(0.8, 0.6, FLOOR_RADIUS)).toBe(1); // r = 1.0 <= inner plateau
    expect(radialFade(FLOOR_FADE_INNER_RADIUS, 0, FLOOR_RADIUS)).toBe(1);

    const mid = radialFade(3.5, 0, FLOOR_RADIUS);
    const outerNear = radialFade(5.5, 0, FLOOR_RADIUS);
    expect(mid).toBeGreaterThan(outerNear);
    expect(mid).toBeLessThan(1);
    expect(outerNear).toBeGreaterThan(0);
    expect(outerNear).toBeLessThan(0.1);
    expect(radialFade(FLOOR_RADIUS, 0, FLOOR_RADIUS)).toBe(0);
    expect(radialFade(FLOOR_RADIUS + 1, 0, FLOOR_RADIUS)).toBe(0);
  });

  it('tightens Cross (+) and Grid to 0.25 m minor / 0.5 m major with legible arm sizes and RGBA attributes', () => {
    expect(FLOOR_MINOR_STEP).toBeCloseTo(0.25, 6);
    expect(FLOOR_MAJOR_EVERY).toBe(2);
    expect(FLOOR_MAJOR_STEP).toBeCloseTo(0.5, 6);
    expect(FLOOR_CROSS_MINOR_ARM).toBeGreaterThanOrEqual(0.022);
    expect(FLOOR_CROSS_MINOR_ARM).toBeLessThanOrEqual(0.026);
    expect(FLOOR_CROSS_MAJOR_ARM).toBeGreaterThanOrEqual(0.042);
    expect(FLOOR_CROSS_MAJOR_ARM).toBeLessThanOrEqual(0.048);
    expect(FLOOR_CROSS_ORIGIN_ARM).toBeGreaterThanOrEqual(0.06);
    expect(FLOOR_CROSS_ORIGIN_ARM).toBeLessThanOrEqual(0.07);

    for (const mode of ['dark', 'light'] as const) {
      const palette = getThemePalette(mode);

      // Cross (+) mode checks
      const crossGrid = createStudioFloorGrid(palette, 'cross');
      const crossLines = crossGrid.group.children[0] as THREE.LineSegments;
      expect(crossLines).toBeInstanceOf(THREE.LineSegments);
      const crossMat = crossLines.material as THREE.LineBasicMaterial;
      expect(crossMat.vertexColors).toBe(true);
      expect(crossMat.transparent).toBe(true);
      expect(crossMat.depthWrite).toBe(false);

      const pos = crossLines.geometry.getAttribute('position') as THREE.BufferAttribute;
      const col = crossLines.geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(col.itemSize).toBe(4);

      // Inspect horizontal segment half-lengths at minor (0.25, 0) and major (0.5, 0)
      let minorArmFound: number | null = null;
      let majorArmFound: number | null = null;
      let minorAlpha = 0;
      let majorAlpha = 0;
      for (let i = 0; i < pos.count; i += 2) {
        const x1 = pos.getX(i);
        const z1 = pos.getZ(i);
        const x2 = pos.getX(i + 1);
        const z2 = pos.getZ(i + 1);
        if (Math.abs(z1) < 1e-5 && Math.abs(z2) < 1e-5) {
          const cx = (x1 + x2) / 2;
          const halfLen = Math.abs(x2 - x1) / 2;
          if (Math.abs(cx - 0.25) < 1e-4) {
            minorArmFound = halfLen;
            minorAlpha = col.getW(i);
          } else if (Math.abs(cx - 0.5) < 1e-4) {
            majorArmFound = halfLen;
            majorAlpha = col.getW(i);
          }
        }
      }
      expect(minorArmFound).toBeCloseTo(FLOOR_CROSS_MINOR_ARM, 4);
      expect(majorArmFound).toBeCloseTo(FLOOR_CROSS_MAJOR_ARM, 4);
      expect(majorAlpha).toBeGreaterThan(minorAlpha);
      expect(minorAlpha).toBeGreaterThanOrEqual(0.5);
      crossGrid.dispose();

      // Grid mode checks: 0.25 m minor vs 0.5 m major line alpha distinction
      const lineGrid = createStudioFloorGrid(palette, 'grid');
      const gridLines = lineGrid.group.children[0] as THREE.LineSegments;
      expect(gridLines).toBeInstanceOf(THREE.LineSegments);
      const gPos = gridLines.geometry.getAttribute('position') as THREE.BufferAttribute;
      const gCol = gridLines.geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(gCol.itemSize).toBe(4);

      let lineMinorAlpha = 0;
      let lineMajorAlpha = 0;
      for (let i = 0; i < gPos.count; i += 2) {
        const x1 = gPos.getX(i);
        const z1 = gPos.getZ(i);
        const x2 = gPos.getX(i + 1);
        const z2 = gPos.getZ(i + 1);
        // Horizontal segment from x=0 to x=0.25 at z=0.25 (minor) and z=0.5 (major)
        if (Math.abs(x1) < 1e-4 && Math.abs(x2 - 0.25) < 1e-4) {
          if (Math.abs(z1 - 0.25) < 1e-4 && Math.abs(z2 - 0.25) < 1e-4) {
            lineMinorAlpha = gCol.getW(i);
          } else if (Math.abs(z1 - 0.5) < 1e-4 && Math.abs(z2 - 0.5) < 1e-4) {
            lineMajorAlpha = gCol.getW(i);
          }
        }
      }
      expect(lineMinorAlpha).toBeGreaterThanOrEqual(0.35);
      expect(lineMajorAlpha).toBeGreaterThan(lineMinorAlpha * 1.35);
      lineGrid.dispose();
    }
  });

  it('builds KiCad/Nostromo 5x5 two-tier sharp square Dots mode with two THREE.Points layers and zero overlap', () => {
    expect(FLOOR_DOT_MINOR_STEP).toBeCloseTo(0.1, 6);
    expect(FLOOR_DOT_MAJOR_EVERY).toBe(5);
    expect(FLOOR_DOT_MAJOR_STEP).toBeCloseTo(0.5, 6);
    expect(FLOOR_DOT_MAJOR_SIZE).toBeGreaterThanOrEqual(4.5);
    expect(FLOOR_DOT_MAJOR_SIZE).toBeLessThanOrEqual(5.0);
    expect(FLOOR_DOT_MINOR_SIZE).toBeGreaterThanOrEqual(1.5);
    expect(FLOOR_DOT_MINOR_SIZE).toBeLessThanOrEqual(2.0);
    expect(FLOOR_DOT_MINOR_RADIUS).toBeGreaterThanOrEqual(2.8);
    expect(FLOOR_DOT_MINOR_RADIUS).toBeLessThanOrEqual(3.5);
    expect(FLOOR_DOT_MINOR_RADIUS).toBeLessThan(FLOOR_DOT_MAJOR_RADIUS);

    for (const mode of ['dark', 'light'] as const) {
      const palette = getThemePalette(mode);
      const grid = createStudioFloorGrid(palette, 'dots');

      expect(grid.group.children).toHaveLength(1);
      const dotsGroup = grid.group.children[0] as THREE.Group;
      expect(dotsGroup).toBeInstanceOf(THREE.Group);
      expect(dotsGroup.name).toBe('studio:floor_dots');

      const pointsLayers = dotsGroup.children.filter((c): c is THREE.Points => c instanceof THREE.Points);
      expect(pointsLayers).toHaveLength(2);

      const minorLayer = pointsLayers.find((p) => p.name === 'studio:floor_dots_minor')!;
      const majorLayer = pointsLayers.find((p) => p.name === 'studio:floor_dots_major')!;
      expect(minorLayer).toBeDefined();
      expect(majorLayer).toBeDefined();

      const minorMat = minorLayer.material as THREE.PointsMaterial;
      const majorMat = majorLayer.material as THREE.PointsMaterial;

      // Sharp WebGL squares: NO sprite texture map
      expect(majorMat.map).toBeNull();
      expect(minorMat.map).toBeNull();
      expect(majorMat.sizeAttenuation).toBe(false);
      expect(minorMat.sizeAttenuation).toBe(false);
      expect(majorMat.vertexColors).toBe(true);
      expect(minorMat.vertexColors).toBe(true);
      expect(majorMat.transparent).toBe(true);
      expect(minorMat.transparent).toBe(true);
      expect(majorMat.depthWrite).toBe(false);
      expect(minorMat.depthWrite).toBe(false);
      expect(majorMat.size).toBeGreaterThanOrEqual(4.5);
      expect(majorMat.size).toBeLessThanOrEqual(5.0);
      expect(minorMat.size).toBeGreaterThanOrEqual(1.5);
      expect(minorMat.size).toBeLessThanOrEqual(2.0);

      const majorPos = majorLayer.geometry.getAttribute('position') as THREE.BufferAttribute;
      const majorCol = majorLayer.geometry.getAttribute('color') as THREE.BufferAttribute;
      const minorPos = minorLayer.geometry.getAttribute('position') as THREE.BufferAttribute;
      const minorCol = minorLayer.geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(majorCol.itemSize).toBe(4);
      expect(minorCol.itemSize).toBe(4);

      // Lean point count: ~2.5k–6k total, tighter minor radius
      const totalPoints = majorPos.count + minorPos.count;
      expect(totalPoints).toBeGreaterThanOrEqual(2500);
      expect(totalPoints).toBeLessThanOrEqual(6000);

      const key = (x: number, z: number) => `${Math.round(x * 100)},${Math.round(z * 100)}`;
      const majorCoords = new Set<string>();
      let majorMaxR = 0;
      let majorCenterAlpha = 0;
      const majorRgb = new THREE.Color();
      for (let i = 0; i < majorPos.count; i++) {
        const x = majorPos.getX(i);
        const z = majorPos.getZ(i);
        majorCoords.add(key(x, z));
        majorMaxR = Math.max(majorMaxR, Math.hypot(x, z));
        // Every major dot lies on a 0.5 m multiple
        expect(Math.abs(Math.round(x / 0.5) * 0.5 - x)).toBeLessThan(1e-4);
        expect(Math.abs(Math.round(z / 0.5) * 0.5 - z)).toBeLessThan(1e-4);
        if (Math.hypot(x, z) < 0.01) {
          majorCenterAlpha = majorCol.getW(i);
          majorRgb.setRGB(majorCol.getX(i), majorCol.getY(i), majorCol.getZ(i));
        }
      }

      const minorCoords = new Set<string>();
      let minorMaxR = 0;
      let minorCenterAlpha = 0;
      const minorRgb = new THREE.Color();
      for (let i = 0; i < minorPos.count; i++) {
        const x = minorPos.getX(i);
        const z = minorPos.getZ(i);
        const k = key(x, z);
        // Zero overlap with major coordinates
        expect(majorCoords.has(k)).toBe(false);
        minorCoords.add(k);
        minorMaxR = Math.max(minorMaxR, Math.hypot(x, z));
        // Every minor dot lies on a 0.1 m multiple
        expect(Math.abs(Math.round(x / 0.1) * 0.1 - x)).toBeLessThan(1e-4);
        expect(Math.abs(Math.round(z / 0.1) * 0.1 - z)).toBeLessThan(1e-4);
        if (Math.hypot(x, z) <= FLOOR_DOT_MINOR_FADE_INNER && minorCenterAlpha === 0) {
          minorCenterAlpha = minorCol.getW(i);
          minorRgb.setRGB(minorCol.getX(i), minorCol.getY(i), minorCol.getZ(i));
        }
      }

      // Exact 5x5 subdivision inside [0, 0.5] x [0, 0.5]:
      // 4 minor dots between (0,0) and (0.5,0) along X, 4 along Z, and 16 interior dots
      let axisXMinorCount = 0;
      let axisZMinorCount = 0;
      let interiorMinorCount = 0;
      for (let ix = 0; ix <= 5; ix++) {
        for (let iz = 0; iz <= 5; iz++) {
          const x = ix * 0.1;
          const z = iz * 0.1;
          const isCorner = (ix === 0 || ix === 5) && (iz === 0 || iz === 5);
          if (isCorner) {
            expect(majorCoords.has(key(x, z))).toBe(true);
            expect(minorCoords.has(key(x, z))).toBe(false);
          } else {
            expect(minorCoords.has(key(x, z))).toBe(true);
            if (iz === 0 && ix > 0 && ix < 5) axisXMinorCount++;
            if (ix === 0 && iz > 0 && iz < 5) axisZMinorCount++;
            if (ix > 0 && ix < 5 && iz > 0 && iz < 5) interiorMinorCount++;
          }
        }
      }
      expect(axisXMinorCount).toBe(4);
      expect(axisZMinorCount).toBe(4);
      expect(interiorMinorCount).toBe(16);

      // Minor dots have tighter fade radius than major dots
      expect(minorMaxR).toBeLessThanOrEqual(FLOOR_DOT_MINOR_RADIUS);
      expect(majorMaxR).toBeGreaterThan(minorMaxR + 1.5);

      // Minor prominence is deliberately quieter (~35-45% of major alpha)
      const alphaRatio = minorCenterAlpha / majorCenterAlpha;
      expect(alphaRatio).toBeGreaterThanOrEqual(0.35);
      expect(alphaRatio).toBeLessThanOrEqual(0.45);

      // Legible contrast in Dark (brighter than bg) & Light (darker than bg)
      const bgColor = new THREE.Color(palette.bg0Hex);
      const majorLum = srgbLuminance(majorRgb);
      const minorLum = srgbLuminance(minorRgb);
      const bgLum = srgbLuminance(bgColor);
      if (mode === 'dark') {
        expect(majorLum).toBeGreaterThan(minorLum + 0.12);
        expect(minorLum).toBeGreaterThan(bgLum + 0.25);
      } else {
        expect(majorLum).toBeLessThan(minorLum - 0.1);
        expect(minorLum).toBeLessThan(bgLum - 0.35);
      }

      // Clean style switching & disposal
      const majorGeoDispose = vi.spyOn(majorLayer.geometry, 'dispose');
      const minorGeoDispose = vi.spyOn(minorLayer.geometry, 'dispose');
      const majorMatDispose = vi.spyOn(majorMat, 'dispose');
      const minorMatDispose = vi.spyOn(minorMat, 'dispose');

      grid.setStyle('off');
      expect(grid.group.visible).toBe(false);
      expect(grid.group.children).toHaveLength(0);
      expect(majorGeoDispose).toHaveBeenCalledTimes(1);
      expect(minorGeoDispose).toHaveBeenCalledTimes(1);
      expect(majorMatDispose).toHaveBeenCalledTimes(1);
      expect(minorMatDispose).toHaveBeenCalledTimes(1);

      grid.setStyle('dots');
      expect(grid.group.visible).toBe(true);
      expect(grid.group.children).toHaveLength(1);
      grid.dispose();
    }
  });
});
