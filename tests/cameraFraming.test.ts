// @vitest-environment jsdom
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import {
  buildCollapsedAndExplodedProfiles,
  buildProjectedViewProfile,
  collectVisibleRigMeshSources,
  computeCameraBasis,
  computeProjectedBoxFraming,
  computeProjectedPointsFraming,
  computeProjectedProfileFraming,
  computeVisibleMeshesBounds,
  HOME_TARGET_FILL_RATIO,
  measureProjectedMeshesCoverage,
  MIN_FRAMING_HALF_EXTENT,
} from '../src/studio/cameraFraming';
import { StudioViewport } from '../src/studio/StudioViewport';

const DEFAULT_AZIMUTH = Math.PI * 0.25;
const DEFAULT_ELEVATION = 0.48;
const PERSP_FOV_DEG = 38;

function makeCamerasFromFraming(
  framing: ReturnType<typeof computeProjectedProfileFraming>,
  aspect: number,
  azimuth: number,
  elevation: number,
): { ortho: THREE.OrthographicCamera; persp: THREE.PerspectiveCamera } {
  const { viewDir } = computeCameraBasis(azimuth, elevation);

  const ortho = new THREE.OrthographicCamera(
    -framing.orthoHalfH * aspect,
    framing.orthoHalfH * aspect,
    framing.orthoHalfH,
    -framing.orthoHalfH,
    framing.orthoNear,
    framing.orthoFar,
  );
  ortho.position.copy(framing.center).addScaledVector(viewDir, framing.orthoDistance);
  ortho.lookAt(framing.center);
  ortho.updateProjectionMatrix();
  ortho.updateMatrixWorld(true);

  const persp = new THREE.PerspectiveCamera(
    PERSP_FOV_DEG,
    aspect,
    framing.perspNear,
    framing.perspFar,
  );
  persp.position.copy(framing.perspCenter).addScaledVector(viewDir, framing.perspDistance);
  persp.lookAt(framing.perspCenter);
  persp.updateProjectionMatrix();
  persp.updateMatrixWorld(true);

  return { ortho, persp };
}

function makeQuadrupedWithSensorTowerGroup(): THREE.Group {
  const group = new THREE.Group();

  // Quadruped body (long low chassis)
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.14, 0.26));
  body.position.set(0, 0.30, 0);
  body.userData.partRole = 'fill';
  group.add(body);

  // 4 slender legs tucked under body corners
  for (const sx of [-0.24, 0.24]) {
    for (const sz of [-0.11, 0.11]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.28, 0.05));
      leg.position.set(sx, 0.14, sz);
      leg.userData.partRole = 'fill';
      group.add(leg);
    }
  }

  // Narrow front-top LiDAR tower (creates huge empty air in rear-top and front-bottom of world AABB)
  const tower = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.22, 16));
  tower.position.set(0.22, 0.48, 0);
  tower.userData.partRole = 'fill';
  group.add(tower);

  group.updateMatrixWorld(true);
  return group;
}

function makeLShapedArmGroup(): THREE.Group {
  const group = new THREE.Group();

  // Base pedestal
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.10, 0.16, 20));
  base.position.set(0, 0.08, 0);
  base.userData.partRole = 'fill';
  group.add(base);

  // Tall rear column
  const col = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.80, 16));
  col.position.set(-0.08, 0.56, 0);
  col.userData.partRole = 'fill';
  group.add(col);

  // Forward extended forearm + wrist
  const forearm = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.07, 0.07));
  forearm.position.set(0.20, 0.92, 0);
  forearm.userData.partRole = 'fill';
  group.add(forearm);

  group.updateMatrixWorld(true);
  return group;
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

