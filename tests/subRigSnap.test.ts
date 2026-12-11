// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rosTransformToThreeMatrix } from '../src/spec/coords';
import type { RigSpec } from '../src/spec/types';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import {
  StudioViewport,
  type ProjectedSnapTarget,
  type SnapTargetRef,
} from '../src/studio/StudioViewport';
import type { CatalogDocument } from '../src/studio/catalog';
import {
  attachSubRig,
  attachSubRigAtPath,
  resolveMountTargetAcrossRigs,
} from '../src/studio/state';
import {
  buildTfTreeGraph,
  makeFloorRigKey,
  makeFloorTfFrameId,
  makeTfFrameId,
  type RigRuntimeTfData,
} from '../src/studio/tfTree';

const CATALOG_DIR = path.resolve(__dirname, '../public/catalog');

function loadCatalogSpec(filename: string): RigSpec {
  return JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, filename), 'utf-8')) as RigSpec;
}

function makePrimitiveGo2Spec(): RigSpec {
  const legLinks = [
    'FL_hip',
    'FL_thigh',
    'FL_calf',
    'FL_foot',
    'FR_hip',
    'FR_thigh',
    'FR_calf',
    'FR_foot',
    'RL_hip',
    'RL_thigh',
    'RL_calf',
    'RL_foot',
    'RR_hip',
    'RR_thigh',
    'RR_calf',
    'RR_foot',
  ];
  const links = ['base', 'trunk', 'head_upper', 'front_camera', 'imu', ...legLinks];
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2',
    root_link: 'base',
    base: {
      kind: 'primitives',
      links,
      joints: [
        { name: 'trunk_j', joint_type: 'fixed', parent: 'base', child: 'trunk', xyz: [0, 0, 0.02], rpy_deg: [0, 0, 0] },
        { name: 'head_j', joint_type: 'fixed', parent: 'base', child: 'head_upper', xyz: [0.285, 0, 0.01], rpy_deg: [0, 0, 0] },
        { name: 'cam_j', joint_type: 'fixed', parent: 'base', child: 'front_camera', xyz: [0.32, 0, 0.04], rpy_deg: [0, 0, 0] },
        { name: 'imu_j', joint_type: 'fixed', parent: 'base', child: 'imu', xyz: [-0.02, 0, 0.01], rpy_deg: [0, 0, 0] },
        ...legLinks.map((lnk, idx) => ({
          name: `${lnk}_j`,
          joint_type: 'fixed' as const,
          parent: 'base',
          child: lnk,
          xyz: [(idx % 4) * 0.01 - 0.015, Math.floor(idx / 4) * 0.01 - 0.015, 0.14] as [number, number, number],
          rpy_deg: [0, 0, 0] as [number, number, number],
        })),
      ],
      bodies: [
        {
          name: 'base_body',
          link: 'base',
          shape: { kind: 'box', size: [0.55, 0.24, 0.14] },
          xyz: [0, 0, 0],
          rpy_deg: [0, 0, 0],
        },
      ],
    },
    frames: [],
    mounts: [],
    drivers: {},
    links,
  };
}

function makePrimitiveGo2ComputeSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'go2_compute',
    root_link: 'go2_compute_base',
    default_mount_name: 'compute',
    mount_hints: [
      { parent: 'base', mount_name: 'compute', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
    ],
    base: {
      kind: 'primitives',
      links: ['go2_compute_base', 'lidar_mount', 'top_mount'],
      joints: [
        {
          name: 'go2_compute_lidar_mount_joint',
          joint_type: 'fixed',
          parent: 'go2_compute_base',
          child: 'lidar_mount',
          xyz: [0.26583, -0.0002, 0.13015],
          rpy_deg: [0, 45, 0],
        },
        {
          name: 'go2_compute_top_mount_joint',
          joint_type: 'fixed',
          parent: 'go2_compute_base',
          child: 'top_mount',
          xyz: [0.002905, -0.0002, 0.15025],
          rpy_deg: [0, 0, -90],
        },
      ],
      bodies: [
        {
          name: 'compute_shell',
          link: 'go2_compute_base',
          shape: { kind: 'box', size: [0.42, 0.18, 0.12] },
          xyz: [0.08, 0, 0.08],
          rpy_deg: [0, 0, 0],
        },
      ],
    },
    frames: [],
    mounts: [],
    drivers: {},
    links: ['go2_compute_base', 'lidar_mount', 'top_mount'],
  };
}

