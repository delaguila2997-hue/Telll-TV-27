#!/usr/bin/env python3
"""Tell TV — Real Codebase Integrity & Architecture Auditor (stdlib only).

Scans the project excluding generated/vendor directories and outputs:
  - tools/telltv_research/results/audit_report.json
  - tools/telltv_research/results/file_inventory.csv
"""
from __future__ import annotations

import csv
import json
import os
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RESULTS_DIR = Path(__file__).resolve().parent / "results"
EXCLUDE_DIRS = {"node_modules", ".git", "dist", "android", ".aistudio", ".telltv-server", "__pycache__"}
CODE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}

IMPORT_RE = re.compile(r"""(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]""")
DYN_IMPORT_RE = re.compile(r"""import\(\s*['"](\.[^'"]+)['"]\s*\)""")
FUNC_RE = re.compile(
    r"""^\s*(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(""",
    re.MULTILINE,
)
ROUTE_RE = re.compile(r"""app\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]""")


def resolve_relative_import(base_dir: Path, spec: str) -> Path | None:
    cand = (base_dir / spec).resolve()
    checks = [
        cand,
        Path(f"{cand}.ts"),
        Path(f"{cand}.tsx"),
        Path(f"{cand}.js"),
        Path(f"{cand}.jsx"),
        cand / "index.ts",
        cand / "index.tsx",
        cand / "index.js",
    ]
    if str(cand).endswith(".js"):
        stem = str(cand)[:-3]
        checks.extend([Path(f"{stem}.ts"), Path(f"{stem}.tsx")])
    for c in checks:
        if c.is_file():
            return c
    return None