describe('Issue #599: tight projected mesh silhouette Home framing', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('frames a quadruped + sensor tower much tighter than loose world AABB with optical centering and zero clipping', () => {
    const group = makeQuadrupedWithSensorTowerGroup();
    const worldBox = new THREE.Box3().setFromObject(group);
    const sources = collectVisibleRigMeshSources([group]);
    const profile = buildProjectedViewProfile(sources, DEFAULT_AZIMUTH, DEFAULT_ELEVATION);

    for (const [w, h] of [
      [1280, 720],
      [640, 640],
      [480, 720],
    ] as const) {
      const aspect = w / h;
      const looseBoxFraming = computeProjectedBoxFraming({
        box: worldBox,
        aspect,
        azimuth: DEFAULT_AZIMUTH,
        elevation: DEFAULT_ELEVATION,
        fovDeg: PERSP_FOV_DEG,
        targetFill: HOME_TARGET_FILL_RATIO,
      });
      const tightFraming = computeProjectedProfileFraming({
        profile,
        aspect,
        fovDeg: PERSP_FOV_DEG,
        targetFill: HOME_TARGET_FILL_RATIO,
      });

      // Tight projected mesh silhouette eliminates empty AABB air corners significantly on height-limited views
      if (aspect >= 1) {
        expect(tightFraming.orthoHalfH).toBeLessThan(looseBoxFraming.orthoHalfH * 0.85);
        expect(tightFraming.perspDistance).toBeLessThan(looseBoxFraming.perspDistance * 0.85);
      } else {
        expect(tightFraming.orthoHalfH).toBeLessThanOrEqual(looseBoxFraming.orthoHalfH + 1e-6);
        expect(tightFraming.perspDistance).toBeLessThanOrEqual(looseBoxFraming.perspDistance + 1e-6);
      }

      const { ortho, persp } = makeCamerasFromFraming(
        tightFraming,
        aspect,
        DEFAULT_AZIMUTH,
        DEFAULT_ELEVATION,
      );

      const orthoCov = measureProjectedMeshesCoverage([group], ortho)!;
      expect(orthoCov.allCornersInView).toBe(true);
      expect(Math.abs(orthoCov.projectedCenterNdc.x)).toBeLessThan(1e-4);
      expect(Math.abs(orthoCov.projectedCenterNdc.y)).toBeLessThan(1e-4);
      expect(orthoCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 4);

      const perspCov = measureProjectedMeshesCoverage([group], persp)!;
      expect(perspCov.allCornersInView).toBe(true);
      expect(Math.abs(perspCov.projectedCenterNdc.x)).toBeLessThan(1e-4);
      expect(Math.abs(perspCov.projectedCenterNdc.y)).toBeLessThan(1e-4);
      expect(perspCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 3);
      const maxPerspNdc = Math.max(
        Math.abs(perspCov.minNdcX),
        Math.abs(perspCov.maxNdcX),
        Math.abs(perspCov.minNdcY),
        Math.abs(perspCov.maxNdcY),
      );
      expect(maxPerspNdc).toBeLessThanOrEqual(HOME_TARGET_FILL_RATIO + 1e-3);
    }
  });

  it('frames an asymmetric L-shaped robot arm tightly and centers its true visual silhouette in Ortho & Persp', () => {
    const group = makeLShapedArmGroup();
    const worldBox = new THREE.Box3().setFromObject(group);
    const sources = collectVisibleRigMeshSources([group]);
    const profile = buildProjectedViewProfile(sources, DEFAULT_AZIMUTH, DEFAULT_ELEVATION);
    const aspect = 1280 / 720;

    const loose = computeProjectedBoxFraming({
      box: worldBox,
      aspect,
      azimuth: DEFAULT_AZIMUTH,
      elevation: DEFAULT_ELEVATION,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });
    const tight = computeProjectedProfileFraming({
      profile,
      aspect,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });

    expect(tight.orthoHalfH).toBeLessThan(loose.orthoHalfH * 0.88);
    // Optical center shifts away from the loose AABB geometric center
    expect(tight.center.distanceTo(worldBox.getCenter(new THREE.Vector3()))).toBeGreaterThan(0.02);

    const { ortho, persp } = makeCamerasFromFraming(
      tight,
      aspect,
      DEFAULT_AZIMUTH,
      DEFAULT_ELEVATION,
    );

    const orthoCov = measureProjectedMeshesCoverage([group], ortho)!;
    expect(orthoCov.allCornersInView).toBe(true);
    expect(Math.abs(orthoCov.projectedCenterNdc.x)).toBeLessThan(1e-4);
    expect(Math.abs(orthoCov.projectedCenterNdc.y)).toBeLessThan(1e-4);
    expect(orthoCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 4);

    const perspCov = measureProjectedMeshesCoverage([group], persp)!;
    expect(perspCov.allCornersInView).toBe(true);
    expect(Math.abs(perspCov.projectedCenterNdc.x)).toBeLessThan(1e-4);
    expect(Math.abs(perspCov.projectedCenterNdc.y)).toBeLessThan(1e-4);
    expect(perspCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 3);
  });

  it('supports targetFill up to 0.99 without legacy 0.95 clamping in both Ortho and Perspective', () => {
    const points = [
      new THREE.Vector3(-0.35, 0.0, -0.15),
      new THREE.Vector3(0.35, 0.0, 0.15),
      new THREE.Vector3(0.15, 0.45, 0.0),
      new THREE.Vector3(-0.20, 0.25, 0.10),
    ];
    const aspect = 16 / 9;
    const framing = computeProjectedPointsFraming({
      points,
      aspect,
      azimuth: DEFAULT_AZIMUTH,
      elevation: DEFAULT_ELEVATION,
      fovDeg: PERSP_FOV_DEG,
      targetFill: 0.98,
    });

    const { ortho, persp } = makeCamerasFromFraming(
      framing,
      aspect,
      DEFAULT_AZIMUTH,
      DEFAULT_ELEVATION,
    );

    const checkPoints = (cam: THREE.Camera) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of points) {
        const proj = p.clone().project(cam);
        minX = Math.min(minX, proj.x);
        maxX = Math.max(maxX, proj.x);
        minY = Math.min(minY, proj.y);
        maxY = Math.max(maxY, proj.y);
        expect(Math.abs(proj.x)).toBeLessThanOrEqual(0.98 + 1e-4);
        expect(Math.abs(proj.y)).toBeLessThanOrEqual(0.98 + 1e-4);
      }
      expect(Math.max((maxX - minX) * 0.5, (maxY - minY) * 0.5)).toBeCloseTo(0.98, 3);
      expect(Math.abs((minX + maxX) * 0.5)).toBeLessThan(1e-4);
      expect(Math.abs((minY + maxY) * 0.5)).toBeLessThan(1e-4);
    };

    checkPoints(ortho);
    checkPoints(persp);
  });

  it('keeps high-poly (>4096 vertices) depth-binned profile tight, centered, and guaranteed non-clipping across aspects', () => {
    // High-tessellation asymmetric assembly (~24k vertices) triggers the conservative 512-slice envelope
    const group = new THREE.Group();
    const hull = new THREE.Mesh(new THREE.SphereGeometry(0.35, 96, 64));
    hull.scale.set(1.6, 0.55, 0.7);
    hull.position.set(0, 0.28, 0);
    hull.userData.partRole = 'fill';
    group.add(hull);

    const mast = new THREE.Mesh(new THREE.SphereGeometry(0.12, 64, 48));
    mast.scale.set(0.6, 2.2, 0.6);
    mast.position.set(0.32, 0.62, -0.05);
    mast.userData.partRole = 'fill';
    group.add(mast);

    group.updateMatrixWorld(true);

    const sources = collectVisibleRigMeshSources([group]);
    const profile = buildProjectedViewProfile(sources, DEFAULT_AZIMUTH, DEFAULT_ELEVATION);
    expect(profile.vertexCount).toBeGreaterThan(8000);
    expect(profile.exact).toBe(false);

    for (const aspect of [16 / 9, 1.0, 0.6]) {
      const framing = computeProjectedProfileFraming({
        profile,
        aspect,
        fovDeg: PERSP_FOV_DEG,
        targetFill: HOME_TARGET_FILL_RATIO,
      });
      const { ortho, persp } = makeCamerasFromFraming(
        framing,
        aspect,
        DEFAULT_AZIMUTH,
        DEFAULT_ELEVATION,
      );

      const orthoCov = measureProjectedMeshesCoverage([group], ortho)!;
      expect(orthoCov.allCornersInView).toBe(true);
      expect(orthoCov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 4);
      expect(Math.abs(orthoCov.projectedCenterNdc.x)).toBeLessThan(1e-4);
      expect(Math.abs(orthoCov.projectedCenterNdc.y)).toBeLessThan(1e-4);

      const perspCov = measureProjectedMeshesCoverage([group], persp)!;
      expect(perspCov.allCornersInView).toBe(true);
      expect(perspCov.limitingFill).toBeGreaterThanOrEqual(HOME_TARGET_FILL_RATIO - 0.01);
      expect(perspCov.limitingFill).toBeLessThanOrEqual(HOME_TARGET_FILL_RATIO + 1e-3);
      expect(Math.abs(perspCov.projectedCenterNdc.x)).toBeLessThan(0.01);
      expect(Math.abs(perspCov.projectedCenterNdc.y)).toBeLessThan(0.01);
    }
  });

  it('ignores hidden subtrees, wireframe duplicate overlays, and non-mesh line/helper objects', () => {
    const root = new THREE.Group();

    const realMesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.2, 0.2));
    realMesh.position.set(0, 0.1, 0);
    realMesh.userData.partRole = 'fill';
    root.add(realMesh);

    // Hidden giant placeholder should be ignored
    const hiddenGiant = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20));
    hiddenGiant.visible = false;
    root.add(hiddenGiant);

    // Hidden group containing visible child should be ignored
    const hiddenGroup = new THREE.Group();
    hiddenGroup.visible = false;
    const childInHidden = new THREE.Mesh(new THREE.BoxGeometry(15, 15, 15));
    hiddenGroup.add(childInHidden);
    root.add(hiddenGroup);

    // Duplicate wireframe overlay should be ignored
    const wireOverlay = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10));
    wireOverlay.userData.partRole = 'wireframe';
    root.add(wireOverlay);

    // Non-mesh line helper should be ignored
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-5, -5, -5),
      new THREE.Vector3(5, 5, 5),
    ]);
    const helperLine = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial());
    root.add(helperLine);

    root.updateMatrixWorld(true);

    const sources = collectVisibleRigMeshSources([root]);
    expect(sources).toHaveLength(1);

    const tightBounds = computeVisibleMeshesBounds([root]);
    const size = tightBounds.getSize(new THREE.Vector3());
    expect(size.x).toBeCloseTo(0.4, 5);
    expect(size.y).toBeCloseTo(0.2, 5);
    expect(size.z).toBeCloseTo(0.2, 5);
  });

  it('builds collapsed and exploded profiles sharing one static pass with zero clipping across explode interpolation', () => {
    const base = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.2, 0.3));
    base.position.set(0, 0.1, 0);
    base.userData.partRole = 'fill';
    base.updateMatrixWorld(true);

    const sensor = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.12, 0.1));
    sensor.position.set(0.25, 0.26, 0);
    sensor.userData.partRole = 'fill';
    sensor.updateMatrixWorld(true);

    const explodeDelta = new THREE.Vector3(0.15, 0.45, 0);
    const staticSources = collectVisibleRigMeshSources([base]);
    const collapsedSubs = collectVisibleRigMeshSources([sensor], new THREE.Vector3(0, 0, 0));
    const explodedSubs = collectVisibleRigMeshSources([sensor], explodeDelta);

    const { collapsedProfile, explodedProfile } = buildCollapsedAndExplodedProfiles(
      staticSources,
      collapsedSubs,
      explodedSubs,
      DEFAULT_AZIMUTH,
      DEFAULT_ELEVATION,
    );

    const aspect = 16 / 9;
    const colF = computeProjectedProfileFraming({
      profile: collapsedProfile,
      aspect,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });
    const expF = computeProjectedProfileFraming({
      profile: explodedProfile,
      aspect,
      fovDeg: PERSP_FOV_DEG,
      targetFill: HOME_TARGET_FILL_RATIO,
    });

    expect(expF.orthoHalfH).toBeGreaterThan(colF.orthoHalfH * 1.2);
    expect(expF.perspDistance).toBeGreaterThan(colF.perspDistance * 1.2);

    const { viewDir } = computeCameraBasis(DEFAULT_AZIMUTH, DEFAULT_ELEVATION);
    const baseSensorPos = sensor.position.clone();

    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      sensor.position.copy(baseSensorPos).addScaledVector(explodeDelta, t);
      sensor.updateMatrixWorld(true);

      const orthoHalfH = THREE.MathUtils.lerp(colF.orthoHalfH, expF.orthoHalfH, t);
      const orthoCenter = new THREE.Vector3().lerpVectors(colF.center, expF.center, t);
      const orthoDist = THREE.MathUtils.lerp(colF.orthoDistance, expF.orthoDistance, t);

      const orthoCam = new THREE.OrthographicCamera(
        -orthoHalfH * aspect,
        orthoHalfH * aspect,
        orthoHalfH,
        -orthoHalfH,
        0.001,
        100,
      );
      orthoCam.position.copy(orthoCenter).addScaledVector(viewDir, orthoDist);
      orthoCam.lookAt(orthoCenter);
      orthoCam.updateProjectionMatrix();
      orthoCam.updateMatrixWorld(true);

      const orthoCov = measureProjectedMeshesCoverage([base, sensor], orthoCam)!;
      expect(orthoCov.allCornersInView).toBe(true);

      const perspDist = THREE.MathUtils.lerp(colF.perspDistance, expF.perspDistance, t);
      const perspCenter = new THREE.Vector3().lerpVectors(colF.perspCenter, expF.perspCenter, t);
      const perspCam = new THREE.PerspectiveCamera(PERSP_FOV_DEG, aspect, 0.001, 100);
      perspCam.position.copy(perspCenter).addScaledVector(viewDir, perspDist);
      perspCam.lookAt(perspCenter);
      perspCam.updateProjectionMatrix();
      perspCam.updateMatrixWorld(true);

      const perspCov = measureProjectedMeshesCoverage([base, sensor], perspCam)!;
      expect(perspCov.allCornersInView).toBe(true);
    }
  });

  it('handles degenerate, empty, single-point, coplanar, and non-finite inputs without NaNs', () => {
    const degenerateInputs = [
      [],
      [new THREE.Vector3(1, 2, 3)],
      [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 0)],
      [new THREE.Vector3(NaN, Infinity, -Infinity)],
      [
        new THREE.Vector3(-0.2, 0, 0),
        new THREE.Vector3(0.2, 0, 0),
        new THREE.Vector3(NaN, 0, 0),
      ],
    ];

    for (const pts of degenerateInputs) {
      const f = computeProjectedPointsFraming({
        points: pts,
        aspect: 16 / 9,
        azimuth: DEFAULT_AZIMUTH,
        elevation: DEFAULT_ELEVATION,
        fovDeg: PERSP_FOV_DEG,
      });

      expect(Number.isFinite(f.center.x)).toBe(true);
      expect(Number.isFinite(f.center.y)).toBe(true);
      expect(Number.isFinite(f.center.z)).toBe(true);
      expect(Number.isFinite(f.perspCenter.x)).toBe(true);
      expect(Number.isFinite(f.perspCenter.y)).toBe(true);
      expect(Number.isFinite(f.perspCenter.z)).toBe(true);
      expect(Number.isFinite(f.orthoHalfH) && f.orthoHalfH >= MIN_FRAMING_HALF_EXTENT).toBe(true);
      expect(Number.isFinite(f.perspDistance) && f.perspDistance > 0).toBe(true);
      expect(Number.isFinite(f.orthoNear) && f.orthoNear > 0 && f.orthoNear < f.orthoFar).toBe(true);
      expect(Number.isFinite(f.perspNear) && f.perspNear > 0 && f.perspNear < f.perspFar).toBe(true);
    }
  });

  it('gracefully frames an empty placeholder rig without bodies in StudioViewport', async () => {
    const emptySpec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'empty_placeholder',
      root_link: 'base_link',
      base: {
        kind: 'primitives',
        links: ['base_link'],
        bodies: [],
      },
      frames: [],
      mounts: [],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    mockElementRect(host, 960, 540);

    const vp = new StudioViewport(host, { theme: 'dark', cameraProjection: 'ortho' });
    await vp.setSpec(emptySpec, { resetCamera: true });

    const state = vp.getFramingState();
    expect(Number.isFinite(state.orthoHalfH) && state.orthoHalfH > 0).toBe(true);
    expect(Number.isFinite(state.perspDistance) && state.perspDistance > 0).toBe(true);
    const cov = vp.getProjectedAssemblyCoverage()!;
    expect(cov).not.toBeNull();
    expect(cov.allCornersInView).toBe(true);
    expect(cov.limitingFill).toBeCloseTo(HOME_TARGET_FILL_RATIO, 2);

    vp.dispose();
  });
});
