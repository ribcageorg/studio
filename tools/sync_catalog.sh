#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RIBCAGE_DIR="${RIBCAGE_DIR:-$(cd "$ROOT_DIR/.." && pwd)/ribcage}"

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
RIBCAGE_DIR="$RIBCAGE_DIR" "$ROOT_DIR/tools/sync_tokens.sh"

echo "Copying rig.spec.v1 schema..."
cp "$SCHEMA_SRC" "$ROOT_DIR/schemas/rig.spec.v1.schema.json"

echo "Cleaning stale URDF catalog assets..."
rm -rf "$ROOT_DIR/public/catalog/urdf" "$ROOT_DIR/public/catalog/urdf_meshes"

echo "Exporting starter + remote-URDF studio catalog into public/catalog..."
HAS_URDF_MESHES_MODE=0
HAS_REMOTE_ROBOTS_FLAG=0
for arg in "$@"; do
  case "$arg" in
    --urdf-meshes-mode|--urdf-meshes-mode=*)
      HAS_URDF_MESHES_MODE=1
      ;;
    --include-remote-robots|--no-include-remote-robots)
      HAS_REMOTE_ROBOTS_FLAG=1
      ;;
  esac
done

EXPORT_ARGS=(--out-dir "$ROOT_DIR/public/catalog")
if [ "$HAS_URDF_MESHES_MODE" -eq 0 ]; then
  EXPORT_ARGS+=(--urdf-meshes-mode cdn)
fi
if [ "$HAS_REMOTE_ROBOTS_FLAG" -eq 0 ]; then
  EXPORT_ARGS+=(--include-remote-robots)
fi

PYTHONPATH="$RIBCAGE_DIR/src${PYTHONPATH:+:$PYTHONPATH}" "$PYTHON_BIN" "$EXPORTER" "${EXPORT_ARGS[@]}" "$@"

if [ -d "$ROOT_DIR/public/catalog/urdf_meshes" ]; then
  echo "Deduplicating identical URDF mesh files..."
  "$PYTHON_BIN" - "$ROOT_DIR/public/catalog" <<'PY'
import hashlib
import json
import pathlib
import sys

cat_dir = pathlib.Path(sys.argv[1])
meshes_dir = cat_dir / "urdf_meshes"

files = sorted(
    (p for p in meshes_dir.rglob("*") if p.is_file()),
    key=lambda p: (
        "__" in p.relative_to(meshes_dir).parts[0],
        len(p.relative_to(meshes_dir).parts[0]),
        p.relative_to(cat_dir).as_posix(),
    ),
)

canonical_by_hash: dict[str, str] = {}
remap: dict[str, str] = {}
saved_bytes = 0

for p in files:
    rel = p.relative_to(cat_dir).as_posix()
    digest = hashlib.sha256(p.read_bytes()).hexdigest()
    existing = canonical_by_hash.get(digest)
    if existing is None:
        canonical_by_hash[digest] = rel
    else:
        remap[rel] = existing
        saved_bytes += p.stat().st_size
        p.unlink()

# Remove now-empty directories under urdf_meshes/
for d in sorted((p for p in meshes_dir.rglob("*") if p.is_dir()), reverse=True):
    try:
        d.rmdir()
    except OSError:
        pass

if remap:
    def rewrite_rig_spec(spec: dict) -> bool:
        changed = False
        assets = spec.get("assets")
        if isinstance(assets, dict) and isinstance(assets.get("urdf_meshes"), dict):
            urdf_meshes = assets["urdf_meshes"]
            for k, v in list(urdf_meshes.items()):
                if v in remap:
                    urdf_meshes[k] = remap[v]
                    changed = True
        mounts = spec.get("mounts")
        if isinstance(mounts, list):
            for m in mounts:
                if isinstance(m, dict) and isinstance(m.get("rig"), dict):
                    if rewrite_rig_spec(m["rig"]):
                        changed = True
        return changed

    cat_json_path = cat_dir / "catalog.json"
    if cat_json_path.is_file():
        cat_doc = json.loads(cat_json_path.read_text(encoding="utf-8"))
        cat_changed = False
        for entry in cat_doc.get("entries", []):
            um = entry.get("urdf_meshes")
            if isinstance(um, dict):
                for k, v in list(um.items()):
                    if v in remap:
                        um[k] = remap[v]
                        cat_changed = True
        if cat_changed:
            cat_json_path.write_text(json.dumps(cat_doc, indent=2) + "\n", encoding="utf-8")

    for rig_path in sorted(cat_dir.glob("*.rig.json")):
        spec = json.loads(rig_path.read_text(encoding="utf-8"))
        if rewrite_rig_spec(spec):
            rig_path.write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")

    print(f"Deduplicated {len(remap)} duplicate mesh file(s), saving {saved_bytes / (1024 * 1024):.2f} MiB.")
else:
    print("No duplicate URDF mesh files found.")
PY
fi

echo "Pruning unreferenced top-level catalog .glb and .rig.json files..."
"$PYTHON_BIN" "$ROOT_DIR/tools/prune_catalog_orphans.py" "$ROOT_DIR/public/catalog"

echo "Sync complete — size summary:"
du -sh "$ROOT_DIR/public/catalog"
if [ -d "$ROOT_DIR/public/catalog/urdf" ]; then
  URDF_COUNT="$(find "$ROOT_DIR/public/catalog/urdf" -type f | wc -l | tr -d ' ')"
  echo "  urdf/:        $(du -sh "$ROOT_DIR/public/catalog/urdf" | cut -f1) ($URDF_COUNT files)"
fi
if [ -d "$ROOT_DIR/public/catalog/urdf_meshes" ]; then
  MESH_COUNT="$(find "$ROOT_DIR/public/catalog/urdf_meshes" -type f | wc -l | tr -d ' ')"
  echo "  urdf_meshes/: $(du -sh "$ROOT_DIR/public/catalog/urdf_meshes" | cut -f1) ($MESH_COUNT files)"
fi
ls -lh "$ROOT_DIR/public/catalog"
