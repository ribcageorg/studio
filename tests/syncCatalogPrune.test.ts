import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const CATALOG_DIR = path.join(REPO_ROOT, 'public/catalog');
const PRUNE_SCRIPT_PATH = path.join(REPO_ROOT, 'tools/prune_catalog_orphans.py');
const SYNC_CATALOG_PATH = path.join(REPO_ROOT, 'tools/sync_catalog.sh');

interface PruneSummary {
  skipped: boolean;
  reason: string | null;
  referenced: string[];
  missing_references: string[];
  orphans: string[];
  removed: string[];
  saved_bytes: number;
}

function runPruner(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('python3', [PRUNE_SCRIPT_PATH, ...args], {
    encoding: 'utf-8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runPrunerJson(catalogDir: string, extraArgs: string[] = []): PruneSummary {
  const res = runPruner([...extraArgs, '--json', catalogDir]);
  expect(res.status, `pruner failed: ${res.stderr}`).toBe(0);
  return JSON.parse(res.stdout) as PruneSummary;
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('Catalog top-level orphan pruning (tools/prune_catalog_orphans.py & tools/sync_catalog.sh)', () => {
  it('prunes unreferenced top-level .glb/.rig.json files while preserving catalog, entry, nested mount assets, and subdirectories', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-catalog-prune-'));
    try {
      // catalog.json referencing go2_webrtc_mid360, rover, and a remote-only robot
      writeFile(
        path.join(tmpDir, 'catalog.json'),
        JSON.stringify(
          {
            schema_version: 1,
            entries: [
              {
                id: 'go2_webrtc_mid360',
                spec: 'go2_webrtc_mid360.rig.json',
                glb: 'go2_webrtc_mid360.glb',
                urdf: 'urdf/go2_webrtc_mid360.urdf',
              },
              {
                id: 'rover',
                spec: './rover.rig.json',
                glb: './rover.glb',
                urdf: 'urdf/rover.urdf',
              },
              {
                id: 'remote_only_bot',
                spec: '',
                glb: '',
                urdf: 'https://example.com/remote_only_bot.urdf',
              },
            ],
          },
          null,
          2,
        ),
      );

      // go2_webrtc_mid360.rig.json with multi-level nested mounts
      writeFile(
        path.join(tmpDir, 'go2_webrtc_mid360.rig.json'),
        JSON.stringify(
          {
            schema_version: 'rig.spec.v1',
            assets: {
              glb: 'go2_webrtc_mid360.glb',
              urdf_meshes: {
                'meshes/mid360.glb': 'urdf_meshes/mid360/meshes/mid360.glb',
              },
            },
            mounts: [
              {
                name: 'mid360',
                rig: {
                  assets: { glb: 'go2_webrtc_mid360_mid360.glb' },
                  mounts: [
                    {
                      name: 'grandchild_sensor',
                      rig: {
                        assets: { glb: 'go2_webrtc_mid360_grandchild.glb' },
                        mounts: [],
                      },
                    },
                  ],
                },
              },
            ],
          },
          null,
          2,
        ),
      );

      // rover.rig.json with nested lidar mount
      writeFile(
        path.join(tmpDir, 'rover.rig.json'),
        JSON.stringify(
          {
            schema_version: 'rig.spec.v1',
            assets: { glb: 'rover.glb' },
            mounts: [
              {
                name: 'lidar',
                rig: {
                  assets: { glb: 'rover_lidar.glb' },
                  mounts: [],
                },
              },
            ],
          },
          null,
          2,
        ),
      );

      // Live referenced .glb files
      const liveFiles = [
        'go2_webrtc_mid360.glb',
        'go2_webrtc_mid360_mid360.glb',
        'go2_webrtc_mid360_grandchild.glb',
        'rover.glb',
        'rover_lidar.glb',
      ];
      for (const name of liveFiles) {
        writeFile(path.join(tmpDir, name), Buffer.alloc(128, 1));
      }

      // Subdirectory assets & unrelated top-level file that must remain untouched
      writeFile(path.join(tmpDir, 'urdf', 'rover.urdf'), '<robot name="rover"/>');
      writeFile(
        path.join(tmpDir, 'urdf_meshes', 'mid360', 'meshes', 'mid360.glb'),
        Buffer.alloc(64, 2),
      );
      writeFile(path.join(tmpDir, 'README.txt'), 'keep me');

      // Stale/orphaned top-level files (mimicking #592 leftovers)
      const orphanPayloads: Record<string, Buffer> = {
        'lidar_2d.glb': Buffer.alloc(1024, 3),
        'lidar_2d.rig.json': Buffer.from(
          JSON.stringify({ assets: { glb: 'lidar_2d.glb' }, mounts: [] }),
          'utf-8',
        ),
        'go2_webrtc_mid360_lidar.glb': Buffer.alloc(2048, 4),
      };
      let expectedSavedBytes = 0;
      for (const [name, data] of Object.entries(orphanPayloads)) {
        writeFile(path.join(tmpDir, name), data);
        expectedSavedBytes += data.length;
      }

      // 1. Dry-run identifies orphans without deleting them
      const drySummary = runPrunerJson(tmpDir, ['--dry-run']);
      expect(drySummary.skipped).toBe(false);
      expect(drySummary.missing_references).toEqual([]);
      expect(drySummary.orphans).toEqual([
        'go2_webrtc_mid360_lidar.glb',
        'lidar_2d.glb',
        'lidar_2d.rig.json',
      ]);
      expect(drySummary.removed).toEqual([]);
      expect(drySummary.saved_bytes).toBe(expectedSavedBytes);
      for (const name of Object.keys(orphanPayloads)) {
        expect(fs.existsSync(path.join(tmpDir, name))).toBe(true);
      }

      // 2. Real run deletes orphans and logs count + bytes saved
      const realRun = runPruner([tmpDir]);
      expect(realRun.status, realRun.stderr).toBe(0);
      expect(realRun.stdout).toContain('Pruned 3 orphaned top-level catalog file(s)');
      expect(realRun.stdout).toContain(`${expectedSavedBytes} bytes`);

      for (const name of Object.keys(orphanPayloads)) {
        expect(fs.existsSync(path.join(tmpDir, name)), `${name} should be pruned`).toBe(false);
      }

      // All live assets, catalog.json, subdirectories, and unrelated files stay intact
      for (const name of [
        'catalog.json',
        'go2_webrtc_mid360.rig.json',
        'rover.rig.json',
        ...liveFiles,
        'README.txt',
      ]) {
        expect(fs.existsSync(path.join(tmpDir, name)), `${name} should be kept`).toBe(true);
      }
      expect(fs.existsSync(path.join(tmpDir, 'urdf', 'rover.urdf'))).toBe(true);
      expect(
        fs.existsSync(path.join(tmpDir, 'urdf_meshes', 'mid360', 'meshes', 'mid360.glb')),
      ).toBe(true);

      // 3. Second run is a clean no-op
      const secondRun = runPruner([tmpDir]);
      expect(secondRun.status, secondRun.stderr).toBe(0);
      expect(secondRun.stdout).toContain('No orphaned top-level catalog .glb or .rig.json files found.');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips pruning safely when catalog.json is missing, empty, invalid JSON, or references corrupt rig JSON', () => {
    const cases: Array<{
      name: string;
      setup: (dir: string) => void;
      expectedReason: RegExp;
    }> = [
      {
        name: 'missing catalog.json',
        setup: () => {},
        expectedReason: /catalog\.json is missing/i,
      },
      {
        name: 'catalog.json with 0 entries',
        setup: (dir) => {
          writeFile(
            path.join(dir, 'catalog.json'),
            JSON.stringify({ schema_version: 1, entries: [] }),
          );
        },
        expectedReason: /0 entries/i,
      },
      {
        name: 'malformed catalog.json',
        setup: (dir) => {
          writeFile(path.join(dir, 'catalog.json'), '{not valid json');
        },
        expectedReason: /failed to parse catalog\.json/i,
      },
      {
        name: 'corrupt referenced .rig.json',
        setup: (dir) => {
          writeFile(
            path.join(dir, 'catalog.json'),
            JSON.stringify({
              schema_version: 1,
              entries: [{ id: 'rover', spec: 'rover.rig.json', glb: 'rover.glb' }],
            }),
          );
          writeFile(path.join(dir, 'rover.rig.json'), '{corrupt');
        },
        expectedReason: /failed to parse referenced rig spec rover\.rig\.json/i,
      },
      {
        name: 'missing referenced .rig.json',
        setup: (dir) => {
          writeFile(
            path.join(dir, 'catalog.json'),
            JSON.stringify({
              schema_version: 1,
              entries: [{ id: 'missing_rig', spec: 'missing_rig.rig.json', glb: 'rover.glb' }],
            }),
          );
        },
        expectedReason: /referenced rig spec\(s\) missing: missing_rig\.rig\.json/i,
      },
    ];

    for (const tc of cases) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-catalog-guard-'));
      try {
        writeFile(path.join(tmpDir, 'rover.glb'), Buffer.alloc(64, 9));
        writeFile(path.join(tmpDir, 'rover_lidar.glb'), Buffer.alloc(64, 9));
        writeFile(path.join(tmpDir, 'rover.rig.json'), JSON.stringify({ assets: { glb: 'rover.glb' } }));
        tc.setup(tmpDir);

        const summary = runPrunerJson(tmpDir);
        expect(summary.skipped, tc.name).toBe(true);
        expect(summary.reason ?? '', tc.name).toMatch(tc.expectedReason);
        expect(summary.removed, tc.name).toEqual([]);

        // All existing assets must remain untouched
        expect(fs.existsSync(path.join(tmpDir, 'rover.glb')), tc.name).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, 'rover_lidar.glb')), tc.name).toBe(true);
        expect(fs.existsSync(path.join(tmpDir, 'rover.rig.json')), tc.name).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('wires tools/prune_catalog_orphans.py into tools/sync_catalog.sh and prunes stale files during sync', () => {
    expect(() => execFileSync('bash', ['-n', SYNC_CATALOG_PATH], { stdio: 'pipe' })).not.toThrow();
    const syncContent = fs.readFileSync(SYNC_CATALOG_PATH, 'utf-8');
    const pruneContent = fs.readFileSync(PRUNE_SCRIPT_PATH, 'utf-8');
    expect(syncContent).toContain('prune_catalog_orphans.py');
    expect(pruneContent).not.toMatch(/\/home\//);

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-sync-e2e-'));
    try {
      const fakeStudio = path.join(tmpBase, 'studio');
      const fakeRibcage = path.join(tmpBase, 'ribcage');

      // Copy Studio tools into fakeStudio
      fs.mkdirSync(path.join(fakeStudio, 'tools'), { recursive: true });
      fs.copyFileSync(SYNC_CATALOG_PATH, path.join(fakeStudio, 'tools', 'sync_catalog.sh'));
      fs.copyFileSync(PRUNE_SCRIPT_PATH, path.join(fakeStudio, 'tools', 'prune_catalog_orphans.py'));
      // Minimal stub sync_tokens.sh so sync_catalog.sh does not require real design tokens
      writeFile(path.join(fakeStudio, 'tools', 'sync_tokens.sh'), '#!/usr/bin/env bash\nexit 0\n');
      fs.chmodSync(path.join(fakeStudio, 'tools', 'sync_tokens.sh'), 0o755);
      fs.chmodSync(path.join(fakeStudio, 'tools', 'sync_catalog.sh'), 0o755);
      fs.chmodSync(path.join(fakeStudio, 'tools', 'prune_catalog_orphans.py'), 0o755);

      // Pre-populate stale orphan files in fakeStudio/public/catalog
      const fakeCatalog = path.join(fakeStudio, 'public', 'catalog');
      writeFile(path.join(fakeCatalog, 'lidar_2d.glb'), Buffer.alloc(512, 7));
      writeFile(path.join(fakeCatalog, 'lidar_2d.rig.json'), '{"assets":{"glb":"lidar_2d.glb"}}');
      writeFile(path.join(fakeCatalog, 'go2_webrtc_mid360_lidar.glb'), Buffer.alloc(768, 8));

      // Create fake ribcage exporter + schema
      writeFile(path.join(fakeRibcage, 'schemas', 'rig.spec.v1.schema.json'), '{"$schema":"mock"}\n');
      writeFile(
        path.join(fakeRibcage, 'tools', 'export_studio_catalog.py'),
        [
          'import json, pathlib, sys',
          'out_dir = pathlib.Path(sys.argv[sys.argv.index("--out-dir") + 1])',
          'out_dir.mkdir(parents=True, exist_ok=True)',
          '(out_dir / "catalog.json").write_text(json.dumps({',
          '    "schema_version": 1,',
          '    "entries": [{"id": "rover", "spec": "rover.rig.json", "glb": "rover.glb"}]',
          '}))',
          '(out_dir / "rover.rig.json").write_text(json.dumps({',
          '    "assets": {"glb": "rover.glb"},',
          '    "mounts": [{"name": "lidar", "rig": {"assets": {"glb": "rover_lidar.glb"}, "mounts": []}}]',
          '}))',
          '(out_dir / "rover.glb").write_bytes(b"glb-rover")',
          '(out_dir / "rover_lidar.glb").write_bytes(b"glb-lidar")',
        ].join('\n') + '\n',
      );

      const pythonBin = execFileSync('which', ['python3'], { encoding: 'utf-8' }).trim();
      const res = spawnSync('bash', [path.join(fakeStudio, 'tools', 'sync_catalog.sh')], {
        env: {
          ...process.env,
          RIBCAGE_DIR: fakeRibcage,
          PYTHON_BIN: pythonBin,
        },
        encoding: 'utf-8',
      });
      expect(res.status, `sync_catalog.sh failed:\n${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('Pruned 3 orphaned top-level catalog file(s)');

      // Stale files removed, newly exported files (including nested mount GLB) preserved
      expect(fs.existsSync(path.join(fakeCatalog, 'lidar_2d.glb'))).toBe(false);
      expect(fs.existsSync(path.join(fakeCatalog, 'lidar_2d.rig.json'))).toBe(false);
      expect(fs.existsSync(path.join(fakeCatalog, 'go2_webrtc_mid360_lidar.glb'))).toBe(false);
      expect(fs.existsSync(path.join(fakeCatalog, 'catalog.json'))).toBe(true);
      expect(fs.existsSync(path.join(fakeCatalog, 'rover.rig.json'))).toBe(true);
      expect(fs.existsSync(path.join(fakeCatalog, 'rover.glb'))).toBe(true);
      expect(fs.existsSync(path.join(fakeCatalog, 'rover_lidar.glb'))).toBe(true);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('verifies live public/catalog/ has 0 orphaned top-level .glb/.rig.json files and 0 broken references', () => {
    const summary = runPrunerJson(CATALOG_DIR, ['--dry-run']);
    expect(summary.skipped).toBe(false);
    expect(summary.referenced.length).toBeGreaterThanOrEqual(20);
    expect(summary.orphans, `orphaned top-level files in public/catalog: ${summary.orphans.join(', ')}`).toEqual([]);
    expect(
      summary.missing_references,
      `broken top-level references in public/catalog: ${summary.missing_references.join(', ')}`,
    ).toEqual([]);
  });
});
