import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTF_Y_UP_TO_ROS_Z_UP_MATRIX } from './coords';
import type { AssetCoordinateSystem } from './types';
import {
  applyMeshExportFormat,
  sanitizeUrdfIdentifier,
  type JoinedUrdfResult,
  type MeshExportFormat,
} from './urdfJoin';
import { fetchWithGitHubLfsFallback, type FetchMeshBytesResult } from './urdfUrlUtils';
import { buildFiducialGlbBytes, buildFiducialStlBytes } from '../studio/fiducials/plaqueExport';

// ==================== IEEE CRC-32 ====================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes exact IEEE 802.3 CRC-32 checksum as an unsigned 32-bit integer. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ==================== MINIMAL ZERO-DEPENDENCY PKZIP WRITER ====================

export interface ZipEntryInput {
  /** Archive-relative path using forward slashes, e.g. "go2/go2.urdf" */
  path: string;
  /** File bytes or UTF-8 text */
  data: Uint8Array | string;
  /** Optional modification timestamp (defaults to current time) */
  modTime?: Date;
  /** Optional per-entry compression hint */
  compress?: boolean;
}

export interface ZipArchiveOptions {
  /**
   * Compression strategy:
   * - `'store'`: always use STORE (method 0)
   * - `'deflate'`: attempt raw DEFLATE (method 8) via `CompressionStream`, falling back to STORE
   * - `'auto'` (default): deflate compressible entries >= 64 bytes when `CompressionStream` supports `'deflate-raw'`
   */
  compression?: 'store' | 'deflate' | 'auto';
}

const textEncoder = new TextEncoder();

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_VERSION_20 = 20;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const ALREADY_COMPRESSED_EXT = /\.(zip|gz|png|jpg|jpeg|webp|mp4|woff2)$/i;

function normalizeZipPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

async function tryDeflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') {
    return null;
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    void writer.write(copy).then(() => writer.close());

    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLen += value.byteLength;
      }
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

interface PreparedZipEntry {
  nameBytes: Uint8Array;
  compressedData: Uint8Array;
  uncompressedSize: number;
  checksum: number;
  method: number;
  dosTime: number;
  dosDate: number;
}

function assembleZipBytes(prepared: PreparedZipEntry[]): Uint8Array {
  let localSectionSize = 0;
  let centralSectionSize = 0;
  for (const entry of prepared) {
    localSectionSize += 30 + entry.nameBytes.length + entry.compressedData.length;
    centralSectionSize += 46 + entry.nameBytes.length;
  }

  const totalSize = localSectionSize + centralSectionSize + 22;
  const buffer = new ArrayBuffer(totalSize);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);

  const localOffsets: number[] = [];
  let offset = 0;

  // 1. Local file headers + file payloads
  for (const entry of prepared) {
    localOffsets.push(offset);
    view.setUint32(offset, ZIP_LOCAL_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true);
    view.setUint16(offset + 6, ZIP_FLAG_UTF8, true);
    view.setUint16(offset + 8, entry.method, true);
    view.setUint16(offset + 10, entry.dosTime, true);
    view.setUint16(offset + 12, entry.dosDate, true);
    view.setUint32(offset + 14, entry.checksum, true);
    view.setUint32(offset + 18, entry.compressedData.length, true);
    view.setUint32(offset + 22, entry.uncompressedSize, true);
    view.setUint16(offset + 26, entry.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;

    out.set(entry.compressedData, offset);
    offset += entry.compressedData.length;
  }

  // 2. Central directory records
  const centralDirOffset = offset;
  for (let i = 0; i < prepared.length; i += 1) {
    const entry = prepared[i]!;
    view.setUint32(offset, ZIP_CENTRAL_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true); // version made by
    view.setUint16(offset + 6, ZIP_VERSION_20, true); // version needed
    view.setUint16(offset + 8, ZIP_FLAG_UTF8, true);
    view.setUint16(offset + 10, entry.method, true);
    view.setUint16(offset + 12, entry.dosTime, true);
    view.setUint16(offset + 14, entry.dosDate, true);
    view.setUint32(offset + 16, entry.checksum, true);
    view.setUint32(offset + 20, entry.compressedData.length, true);
    view.setUint32(offset + 24, entry.uncompressedSize, true);
    view.setUint16(offset + 28, entry.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true); // extra length
    view.setUint16(offset + 32, 0, true); // comment length
    view.setUint16(offset + 34, 0, true); // disk number start
    view.setUint16(offset + 36, 0, true); // internal file attrs
    view.setUint32(offset + 38, 0, true); // external file attrs
    view.setUint32(offset + 42, localOffsets[i]!, true);
    offset += 46;

    out.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;
  }

  const centralDirSize = offset - centralDirOffset;

  // 3. End of Central Directory (EOCD)
  view.setUint32(offset, ZIP_EOCD_SIG, true);
  view.setUint16(offset + 4, 0, true); // disk number
  view.setUint16(offset + 6, 0, true); // start disk
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralDirSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true); // comment length

  return out;
}

