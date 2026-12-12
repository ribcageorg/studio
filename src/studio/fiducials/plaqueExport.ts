import type { FiducialSpec } from '../../spec/types';
import {
  computeFiducialPlaqueDimensions,
  DEFAULT_FIDUCIAL_THICKNESS_M,
  generateFiducialGrid,
  normalizeFiducialSpec,
} from './index';

const DEFAULT_PNG_PIXELS_PER_CELL = 16;
const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN = 0x004e4942; // "BIN\0"

let crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crc32Table = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]!) % MOD;
    s2 = (s2 + s1) % MOD;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + raw.length + numBlocks * 5 + 4);
  let offset = 0;

  // Standard zlib header (CM=8 deflate, CINFO=7 32K window, FCHECK=1)
  out[offset++] = 0x78;
  out[offset++] = 0x01;

  let pos = 0;
  for (let b = 0; b < numBlocks; b++) {
    const len = Math.min(maxBlock, raw.length - pos);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    const nlen = ~len & 0xffff;
    out[offset++] = isFinal;
    out[offset++] = len & 0xff;
    out[offset++] = (len >>> 8) & 0xff;
    out[offset++] = nlen & 0xff;
    out[offset++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(raw.subarray(pos, pos + len), offset);
      offset += len;
      pos += len;
    }
  }

  const checksum = adler32(raw);
  out[offset++] = (checksum >>> 24) & 0xff;
  out[offset++] = (checksum >>> 16) & 0xff;
  out[offset++] = (checksum >>> 8) & 0xff;
  out[offset++] = checksum & 0xff;
  return out;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crcVal = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crcVal, false);
  return chunk;
}

/**
 * Pure-JS lossless RGB PNG encoder for a declarative fiducial marker.
 * Works identically in browsers and Node/Vitest without DOM Canvas APIs.
 */
export function renderFiducialPngBytes(
  rawSpec: FiducialSpec,
  options?: { pixelsPerCell?: number },
): Uint8Array {
  const spec = normalizeFiducialSpec(rawSpec);
  const pixelsPerCell = Math.max(
    1,
    Math.trunc(options?.pixelsPerCell ?? DEFAULT_PNG_PIXELS_PER_CELL),
  );
  const grid = generateFiducialGrid(spec, { includeQuietZone: true });
  const imgW = grid.width * pixelsPerCell;
  const imgH = grid.height * pixelsPerCell;

  const stride = 1 + imgW * 3;
  const scanlines = new Uint8Array(imgH * stride);

  for (let py = 0; py < imgH; py++) {
    const gridRow = Math.floor(py / pixelsPerCell);
    const rowBase = py * stride;
    scanlines[rowBase] = 0; // PNG filter type 0 (None)
    for (let px = 0; px < imgW; px++) {
      const gridCol = Math.floor(px / pixelsPerCell);
      const v = grid.cells[gridRow * grid.width + gridCol] ?? 0;
      const dst = rowBase + 1 + px * 3;
      scanlines[dst] = v;
      scanlines[dst + 1] = v;
      scanlines[dst + 2] = v;
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, imgW, false);
  ihdrView.setUint32(4, imgH, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idatData = zlibStore(scanlines);
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', idatData);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let off = 0;
  out.set(signature, off);
  off += signature.length;
  out.set(ihdrChunk, off);
  off += ihdrChunk.length;
  out.set(idatChunk, off);
  off += idatChunk.length;
  out.set(iendChunk, off);
  return out;
}

function buildBoxMeshGltf(
  xmin: number,
  xmax: number,
  ymin: number,
  ymax: number,
  zmin: number,
  zmax: number,
): { positions: Float32Array; normals: Float32Array; indices: Uint16Array } {
  const faces: Array<{
    verts: Array<[number, number, number]>;
    norm: [number, number, number];
  }> = [
    {
      // +Y
      verts: [
        [xmin, ymax, zmin],
        [xmin, ymax, zmax],
        [xmax, ymax, zmax],
        [xmax, ymax, zmin],
      ],
      norm: [0, 1, 0],
    },
    {
      // -Y
      verts: [
        [xmin, ymin, zmin],
        [xmax, ymin, zmin],
        [xmax, ymin, zmax],
        [xmin, ymin, zmax],
      ],
      norm: [0, -1, 0],
    },
    {
      // +X
      verts: [
        [xmax, ymin, zmin],
        [xmax, ymax, zmin],
        [xmax, ymax, zmax],
        [xmax, ymin, zmax],
      ],
      norm: [1, 0, 0],
    },
    {
      // -X
      verts: [
        [xmin, ymin, zmax],
        [xmin, ymax, zmax],
        [xmin, ymax, zmin],
        [xmin, ymin, zmin],
      ],
      norm: [-1, 0, 0],
    },
    {
      // +Z
      verts: [
        [xmin, ymin, zmax],
        [xmax, ymin, zmax],
        [xmax, ymax, zmax],
        [xmin, ymax, zmax],
      ],
      norm: [0, 0, 1],
    },
    {
      // -Z
      verts: [
        [xmax, ymin, zmin],
        [xmin, ymin, zmin],
        [xmin, ymax, zmin],
        [xmax, ymax, zmin],
      ],
      norm: [0, 0, -1],
    },
  ];

  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const indices = new Uint16Array(36);

  let vIdx = 0;
  let iIdx = 0;
  for (const face of faces) {
    const base = vIdx;
    for (const v of face.verts) {
      positions[vIdx * 3] = v[0];
      positions[vIdx * 3 + 1] = v[1];
      positions[vIdx * 3 + 2] = v[2];
      normals[vIdx * 3] = face.norm[0];
      normals[vIdx * 3 + 1] = face.norm[1];
      normals[vIdx * 3 + 2] = face.norm[2];
      vIdx += 1;
    }
    indices[iIdx++] = base;
    indices[iIdx++] = base + 1;
    indices[iIdx++] = base + 2;
    indices[iIdx++] = base;
    indices[iIdx++] = base + 2;
    indices[iIdx++] = base + 3;
  }

  return { positions, normals, indices };
}

function computeVec3MinMax(arr: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < arr.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = arr[i + c]!;
      if (v < min[c]!) min[c] = v;
      if (v > max[c]!) max[c] = v;
    }
  }
  return { min, max };
}

