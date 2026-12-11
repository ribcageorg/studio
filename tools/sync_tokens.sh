#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RIBCAGE_DIR="${RIBCAGE_DIR:-$(cd "$ROOT_DIR/.." && pwd)/ribcage}"

SRC_TOKENS="$RIBCAGE_DIR/design/tokens.json"
DST_TOKENS="$ROOT_DIR/src/shared/tokens.json"
DST_CSS="$ROOT_DIR/src/styles/tokens.css"

if [ ! -f "$SRC_TOKENS" ]; then
  echo "ERROR: expected canonical design tokens at $SRC_TOKENS" >&2
  exit 1
fi

mkdir -p "$(dirname "$DST_TOKENS")" "$(dirname "$DST_CSS")"
cp "$SRC_TOKENS" "$DST_TOKENS"

node - "$DST_TOKENS" "$DST_CSS" <<'EOF'
const fs = require('node:fs');

const [tokensPath, cssPath] = process.argv.slice(2);
const raw = fs.readFileSync(tokensPath, 'utf-8');
const data = JSON.parse(raw);

const EXPECTED_SCHEMA = 'ribcage.theme.v1';
const HEX_RE = /^#[0-9a-f]{6}$/;
const LAYER1_KEYS = [
  'bg0', 'bg1', 'bg2', 'bg3',
  'border1', 'border2', 'border3',
  'text1', 'text2', 'text3',
  'accent1', 'tint1',
  'accent2', 'tint2',
  'accent3', 'tint3',
  'accent4', 'tint4',
  'accent5', 'tint5',
  'accent6', 'tint6',
];
const AXIS_KEYS = ['x', 'y', 'z'];
const DATA_PALETTE_SIZE = 12;
const SEMANTIC_KEYS = ['rig', 'primary', 'out', 'in', 'tf', 'ok', 'danger'];

if (data.schema_version !== EXPECTED_SCHEMA) {
  throw new Error(`Unsupported schema_version: ${data.schema_version}`);
}
for (const mode of ['dark', 'light']) {
  const theme = data.themes?.[mode];
  if (!theme) throw new Error(`Missing themes.${mode}`);
  for (const key of LAYER1_KEYS) {
    const val = theme.tokens?.[key];
    if (typeof val !== 'string' || !HEX_RE.test(val)) {
      throw new Error(`Invalid themes.${mode}.tokens.${key}: ${val}`);
    }
  }
  for (const axis of AXIS_KEYS) {
    const val = theme.axes?.[axis];
    if (typeof val !== 'string' || !HEX_RE.test(val)) {
      throw new Error(`Invalid themes.${mode}.axes.${axis}: ${val}`);
    }
  }
  if (!Array.isArray(theme.data) || theme.data.length !== DATA_PALETTE_SIZE) {
    throw new Error(`Invalid themes.${mode}.data: expected ${DATA_PALETTE_SIZE} hex colors`);
  }
  for (let i = 0; i < theme.data.length; i += 1) {
    const val = theme.data[i];
    if (typeof val !== 'string' || !HEX_RE.test(val)) {
      throw new Error(`Invalid themes.${mode}.data[${i}]: ${val}`);
    }
  }
}
for (const alias of SEMANTIC_KEYS) {
  const entry = data.semantic?.[alias];
  if (!entry || !LAYER1_KEYS.includes(entry.token)) {
    throw new Error(`Invalid semantic.${alias}.token`);
  }
  if (entry.tint !== undefined && !LAYER1_KEYS.includes(entry.tint)) {
    throw new Error(`Invalid semantic.${alias}.tint`);
  }
}

function formatThemeDecls(theme) {
  const lines = [];
  for (const key of LAYER1_KEYS) {
    lines.push(`  --rc-${key}: ${theme.tokens[key]};`);
  }
  for (const axis of AXIS_KEYS) {
    lines.push(`  --rc-axis-${axis}: ${theme.axes[axis]};`);
  }
  for (let i = 0; i < theme.data.length; i += 1) {
    lines.push(`  --rc-data-${i}: ${theme.data[i]};`);
  }
  return lines.join('\n');
}

function formatSemanticDecls(semantic) {
  const lines = [];
  for (const alias of SEMANTIC_KEYS) {
    const spec = semantic[alias];
    lines.push(`  --rc-${alias}: var(--rc-${spec.token});`);
    if (spec.tint) {
      lines.push(`  --rc-${alias}-tint: var(--rc-${spec.tint});`);
    }
  }
  lines.push("  --rc-font-sans: var(--md-text-font, 'Inter', system-ui, -apple-system, sans-serif);");
  lines.push("  --rc-font-mono: var(--md-code-font, 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace);");
  return lines.join('\n');
}

const css = [
  `/* AUTO-GENERATED from src/shared/tokens.json by tools/sync_tokens.sh — DO NOT EDIT.`,
  ` * Schema: ${data.schema_version}`,
  ` */`,
  '',
  ':root,',
  "[data-theme='dark'],",
  "[data-md-color-scheme='slate'],",
  ".ribcage-rig-viewer[data-theme='dark'],",
  ".ribcage-flow-graph[data-theme='dark'] {",
  formatThemeDecls(data.themes.dark),
  '}',
  '',
  "[data-theme='light'],",
  "[data-md-color-scheme='default'],",
  ".ribcage-rig-viewer[data-theme='light'],",
  ".ribcage-flow-graph[data-theme='light'] {",
  formatThemeDecls(data.themes.light),
  '}',
  '',
  ':root,',
  "[data-theme='dark'],",
  "[data-theme='light'],",
  "[data-md-color-scheme='slate'],",
  "[data-md-color-scheme='default'],",
  '.ribcage-rig-viewer,',
  '.ribcage-flow-graph {',
  formatSemanticDecls(data.semantic),
  '}',
  '',
].join('\n');

fs.writeFileSync(cssPath, css, 'utf-8');
console.log(`[sync_tokens] Wrote ${cssPath} from ${tokensPath} (${data.schema_version})`);
EOF
