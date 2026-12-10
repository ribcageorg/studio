#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RIBCAGE_DIR="${RIBCAGE_DIR:-/home/lesh/coding/ribcage}"

PYTHON_BIN="${PYTHON_BIN:-$RIBCAGE_DIR/.venv/bin/python}"
EXPORTER="$RIBCAGE_DIR/tools/export_studio_catalog.py"
SCHEMA_SRC="$RIBCAGE_DIR/schemas/rig.spec.v1.schema.json"

if [ ! -x "$PYTHON_BIN" ]; then
  echo "ERROR: expected ribcage Python virtualenv at $PYTHON_BIN" >&2
  exit 1
fi
if [ ! -f "$EXPORTER" ]; then
  echo "ERROR: expected catalog exporter at $EXPORTER" >&2
  exit 1
fi
if [ ! -f "$SCHEMA_SRC" ]; then
  echo "ERROR: expected schema at $SCHEMA_SRC" >&2
  exit 1
fi

mkdir -p "$ROOT_DIR/public/catalog" "$ROOT_DIR/schemas"

echo "Syncing canonical design tokens..."
"$ROOT_DIR/tools/sync_tokens.sh"

echo "Copying rig.spec.v1 schema..."
cp "$SCHEMA_SRC" "$ROOT_DIR/schemas/rig.spec.v1.schema.json"

echo "Exporting starter studio catalog into public/catalog..."
PYTHONPATH="$RIBCAGE_DIR/src${PYTHONPATH:+:$PYTHONPATH}" "$PYTHON_BIN" "$EXPORTER" --out-dir "$ROOT_DIR/public/catalog" "$@"

echo "Sync complete:"
ls -lh "$ROOT_DIR/public/catalog"