/**
 * Procedurally assembles a valid binary glTF 2.0 `.glb` fiducial plaque matching
 * `ribcage.v1.apriltag.build_fiducial_glb_bytes` 1:1 (glTF Y-up convention, embedded PNG
 * with NEAREST/CLAMP_TO_EDGE sampler, front textured quad at `z_ros = 0`, thin dark backing).
 */
export function buildFiducialGlbBytes(
  rawSpec: FiducialSpec,
  options?: { pixelsPerCell?: number },
): Uint8Array {
  const spec = normalizeFiducialSpec(rawSpec);
  const thicknessM = spec.thickness_m ?? DEFAULT_FIDUCIAL_THICKNESS_M;
  const dims = computeFiducialPlaqueDimensions({ ...spec, thickness_m: thicknessM });
  const ht = 0.5 * dims.totalSizeM;
  const zGap = Math.min(0.0005, 0.1 * thicknessM);

  const pngBytes = renderFiducialPngBytes(spec, options);

  // Front face quad in glTF Y-up: (x, y, z)_ros -> (x, z, -y)_gltf
  // v0 TL (-ht, +ht, 0)_ros -> (-ht, 0, -ht)_gltf, uv (0, 0)
  // v1 TR (+ht, +ht, 0)_ros -> (+ht, 0, -ht)_gltf, uv (1, 0)
  // v2 BR (+ht, -ht, 0)_ros -> (+ht, 0, +ht)_gltf, uv (1, 1)
  // v3 BL (-ht, -ht, 0)_ros -> (-ht, 0, +ht)_gltf, uv (0, 1)
  const frontPos = new Float32Array([
    -ht, 0, -ht,
    ht, 0, -ht,
    ht, 0, ht,
    -ht, 0, ht,
  ]);
  const frontNorm = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const frontUv = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const frontIdx = new Uint16Array([0, 3, 2, 0, 2, 1]);

  const back = buildBoxMeshGltf(-ht, ht, -thicknessM, -zGap, -ht, ht);

  const chunks: Uint8Array[] = [];
  let binLength = 0;
  const bufferViews: Array<Record<string, unknown>> = [];

  const appendView = (raw: Uint8Array, target?: number): number => {
    const pad = (4 - (binLength % 4)) % 4;
    if (pad > 0) {
      chunks.push(new Uint8Array(pad));
      binLength += pad;
    }
    const byteOffset = binLength;
    chunks.push(raw);
    binLength += raw.byteLength;
    const bv: Record<string, unknown> = {
      buffer: 0,
      byteOffset,
      byteLength: raw.byteLength,
    };
    if (target !== undefined) {
      bv.target = target;
    }
    const idx = bufferViews.length;
    bufferViews.push(bv);
    return idx;
  };

  const toBytes = (view: ArrayBufferView): Uint8Array =>
    new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

  const bvFrontPos = appendView(toBytes(frontPos), 34962);
  const bvFrontNorm = appendView(toBytes(frontNorm), 34962);
  const bvFrontUv = appendView(toBytes(frontUv), 34962);
  const bvFrontIdx = appendView(toBytes(frontIdx), 34963);
  const bvBackPos = appendView(toBytes(back.positions), 34962);
  const bvBackNorm = appendView(toBytes(back.normals), 34962);
  const bvBackIdx = appendView(toBytes(back.indices), 34963);
  const bvPng = appendView(pngBytes);

  const binPad = (4 - (binLength % 4)) % 4;
  if (binPad > 0) {
    chunks.push(new Uint8Array(binPad));
    binLength += binPad;
  }

  const binBuf = new Uint8Array(binLength);
  let binPos = 0;
  for (const ch of chunks) {
    binBuf.set(ch, binPos);
    binPos += ch.byteLength;
  }

  const frontBounds = computeVec3MinMax(frontPos);
  const backBounds = computeVec3MinMax(back.positions);

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'ribcage-studio fiducial-glb-v1',
    },
    scene: 0,
    scenes: [{ name: 'fiducial', nodes: [0] }],
    nodes: [{ name: 'tag', mesh: 0 }],
    meshes: [
      {
        name: `${spec.family}_${spec.tag_id}`,
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
          {
            attributes: { POSITION: 4, NORMAL: 5 },
            indices: 6,
            material: 1,
          },
        ],
      },
    ],
    samplers: [
      {
        magFilter: 9728, // NEAREST
        minFilter: 9728, // NEAREST
        wrapS: 33071, // CLAMP_TO_EDGE
        wrapT: 33071, // CLAMP_TO_EDGE
      },
    ],
    images: [
      {
        name: `${spec.family}_${spec.tag_id}_png`,
        bufferView: bvPng,
        mimeType: 'image/png',
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    materials: [
      {
        name: `${spec.family}_${spec.tag_id}_face`,
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicFactor: 0.0,
          roughnessFactor: 1.0,
        },
        doubleSided: false,
      },
      {
        name: 'fiducial_backing',
        pbrMetallicRoughness: {
          baseColorFactor: [0.1, 0.11, 0.13, 1.0],
          metallicFactor: 0.0,
          roughnessFactor: 0.9,
        },
        doubleSided: false,
      },
    ],
    accessors: [
      {
        bufferView: bvFrontPos,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: frontBounds.min,
        max: frontBounds.max,
      },
      {
        bufferView: bvFrontNorm,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
      },
      {
        bufferView: bvFrontUv,
        componentType: 5126,
        count: 4,
        type: 'VEC2',
      },
      {
        bufferView: bvFrontIdx,
        componentType: 5123,
        count: frontIdx.length,
        type: 'SCALAR',
      },
      {
        bufferView: bvBackPos,
        componentType: 5126,
        count: back.positions.length / 3,
        type: 'VEC3',
        min: backBounds.min,
        max: backBounds.max,
      },
      {
        bufferView: bvBackNorm,
        componentType: 5126,
        count: back.normals.length / 3,
        type: 'VEC3',
      },
      {
        bufferView: bvBackIdx,
        componentType: 5123,
        count: back.indices.length,
        type: 'SCALAR',
      },
    ],
    bufferViews,
    buffers: [{ byteLength: binBuf.byteLength }],
  };

  const encoder = new TextEncoder();
  const rawJsonBytes = encoder.encode(JSON.stringify(gltf));
  const jsonPad = (4 - (rawJsonBytes.byteLength % 4)) % 4;
  const jsonBytes = new Uint8Array(rawJsonBytes.byteLength + jsonPad);
  jsonBytes.set(rawJsonBytes, 0);
  for (let i = rawJsonBytes.byteLength; i < jsonBytes.byteLength; i++) {
    jsonBytes[i] = 0x20; // ASCII space padding per glTF 2.0 spec
  }

  const totalLength = 12 + 8 + jsonBytes.byteLength + 8 + binBuf.byteLength;
  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);

  // 12-byte GLB header
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  // JSON chunk
  let off = 12;
  view.setUint32(off, jsonBytes.byteLength, true);
  view.setUint32(off + 4, GLB_CHUNK_JSON, true);
  glb.set(jsonBytes, off + 8);
  off += 8 + jsonBytes.byteLength;

  // BIN chunk
  view.setUint32(off, binBuf.byteLength, true);
  view.setUint32(off + 4, GLB_CHUNK_BIN, true);
  glb.set(binBuf, off + 8);

  return glb;
}