def main() -> None:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    files: list[dict] = []
    zero_byte: list[str] = []
    tiny_files: list[dict] = []
    broken_imports: list[dict] = []
    func_locations: dict[str, list[str]] = defaultdict(list)
    route_hits: list[dict] = []
    module_refs_in: dict[str, set[str]] = defaultdict(set)
    module_refs_out: dict[str, set[str]] = defaultdict(set)

    categories = {
        "playback": [],
        "storage": [],
        "p2p": [],
        "hls": [],
        "upload_compression": [],
        "schedule_queue": [],
    }

    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in sorted(dirnames) if d not in EXCLUDE_DIRS]
        for fn in sorted(filenames):
            full = Path(dirpath) / fn
            rel = str(full.relative_to(ROOT)).replace("\\", "/")
            # Exclude research lab output files from codebase count
            if rel.startswith("tools/telltv_research/results/"):
                continue
            size = full.stat().st_size
            ext = full.suffix.lower()
            files.append({"path": rel, "bytes": size, "ext": ext})
            if size == 0:
                zero_byte.append(rel)
            elif size < 300:
                tiny_files.append({"path": rel, "bytes": size})

            if ext not in CODE_EXTS:
                continue

            src = full.read_text(encoding="utf-8", errors="replace")
            low = src.lower()

            if any(k in low for k in ["<video", "attachTellTvDirectP2pPlayer".lower(), "currentvideo", "playbackurl"]):
                categories["playback"].append(rel)
            if any(k in low for k in ["supabasestorageadapter", "indexeddb", "localstorage", "caches.open"]):
                categories["storage"].append(rel)
            if any(k in low for k in ["rtcpeerconnection", "rtcdatachannel", "p2pswarmclient", "p2psignalingcoordinator"]):
                categories["p2p"].append(rel)
            if any(k in low for k in ["master.m3u8", "hls.js", "server-hls", "respondhlsdisabled"]):
                categories["hls"].append(rel)
            if any(k in low for k in ["prepareoptimizedvideofile", "ffmpeg", "tus_upload_url", "upload/complete"]):
                categories["upload_compression"].append(rel)
            if any(k in low for k in ["reconcileuploadqueuegrants", "1437", "currentsegmentnumber", "america/guatemala"]):
                categories["schedule_queue"].append(rel)

            for m in IMPORT_RE.finditer(src):
                spec = m.group(1)
                resolved = resolve_relative_import(full.parent, spec)
                if not resolved:
                    broken_imports.append({"file": rel, "import": spec, "kind": "static"})
                else:
                    target_rel = str(resolved.relative_to(ROOT)).replace("\\", "/")
                    module_refs_out[rel].add(target_rel)
                    module_refs_in[target_rel].add(rel)

            for m in DYN_IMPORT_RE.finditer(src):
                spec = m.group(1)
                resolved = resolve_relative_import(full.parent, spec)
                if not resolved:
                    broken_imports.append({"file": rel, "import": spec, "kind": "dynamic"})
                else:
                    target_rel = str(resolved.relative_to(ROOT)).replace("\\", "/")
                    module_refs_out[rel].add(target_rel)
                    module_refs_in[target_rel].add(rel)

            for m in FUNC_RE.finditer(src):
                func_name = m.group(1)
                if len(func_name) >= 5:
                    func_locations[func_name].append(rel)

            if rel == "server.ts":
                for m in ROUTE_RE.finditer(src):
                    route_hits.append({"method": m.group(1).upper(), "path": m.group(2)})

    # Duplicate function names across different files (excluding tests)
    duplicate_functions = {
        name: sorted(set(locs))
        for name, locs in sorted(func_locations.items())
        if len(set(p for p in locs if not p.startswith("tests/"))) >= 2
    }

    # Source components/libs with zero incoming refs (potential dead/disconnected code)
    disconnected_src = []
    for f in files:
        rel = f["path"]
        if rel.startswith("src/") and f["ext"] in {".ts", ".tsx"}:
            if rel in {"src/main.tsx", "src/App.tsx", "src/vite-env.d.ts"} or rel.endswith(".d.ts"):
                continue
            if len(module_refs_in.get(rel, set())) == 0:
                disconnected_src.append(rel)

    pkg_json_path = ROOT / "package.json"
    dependencies = {}
    dev_dependencies = {}
    scripts = {}
    if pkg_json_path.is_file():
        pkg = json.loads(pkg_json_path.read_text(encoding="utf-8"))
        dependencies = pkg.get("dependencies", {})
        dev_dependencies = pkg.get("devDependencies", {})
        scripts = pkg.get("scripts", {})

    # Check if declared deps like hls.js are actually imported anywhere
    unused_dep_candidates = []
    all_code_blob = "\n".join(
        (ROOT / f["path"]).read_text(encoding="utf-8", errors="replace")
        for f in files
        if f["ext"] in CODE_EXTS and not f["path"].startswith("tools/")
    )
    for dep in sorted(dependencies.keys()):
        if dep in {"react-dom", "tailwindcss", "@tailwindcss/vite", "dotenv", "express"}:
            continue
        if f"'{dep}" not in all_code_blob and f'"{dep}' not in all_code_blob:
            unused_dep_candidates.append(dep)

    required = [
        "server.ts",
        "server-db.ts",
        "server-p2p.ts",
        "server-storage.ts",
        "server-hls.ts",
        "src/App.tsx",
        "src/components/broadcast/LiveBroadcastView.tsx",
        "src/components/turnos/VideoUploadModal.tsx",
        "src/lib/p2p/p2pSwarmClient.ts",
        "src/lib/p2p/p2pSeedStore.ts",
        "src/shared/p2p.ts",
        "firestore.rules",
        "firestore.rules.test.ts",
        "firebase-blueprint.json",
    ]
    missing_required = [p for p in required if not (ROOT / p).is_file() or (ROOT / p).stat().st_size == 0]

    # Locate direct non-atomic fs.writeFileSync / fs.copyFileSync calls in backend
    nonatomic_writes = []
    for rel in ["server.ts", "server-db.ts", "server-storage.ts", "server-hls.ts"]:
        p = ROOT / rel
        if not p.is_file():
            continue
        for idx, line in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
            if "fs.writeFileSync(" in line or "fs.copyFileSync(" in line:
                if "Buffer.alloc(0)" in line:
                    kind = "intentional_empty_part_init"
                elif ".tmp" in line or "staging" in line or "temp" in line.lower() or "pass" in line.lower():
                    kind = "temp_or_staging"
                else:
                    kind = "direct_target_write_risk"
                nonatomic_writes.append({"file": rel, "line": idx, "kind": kind, "code": line.strip()[:140]})

    # Write CSV inventory
    inv_csv = RESULTS_DIR / "file_inventory.csv"
    with inv_csv.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=["path", "bytes", "ext", "incoming_refs", "outgoing_refs"])
        w.writeheader()
        for f in files:
            rel = f["path"]
            w.writerow({
                "path": rel,
                "bytes": f["bytes"],
                "ext": f["ext"],
                "incoming_refs": len(module_refs_in.get(rel, set())),
                "outgoing_refs": len(module_refs_out.get(rel, set())),
            })

    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "evidence_type": "real_codebase_static_audit",
        "git_available": (ROOT / ".git").exists(),
        "summary": {
            "total_files": len(files),
            "code_files": sum(1 for f in files if f["ext"] in CODE_EXTS),
            "zero_byte_count": len(zero_byte),
            "tiny_file_count": len(tiny_files),
            "broken_import_count": len(broken_imports),
            "missing_required_count": len(missing_required),
            "backend_route_count": len(route_hits),
            "disconnected_src_count": len(disconnected_src),
            "duplicate_function_count": len(duplicate_functions),
            "unused_dep_candidates": unused_dep_candidates,
            "direct_target_write_risk_count": sum(1 for x in nonatomic_writes if x["kind"] == "direct_target_write_risk"),
        },
        "zero_byte_files": zero_byte,
        "tiny_files": tiny_files,
        "broken_imports": broken_imports,
        "missing_required": missing_required,
        "disconnected_src_modules": disconnected_src,
        "duplicate_functions": duplicate_functions,
        "categories": {k: sorted(set(v)) for k, v in categories.items()},
        "backend_routes_sample": route_hits,
        "scripts": scripts,
        "dependencies": list(dependencies.keys()),
        "dev_dependencies": list(dev_dependencies.keys()),
        "nonatomic_writes": nonatomic_writes,
    }
    out_json = RESULTS_DIR / "audit_report.json"
    out_json.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(report["summary"], indent=2, ensure_ascii=False))
    print(f"disconnected_src_modules={disconnected_src}")
    print(f"duplicate_functions={list(duplicate_functions.keys())[:25]}")
    print(f"direct_write_risks={[(x['file'], x['line']) for x in nonatomic_writes if x['kind'] == 'direct_target_write_risk']}")


if __name__ == "__main__":
    main()
