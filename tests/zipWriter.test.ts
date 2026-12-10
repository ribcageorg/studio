import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { RigSpec } from '../src/spec/types';
import { joinRigSpecUrdf } from '../src/spec/urdfJoin';
import {
  bundleJoinedUrdfZip,
  convertGlbBufferToStl,
  crc32,
  createZipArchive,
  createZipArchiveSync,
  exportObject3DToBinaryStl,
} from '../src/spec/zipWriter';

interface ParsedZipEntry {
  path: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

/** Independent PKZIP reader verifying local headers, central directory, EOCD, and CRC-32. */
function parseAndVerifyZip(zipBytes: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();

  // Locate EOCD at end of archive
  const eocdOffset = zipBytes.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const entries = new Map<string, ParsedZipEntry>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const entryPath = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    // Verify matching local file header
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    expect(view.getUint16(localOffset + 8, true)).toBe(method);
    expect(view.getUint32(localOffset + 14, true)).toBe(expectedCrc);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = zipBytes.subarray(dataStart, dataStart + compressedSize);

    let data: Uint8Array;
    if (method === 0) {
      data = rawPayload;
    } else if (method === 8) {
      data = new Uint8Array(zlib.inflateRawSync(rawPayload));
    } else {
      throw new Error(`Unsupported ZIP method ${method}`);
    }

    expect(data.length).toBe(uncompressedSize);
    expect(crc32(data)).toBe(expectedCrc);

    entries.set(entryPath, {
      path: entryPath,
      method,
      flags,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      data,
    });
  }

  expect(pos).toBe(eocdOffset);
  return entries;
}