function makePrimitiveReSpeakerSpec(): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name: 'respeaker',
    root_link: 'respeaker_base',
    default_mount_name: 'respeaker',
    mount_hints: [
      { parent: 'top_mount', mount_name: 'respeaker', xyz: [0, 0, 0], rpy_deg: [0, 0, 0] },
    ],
    base: {
      kind: 'primitives',
      links: ['respeaker_base', 'respeaker_mic_array'],
      joints: [
        {
          name: 'respeaker_mic_joint',
          joint_type: 'fixed',
          parent: 'respeaker_base',
          child: 'respeaker_mic_array',
          xyz: [0, 0, 0.0184],
          rpy_deg: [0, 0, 0],
        },
      ],
      bodies: [
        {
          name: 'respeaker_body',
          link: 'respeaker_base',
          shape: { kind: 'cylinder', radius: 0.054, height: 0.0184 },
          xyz: [0, 0, 0.0092],
          rpy_deg: [0, 0, 0],
        },
      ],
    },
    frames: [],
    mounts: [],
    drivers: {},
    links: ['respeaker_base', 'respeaker_mic_array'],
  };
}

function makeMockRect(width = 960, height = 640): DOMRect {
  return {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('Sub-rig snap targets, drop picking, and collision-free highlighting (#471)', () => {
  it('projects mounted sub-rig primary frames (compute.top_mount, compute.lidar_mount) above auxiliary leg joints, picks them on drop, and excludes floor items', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const onDropCatalogItem = vi.fn();
    const viewport = new StudioViewport(rootEl, {
      theme: 'dark',
      tfMode: 'auto',
      callbacks: { onDropCatalogItem },
    });

    const rect = makeMockRect(960, 640);
    const stageEl = rootEl.querySelector<HTMLElement>('.studio-viewport-stage') ?? rootEl;
    const canvasEl = rootEl.querySelector<HTMLCanvasElement>('canvas')!;
    vi.spyOn(rootEl, 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(stageEl, 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue(rect);

    const go2 = makePrimitiveGo2Spec();
    const go2Compute = makePrimitiveGo2ComputeSpec();
    const respeaker = makePrimitiveReSpeakerSpec();

    const { spec: go2WithCompute } = attachSubRig(go2, go2Compute, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });

    await viewport.setSpec(go2WithCompute, { resetCamera: true });
    await viewport.setFloorItems([
      {
        id: 'floor-respeaker',
        name: 'respeaker',
        catalogId: 'respeaker',
        spec: respeaker,
        xyz: [0.45, -0.2, 0],
        rpy_deg: [0, 0, 0],
      },
    ]);

    const internal = viewport as unknown as {
      computeProjectedConnectionPoints: (
        r: DOMRect,
        pinnedId?: string | null,
      ) => ProjectedSnapTarget[];
      pickDropTargetAtClientPoint: (x: number, y: number) => SnapTargetRef | null;
      commitCatalogDrop: (
        catalogId: string | null,
        clientX: number,
        clientY: number,
        altKey: boolean,
        explicitSpec: RigSpec | null,
      ) => void;
    };

    const projected = internal.computeProjectedConnectionPoints(rect);
    const topMountPin = projected.find(
      (p) => p.rigPath.join('/') === 'compute' && p.frameName === 'top_mount',
    );
    const lidarMountPin = projected.find(
      (p) => p.rigPath.join('/') === 'compute' && p.frameName === 'lidar_mount',
    );
    expect(topMountPin).toBeDefined();
    expect(topMountPin!.label).toBe('compute.top_mount');
    expect(topMountPin!.prominence).toBe('primary');
    expect(topMountPin!.isSubRig).toBe(true);
    expect(topMountPin!.isMountPoint).toBe(true);

    expect(lidarMountPin).toBeDefined();
    expect(lidarMountPin!.label).toBe('compute.lidar_mount');

    // Unattached floor item frames must NOT appear as mounted-rig drop snap pins
    expect(projected.some((p) => p.frameName === 'respeaker_base')).toBe(false);
    expect(projected.some((p) => p.frameName === 'respeaker_mic_array')).toBe(false);

    // Picking at the projected screen coordinates of compute.top_mount resolves { rigPath: ['compute'], frameName: 'top_mount' }
    const picked = internal.pickDropTargetAtClientPoint(topMountPin!.x, topMountPin!.y);
    expect(picked).toEqual({
      id: makeTfFrameId(['compute'], 'top_mount'),
      rigPath: ['compute'],
      frameName: 'top_mount',
    });

    // Snap preview overlay renders labeled sub-rig pin and highlights compute.top_mount cleanly
    viewport.setSnapPreviewActive(true, 'compute.top_mount');
    const topMountEl = rootEl.querySelector<HTMLElement>('[data-snap-node="compute.top_mount"]');
    expect(topMountEl).not.toBeNull();
    expect(topMountEl!.classList.contains('is-snapped')).toBe(true);
    expect(topMountEl!.textContent).toContain('SNAP · compute.top_mount');

    // Dropping ReSpeaker at compute.top_mount's projected coordinates invokes onDropCatalogItem
    // with targetRigPath: ['compute'] and parentFrame: 'top_mount'
    viewport.setSnapPreviewActive(false);
    internal.commitCatalogDrop('respeaker', topMountPin!.x, topMountPin!.y, false, respeaker);
    expect(onDropCatalogItem).toHaveBeenCalledTimes(1);
    const [droppedCatalogId, droppedParentFrame, droppedOpts] = onDropCatalogItem.mock.calls[0]!;
    expect(droppedCatalogId).toBe('respeaker');
    expect(droppedParentFrame).toBe('top_mount');
    expect(droppedOpts.targetRigPath).toEqual(['compute']);

    viewport.destroy();
  });

  it('uniquely identifies activeSnapTarget by (rigPath, frameName) so root and sub-rig frames sharing the same name never collide', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const viewport = new StudioViewport(rootEl, { theme: 'dark', tfMode: 'auto' });
    const rect = makeMockRect(960, 640);
    const stageEl = rootEl.querySelector<HTMLElement>('.studio-viewport-stage') ?? rootEl;
    const canvasEl = rootEl.querySelector<HTMLCanvasElement>('canvas')!;
    vi.spyOn(rootEl, 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(stageEl, 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue(rect);

    const rootSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'host',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [
          {
            name: 'host_body',
            link: 'base',
            shape: { kind: 'box', size: [0.3, 0.2, 0.1] },
            xyz: [0, 0, 0],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['base'],
    };

    const childSpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'pod',
      root_link: 'base',
      base: {
        kind: 'primitives',
        links: ['base'],
        bodies: [
          {
            name: 'pod_body',
            link: 'base',
            shape: { kind: 'box', size: [0.1, 0.1, 0.08] },
            xyz: [0, 0, 0.04],
            rpy_deg: [0, 0, 0],
          },
        ],
      },
      frames: [],
      mounts: [],
      drivers: {},
      links: ['base'],
    };

    const { spec: combined } = attachSubRig(rootSpec, childSpec, {
      name: 'pod',
      parent: 'base',
      xyz: [0.25, 0, 0.22],
      rpy_deg: [0, 0, 0],
    });

    await viewport.setSpec(combined, { resetCamera: true });

    // Highlight sub-rig `pod.base` by TfFrameId — ONLY `pod.base` is snapped, NOT root `base`
    viewport.setSnapPreviewActive(true, makeTfFrameId(['pod'], 'base'));
    const snappedEls = Array.from(rootEl.querySelectorAll<HTMLElement>('.studio-snap-node.is-snapped'));
    expect(snappedEls.length).toBe(1);
    expect(snappedEls[0]!.getAttribute('data-snap-node')).toBe('pod.base');
    expect(snappedEls[0]!.getAttribute('data-snap-frame-id')).toBe(makeTfFrameId(['pod'], 'base'));

    const rootBaseEl = rootEl.querySelector<HTMLElement>('[data-snap-node="base"]');
    expect(rootBaseEl).not.toBeNull();
    expect(rootBaseEl!.classList.contains('is-snapped')).toBe(false);

    viewport.destroy();
  });
});

describe('Smart mount_hints matching across mounted sub-rigs on Catalog + Attach (#471)', () => {
  it('resolveMountTargetAcrossRigs searches mounted sub-rigs in BFS order and respects explicit overrides', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const go2Compute = loadCatalogSpec('go2_compute.rig.json');
    const respeaker = loadCatalogSpec('respeaker.rig.json');
    const mid360 = loadCatalogSpec('mid360.rig.json');

    const { spec: go2WithCompute } = attachSubRig(go2, go2Compute, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });

    // ReSpeaker -> top_mount auto-targets mounted `compute` sub-rig
    const resTarget = resolveMountTargetAcrossRigs(go2WithCompute, respeaker);
    expect(resTarget.targetRigPath).toEqual(['compute']);
    expect(resTarget.placement.parent).toBe('top_mount');
    expect(resTarget.placement.xyz).toEqual([0, 0, 0]);
    expect(resTarget.placement.rpy_deg).toEqual([0, 0, 0]);
    expect(resTarget.placement.mountName).toBe('respeaker');

    // Mid360 -> priority hint `lidar_mount` auto-targets mounted `compute` sub-rig when present
    const midOnCompute = resolveMountTargetAcrossRigs(go2WithCompute, mid360);
    expect(midOnCompute.targetRigPath).toEqual(['compute']);
    expect(midOnCompute.placement.parent).toBe('lidar_mount');
    expect(midOnCompute.placement.xyz).toEqual([0, 0, 0]);

    // Mid360 on bare Go2 (without Go2Compute) falls through to `front_camera` (root_only: true)
    const midOnBareGo2 = resolveMountTargetAcrossRigs(go2, mid360);
    expect(midOnBareGo2.targetRigPath).toEqual([]);
    expect(midOnBareGo2.placement.parent).toBe('front_camera');
    expect(midOnBareGo2.placement.xyz).toEqual([-0.072, 0, 0.095]);

    // Explicit frame selection is honored (does not jump to sub-rig)
    const explicitRoot = resolveMountTargetAcrossRigs(go2WithCompute, respeaker, {
      explicitRigPath: [],
      preferredParent: 'Head_upper',
    });
    expect(explicitRoot.targetRigPath).toEqual([]);
    expect(explicitRoot.placement.parent).toBe('Head_upper');

    // BFS order: shallower sub-rig mount wins over deeper nested mount
    const { spec: depth2 } = attachSubRigAtPath(go2WithCompute, ['compute'], go2Compute, {
      name: 'nested_compute',
      parent: 'top_mount',
      xyz: [0, 0, 0.1],
      rpy_deg: [0, 0, 0],
    });
    const bfsRes = resolveMountTargetAcrossRigs(depth2, respeaker);
    expect(bfsRes.targetRigPath).toEqual(['compute']);
    expect(bfsRes.placement.parent).toBe('top_mount');
  });

  it('clicking Catalog + Attach on ReSpeaker in StudioApp auto-mounts onto compute.top_mount when Go2Compute is mounted on Go2WebRtc', async () => {
    const go2 = makePrimitiveGo2Spec();
    const go2Compute = makePrimitiveGo2ComputeSpec();
    const respeaker = makePrimitiveReSpeakerSpec();

    const catalogDoc: CatalogDocument = {
      schema_version: 'rig.catalog.v1',
      entries: [
        {
          id: 'go2_webrtc',
          title: 'Unitree Go2 (WebRTC)',
          category: 'quadruped',
          description: 'Go2 base',
          spec: 'go2_webrtc.rig.json',
          glb: 'go2_webrtc.glb',
          glb_bytes: 0,
          source_hash: 'test-go2',
          link_count: go2.links!.length,
          mount_count: 0,
          attachable: false,
        },
        {
          id: 'go2_compute',
          title: 'Go2 Compute',
          category: 'other',
          description: 'Go2 compute cage',
          spec: 'go2_compute.rig.json',
          glb: 'go2_compute.glb',
          glb_bytes: 0,
          source_hash: 'test-compute',
          link_count: 3,
          mount_count: 0,
          attachable: true,
          default_mount_name: 'compute',
          mount_hints: go2Compute.mount_hints,
        },
        {
          id: 'respeaker',
          title: 'reSpeaker XVF3800',
          category: 'sensor',
          description: 'reSpeaker mic array',
          spec: 'respeaker.rig.json',
          glb: 'respeaker.glb',
          glb_bytes: 0,
          source_hash: 'test-respeaker',
          link_count: 2,
          mount_count: 0,
          attachable: true,
          default_mount_name: 'respeaker',
          mount_hints: respeaker.mount_hints,
        },
      ],
    };

    const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('catalog.json')) {
        return new Response(JSON.stringify(catalogDoc), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('go2_webrtc.rig.json')) {
        return new Response(JSON.stringify(go2), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('go2_compute.rig.json')) {
        return new Response(JSON.stringify(go2Compute), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('respeaker.rig.json')) {
        return new Response(JSON.stringify(respeaker), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const app = new RibcageStudioApp(rootEl, {
      initialTab: 'catalog',
      initialRigId: 'go2_webrtc',
      fetchImpl,
    });
    await flushAsync(20);

    // 1. Click Catalog `+ Attach` on Go2 Compute -> mounts onto Go2 `base`
    const computeCard = rootEl.querySelector<HTMLElement>(
      '.studio-catalog-card[data-catalog-id="go2_compute"]',
    )!;
    const attachComputeBtn = Array.from(computeCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Attach'),
    )!;
    attachComputeBtn.click();
    await flushAsync(12);

    expect(app.getSpec()!.mounts).toHaveLength(1);
    expect(app.getSpec()!.mounts[0]!.name).toBe('compute');
    expect(app.getSpec()!.mounts[0]!.parent).toBe('base');

    // 2. With no explicit sub-rig frame selected (compute mount is selected after attach),
    //    click Catalog `+ Attach` on ReSpeaker -> auto-mounts onto `compute.top_mount`!
    const respeakerCard = rootEl.querySelector<HTMLElement>(
      '.studio-catalog-card[data-catalog-id="respeaker"]',
    )!;
    const attachReSpeakerBtn = Array.from(respeakerCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Attach'),
    )!;
    attachReSpeakerBtn.click();
    await flushAsync(12);

    const specAfter = app.getSpec()!;
    expect(specAfter.mounts).toHaveLength(1);
    const computeMount = specAfter.mounts[0]!;
    expect(computeMount.rig.mounts).toHaveLength(1);
    const respeakerMount = computeMount.rig.mounts[0]!;
    expect(respeakerMount.name).toBe('respeaker');
    expect(respeakerMount.parent).toBe('top_mount');
    expect(respeakerMount.xyz).toEqual([0, 0, 0]);
    expect(respeakerMount.rpy_deg).toEqual([0, 0, 0]);

    // 3. Explicit user selection of a specific root link (`head_upper`) is respected
    (app as unknown as { select: (sel: { kind: 'link'; name: string }) => void }).select({
      kind: 'link',
      name: 'head_upper',
    });
    attachReSpeakerBtn.click();
    await flushAsync(12);

    const specAfterExplicit = app.getSpec()!;
    const rootReSpeaker = specAfterExplicit.mounts.find((m) => m.parent === 'head_upper');
    expect(rootReSpeaker).toBeDefined();

    app.destroy();
  });
});

describe('Go2Compute top_mount TF prominence & auto-mode visibility (standalone, mounted, floor) (#471)', () => {
  it('marks top_mount and lidar_mount as primary in tfGraph across standalone, mounted on Go2WebRtc, and unattached floor item', () => {
    const go2 = loadCatalogSpec('go2_webrtc.rig.json');
    const go2Compute = loadCatalogSpec('go2_compute.rig.json');

    const computeRuntime: RigRuntimeTfData = {
      linkTransforms: new Map([
        ['go2_compute_base', new THREE.Matrix4().identity()],
        ['lidar_mount', rosTransformToThreeMatrix([0.26583, -0.0002, 0.13015], [0, 45, 0])],
        ['top_mount', rosTransformToThreeMatrix([0.002905, -0.0002, 0.15025], [0, 0, -90])],
      ]),
      linkParents: new Map([
        ['lidar_mount', 'go2_compute_base'],
        ['top_mount', 'go2_compute_base'],
      ]),
      worldMatrix: new THREE.Matrix4().identity(),
    };

    // 1. Standalone Go2Compute
    const standaloneGraph = buildTfTreeGraph(go2Compute, new Map([['', computeRuntime]]));
    const standaloneTop = standaloneGraph.nodeById.get(makeTfFrameId([], 'top_mount'))!;
    const standaloneLidar = standaloneGraph.nodeById.get(makeTfFrameId([], 'lidar_mount'))!;
    expect(standaloneTop).toBeDefined();
    expect(standaloneTop.prominence).toBe('primary');
    expect(standaloneTop.worldPosition.y).toBeCloseTo(0.15025, 4);
    expect(standaloneLidar).toBeDefined();
    expect(standaloneLidar.prominence).toBe('primary');

    // 2. Mounted on Go2WebRtc
    const { spec: mountedSpec } = attachSubRig(go2, go2Compute, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    const mountedGraph = buildTfTreeGraph(
      mountedSpec,
      new Map([['compute', computeRuntime]]),
    );
    const mountedTop = mountedGraph.nodeById.get(makeTfFrameId(['compute'], 'top_mount'))!;
    const mountedLidar = mountedGraph.nodeById.get(makeTfFrameId(['compute'], 'lidar_mount'))!;
    expect(mountedTop).toBeDefined();
    expect(mountedTop.prominence).toBe('primary');
    expect(mountedTop.rigPath).toEqual(['compute']);
    expect(mountedLidar).toBeDefined();
    expect(mountedLidar.prominence).toBe('primary');

    // 3. Unattached on floor
    const floorWorld = rosTransformToThreeMatrix([0.5, -0.25, 0], [0, 0, 0]);
    const floorGraph = buildTfTreeGraph(go2, undefined, [
      {
        id: 'floor-compute',
        name: 'go2_compute',
        spec: go2Compute,
        worldMatrix: floorWorld,
        runtimeBySubPath: new Map([
          [
            '',
            {
              ...computeRuntime,
              worldMatrix: floorWorld,
            },
          ],
        ]),
      },
    ]);
    const floorTop = floorGraph.nodeById.get(
      makeFloorTfFrameId('floor-compute', [], 'top_mount'),
    )!;
    expect(floorTop).toBeDefined();
    expect(floorTop.prominence).toBe('primary');
    expect(floorTop.floorItemId).toBe('floor-compute');
    expect(floorTop.worldPosition.y).toBeCloseTo(0.15025, 4);
  });

  it('renders clear unobstructed TF squares (depthTest=false fill/core) for top_mount in auto TF mode standalone, mounted, and on floor', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const viewport = new StudioViewport(rootEl, { theme: 'dark', tfMode: 'auto' });
    const go2 = makePrimitiveGo2Spec();
    const go2Compute = makePrimitiveGo2ComputeSpec();

    const internal = viewport as unknown as {
      tfTreeGroup: THREE.Group;
      tfSquarePickMeshes: THREE.Mesh[];
    };

    // 1. Standalone Go2Compute hovered/selected in auto TF mode
    await viewport.setSpec(go2Compute, { resetCamera: true });
    viewport.setHoveredRigKey('');
    const standaloneTopId = makeTfFrameId([], 'top_mount');
    const standaloneTopSq = internal.tfTreeGroup.getObjectByName(`tf_square:${standaloneTopId}`);
    expect(standaloneTopSq).toBeDefined();
    expect(
      ((standaloneTopSq!.getObjectByName('tf_square_fill') as THREE.Mesh)
        .material as THREE.MeshBasicMaterial).depthTest,
    ).toBe(false);
    expect(
      internal.tfSquarePickMeshes.some((m) => m.userData.tfFrameId === standaloneTopId),
    ).toBe(true);

    // 2. Mounted on Go2WebRtc: selecting `compute` mount or hovering `compute` renders `compute.top_mount`
    const { spec: go2WithCompute } = attachSubRig(go2, go2Compute, {
      name: 'compute',
      parent: 'base',
      xyz: [0, 0, 0],
      rpy_deg: [0, 0, 0],
    });
    await viewport.setSpec(go2WithCompute, {
      selection: { kind: 'mount', name: 'compute', mountPath: ['compute'] },
      resetCamera: true,
    });
    const mountedTopId = makeTfFrameId(['compute'], 'top_mount');
    const mountedTopSq = internal.tfTreeGroup.getObjectByName(`tf_square:${mountedTopId}`);
    expect(mountedTopSq).toBeDefined();
    expect(
      ((mountedTopSq!.getObjectByName('tf_square_fill') as THREE.Mesh)
        .material as THREE.MeshBasicMaterial).depthTest,
    ).toBe(false);
    expect(
      internal.tfSquarePickMeshes.some((m) => m.userData.tfFrameId === mountedTopId),
    ).toBe(true);

    // 3. Unattached Go2Compute on the floor: selecting or hovering reveals `top_mount`
    await viewport.setSpec(go2, { selection: null, resetCamera: true });
    await viewport.setFloorItems([
      {
        id: 'floor-compute',
        name: 'go2_compute',
        catalogId: 'go2_compute',
        spec: go2Compute,
        xyz: [0.55, 0, 0],
        rpy_deg: [0, 0, 0],
      },
    ]);
    viewport.setHoveredRigKey(makeFloorRigKey('floor-compute'));
    const floorTopId = makeFloorTfFrameId('floor-compute', [], 'top_mount');
    const floorTopSq = internal.tfTreeGroup.getObjectByName(`tf_square:${floorTopId}`);
    expect(floorTopSq).toBeDefined();
    expect(
      internal.tfSquarePickMeshes.some((m) => m.userData.tfFrameId === floorTopId),
    ).toBe(true);

    viewport.destroy();
  });
});