/** Synchronous PKZIP writer using STORE (method 0). */
export function createZipArchiveSync(entries: ZipEntryInput[]): Uint8Array {
  const now = new Date();
  const prepared: PreparedZipEntry[] = entries.map((entry) => {
    const normPath = normalizeZipPath(entry.path);
    const nameBytes = textEncoder.encode(normPath);
    const rawBytes =
      typeof entry.data === 'string' ? textEncoder.encode(entry.data) : entry.data;
    const { dosTime, dosDate } = encodeDosDateTime(entry.modTime ?? now);
    return {
      nameBytes,
      compressedData: rawBytes,
      uncompressedSize: rawBytes.length,
      checksum: crc32(rawBytes),
      method: ZIP_METHOD_STORE,
      dosTime,
      dosDate,
    };
  });
  return assembleZipBytes(prepared);
}

/** Async PKZIP writer supporting STORE and optional raw DEFLATE with safe STORE fallback. */
export async function createZipArchive(
  entries: ZipEntryInput[],
  options?: ZipArchiveOptions,
): Promise<Uint8Array> {
  const mode = options?.compression ?? 'auto';
  const now = new Date();
  const prepared: PreparedZipEntry[] = [];

  for (const entry of entries) {
    const normPath = normalizeZipPath(entry.path);
    const nameBytes = textEncoder.encode(normPath);
    const rawBytes =
      typeof entry.data === 'string' ? textEncoder.encode(entry.data) : entry.data;
    const { dosTime, dosDate } = encodeDosDateTime(entry.modTime ?? now);
    const checksum = crc32(rawBytes);

    let method = ZIP_METHOD_STORE;
    let payload = rawBytes;

    const wantsCompress =
      mode === 'deflate' ||
      (mode === 'auto' &&
        entry.compress !== false &&
        rawBytes.length >= 64 &&
        !ALREADY_COMPRESSED_EXT.test(normPath));

    if (wantsCompress) {
      const deflated = await tryDeflateRaw(rawBytes);
      if (deflated && deflated.length < rawBytes.length) {
        method = ZIP_METHOD_DEFLATE;
        payload = deflated;
      }
    }

    prepared.push({
      nameBytes,
      compressedData: payload,
      uncompressedSize: rawBytes.length,
      checksum,
      method,
      dosTime,
      dosDate,
    });
  }

  return assembleZipBytes(prepared);
}

// ==================== CLIENT-SIDE GLB -> BINARY STL CONVERTER ====================

function disposeSceneResources(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.geometry?.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m?.dispose();
      } else {
        mat?.dispose();
      }
    }
  });
}

/**
 * Converts a Three.js Object3D scene into a binary STL buffer in ROS Z-up coordinates.
 * When `coordinateSystem === 'gltf_y_up'`, rotates geometry by `GLTF_Y_UP_TO_ROS_Z_UP_MATRIX`
 * (`Rx(+90 deg)`) so the exported STL stands upright in ROS 2 / RViz / MuJoCo.
 * When `coordinateSystem === 'ros_z_up'`, preserves vertices as-is.
 */