/**
 * Procedurally builds a watertight binary STL plaque mesh in canonical ROS Z-up coordinates:
 * - `x ∈ [-totalSizeM/2, +totalSizeM/2]` (`totalSizeM = 1.25 * size_m` for tag36h11)
 * - `y ∈ [-totalSizeM/2, +totalSizeM/2]`
 * - `z ∈ [-thickness_m, 0]` (front tag face flush at `z = 0`, backing behind in `-Z`).
 */
export function buildFiducialStlBytes(rawSpec: FiducialSpec): Uint8Array {
  const spec = normalizeFiducialSpec(rawSpec);
  const thicknessM = spec.thickness_m ?? DEFAULT_FIDUCIAL_THICKNESS_M;
  const dims = computeFiducialPlaqueDimensions({ ...spec, thickness_m: thicknessM });
  const ht = 0.5 * dims.totalSizeM;
  const zMin = -thicknessM;
  const zMax = 0;

  // 6 outward-normal CCW quads in right-handed ROS Z-up
  const quads: Array<{
    n: [number, number, number];
    v: [
      [number, number, number],
      [number, number, number],
      [number, number, number],
      [number, number, number],
    ];
  }> = [
    {
      // +Z front face (z = 0)
      n: [0, 0, 1],
      v: [
        [-ht, -ht, zMax],
        [ht, -ht, zMax],
        [ht, ht, zMax],
        [-ht, ht, zMax],
      ],
    },
    {
      // -Z back face (z = -thicknessM)
      n: [0, 0, -1],
      v: [
        [-ht, ht, zMin],
        [ht, ht, zMin],
        [ht, -ht, zMin],
        [-ht, -ht, zMin],
      ],
    },
    {
      // +X face
      n: [1, 0, 0],
      v: [
        [ht, -ht, zMin],
        [ht, ht, zMin],
        [ht, ht, zMax],
        [ht, -ht, zMax],
      ],
    },
    {
      // -X face
      n: [-1, 0, 0],
      v: [
        [-ht, ht, zMin],
        [-ht, -ht, zMin],
        [-ht, -ht, zMax],
        [-ht, ht, zMax],
      ],
    },
    {
      // +Y face
      n: [0, 1, 0],
      v: [
        [ht, ht, zMin],
        [-ht, ht, zMin],
        [-ht, ht, zMax],
        [ht, ht, zMax],
      ],
    },
    {
      // -Y face
      n: [0, -1, 0],
      v: [
        [-ht, -ht, zMin],
        [ht, -ht, zMin],
        [ht, -ht, zMax],
        [-ht, -ht, zMax],
      ],
    },
  ];

  const triCount = quads.length * 2;
  const buf = new Uint8Array(84 + triCount * 50);
  const view = new DataView(buf.buffer);

  const headerText = `ribcage fiducial ${spec.family} id=${spec.tag_id} size_m=${spec.size_m}`;
  const headerBytes = new TextEncoder().encode(headerText);
  buf.set(headerBytes.subarray(0, 80), 0);
  view.setUint32(80, triCount, true);

  let off = 84;
  const writeTri = (
    n: [number, number, number],
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ): void => {
    view.setFloat32(off, n[0], true);
    view.setFloat32(off + 4, n[1], true);
    view.setFloat32(off + 8, n[2], true);
    view.setFloat32(off + 12, a[0], true);
    view.setFloat32(off + 16, a[1], true);
    view.setFloat32(off + 20, a[2], true);
    view.setFloat32(off + 24, b[0], true);
    view.setFloat32(off + 28, b[1], true);
    view.setFloat32(off + 32, b[2], true);
    view.setFloat32(off + 36, c[0], true);
    view.setFloat32(off + 40, c[1], true);
    view.setFloat32(off + 44, c[2], true);
    view.setUint16(off + 48, 0, true);
    off += 50;
  };

  for (const q of quads) {
    writeTri(q.n, q.v[0], q.v[1], q.v[2]);
    writeTri(q.n, q.v[0], q.v[2], q.v[3]);
  }

  return buf;
}
