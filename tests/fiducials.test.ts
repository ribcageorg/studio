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
  DEFAULT_FIDUCIAL_THICKNESS_M,
  FIDUCIAL_FACE_PRESETS,
  fiducialBorderCornerPoints3d,
  generateFiducialGrid,
  generateTag36h11Grid,
  getFiducialFacePreset,
  getFiducialSpec,
  listFiducialFamilies,
  matchFiducialFacePreset,
  matchFiducialFacing,
  registerFiducialFamily,
  TAG36H11_FAMILY,
  TAG36H11_FAMILY_DEF,
  unregisterFiducialFamily,
  type FiducialFamilyDef,
} from '../src/studio/fiducials';
import {
  buildFiducialGlbBytes,
  buildFiducialStlBytes,
  renderFiducialPngBytes,
} from '../src/studio/fiducials/plaqueExport';
import { generateRigPythonCode } from '../src/studio/pythonCodegen';
import {
  createSavedRig,
  deleteSavedRig,
  listSavedRigs,
  renameSavedRig,
} from '../src/studio/savedRigs';
import { rehydratePersistedRigSpec } from '../src/studio/buildPersistence';
import {
  applyMeshExportFormat,
  composeJoinedUrdfForSpec,
  joinRigSpecUrdf,
  parseUrdfXml,
} from '../src/spec/urdfJoin';
import { bundleJoinedUrdfZip } from '../src/spec/zipWriter';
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

  it('round-trips canonical base.kind="fiducial" specs through serializeRigSpecJson/parseRigSpecJson with zero GLB blobs', () => {
    const robot = makeSimpleRobotSpec('go2');
    const tag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 42, size_m: 0.14 });
    const composed = attachSubRig(robot, tag, {
      name: 'apriltag_42',
      parent: 'base',
      xyz: [0, 0.12, 0.04],
      rpy_deg: [...getFiducialFacePreset('left').rpy_deg] as Vec3,
    }).spec;

    const json = serializeRigSpecJson(composed);
    const rawObj = JSON.parse(json) as Record<string, unknown>;
    const rawMountRig = (rawObj.mounts as Array<{ rig: Record<string, unknown> }>)[0]!.rig;
    expect(rawMountRig.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 42,
      size_m: 0.14,
    });
    expect(rawMountRig.fiducial).toBeUndefined();
    expect(rawMountRig.assets).toBeUndefined();
    expect(rawMountRig.root_link).toBe('tag');
    expect(rawMountRig.links).toEqual(['tag']);
    expect(rawMountRig.category).toBe('fiducial');

    const reparsed = parseRigSpecJson(json);

    expect(reparsed.mounts).toHaveLength(1);
    expect(reparsed.mounts[0]!.rig.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 42,
      size_m: 0.14,
    });
    expect(getFiducialSpec(reparsed.mounts[0]!.rig)).toEqual({
      family: 'tag36h11',
      tag_id: 42,
      size_m: 0.14,
    });
    expect(reparsed.mounts[0]!.rig.assets).toBeUndefined();

    // Legacy #605 top-level `fiducial` field normalizes into canonical `base: { kind: "fiducial" }`
    const legacyNormalized = validateRigSpec({
      schema_version: 'rig.spec.v1',
      name: 'apriltag_7',
      root_link: 'tag',
      base: { kind: 'primitives', links: ['tag'], bodies: [] },
      frames: [],
      mounts: [],
      fiducial: { family: 'tag36h11', tag_id: 7, size_m: 0.15 },
    });
    expect(legacyNormalized.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 7,
      size_m: 0.15,
    });
    expect(legacyNormalized.category).toBe('fiducial');
    const reexportedLegacy = JSON.parse(serializeRigSpecJson(legacyNormalized)) as Record<
      string,
      unknown
    >;
    expect(reexportedLegacy.fiducial).toBeUndefined();
    expect(reexportedLegacy.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 7,
      size_m: 0.15,
    });

    // Rejects invalid base.kind="fiducial" payloads & baked assets
    expect(() =>
      validateRigSpec({
        ...tag,
        base: { kind: 'fiducial', family: 'tag36h11', tag_id: -1, size_m: 0.12 },
      }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({
        ...tag,
        base: { kind: 'fiducial', family: 'tag36h11', tag_id: 1.2, size_m: 0.12 },
      }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({
        ...tag,
        base: { kind: 'fiducial', family: 'tag36h11', tag_id: 0, size_m: 0 },
      }),
    ).toThrow(RigSpecError);
    expect(() =>
      validateRigSpec({
        ...tag,
        assets: { glb: 'baked.glb' },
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
    expect(spec.base).toEqual({
      kind: 'fiducial',
      family: TAG36H11_FAMILY,
      tag_id: 0,
      size_m: DEFAULT_FIDUCIAL_SIZE_M,
    });
    expect(getFiducialSpec(spec)).toEqual({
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
    expect(getFiducialSpec(viewer.getSpec()?.mounts[0]?.rig)).toEqual({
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
    expect(getFiducialSpec(app.getSpec()?.mounts[0]?.rig)?.tag_id).toBe(0);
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
    expect(getFiducialSpec(app.getSpec()?.mounts[0]?.rig)?.tag_id).toBe(42);
    expect(controls.querySelector('[data-fiducial-summary]')?.textContent).toContain('ID 42');

    // Edit Size -> 0.16 m and verify quiet-zone readout (1.25 * 0.16 = 0.200 m)
    sizeInput.value = '0.16';
    sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    sizeInput.dispatchEvent(new Event('change', { bubbles: true }));
    await flushAsync(8);
    expect(getFiducialSpec(app.getSpec()?.mounts[0]?.rig)?.size_m).toBeCloseTo(0.16, 5);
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
    expect(getFiducialSpec(app.getSpec()?.mounts[1]?.rig)?.tag_id).toBe(0);

    // 3rd attach -> allocates 1
    attachBtn.click();
    await flushAsync(12);
    expect(app.getSpec()?.mounts).toHaveLength(3);
    expect(getFiducialSpec(app.getSpec()?.mounts[2]?.rig)?.tag_id).toBe(1);

    app.destroy();
  });
});

describe('Fiducial Saved rigs, Parameterized Python Class codegen & URDF GLB/STL plaque export (#607)', () => {
  it('preserves mounted fiducials losslessly through Saved rigs CRUD + rehydration without network fetches', async () => {
    const store = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      removeItem: (k: string) => {
        store.delete(k);
      },
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const robot = makeSimpleRobotSpec('go2');
    const leftTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 1, size_m: 0.14 });
    const rightTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 2, size_m: 0.16 });
    let composed = attachSubRig(robot, leftTag, {
      name: 'left_tag',
      parent: 'base',
      xyz: [0.05, 0.14, 0.04],
      rpy_deg: [...getFiducialFacePreset('left').rpy_deg] as Vec3,
    }).spec;
    composed = attachSubRig(composed, rightTag, {
      name: 'right_tag',
      parent: 'base',
      xyz: [0.05, -0.14, 0.04],
      rpy_deg: [...getFiducialFacePreset('right').rpy_deg] as Vec3,
    }).spec;

    const saved = createSavedRig({ name: 'Go2 Fleet Tags', spec: composed }, { storage });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const loaded = listSavedRigs({ storage });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value).toHaveLength(1);
    const restored = loaded.value[0]!.spec;
    expect(restored.mounts).toHaveLength(2);
    expect(restored.mounts[0]!.rig.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 1,
      size_m: 0.14,
    });
    expect(restored.mounts[1]!.rig.base).toEqual({
      kind: 'fiducial',
      family: 'tag36h11',
      tag_id: 2,
      size_m: 0.16,
    });
    expect(restored.mounts[0]!.rig.assets).toBeUndefined();

    // Rehydration does not attempt any fetch for fiducial sub-rigs
    const fetchSpy = vi.fn();
    const rehydrated = await rehydratePersistedRigSpec(restored, {
      catalog: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rehydrated.warnings).toHaveLength(0);
    expect(rehydrated.spec.mounts[0]!.rig.base).toEqual(restored.mounts[0]!.rig.base);

    // Rename & delete lifecycle
    const renamed = renameSavedRig(saved.value.id, 'Go2 Calibrated', { storage });
    expect(renamed.ok).toBe(true);
    const afterRename = listSavedRigs({ storage });
    expect(afterRename.ok && afterRename.value[0]!.name).toBe('Go2 Calibrated');

    const deleted = deleteSavedRig(saved.value.id, { storage });
    expect(deleted.ok).toBe(true);
    const afterDelete = listSavedRigs({ storage });
    expect(afterDelete.ok && afterDelete.value).toHaveLength(0);
  });

  it('generates parameterized Python class and script code matching ribcage conventions', () => {
    const go2: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      frames: [],
      mounts: [],
      links: ['base', 'trunk'],
      category: 'quadruped',
      python_attr: 'go2',
    };
    const leftTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 1, size_m: 0.14 });
    const rightTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 2, size_m: 0.12 });
    const tiltedTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 5, size_m: 0.1 });

    let composed = attachSubRig(go2, leftTag, {
      name: 'left_tag',
      parent: 'base',
      xyz: [0.05, 0.14, 0.04],
      rpy_deg: [90, 0, 180],
    }).spec;
    composed = attachSubRig(composed, rightTag, {
      name: 'right_tag',
      parent: 'base',
      xyz: [0.05, -0.14, 0.04],
      rpy_deg: [90, 0, 0],
    }).spec;
    composed = attachSubRig(composed, tiltedTag, {
      name: 'tilted-tag',
      parent: 'base',
      xyz: [0.1, 0, 0.2],
      rpy_deg: [15, 25, 35],
    }).spec;

    const pyClass = generateRigPythonCode(composed, 'rig', { mode: 'class' });
    expect(pyClass).toContain('import ribcage as rc');
    expect(pyClass).toContain('from ribcage import robots');
    expect(pyClass).toContain('urdf = robots.go2');
    expect(pyClass).toContain(
      'def build(self, *, left_tag: int | rc.Fiducial = 1, right_tag: int | rc.Fiducial = 2, tilted_tag: int | rc.Fiducial = 5) -> None:',
    );
    expect(pyClass).toContain(
      'self.frames.base.attach(rc.Fiducial.resolve(left_tag, size_m=0.14), name="left_tag", transform=rc.Fiducial.facing("left", x=0.05, y=0.14, z=0.04))',
    );
    expect(pyClass).toContain(
      'self.frames.base.attach(rc.Fiducial.resolve(right_tag, size_m=0.12), name="right_tag", transform=rc.Fiducial.facing("right", x=0.05, y=-0.14, z=0.04))',
    );
    expect(pyClass).toContain(
      'self.frames.base.attach(rc.Fiducial.resolve(tilted_tag, size_m=0.1), name="tilted-tag", transform=rc.msgs.Transform.from_xyz(x=0.1, z=0.2) * rc.msgs.Transform.from_rpy(roll=15.0, pitch=25.0, yaw=35.0, degrees=True))',
    );
    expect(pyClass).not.toContain('from ribcage.msgs import Transform');

    const pyScript = generateRigPythonCode(composed, 'rig', { mode: 'script' });
    expect(pyScript).toContain(
      'rig.attach(rc.AprilTag(1, size_m=0.14), parent="base", name="left_tag", transform=rc.Fiducial.facing("left", x=0.05, y=0.14, z=0.04))',
    );
    expect(pyScript).toContain(
      'rig.attach(rc.AprilTag(5, size_m=0.1), parent="base", name="tilted-tag", transform=rc.msgs.Transform.from_xyz(x=0.1, z=0.2) * rc.msgs.Transform.from_rpy(roll=15.0, pitch=25.0, yaw=35.0, degrees=True))',
    );

    // Non-default family + param name sanitization/deduplication + standalone fiducial class
    const customFamSpec: RigSpec = {
      ...go2,
      mounts: [
        {
          name: 'class',
          parent: 'base',
          xyz: [0, 0, 0.2],
          rpy_deg: [0, 0, -90],
          rig: {
            schema_version: 'rig.spec.v1',
            name: 'aruco_4x4_50_3',
            root_link: 'tag',
            base: {
              kind: 'fiducial',
              family: 'aruco_4x4_50',
              tag_id: 3,
              size_m: 0.1,
              thickness_m: 0.006,
              quiet_zone_cells: 2,
            },
            frames: [],
            mounts: [],
            links: ['tag'],
            category: 'fiducial',
          },
        },
      ],
    };
    const pyCustom = generateRigPythonCode(customFamSpec, 'rig', { mode: 'class' });
    expect(pyCustom).toContain(
      'def build(self, *, class_2: int | rc.Fiducial = rc.Fiducial(3, family="aruco_4x4_50")) -> None:',
    );
    expect(pyCustom).toContain(
      'rc.Fiducial.resolve(class_2, size_m=0.1, family="aruco_4x4_50", thickness_m=0.006, quiet_zone_cells=2)',
    );
    expect(pyCustom).toContain('rc.Fiducial.facing("top", z=0.2)');

    const standalonePy = generateRigPythonCode(leftTag, 'tag', { mode: 'class' });
    expect(standalonePy).toContain('@rc.rig(category="fiducial")');
    expect(standalonePy).toContain('class Apriltag1Rig(rc.AprilTag):');
    expect(standalonePy).toContain('def __init__(self, name: str | None = "apriltag_1") -> None:');
    expect(standalonePy).toContain('super().__init__(1, size_m=0.14, name=name)');

    // matchFiducialFacing handles in-plane roll_deg
    const rolled = matchFiducialFacing([0, 0, -45]);
    expect(rolled).toEqual({ side: 'top', rollDeg: 45 });
  });

  it('forwards name=name alongside fiducial params in every __init__ codegen branch for multi-robot fleets', () => {
    const leftTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 10, size_m: 0.14 });
    const rightTag = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 11, size_m: 0.14 });

    const attachTwoTags = (base: RigSpec, parent = 'base'): RigSpec => {
      const s1 = attachSubRig(base, leftTag, {
        name: 'left_tag',
        parent,
        xyz: [0.05, 0.14, 0.04],
        rpy_deg: [90, 0, 180],
      }).spec;
      return attachSubRig(s1, rightTag, {
        name: 'right_tag',
        parent,
        xyz: [0.05, -0.14, 0.04],
        rpy_deg: [90, 0, 0],
      }).spec;
    };

    // 1. Primitives rig with fiducials (plus mount named "name" collision test)
    const primFleet = attachSubRig(attachTwoTags(makeSimpleRobotSpec('leader')), leftTag, {
      name: 'name',
      parent: 'base',
      xyz: [0, 0, 0.1],
      rpy_deg: [0, 0, -90],
    }).spec;
    const primPy = generateRigPythonCode(primFleet, 'rig', { mode: 'class' });
    expect(primPy).toContain(
      'def __init__(self, name: str | None = "leader", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, name_2: int | rc.Fiducial = 10) -> None:',
    );
    expect(primPy).toContain(
      'super().__init__(name=name, links=("base", "head"), root_link="base", bodies=(RigBody(shape=rc.Box(size=(0.4, 0.2, 0.12)), link="base", name="torso"),), left_tag=left_tag, right_tag=right_tag, name_2=name_2)',
    );
    expect(primPy).toContain(
      'def build(self, *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, name_2: int | rc.Fiducial = 10) -> None:',
    );

    // 2. Fallback rc.Rig (unknown preset without import) with fiducials
    const fallbackSpec = attachTwoTags({
      schema_version: 'rig.spec.v1',
      name: 'scout',
      root_link: 'base',
      base: { kind: 'preset', ref: 'unknown_ref_without_colon' },
      frames: [],
      mounts: [],
    });
    const fallbackPy = generateRigPythonCode(fallbackSpec, 'rig', { mode: 'class' });
    expect(fallbackPy).toContain(
      'def __init__(self, name: str | None = "scout", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11) -> None:',
    );
    expect(fallbackPy).toContain(
      'super().__init__(name=name, root_link="base", left_tag=left_tag, right_tag=right_tag)',
    );

    // 3. Custom-named catalog rig with fiducials
    const catalogSpec = attachTwoTags({
      schema_version: 'rig.spec.v1',
      name: 'leader',
      root_link: 'base',
      base: { kind: 'catalog', robot: 'go2' },
      python_attr: 'go2',
      category: 'quadruped',
      frames: [],
      mounts: [],
    });
    const catalogPy = generateRigPythonCode(catalogSpec, 'rig', { mode: 'class' });
    expect(catalogPy).toContain('urdf = robots.go2');
    expect(catalogPy).toContain(
      'def __init__(self, name: str | None = "leader", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, **kwargs: Any) -> None:',
    );
    expect(catalogPy).toContain(
      'super().__init__(name=name, left_tag=left_tag, right_tag=right_tag, **kwargs)',
    );

    // 4. Custom-named preset rig (accepts_name=true) with fiducials
    const presetSpec = attachTwoTags({
      schema_version: 'rig.spec.v1',
      name: 'leader',
      root_link: 'base',
      base: { kind: 'preset', ref: 'rigs.go2:Go2WebRtc' },
      python_preset: 'rigs.go2:Go2WebRtc',
      python_import: 'from rigs.go2 import Go2WebRtc',
      default_name: 'go2',
      accepts_name: true,
      category: 'quadruped',
      frames: [],
      mounts: [],
    });
    const presetPy = generateRigPythonCode(presetSpec, 'rig', { mode: 'class' });
    expect(presetPy).toContain(
      'def __init__(self, name: str | None = "leader", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, **kwargs: Any) -> None:',
    );
    expect(presetPy).toContain('super().__init__(name=name, **kwargs)');
    expect(presetPy).toContain('rc.Fiducial.resolve(left_tag, size_m=0.14)');

    // 5. Custom-named URDF without package_dirs AND URDF with package_dirs
    const plainUrdf = attachTwoTags(
      {
        schema_version: 'rig.spec.v1',
        name: 'custom_arm',
        root_link: 'base_link',
        base: { kind: 'urdf', path: 'robots/arm.urdf' },
        frames: [],
        mounts: [],
      },
      'base_link',
    );
    const plainUrdfPy = generateRigPythonCode(plainUrdf, 'rig', { mode: 'class' });
    expect(plainUrdfPy).toContain(
      'def __init__(self, name: str | None = "custom_arm", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, **kwargs: Any) -> None:',
    );
    expect(plainUrdfPy).toContain(
      'super().__init__(name=name, left_tag=left_tag, right_tag=right_tag, **kwargs)',
    );

    const pkgUrdf = attachTwoTags(
      {
        schema_version: 'rig.spec.v1',
        name: 'pkg_arm',
        root_link: 'base_link',
        base: {
          kind: 'urdf',
          path: 'robots/arm.urdf',
          package_dirs: { arm_desc: '/opt/ros/arm_desc' },
        },
        frames: [],
        mounts: [],
      },
      'base_link',
    );
    const pkgUrdfPy = generateRigPythonCode(pkgUrdf, 'rig', { mode: 'class' });
    expect(pkgUrdfPy).toContain(
      'def __init__(self, name: str | None = "pkg_arm", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, **kwargs: Any) -> None:',
    );
    expect(pkgUrdfPy).toContain(
      'super().__init__(name=name, urdf=Path("robots/arm.urdf"), package_dirs={"arm_desc": "/opt/ros/arm_desc"}, **kwargs)',
    );

    // 6. Custom-named MJCF with fiducials
    const mjcfSpec = attachTwoTags(
      {
        schema_version: 'rig.spec.v1',
        name: 'mjcf_bot',
        root_link: 'trunk',
        base: { kind: 'mjcf', path: 'robots/bot.xml' },
        frames: [],
        mounts: [],
      },
      'trunk',
    );
    const mjcfPy = generateRigPythonCode(mjcfSpec, 'rig', { mode: 'class' });
    expect(mjcfPy).toContain(
      'def __init__(self, name: str | None = "mjcf_bot", *, left_tag: int | rc.Fiducial = 10, right_tag: int | rc.Fiducial = 11, **kwargs: Any) -> None:',
    );
    expect(mjcfPy).toContain(
      'super().__init__(name=name, left_tag=left_tag, right_tag=right_tag, **kwargs)',
    );

    // 7. Standalone fiducial with custom name
    const customTag = { ...leftTag, name: 'dock_marker' };
    const customTagPy = generateRigPythonCode(customTag, 'tag', { mode: 'class' });
    expect(customTagPy).toContain('def __init__(self, name: str | None = "dock_marker") -> None:');
    expect(customTagPy).toContain('super().__init__(10, size_m=0.14, name=name)');
  });

  it('builds valid procedural GLB (embedded PNG + NEAREST sampler) and ROS Z-up STL plaques for URDF ZIP export', async () => {
    const spec = { family: TAG36H11_FAMILY, tag_id: 7, size_m: 0.16 };
    const expectedTotal = 0.16 * 1.25; // 0.20 m
    const expectedHt = expectedTotal * 0.5; // 0.10 m

    // 1. Validate PNG bytes
    const png = renderFiducialPngBytes(spec, { pixelsPerCell: 8 });
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrView = new DataView(png.buffer, png.byteOffset + 16, 8);
    expect(ihdrView.getUint32(0, false)).toBe(80);
    expect(ihdrView.getUint32(4, false)).toBe(80);

    // 2. Validate GLB binary structure
    const glb = buildFiducialGlbBytes(spec, { pixelsPerCell: 8 });
    const glbView = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    expect(glbView.getUint32(0, true)).toBe(0x46546c67); // "glTF"
    expect(glbView.getUint32(4, true)).toBe(2);
    expect(glbView.getUint32(8, true)).toBe(glb.byteLength);
    const jsonLen = glbView.getUint32(12, true);
    expect(glbView.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
    const gltfJson = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
      samplers: Array<{ magFilter: number; minFilter: number }>;
      images: Array<{ mimeType: string; bufferView: number }>;
      accessors: Array<{ min?: number[]; max?: number[] }>;
      bufferViews: Array<{ byteOffset: number; byteLength: number }>;
    };
    expect(gltfJson.samplers[0]!.magFilter).toBe(9728);
    expect(gltfJson.samplers[0]!.minFilter).toBe(9728);
    expect(gltfJson.images[0]!.mimeType).toBe('image/png');
    expect(gltfJson.accessors[0]!.min![0]).toBeCloseTo(-expectedHt, 5);
    expect(gltfJson.accessors[0]!.max![0]).toBeCloseTo(expectedHt, 5);
    expect(gltfJson.accessors[0]!.min![1]).toBeCloseTo(0, 6);
    expect(gltfJson.accessors[0]!.max![1]).toBeCloseTo(0, 6);
    expect(gltfJson.accessors[4]!.min![1]).toBeCloseTo(-DEFAULT_FIDUCIAL_THICKNESS_M, 6);

    // Embedded PNG starts with PNG signature inside BIN chunk
    const binStart = 20 + jsonLen + 8;
    const pngBv = gltfJson.bufferViews[gltfJson.images[0]!.bufferView]!;
    expect(
      Array.from(glb.subarray(binStart + pngBv.byteOffset, binStart + pngBv.byteOffset + 8)),
    ).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 3. Validate binary STL geometry & exact bounds (1.25 * size_m x 1.25 * size_m x thickness, z in [-thickness, 0])
    const stl = buildFiducialStlBytes(spec);
    const stlView = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    const triCount = stlView.getUint32(80, true);
    expect(triCount).toBe(12);
    expect(stl.byteLength).toBe(84 + 12 * 50);
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    for (let t = 0; t < triCount; t++) {
      const base = 84 + t * 50;
      for (let v = 0; v < 3; v++) {
        const vx = stlView.getFloat32(base + 12 + v * 12, true);
        const vy = stlView.getFloat32(base + 16 + v * 12, true);
        const vz = stlView.getFloat32(base + 20 + v * 12, true);
        minX = Math.min(minX, vx);
        maxX = Math.max(maxX, vx);
        minY = Math.min(minY, vy);
        maxY = Math.max(maxY, vy);
        minZ = Math.min(minZ, vz);
        maxZ = Math.max(maxZ, vz);
      }
    }
    expect(maxX - minX).toBeCloseTo(expectedTotal, 5);
    expect(maxY - minY).toBeCloseTo(expectedTotal, 5);
    expect(minZ).toBeCloseTo(-DEFAULT_FIDUCIAL_THICKNESS_M, 6);
    expect(maxZ).toBeCloseTo(0, 6);

    // 4. End-to-end URDF join + ZIP bundling in both GLB and STL modes (zero network calls!)
    const robot = makeSimpleRobotSpec('go2');
    const tagLeft = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 1, size_m: 0.14 });
    const tagRight = createFiducialRigSpec({ family: TAG36H11_FAMILY, tag_id: 2, size_m: 0.16 });
    let composed = attachSubRig(robot, tagLeft, {
      name: 'left_tag',
      parent: 'base',
      xyz: [0.05, 0.14, 0.04],
      rpy_deg: [90, 0, 180],
    }).spec;
    composed = attachSubRig(composed, tagRight, {
      name: 'right_tag',
      parent: 'base',
      xyz: [0.05, -0.14, 0.04],
      rpy_deg: [90, 0, 0],
    }).spec;

    const fetchSpy = vi.fn();
    const joined = await composeJoinedUrdfForSpec(composed, {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(joined.meshes).toHaveLength(2);
    expect(joined.meshes[0]!.fiducialSpec?.tag_id).toBe(1);
    expect(joined.meshes[1]!.fiducialSpec?.tag_id).toBe(2);

    // Standalone XML contains links + calibrated fixed joints
    const parsedXml = parseUrdfXml(joined.urdfXml);
    const joints = parsedXml.children.filter((c) => c.tag === 'joint');
    const leftJoint = joints.find((j) =>
      j.children.some((ch) => ch.tag === 'child' && ch.attrs.link === 'left_tag__tag'),
    );
    expect(leftJoint).toBeDefined();
    expect(leftJoint!.attrs.type).toBe('fixed');
    const leftOrigin = leftJoint!.children.find((ch) => ch.tag === 'origin')!;
    expect(leftOrigin.attrs.xyz).toBe('0.05 0.14 0.04');

    const readStoredZipEntries = (zipBytes: Uint8Array): Array<{ path: string; data: Uint8Array }> => {
      const out: Array<{ path: string; data: Uint8Array }> = [];
      const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
      const dec = new TextDecoder();
      let off = 0;
      while (off + 30 <= zipBytes.byteLength && view.getUint32(off, true) === 0x04034b50) {
        const compSize = view.getUint32(off + 18, true);
        const nameLen = view.getUint16(off + 26, true);
        const extraLen = view.getUint16(off + 28, true);
        const path = dec.decode(zipBytes.subarray(off + 30, off + 30 + nameLen));
        const dataStart = off + 30 + nameLen + extraLen;
        out.push({ path, data: zipBytes.subarray(dataStart, dataStart + compSize) });
        off = dataStart + compSize;
      }
      return out;
    };

    // Bundle GLB ZIP
    const glbZip = await bundleJoinedUrdfZip(joined, {
      format: 'glb',
      fetchImpl: fetchSpy as unknown as typeof fetch,
      compression: 'store',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(glbZip.entryPaths.filter((p) => p.endsWith('.glb'))).toHaveLength(2);
    const glbEntries = readStoredZipEntries(glbZip.zipBytes);
    const firstGlbEntry = glbEntries.find((e) => e.path.endsWith('.glb'))!;
    expect(new DataView(firstGlbEntry.data.buffer, firstGlbEntry.data.byteOffset, 4).getUint32(0, true)).toBe(
      0x46546c67,
    );

    // Bundle STL ZIP
    const stlFormatted = applyMeshExportFormat(joined, 'stl');
    expect(stlFormatted.urdfXml).toContain('.stl');
    expect(stlFormatted.urdfXml).not.toContain('.glb');
    const stlZip = await bundleJoinedUrdfZip(joined, {
      format: 'stl',
      fetchImpl: fetchSpy as unknown as typeof fetch,
      compression: 'store',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stlZip.entryPaths.filter((p) => p.endsWith('.stl'))).toHaveLength(2);
    const stlEntries = readStoredZipEntries(stlZip.zipBytes);
    const firstStlEntry = stlEntries.find((e) => e.path.endsWith('.stl'))!;
    expect(firstStlEntry.data.byteLength).toBe(84 + 12 * 50);

    // Also verify sync joinRigSpecUrdf works standalone
    const syncJoined = joinRigSpecUrdf(composed);
    expect(syncJoined.meshes).toHaveLength(2);
  });
});