export function exportObject3DToBinaryStl(
  scene: THREE.Object3D,
  coordinateSystem: AssetCoordinateSystem,
): Uint8Array {
  const exportRoot = new THREE.Group();
  exportRoot.add(scene);
  if (coordinateSystem === 'gltf_y_up') {
    exportRoot.applyMatrix4(GLTF_Y_UP_TO_ROS_Z_UP_MATRIX);
  }
  exportRoot.updateMatrixWorld(true);

  const exporter = new STLExporter();
  const dataView = exporter.parse(exportRoot, { binary: true }) as DataView;
  const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);

  // Stamp descriptive 80-byte binary STL header
  const headerText = textEncoder.encode('Ribcage Studio binary STL (ROS Z-up)');
  bytes.set(headerText.subarray(0, Math.min(80, headerText.length)), 0);

  exportRoot.remove(scene);
  return bytes;
}

/**
 * Parses a binary `.glb` buffer client-side via `GLTFLoader` and converts it to a
 * ROS Z-up binary `.stl` buffer via `STLExporter`.
 */
export async function convertGlbBufferToStl(
  glbBytes: Uint8Array,
  coordinateSystem: AssetCoordinateSystem = 'gltf_y_up',
): Promise<Uint8Array> {
  const loader = new GLTFLoader();
  const arrayBuffer = glbBytes.buffer.slice(
    glbBytes.byteOffset,
    glbBytes.byteOffset + glbBytes.byteLength,
  ) as ArrayBuffer;

  const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
    loader.parse(arrayBuffer, '', resolve, reject);
  });

  try {
    return exportObject3DToBinaryStl(gltf.scene, coordinateSystem);
  } finally {
    disposeSceneResources(gltf.scene);
  }
}

// ==================== JOINED URDF + MESH ZIP BUNDLER ====================

export interface UrdfBundleProgress {
  phase: 'fetching' | 'converting' | 'packing' | 'done';
  current: number;
  total: number;
  message: string;
}

export interface BundleUrdfZipOptions {
  format: MeshExportFormat;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: UrdfBundleProgress) => void;
  /** Optional converter override (defaults to Three.js GLTFLoader + STLExporter) */
  convertGlbToStl?: (
    glbBytes: Uint8Array,
    coordinateSystem: AssetCoordinateSystem,
  ) => Promise<Uint8Array>;
  compression?: 'store' | 'deflate' | 'auto';
}

export interface BundledUrdfZipResult {
  filename: string;
  zipBytes: Uint8Array;
  urdfXml: string;
  entryPaths: string[];
  meshCount: number;
}

/**
 * Fetches all referenced meshes for a `JoinedUrdfResult`, optionally converts `.glb`-only
 * meshes to ROS Z-up binary `.stl` (in `'stl'` mode), and packs `<name>/<name>.urdf` +
 * `<name>/meshes/*` into a valid client-side PKZIP archive.
 */