describe('Zero-dependency PKZIP writer & mesh bundler (src/spec/zipWriter.ts)', () => {
  it('computes exact IEEE 802.3 CRC-32 checksum', () => {
    const sample = new TextEncoder().encode('123456789');
    expect(crc32(sample)).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  it('produces valid PKZIP archives with STORE and DEFLATE modes and exact extracted bytes', async () => {
    const urdfXml = '<?xml version="1.0"?>\n<robot name="bot">\n  <link name="base"/>\n</robot>\n'.repeat(
      10,
    );
    const meshBin = new Uint8Array([0, 1, 2, 3, 255, 128, 64, 32]);

    const storeZip = createZipArchiveSync([
      { path: 'bot/bot.urdf', data: urdfXml },
      { path: 'bot/meshes/part.stl', data: meshBin },
    ]);
    const storeParsed = parseAndVerifyZip(storeZip);
    expect(Array.from(storeParsed.keys())).toEqual(['bot/bot.urdf', 'bot/meshes/part.stl']);
    expect(storeParsed.get('bot/bot.urdf')!.flags & 0x0800).toBe(0x0800);
    expect(new TextDecoder().decode(storeParsed.get('bot/bot.urdf')!.data)).toBe(urdfXml);
    expect(Array.from(storeParsed.get('bot/meshes/part.stl')!.data)).toEqual(Array.from(meshBin));

    const autoZip = await createZipArchive(
      [
        { path: 'bot/bot.urdf', data: urdfXml },
        { path: 'bot/meshes/part.stl', data: meshBin },
      ],
      { compression: 'auto' },
    );
    const autoParsed = parseAndVerifyZip(autoZip);
    expect(new TextDecoder().decode(autoParsed.get('bot/bot.urdf')!.data)).toBe(urdfXml);
    expect(Array.from(autoParsed.get('bot/meshes/part.stl')!.data)).toEqual(Array.from(meshBin));
  });

  it('converts gltf_y_up geometry to ROS Z-up binary STL while preserving ros_z_up geometry as-is', () => {
    // Triangle with vertex at (1, 2, 3) in source coordinates
    const makeTriScene = (): THREE.Group => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([1, 2, 3, 2, 2, 3, 1, 3, 3], 3),
      );
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
      const g = new THREE.Group();
      g.add(mesh);
      return g;
    };

    // gltf_y_up -> Rx(+90 deg): (x, y, z)_gltf -> (x, -z, y)_ros = (1, -3, 2)
    const stlFromGltf = exportObject3DToBinaryStl(makeTriScene(), 'gltf_y_up');
    expect(stlFromGltf.length).toBe(84 + 50);
    const vGltf = new DataView(stlFromGltf.buffer, stlFromGltf.byteOffset, stlFromGltf.byteLength);
    expect(vGltf.getUint32(80, true)).toBe(1); // 1 triangle
    // First vertex starts at byte 84 + 12 (normal) = 96
    expect(vGltf.getFloat32(96, true)).toBeCloseTo(1, 5);
    expect(vGltf.getFloat32(100, true)).toBeCloseTo(-3, 5);
    expect(vGltf.getFloat32(104, true)).toBeCloseTo(2, 5);

    // ros_z_up -> untouched: (1, 2, 3)
    const stlFromRos = exportObject3DToBinaryStl(makeTriScene(), 'ros_z_up');
    const vRos = new DataView(stlFromRos.buffer, stlFromRos.byteOffset, stlFromRos.byteLength);
    expect(vRos.getFloat32(96, true)).toBeCloseTo(1, 5);
    expect(vRos.getFloat32(100, true)).toBeCloseTo(2, 5);
    expect(vRos.getFloat32(104, true)).toBeCloseTo(3, 5);
  });

  it('converts a real bundled catalog .glb (mid360.glb) to ROS Z-up binary .stl client-side', async () => {
    const glbBytes = new Uint8Array(
      fs.readFileSync(path.resolve(__dirname, '../public/catalog/mid360.glb')),
    );
    const stlBytes = await convertGlbBufferToStl(glbBytes, 'gltf_y_up');
    const view = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
    const triCount = view.getUint32(80, true);
    expect(triCount).toBeGreaterThan(10);
    expect(stlBytes.length).toBe(84 + triCount * 50);

    // Verify bounding box stands upright along +Z (mid360 height is ~0.06m along +Z in ROS Z-up)
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let t = 0; t < triCount; t += 1) {
      const base = 84 + t * 50 + 12;
      for (let v = 0; v < 3; v += 1) {
        const z = view.getFloat32(base + v * 12 + 8, true);
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    expect(minZ).toBeGreaterThan(-0.01);
    expect(maxZ).toBeGreaterThan(0.05);
    expect(maxZ).toBeLessThan(0.08);
  });

  it('bundles URDF + meshes in both STL and GLB modes with progress callbacks and clear fetch error handling', async () => {
    const spec: RigSpec = {
      schema_version: 'rig.spec.v1',
      name: 'go2',
      root_link: 'base',
      base: { kind: 'preset', ref: 'rigs.go2:Go2' },
      frames: [],
      mounts: [],
      assets: {
        glb: 'https://cdn.example.com/catalog/go2.glb',
        coordinate_system: 'gltf_y_up',
      },
    };
    const joined = joinRigSpecUrdf(spec);
    const fakeGlb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]);
    const fakeStl = new Uint8Array(84 + 50);
    new DataView(fakeStl.buffer).setUint32(80, 1, true);

    const fetchOk = vi.fn(async () => new Response(fakeGlb, { status: 200 }));
    const convertSpy = vi.fn(async () => fakeStl);
    const progressMsgs: string[] = [];

    // 1. STL mode: fetches GLB, converts to STL, packs go2/go2.urdf + go2/meshes/go2.stl
    const stlBundle = await bundleJoinedUrdfZip(joined, {
      format: 'stl',
      fetchImpl: fetchOk as unknown as typeof fetch,
      convertGlbToStl: convertSpy,
      onProgress: (p) => progressMsgs.push(p.message),
    });

    expect(stlBundle.filename).toBe('go2.zip');
    expect(stlBundle.entryPaths).toEqual(['go2/go2.urdf', 'go2/meshes/go2.stl']);
    expect(convertSpy).toHaveBeenCalledTimes(1);
    expect(convertSpy).toHaveBeenCalledWith(fakeGlb, 'gltf_y_up');
    expect(progressMsgs.some((m) => m.includes('Fetching meshes 1/1'))).toBe(true);
    expect(progressMsgs.some((m) => m.includes('Converting mesh 1/1 to STL'))).toBe(true);
    expect(progressMsgs.some((m) => m.includes('Packing ZIP'))).toBe(true);

    const parsedStlZip = parseAndVerifyZip(stlBundle.zipBytes);
    expect(new TextDecoder().decode(parsedStlZip.get('go2/go2.urdf')!.data)).toContain(
      'filename="meshes/go2.stl"',
    );
    expect(parsedStlZip.get('go2/meshes/go2.stl')!.data.length).toBe(fakeStl.length);

    // 2. GLB mode: bundles GLB directly without calling STL converter
    convertSpy.mockClear();
    const glbBundle = await bundleJoinedUrdfZip(joined, {
      format: 'glb',
      fetchImpl: fetchOk as unknown as typeof fetch,
      convertGlbToStl: convertSpy,
    });
    expect(glbBundle.entryPaths).toEqual(['go2/go2.urdf', 'go2/meshes/go2.glb']);
    expect(convertSpy).not.toHaveBeenCalled();

    // 3. Clear error on HTTP 404 mesh fetch failure
    const fetch404 = vi.fn(async () => new Response('Missing', { status: 404 }));
    await expect(
      bundleJoinedUrdfZip(joined, {
        format: 'stl',
        fetchImpl: fetch404 as unknown as typeof fetch,
        convertGlbToStl: convertSpy,
      }),
    ).rejects.toThrow(/Failed to fetch mesh .*HTTP 404/);
  });
});
