// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  rosPosToThree,
  rosRpyDegToRosQuat,
  rosTransformToThreeMatrix,
} from '../src/spec/coords';
import {
  parseRigSpecJson,
  RigSpecError,
  serializeRigSpecJson,
  validateRigSpec,
} from '../src/spec/loader';
import type { RigSpec, Vec3 } from '../src/spec/types';
import { getThemePalette } from '../src/shared/theme';
import {
  allocateNextFiducialTagId,
  computeFiducialPlaqueDimensions,
  createFiducialRigSpec,
  DEFAULT_FIDUCIAL_SIZE_M,
  FIDUCIAL_FACE_PRESETS,
  fiducialBorderCornerPoints3d,
  generateFiducialGrid,
  generateTag36h11Grid,
  getFiducialFacePreset,
  listFiducialFamilies,
  matchFiducialFacePreset,
  registerFiducialFamily,
  TAG36H11_FAMILY,
  TAG36H11_FAMILY_DEF,
  unregisterFiducialFamily,
  type FiducialFamilyDef,
} from '../src/studio/fiducials';
import {
  buildFiducialPlaqueParts,
  createFiducialDataTexture,
} from '../src/studio/fiducials/plaqueVisual';
import {
  augmentCatalogWithFiducials,
  BUILT_IN_FIDUCIAL_ENTRIES,
  computeCatalogCategoryPills,
  filterCatalogEntries,
  isAttachableCatalogEntry,
  isBundledCatalogEntry,
  isFiducialCatalogEntry,
  loadCatalogEntrySpec,
  matchesCatalogSearch,
  type LoadedCatalog,
} from '../src/studio/catalog';
import { attachSubRig, updateMountFiducialAtPath } from '../src/studio/state';
import { StudioViewport } from '../src/studio/StudioViewport';
import { RibcageStudioApp } from '../src/studio/StudioApp';
import { RibcageRigViewer } from '../src/embed/RigViewerEmbed';
import * as lineArtModule from '../src/viewer/lineArt';
import { buildLineArtRigVisual, RIG_RENDER_STYLES } from '../src/viewer/lineArt';

function gridToAsciiRows(grid: { width: number; height: number; cells: Uint8Array }): string[] {
  const rows: string[] = [];
  for (let r = 0; r < grid.height; r++) {
    let line = '';
    for (let c = 0; c < grid.width; c++) {
      line += grid.cells[r * grid.width + c] === 255 ? '#' : '.';
    }
    rows.push(line);
  }
  return rows;
}

