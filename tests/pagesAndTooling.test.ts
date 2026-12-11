import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const PAGES_WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/pages.yml');
const SYNC_CATALOG_PATH = path.join(REPO_ROOT, 'tools/sync_catalog.sh');
const SYNC_TOKENS_PATH = path.join(REPO_ROOT, 'tools/sync_tokens.sh');
const VITE_CONFIG_PATH = path.join(REPO_ROOT, 'vite.config.ts');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

describe('GitHub Pages deployment workflow (.github/workflows/pages.yml)', () => {
  it('configures master push + workflow_dispatch triggers, permissions, concurrency, and official Pages actions', () => {
    expect(fs.existsSync(PAGES_WORKFLOW_PATH)).toBe(true);
    const workflow = fs.readFileSync(PAGES_WORKFLOW_PATH, 'utf-8');
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as {
      scripts?: Record<string, string>;
    };

    // Triggers: push to master + manual workflow_dispatch
    expect(workflow).toMatch(/^\s*push:/m);
    expect(workflow).toMatch(/^\s*-\s*master\s*$/m);
    expect(workflow).toMatch(/^\s*workflow_dispatch:/m);

    // Permissions
    expect(workflow).toMatch(/^\s*contents:\s*read\s*$/m);
    expect(workflow).toMatch(/^\s*pages:\s*write\s*$/m);
    expect(workflow).toMatch(/^\s*id-token:\s*write\s*$/m);

    // Concurrency
    expect(workflow).toMatch(/^\s*group:\s*["']?pages["']?\s*$/m);
    expect(workflow).toMatch(/^\s*cancel-in-progress:\s*false\s*$/m);

    // Official actions + Node setup + build
    expect(workflow).toMatch(/uses:\s*actions\/checkout@v4\b/);
    expect(workflow).toMatch(/uses:\s*actions\/setup-node@v4\b/);
    expect(workflow).toMatch(/node-version:\s*["']?(20|22)["']?/);
    expect(workflow).toMatch(/cache:\s*['"]?npm['"]?/);
    expect(workflow).toMatch(/run:\s*npm ci\b/);

    const buildMatch = workflow.match(/run:\s*npm run (build(?::app)?)\b/);
    const buildScript = buildMatch?.[1];
    expect(buildScript).toBeDefined();
    expect(pkg.scripts?.[buildScript ?? '']).toBeTruthy();

    // Official Pages deployment steps uploading dist/
    expect(workflow).toMatch(/uses:\s*actions\/configure-pages@v5\b/);
    expect(workflow).toMatch(/uses:\s*actions\/upload-pages-artifact@v3\b/);
    expect(workflow).toMatch(/^\s*path:\s*["']?\.?\/?dist["']?\s*$/m);
    expect(workflow).toMatch(/uses:\s*actions\/deploy-pages@v4\b/);

    // github-pages environment with deployment URL output
    expect(workflow).toMatch(/^\s*name:\s*github-pages\s*$/m);
    expect(workflow).toContain('url: ${{ steps.deployment.outputs.page_url }}');
    expect(workflow).toMatch(/^\s*id:\s*deployment\s*$/m);
  });

  it('keeps relative base "./" in vite.config.ts for subpath hosting (/studio/)', () => {
    const viteConfig = fs.readFileSync(VITE_CONFIG_PATH, 'utf-8');
    expect(viteConfig).toMatch(/\bbase:\s*['"]\.\/['"]/);
  });
});

describe('Sync scripts (tools/sync_catalog.sh & tools/sync_tokens.sh)', () => {
  const scripts = [
    { name: 'tools/sync_catalog.sh', filePath: SYNC_CATALOG_PATH },
    { name: 'tools/sync_tokens.sh', filePath: SYNC_TOKENS_PATH },
  ];

  it('contain zero hardcoded /home/ machine-specific paths and pass bash -n syntax checks', () => {
    for (const { name, filePath } of scripts) {
      const content = fs.readFileSync(filePath, 'utf-8');
      expect(content, `${name} must not hardcode /home/ paths`).not.toMatch(/\/home\//);
      expect(content, `${name} must support RIBCAGE_DIR override`).toMatch(/\$\{RIBCAGE_DIR:-/);
      expect(() => execFileSync('bash', ['-n', filePath], { stdio: 'pipe' })).not.toThrow();
    }
  });

  it('honors explicit RIBCAGE_DIR override and falls back to sibling ../ribcage directory', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ribcage-studio-sync-test-'));
    try {
      const fakeStudioToolsDir = path.join(tmpBase, 'studio', 'tools');
      fs.mkdirSync(fakeStudioToolsDir, { recursive: true });
      const copiedTokens = path.join(fakeStudioToolsDir, 'sync_tokens.sh');
      const copiedCatalog = path.join(fakeStudioToolsDir, 'sync_catalog.sh');
      fs.copyFileSync(SYNC_TOKENS_PATH, copiedTokens);
      fs.copyFileSync(SYNC_CATALOG_PATH, copiedCatalog);

      const expectedSiblingRibcage = path.join(fs.realpathSync(tmpBase), 'ribcage');
      const customRibcage = path.join(tmpBase, 'custom-ribcage');

      // Unset RIBCAGE_DIR -> falls back to sibling ../ribcage
      const envWithoutRibcage = { ...process.env };
      delete envWithoutRibcage.RIBCAGE_DIR;
      delete envWithoutRibcage.PYTHON_BIN;

      const tokensDefault = spawnSync('bash', [copiedTokens], {
        env: envWithoutRibcage,
        encoding: 'utf-8',
      });
      expect(tokensDefault.status).not.toBe(0);
      expect(tokensDefault.stderr).toContain(
        path.join(expectedSiblingRibcage, 'design', 'tokens.json'),
      );

      const catalogDefault = spawnSync('bash', [copiedCatalog], {
        env: envWithoutRibcage,
        encoding: 'utf-8',
      });
      expect(catalogDefault.status).not.toBe(0);
      expect(catalogDefault.stderr).toContain(
        path.join(expectedSiblingRibcage, '.venv', 'bin', 'python'),
      );

      // Explicit RIBCAGE_DIR -> overrides sibling fallback
      const tokensCustom = spawnSync('bash', [copiedTokens], {
        env: { ...envWithoutRibcage, RIBCAGE_DIR: customRibcage },
        encoding: 'utf-8',
      });
      expect(tokensCustom.status).not.toBe(0);
      expect(tokensCustom.stderr).toContain(path.join(customRibcage, 'design', 'tokens.json'));

      const catalogCustom = spawnSync('bash', [copiedCatalog], {
        env: { ...envWithoutRibcage, RIBCAGE_DIR: customRibcage },
        encoding: 'utf-8',
      });
      expect(catalogCustom.status).not.toBe(0);
      expect(catalogCustom.stderr).toContain(path.join(customRibcage, '.venv', 'bin', 'python'));
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
