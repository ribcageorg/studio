#!/usr/bin/env python3
"""Prune unreferenced top-level .glb and .rig.json files from a Studio catalog directory.

Walks `catalog.json` entries and recursively traverses every referenced `.rig.json`
(`assets.glb` and nested `mounts[*].rig`) to collect all live top-level `.glb` and
`.rig.json` filenames, then removes any top-level `*.glb` or `*.rig.json` directly
under `catalog_dir` that is not referenced.

Safety guards:
- Skips pruning without deleting anything if `catalog.json` is missing, unreadable,
  malformed JSON, has 0 entries, or if any referenced `.rig.json` fails to parse.
- Never touches `catalog.json`, non-`.glb`/non-`.rig.json` files, or subdirectories
  such as `urdf/` and `urdf_meshes/`.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import posixpath
import sys
from typing import Any


def normalize_top_level_asset(raw_path: Any) -> str | None:
    """Return a normalized top-level `.glb`/`.rig.json` filename, or None."""
    if not isinstance(raw_path, str):
        return None
    raw = raw_path.strip()
    if not raw:
        return None
    if "://" in raw or raw.startswith(("/", "data:", "blob:")):
        return None

    norm = posixpath.normpath(raw.replace("\\", "/"))
    if norm in ("", ".", "..") or "/" in norm:
        return None
    if norm.endswith(".glb") or norm.endswith(".rig.json"):
        return norm
    return None


def _record_asset(raw_path: Any, referenced: set[str], rig_queue: list[str]) -> None:
    norm = normalize_top_level_asset(raw_path)
    if norm is None:
        return
    referenced.add(norm)
    if norm.endswith(".rig.json"):
        rig_queue.append(norm)


def collect_rig_spec_references(
    spec: dict[str, Any],
    referenced: set[str],
    rig_queue: list[str],
) -> None:
    """Recursively collect referenced top-level `.glb`/`.rig.json` names from a spec or entry."""
    spec_field = spec.get("spec")
    if isinstance(spec_field, dict):
        collect_rig_spec_references(spec_field, referenced, rig_queue)
    else:
        _record_asset(spec_field, referenced, rig_queue)

    _record_asset(spec.get("glb"), referenced, rig_queue)

    rig_field = spec.get("rig")
    if isinstance(rig_field, dict):
        collect_rig_spec_references(rig_field, referenced, rig_queue)
    else:
        _record_asset(rig_field, referenced, rig_queue)

    assets = spec.get("assets")
    if isinstance(assets, dict):
        _record_asset(assets.get("glb"), referenced, rig_queue)
        _record_asset(assets.get("spec"), referenced, rig_queue)

    mounts = spec.get("mounts")
    if isinstance(mounts, list):
        for mount in mounts:
            if not isinstance(mount, dict):
                continue
            _record_asset(mount.get("spec"), referenced, rig_queue)
            _record_asset(mount.get("glb"), referenced, rig_queue)
            mount_assets = mount.get("assets")
            if isinstance(mount_assets, dict):
                _record_asset(mount_assets.get("glb"), referenced, rig_queue)
                _record_asset(mount_assets.get("spec"), referenced, rig_queue)
            child_rig = mount.get("rig")
            if isinstance(child_rig, dict):
                collect_rig_spec_references(child_rig, referenced, rig_queue)
            else:
                _record_asset(child_rig, referenced, rig_queue)


def _skip_result(reason: str) -> dict[str, Any]:
    return {
        "skipped": True,
        "reason": reason,
        "referenced": [],
        "missing_references": [],
        "orphans": [],
        "removed": [],
        "saved_bytes": 0,
    }


def prune_catalog_orphans(
    catalog_dir: pathlib.Path,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Identify and optionally remove unreferenced top-level `.glb`/`.rig.json` files."""
    cat_json_path = catalog_dir / "catalog.json"
    if not cat_json_path.is_file():
        return _skip_result("catalog.json is missing")

    try:
        cat_doc = json.loads(cat_json_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return _skip_result(f"failed to parse catalog.json: {exc}")

    if not isinstance(cat_doc, dict):
        return _skip_result("catalog.json root must be a JSON object")

    entries = cat_doc.get("entries")
    if not isinstance(entries, list) or len(entries) == 0:
        return _skip_result("catalog.json has 0 entries")

    referenced: set[str] = set()
    rig_queue: list[str] = []

    for entry in entries:
        if isinstance(entry, dict):
            collect_rig_spec_references(entry, referenced, rig_queue)

    visited_rigs: set[str] = set()
    missing_rig_specs: list[str] = []
    while rig_queue:
        rig_name = rig_queue.pop()
        if rig_name in visited_rigs:
            continue
        visited_rigs.add(rig_name)

        rig_path = catalog_dir / rig_name
        if not rig_path.is_file():
            missing_rig_specs.append(rig_name)
            continue

        try:
            rig_spec = json.loads(rig_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return _skip_result(f"failed to parse referenced rig spec {rig_name}: {exc}")

        if isinstance(rig_spec, dict):
            collect_rig_spec_references(rig_spec, referenced, rig_queue)

    missing_references = sorted(
        name for name in referenced if not (catalog_dir / name).is_file()
    )

    orphan_paths: list[pathlib.Path] = []
    for entry_path in sorted(catalog_dir.iterdir(), key=lambda p: p.name):
        if not entry_path.is_file():
            continue
        name = entry_path.name
        if not (name.endswith(".glb") or name.endswith(".rig.json")):
            continue
        if name not in referenced:
            orphan_paths.append(entry_path)

    if missing_rig_specs:
        return {
            "skipped": True,
            "reason": f"referenced rig spec(s) missing: {', '.join(sorted(missing_rig_specs))}",
            "referenced": sorted(referenced),
            "missing_references": missing_references,
            "orphans": [p.name for p in orphan_paths],
            "removed": [],
            "saved_bytes": 0,
        }

    removed: list[str] = []
    saved_bytes = 0
    for orphan in orphan_paths:
        size = orphan.lstat().st_size if orphan.is_symlink() else orphan.stat().st_size
        saved_bytes += size
        if not dry_run:
            orphan.unlink()
            removed.append(orphan.name)

    return {
        "skipped": False,
        "reason": None,
        "referenced": sorted(referenced),
        "missing_references": missing_references,
        "orphans": [p.name for p in orphan_paths],
        "removed": removed,
        "saved_bytes": saved_bytes,
    }


def _format_bytes(num_bytes: int) -> str:
    return f"{num_bytes} bytes ({num_bytes / (1024 * 1024):.2f} MiB)"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Prune unreferenced top-level .glb and .rig.json files from a catalog directory.",
    )
    parser.add_argument(
        "catalog_dir",
        type=pathlib.Path,
        help="Path to the public/catalog directory.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Report orphaned files without deleting them.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="json_output",
        help="Emit machine-readable JSON summary to stdout.",
    )
    args = parser.parse_args(argv)

    if not args.catalog_dir.is_dir():
        print(f"ERROR: catalog directory does not exist: {args.catalog_dir}", file=sys.stderr)
        return 1

    result = prune_catalog_orphans(args.catalog_dir, dry_run=args.dry_run)

    if args.json_output:
        print(json.dumps(result, indent=2))
        return 0

    if result["skipped"]:
        print(
            f"WARNING: Skipping catalog orphan pruning ({result['reason']}).",
            file=sys.stderr,
        )
        return 0

    orphans = result["orphans"]
    if orphans:
        size_desc = _format_bytes(result["saved_bytes"])
        file_list = ", ".join(orphans)
        if args.dry_run:
            print(
                f"Would prune {len(orphans)} orphaned top-level catalog file(s), "
                f"saving {size_desc}: {file_list}"
            )
        else:
            print(
                f"Pruned {len(result['removed'])} orphaned top-level catalog file(s), "
                f"saving {size_desc}: {file_list}"
            )
    else:
        print("No orphaned top-level catalog .glb or .rig.json files found.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