function makeSimpleRobotSpec(name = 'go2'): RigSpec {
  return {
    schema_version: 'rig.spec.v1',
    name,
    root_link: 'base',
    links: ['base', 'head'],
    base: {
      kind: 'primitives',
      links: ['base', 'head'],
      bodies: [
        {
          link: 'base',
          name: 'torso',
          shape: { kind: 'box', size: [0.4, 0.2, 0.12] },
        },
      ],
    },
    frames: [
      {
        name: 'head',
        parent: 'base',
        xyz: [0.2, 0, 0.05],
        rpy_deg: [0, 0, 0],
      },
    ],
    mounts: [],
  };
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('Fiducial registry & bit-accurate tag36h11 generator (#605)', () => {
  afterEach(() => {
    unregisterFiducialFamily('aruco_4x4_50');
  });

  // Ground-truth 10x10 grids generated directly from Python ribcage.v1.apriltag.tag36h11_grid(id)
  const PYTHON_REFERENCE_GRIDS: Record<number, string[]> = {
    0: [
      '##########',
      '#........#',
      '#.##.#.#.#',
      '#..###.#.#',
      '#..##....#',
      '#.#.#....#',
      '#..#.##..#',
      '#....#...#',
      '#........#',
      '##########',
    ],
    1: [
      '##########',
      '#........#',
      '#.##.##..#',
      '#..#.###.#',
      '#.####...#',
      '#..##....#',
      '#.#.##.#.#',
      '#...#..#.#',
      '#........#',
      '##########',
    ],
    42: [
      '##########',
      '#........#',
      '#.##.#...#',
      '#.#.#..#.#',
      '#.....#..#',
      '#.#.#.#..#',
      '#..###.#.#',
      '#.###.##.#',
      '#........#',
      '##########',
    ],
    123: [
      '##########',
      '#........#',
      '#.....#..#',
      '#.#....#.#',
      '#...###..#',
      '#.###.#..#',
      '#.##.#.#.#',
      '#..#.#.#.#',
      '#........#',
      '##########',
    ],
    586: [
      '##########',
      '#........#',
      '#.###.#..#',
      '#.....##.#',
      '#.#.####.#',
      '#.#..#...#',
      '#.#.##.#.#',
      '#.##..##.#',
      '#........#',
      '##########',
    ],
  };

  it('matches Python ribcage.v1.apriltag.tag36h11_grid bit-for-bit across 36-bit tag IDs', () => {
    for (const [idStr, expectedRows] of Object.entries(PYTHON_REFERENCE_GRIDS)) {
      const id = Number(idStr);
      const grid10 = generateTag36h11Grid(id, { includeQuietZone: true });
      expect(grid10.width).toBe(10);
      expect(grid10.height).toBe(10);
      expect(gridToAsciiRows(grid10)).toEqual(expectedRows);

      const grid8 = generateTag36h11Grid(id, { includeQuietZone: false });
      expect(grid8.width).toBe(8);
      expect(grid8.height).toBe(8);
      expect(gridToAsciiRows(grid8)).toEqual(expectedRows.slice(1, 9).map((r) => r.slice(1, 9)));
    }
  });

  it('validates tag36h11 bounds and supports dynamic registration of future families (e.g. ArUco)', () => {
    expect(TAG36H11_FAMILY_DEF.minId).toBe(0);
    expect(TAG36H11_FAMILY_DEF.maxId).toBe(586);
    expect(() => generateTag36h11Grid(-1)).toThrow(RangeError);
    expect(() => generateTag36h11Grid(587)).toThrow(RangeError);
    expect(() => generateTag36h11Grid(1.5)).toThrow(TypeError);
    expect(() => generateFiducialGrid({ family: 'unknown_family', tag_id: 0 })).toThrow();

    const mockAruco: FiducialFamilyDef = {
      id: 'aruco_4x4_50',
      label: 'ArUco 4×4 (50)',
      groupLabel: 'ArUco',
      defaultMountPrefix: 'aruco',
      minId: 0,
      maxId: 49,
      borderCells: 6,
      quietZoneCells: 1,
      totalCells: 8,
      validateTagId: (id) => {
        if (!Number.isInteger(id) || id < 0 || id > 49) throw new RangeError('out of range');
        return id;
      },
      clampTagId: (id) => Math.max(0, Math.min(49, Math.round(Number.isFinite(id) ? id : 0))),
      generateGrid: () => ({
        width: 8,
        height: 8,
        cells: new Uint8Array(64).fill(255),
      }),
    };
    registerFiducialFamily(mockAruco);
    expect(listFiducialFamilies().map((f) => f.id)).toContain('aruco_4x4_50');
    const arucoGrid = generateFiducialGrid({ family: 'aruco_4x4_50', tag_id: 5 });
    expect(arucoGrid.width).toBe(8);
    expect(arucoGrid.height).toBe(8);
  });

  it('computes exact plaque dimensions (1.25 * size_m) and canonical 3D border corners', () => {
    const dims = computeFiducialPlaqueDimensions({ family: TAG36H11_FAMILY, size_m: 0.16 });
    expect(dims.borderSizeM).toBeCloseTo(0.16, 6);
    expect(dims.cellSizeM).toBeCloseTo(0.02, 6);
    expect(dims.totalSizeM).toBeCloseTo(0.2, 6); // 1.25 * 0.16
    expect(dims.backingThicknessM).toBeCloseTo(0.0048, 6);

    const smallDims = computeFiducialPlaqueDimensions({ family: TAG36H11_FAMILY, size_m: 0.02 });
    expect(smallDims.backingThicknessM).toBe(0.002);
    const largeDims = computeFiducialPlaqueDimensions({ family: TAG36H11_FAMILY, size_m: 0.5 });
    expect(largeDims.backingThicknessM).toBe(0.006);

    expect(fiducialBorderCornerPoints3d(0.16)).toEqual([
      [-0.08, 0.08, 0],
      [0.08, 0.08, 0],
      [0.08, -0.08, 0],
      [-0.08, -0.08, 0],
    ]);
  });
});

describe('3D textured plaque geometry, UV orientation & render-style parity (#605)', () => {
  it('builds nearest-neighbor DataTexture with upright non-mirrored UV orientation and canonical z=0 front face', () => {
    const spec = { family: TAG36H11_FAMILY, tag_id: 42, size_m: 0.16 };
    const plaque = buildFiducialPlaqueParts(spec);

    expect(plaque.texture.magFilter).toBe(THREE.NearestFilter);
    expect(plaque.texture.minFilter).toBe(THREE.NearestFilter);
    expect(plaque.texture.generateMipmaps).toBe(false);
    expect(plaque.texture.flipY).toBe(false);

    // Check texel mapping: gridRow=0 (top, +Y_tag) -> texRow=9 (v=1); gridRow=9 (bottom, -Y_tag) -> texRow=0 (v=0).
    // For tag ID 42, payload row=2 (3rd row from top, y=2) is '#.##.#...#' so col=2 is white (255), col=6 is black (0).
    // Payload row=7 (8th row from top, y=7) is '#.###.##.#' so col=2 is white (255), col=6 is white (255), col=7 is white (255).
    const grid = generateTag36h11Grid(42, { includeQuietZone: true });
    const data = plaque.texture.image.data as Uint8Array;
    for (let gridRow = 0; gridRow < 10; gridRow++) {
      const texRow = 9 - gridRow;
      for (let gridCol = 0; gridCol < 10; gridCol++) {
        const expected = grid.cells[gridRow * 10 + gridCol]!;
        const offset = (texRow * 10 + gridCol) * 4;
        expect(data[offset]).toBe(expected);
        expect(data[offset + 1]).toBe(expected);
        expect(data[offset + 2]).toBe(expected);
        expect(data[offset + 3]).toBe(255);
      }
    }

    // Verify front plane lies at z_ros = 0 (Three y = 0) with size 1.25 * 0.16 = 0.20 m
    // and corners match rosPosToThree([±0.10, ±0.10, 0]) = (±0.10, 0, ∓0.10)
    const faceBox = plaque.faceGeometry.boundingBox!;
    expect(faceBox.min.x).toBeCloseTo(-0.1, 6);
    expect(faceBox.max.x).toBeCloseTo(0.1, 6);
    expect(faceBox.min.y).toBeCloseTo(0, 6);
    expect(faceBox.max.y).toBeCloseTo(0, 6);
    expect(faceBox.min.z).toBeCloseTo(-0.1, 6);
    expect(faceBox.max.z).toBeCloseTo(0.1, 6);

    // Verify PlaneGeometry vertex UVs: top-left vertex (x=-0.1, z=-0.1 -> ROS (-0.1, +0.1, 0)) has UV (0, 1)
    const pos = plaque.faceGeometry.getAttribute('position');
    const uv = plaque.faceGeometry.getAttribute('uv');
    const norm = plaque.faceGeometry.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      // Normal must point along +Z_tag = Three (0, +1, 0)
      expect(norm.getX(i)).toBeCloseTo(0, 6);
      expect(norm.getY(i)).toBeCloseTo(1, 6);
      expect(norm.getZ(i)).toBeCloseTo(0, 6);
      const x = pos.getX(i);
      const z = pos.getZ(i); // Three z = -y_ros
      const u = uv.getX(i);
      const v = uv.getY(i);
      expect(u).toBeCloseTo(x > 0 ? 1 : 0, 6);
      // y_ros > 0 (Three z < 0, top of tag) must have v = 1
      expect(v).toBeCloseTo(z < 0 ? 1 : 0, 6);
    }

    // Backing box extends strictly into -Z_tag (Three y < 0)
    const backBox = plaque.backingGeometry.boundingBox!;
    expect(backBox.max.y).toBeLessThan(0);
    expect(backBox.min.y).toBeCloseTo(-plaque.dimensions.backingThicknessM, 6);

    plaque.texture.dispose();
    plaque.faceGeometry.dispose();
    plaque.faceMaterial.dispose();
    plaque.backingGeometry.dispose();
    plaque.perimeterGeometry.dispose();
    plaque.perimeterMaterial.dispose();
  });

  it('keeps textured AprilTag face crisp across all 4 render styles and both Dark/Light themes', async () => {
    const fidSpec = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 7, size_m: 0.14 });
    const dark = getThemePalette('dark');
    const light = getThemePalette('light');
    const visual = await buildLineArtRigVisual(fidSpec, 'fiducial:0', true, dark);

    const faceMesh = visual.group.children.find(
      (child) => child instanceof THREE.Mesh && child.userData.isFiducialFace === true,
    ) as THREE.Mesh | undefined;
    expect(faceMesh).toBeDefined();
    expect(visual.pickMeshes).toContain(faceMesh);

    const origMat = faceMesh!.material as THREE.MeshBasicMaterial;
    expect(origMat).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(origMat.map).toBeInstanceOf(THREE.DataTexture);
    expect(origMat.toneMapped).toBe(false);

    for (const palette of [dark, light]) {
      for (const style of RIG_RENDER_STYLES) {
        visual.applyStyle(palette, 'normal', style);
        // Never replaced with flat grey mutedMat or wireFillMat
        expect(faceMesh!.material).toBe(origMat);
        expect(origMat.map).toBeInstanceOf(THREE.DataTexture);
        expect(origMat.color.r).toBeCloseTo(1, 5);
        expect(origMat.color.g).toBeCloseTo(1, 5);
        expect(origMat.color.b).toBeCloseTo(1, 5);
        expect(origMat.opacity).toBe(1);
      }
    }

    // Dispose cleans up texture & geometry
    const texDisposeSpy = vi.spyOn(origMat.map!, 'dispose');
    const geoDisposeSpy = vi.spyOn(faceMesh!.geometry, 'dispose');
    visual.dispose();
    expect(texDisposeSpy).toHaveBeenCalledTimes(1);
    expect(geoDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it('creates distinct textures for different tag IDs', () => {
    const t0 = createFiducialDataTexture({ family: TAG36H11_FAMILY, tag_id: 0, size_m: 0.12 });
    const t42 = createFiducialDataTexture({ family: TAG36H11_FAMILY, tag_id: 42, size_m: 0.12 });
    expect(Array.from(t0.image.data as Uint8Array)).not.toEqual(
      Array.from(t42.image.data as Uint8Array),
    );
    t0.dispose();
    t42.dispose();
  });
});

describe('Face-orientation presets math (ROS REP-103 & Three.js conjugated space) (#605)', () => {
  it('maps tag +Z normal and +Y up axis accurately with det = +1 for all 6 presets', () => {
    expect(FIDUCIAL_FACE_PRESETS.map((p) => p.id)).toEqual([
      'left',
      'right',
      'front',
      'rear',
      'top',
      'bottom',
    ]);

    for (const preset of FIDUCIAL_FACE_PRESETS) {
      const qRos = rosRpyDegToRosQuat(preset.rpy_deg);
      const rotMatRos = new THREE.Matrix4().makeRotationFromQuaternion(qRos);
      expect(rotMatRos.determinant()).toBeCloseTo(1, 6);

      const xRos = new THREE.Vector3(1, 0, 0).applyQuaternion(qRos);
      const yRos = new THREE.Vector3(0, 1, 0).applyQuaternion(qRos);
      const zRos = new THREE.Vector3(0, 0, 1).applyQuaternion(qRos);

      expect([xRos.x, xRos.y, xRos.z]).toEqual([
        expect.closeTo(preset.rightRos[0], 5),
        expect.closeTo(preset.rightRos[1], 5),
        expect.closeTo(preset.rightRos[2], 5),
      ]);
      expect([yRos.x, yRos.y, yRos.z]).toEqual([
        expect.closeTo(preset.upRos[0], 5),
        expect.closeTo(preset.upRos[1], 5),
        expect.closeTo(preset.upRos[2], 5),
      ]);
      expect([zRos.x, zRos.y, zRos.z]).toEqual([
        expect.closeTo(preset.normalRos[0], 5),
        expect.closeTo(preset.normalRos[1], 5),
        expect.closeTo(preset.normalRos[2], 5),
      ]);

      // Verify exact match in Three.js conjugated viewport coordinates too:
      // Plaque local normal (+Z_tag) is Three (0, 1, 0); local up (+Y_tag) is Three (0, 0, -1).
      const mThree = rosTransformToThreeMatrix([0, 0, 0], preset.rpy_deg);
      const qThree = new THREE.Quaternion().setFromRotationMatrix(mThree);
      const normalThree = new THREE.Vector3(0, 1, 0).applyQuaternion(qThree);
      const upThree = new THREE.Vector3(0, 0, -1).applyQuaternion(qThree);
      const expectedNormalThree = rosPosToThree(preset.normalRos);
      const expectedUpThree = rosPosToThree(preset.upRos);

      expect(normalThree.distanceTo(expectedNormalThree)).toBeLessThan(1e-5);
      expect(upThree.distanceTo(expectedUpThree)).toBeLessThan(1e-5);

      // Matching round-trip
      expect(matchFiducialFacePreset(preset.rpy_deg)).toBe(preset.id);
    }

    // Wraparound alias: [90, 0, -180] is quaternion-equivalent to Left [90, 0, 180]
    expect(matchFiducialFacePreset([90, 0, -180])).toBe('left');
    expect(matchFiducialFacePreset([15, 25, 35])).toBeNull();
  });
});

describe('Declarative rig.spec.v1 fiducial schema, StudioViewport live updates & TF Edit UI (#605)', () => {
  afterEach(() => {
    window.localStorage.clear();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    unregisterFiducialFamily('aruco_4x4_50');
  });

  it('round-trips declarative fiducial specs through serializeRigSpecJson/parseRigSpecJson with zero GLB blobs', () => {
    const robot = makeSimpleRobotSpec('go2');
    const tag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 42, size_m: 0.14 });
    const composed = attachSubRig(robot, tag, {
      name: 'apriltag_42',
      parent: 'base',
      xyz: [0, 0.12, 0.04],
      rpy_deg: [...getFiducialFacePreset('left').rpy_deg] as Vec3,
    }).spec;

    const json = serializeRigSpecJson(composed);
    const reparsed = parseRigSpecJson(json);

    expect(reparsed.mounts).toHaveLength(1);
    expect(reparsed.mounts[0]!.rig.fiducial).toEqual({
      family: 'tag36h11',
      tag_id: 42,
      size_m: 0.14,
    });
    expect(reparsed.mounts[0]!.rig.assets).toBeUndefined();

    expect(() =>
      validateRigSpec({
        ...tag,
        fiducial: { family: 'tag36h11', tag_id: -1, size_m: 0.12 },
      }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({
        ...tag,
        fiducial: { family: 'tag36h11', tag_id: 1.2, size_m: 0.12 },
      }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({
        ...tag,
        fiducial: { family: 'tag36h11', tag_id: 0, size_m: 0 },
      }),
    ).toThrow(RigSpecError);
  });

  it('exposes AprilTag (tag36h11) in the Fiducials catalog category and loads procedurally', async () => {
    const augmented = augmentCatalogWithFiducials([]);
    expect(augmented).toHaveLength(BUILT_IN_FIDUCIAL_ENTRIES.length);

    const entry = augmented.find((e) => e.id === 'apriltag_tag36h11')!;
    expect(entry).toBeDefined();
    expect(entry.title).toBe('AprilTag (tag36h11)');
    expect(entry.category).toBe('fiducial');
    expect(isFiducialCatalogEntry(entry)).toBe(true);
    expect(isAttachableCatalogEntry(entry)).toBe(true);
    expect(isBundledCatalogEntry(entry)).toBe(true);
    expect(matchesCatalogSearch(entry, 'apriltag tag36h11 fiducial')).toBe(true);

    const pills = computeCatalogCategoryPills(augmented, '');
    expect(pills.find((p) => p.key === 'fiducial')).toEqual({
      key: 'fiducial',
      label: 'Fiducials',
      count: 1,
    });
    expect(filterCatalogEntries(augmented, { category: 'fiducial' }).map((e) => e.id)).toEqual([
      'apriltag_tag36h11',
    ]);

    const catalog: LoadedCatalog = { source: 'static', baseUrl: '/', entries: augmented };
    const spec = await loadCatalogEntrySpec(catalog, entry);
    expect(spec.fiducial).toEqual({
      family: TAG36H11_FAMILY,
      tag_id: 0,
      size_m: DEFAULT_FIDUCIAL_SIZE_M,
    });
  });

  it('incrementally rebuilds & disposes only the fiducial plaque in StudioViewport on live parameter edits', async () => {
    const container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 600, configurable: true });
    document.body.appendChild(container);

    const buildSpy = vi.spyOn(lineArtModule, 'buildLineArtRigVisual');
    const robot = makeSimpleRobotSpec('go2');
    const tag0 = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 0, size_m: 0.12 });
    const spec0 = attachSubRig(robot, tag0, {
      name: 'apriltag_0',
      parent: 'base',
      xyz: [0, 0.11, 0.04],
      rpy_deg: [90, 0, 180],
    }).spec;

    const viewport = new StudioViewport(container);
    await viewport.setSpec(spec0, { resetCamera: true });
    expect(buildSpy).toHaveBeenCalledTimes(2); // root + fiducial

    const internal = viewport as unknown as {
      rootVisual: lineArtModule.LineArtRigVisual;
      subRigs: Array<{ visual: lineArtModule.LineArtRigVisual }>;
    };
    const rootVisualBefore = internal.rootVisual;
    const subVisualBefore = internal.subRigs[0]!.visual;
    const oldDisposeSpy = vi.spyOn(subVisualBefore, 'dispose');

    // Edit tag_id 0 -> 42 and size_m 0.12 -> 0.18
    const spec1 = updateMountFiducialAtPath(spec0, ['apriltag_0'], {
      tag_id: 42,
      size_m: 0.18,
    }).spec;
    await viewport.setSpec(spec1, { resetCamera: false });

    // Root robot reused; ONLY fiducial sub-rig rebuilt & old plaque disposed
    expect(internal.rootVisual).toBe(rootVisualBefore);
    expect(buildSpy).toHaveBeenCalledTimes(3);
    expect(oldDisposeSpy).toHaveBeenCalledTimes(1);
    const subVisualAfter = internal.subRigs[0]!.visual;
    expect(subVisualAfter).not.toBe(subVisualBefore);
    const updatedFace = subVisualAfter.group.children.find(
      (c) => c instanceof THREE.Mesh && c.userData.isFiducialFace === true,
    ) as THREE.Mesh;
    expect(updatedFace.userData.fiducialTagId).toBe(42);
    expect(updatedFace.userData.fiducialSizeM).toBe(0.18);

    viewport.dispose();
  });

  it('renders fiducial plaques inside RibcageRigViewer (RigViewerEmbed)', async () => {
    const viewerEl = document.createElement('div');
    document.body.appendChild(viewerEl);

    const robot = makeSimpleRobotSpec('go2');
    const tag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 42, size_m: 0.12 });
    const spec = attachSubRig(robot, tag, {
      name: 'apriltag_42',
      parent: 'base',
      xyz: [0, 0.11, 0.04],
      rpy_deg: [90, 0, 180],
    }).spec;

    const viewer = new RibcageRigViewer(viewerEl, { spec, lazy: false });
    await flushAsync();
    expect(viewer.getSpec()?.mounts[0]?.rig.fiducial).toEqual({
      family: 'tag36h11',
      tag_id: 42,
      size_m: 0.12,
    });
    viewer.destroy();
  });

  it('attaches fiducials with auto-incrementing IDs, drives TF Edit controls + face presets, and supports undo/redo', async () => {
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    const baseRobot = makeSimpleRobotSpec('go2');
    const mockCatalogDoc = {
      schema_version: 'catalog.v1',
      entries: [
        {
          id: 'go2',
          title: 'Unitree Go2',
          category: 'quadruped',
          description: 'Mock Go2 robot',
          spec: '/mock/go2.rig.json',
          glb: '',
          glb_bytes: 1024,
          source_hash: 'abc',
          link_count: 2,
          mount_count: 0,
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/catalog')) {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('catalog.json')) {
        return new Response(JSON.stringify(mockCatalogDoc), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/mock/go2.rig.json')) {
        return new Response(JSON.stringify(baseRobot), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const app = new RibcageStudioApp(rootEl, {
      initialRigId: 'go2',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await flushAsync(16);

    // Filter by Fiducials category pill -> shows AprilTag (tag36h11)
    const fidPill = rootEl.querySelector<HTMLButtonElement>('[data-catalog-category="fiducial"]')!;
    expect(fidPill).not.toBeNull();
    expect(fidPill.textContent).toContain('Fiducials');
    fidPill.click();

    const tagCard = rootEl.querySelector<HTMLElement>('[data-catalog-id="apriltag_tag36h11"]')!;
    expect(tagCard).not.toBeNull();

    const attachBtn = Array.from(tagCard.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Attach'),
    )!;

    // 1st attach -> tag_id 0, mount apriltag_0
    attachBtn.click();
    await flushAsync(12);
    expect(app.getSpec()?.mounts).toHaveLength(1);
    expect(app.getSpec()?.mounts[0]?.name).toBe('apriltag_0');
    expect(app.getSpec()?.mounts[0]?.rig.fiducial?.tag_id).toBe(0);
    expect(allocateNextFiducialTagId(app.getSpec())).toBe(1);

    // TF Edit fiducial controls are rendered immediately for the newly selected mount
    const controls = rootEl.querySelector<HTMLElement>('[data-fiducial-controls]')!;
    expect(controls).not.toBeNull();
    const familySelect = controls.querySelector<HTMLSelectElement>('[data-fiducial-family]')!;
    const tagIdInput = controls.querySelector<HTMLInputElement>('[data-fiducial-tag-id]')!;
    const sizeInput = controls.querySelector<HTMLInputElement>('[data-fiducial-size-m]')!;
    expect(familySelect.value).toBe('tag36h11');
    expect(tagIdInput.value).toBe('0');
    expect(sizeInput.value).toBe('0.12');

    // Edit Tag ID -> 42 and commit
    tagIdInput.value = '42';
    tagIdInput.dispatchEvent(new Event('input', { bubbles: true }));
    tagIdInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAsync(8);
    expect(app.getSpec()?.mounts[0]?.rig.fiducial?.tag_id).toBe(42);
    expect(controls.querySelector('[data-fiducial-summary]')?.textContent).toContain('ID 42');

    // Edit Size -> 0.16 m and verify quiet-zone readout (1.25 * 0.16 = 0.200 m)
    sizeInput.value = '0.16';
    sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    sizeInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAsync(8);
    expect(app.getSpec()?.mounts[0]?.rig.fiducial?.size_m).toBeCloseTo(0.16, 5);
    expect(controls.querySelector('[data-fiducial-total-size]')?.textContent).toContain('0.200 m');

    // Apply Left face preset -> preserves XYZ, sets RPY [90, 0, 180], highlights Left button
    const xyzBefore = [...app.getSpec()!.mounts[0]!.xyz];
    const leftBtn = rootEl.querySelector<HTMLButtonElement>('[data-fiducial-face="left"]')!;
    leftBtn.click();
    await flushAsync(8);
    expect(app.getSpec()?.mounts[0]?.xyz).toEqual(xyzBefore);
    expect(app.getSpec()?.mounts[0]?.rpy_deg).toEqual([90, 0, 180]);
    const leftBtnAfter = rootEl.querySelector<HTMLButtonElement>('[data-fiducial-face="left"]')!;
    expect(leftBtnAfter.classList.contains('is-active')).toBe(true);
    expect(leftBtnAfter.getAttribute('aria-pressed')).toBe('true');

    // Undo restores previous orientation before Left click; Redo reapplies Left
    const undoBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="undo"]')!;
    const redoBtn = rootEl.querySelector<HTMLButtonElement>('[data-action="redo"]')!;
    undoBtn.click();
    await flushAsync(8);
    expect(app.getSpec()?.mounts[0]?.rpy_deg).toEqual([0, 0, -90]);

    redoBtn.click();
    await flushAsync(8);
    expect(app.getSpec()?.mounts[0]?.rpy_deg).toEqual([90, 0, 180]);

    // 2nd attach -> allocates lowest unused ID (0 since tag 0 was changed to 42!)
    attachBtn.click();
    await flushAsync(12);
    expect(app.getSpec()?.mounts).toHaveLength(2);
    expect(app.getSpec()?.mounts[1]?.rig.fiducial?.tag_id).toBe(0);

    // 3rd attach -> allocates 1
    attachBtn.click();
    await flushAsync(12);
    expect(app.getSpec()?.mounts).toHaveLength(3);
    expect(app.getSpec()?.mounts[2]?.rig.fiducial?.tag_id).toBe(1);

    app.destroy();
  });
});