export async function bundleJoinedUrdfZip(
  joined: JoinedUrdfResult,
  options: BundleUrdfZipOptions,
): Promise<BundledUrdfZipResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const convertFn = options.convertGlbToStl ?? convertGlbBufferToStl;

  const formatted = applyMeshExportFormat(joined, options.format);
  const folder = sanitizeUrdfIdentifier(formatted.robotName);

  // 1. Fetch unique remote/catalog mesh URLs (skip procedural fiducial plaques)
  const proceduralByUrl = new Map<string, Uint8Array>();
  const uniqueUrls: string[] = [];
  const seenUrls = new Set<string>();
  for (const mesh of formatted.meshes) {
    if (mesh.fiducialSpec) {
      if (!proceduralByUrl.has(mesh.url)) {
        const bytes =
          options.format === 'stl' && mesh.archivePath.toLowerCase().endsWith('.stl')
            ? buildFiducialStlBytes(mesh.fiducialSpec)
            : buildFiducialGlbBytes(mesh.fiducialSpec);
        proceduralByUrl.set(mesh.url, bytes);
      }
      continue;
    }
    if (!seenUrls.has(mesh.url)) {
      seenUrls.add(mesh.url);
      uniqueUrls.push(mesh.url);
    }
  }

  const fetchedByUrl = new Map<string, Uint8Array>();
  for (let i = 0; i < uniqueUrls.length; i += 1) {
    const url = uniqueUrls[i]!;
    options.onProgress?.({
      phase: 'fetching',
      current: i + 1,
      total: uniqueUrls.length,
      message: `Fetching meshes ${i + 1}/${uniqueUrls.length}…`,
    });

    if (!fetchFn) {
      throw new Error(`Cannot fetch mesh "${url}": fetch API is unavailable`);
    }

    let fetched: FetchMeshBytesResult;
    try {
      fetched = await fetchWithGitHubLfsFallback(url, fetchFn);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to fetch mesh "${url}": ${reason}`);
    }

    if (!fetched.ok || !fetched.bytes) {
      throw new Error(`Failed to fetch mesh "${fetched.url}": HTTP ${fetched.status}`);
    }

    fetchedByUrl.set(url, fetched.bytes);
  }

  // 2. Convert GLB-only meshes to binary STL when exporting in `stl` mode (procedural fiducials already built directly)
  const meshesToConvert =
    options.format === 'stl'
      ? formatted.meshes.filter(
          (m) =>
            !m.fiducialSpec &&
            m.format === 'glb' &&
            m.archivePath.toLowerCase().endsWith('.stl'),
        )
      : [];

  const convertedByKey = new Map<string, Uint8Array>();
  const uniqueConvertTargets: Array<{ key: string; url: string; coord: AssetCoordinateSystem }> = [];
  const seenConvertKeys = new Set<string>();
  for (const m of meshesToConvert) {
    const key = `${m.url}::${m.coordinateSystem}`;
    if (!seenConvertKeys.has(key)) {
      seenConvertKeys.add(key);
      uniqueConvertTargets.push({ key, url: m.url, coord: m.coordinateSystem });
    }
  }

  for (let i = 0; i < uniqueConvertTargets.length; i += 1) {
    const target = uniqueConvertTargets[i]!;
    options.onProgress?.({
      phase: 'converting',
      current: i + 1,
      total: uniqueConvertTargets.length,
      message: `Converting mesh ${i + 1}/${uniqueConvertTargets.length} to STL…`,
    });
    const glbBytes = fetchedByUrl.get(target.url);
    if (!glbBytes) {
      throw new Error(`Missing fetched GLB buffer for "${target.url}"`);
    }
    try {
      const stlBytes = await convertFn(glbBytes, target.coord);
      convertedByKey.set(target.key, stlBytes);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to convert GLB "${target.url}" to STL: ${reason}`);
    }
  }

  // 3. Pack PKZIP archive
  options.onProgress?.({
    phase: 'packing',
    current: 1,
    total: 1,
    message: 'Packing ZIP…',
  });

  const zipEntries: ZipEntryInput[] = [
    {
      path: `${folder}/${folder}.urdf`,
      data: formatted.urdfXml,
    },
  ];

  for (const mesh of formatted.meshes) {
    const convertKey = `${mesh.url}::${mesh.coordinateSystem}`;
    const payload =
      proceduralByUrl.get(mesh.url) ??
      convertedByKey.get(convertKey) ??
      fetchedByUrl.get(mesh.url);
    if (!payload) {
      throw new Error(`Missing mesh bytes for "${mesh.archivePath}"`);
    }
    zipEntries.push({
      path: `${folder}/${mesh.archivePath}`,
      data: payload,
    });
  }

  const zipBytes = await createZipArchive(zipEntries, {
    compression: options.compression ?? 'auto',
  });

  options.onProgress?.({
    phase: 'done',
    current: 1,
    total: 1,
    message: `Packed ${zipEntries.length} files`,
  });

  return {
    filename: `${folder}.zip`,
    zipBytes,
    urdfXml: formatted.urdfXml,
    entryPaths: zipEntries.map((e) => e.path),
    meshCount: formatted.meshes.length,
  };
}
