#!/usr/bin/env python3
"""Group zone LAZ tiles into exact 3km x 3km super-tiles aligned to MTM 3000m grid."""
import glob, json, os, subprocess, sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

def tile_bounds(laz):
    qi = json.loads(subprocess.check_output(["pdal", "info", "--summary", laz]))
    b = qi["summary"]["bounds"]
    tx0 = int((b["minx"] + 50.0) // 1000) * 1000
    ty0 = int((b["miny"] + 50.0) // 1000) * 1000
    return laz, tx0, ty0

for zone in sys.argv[1:]:
    lazs = sorted(glob.glob(f"raw_laz/{zone}/*.laz"))
    with open(f"outputs/{zone}/ref/{zone}_grid.json") as f:
        grid = json.load(f)
    epsg = grid["epsg"]
    bldg_tif = os.path.abspath(f"outputs/{zone}/ref/{zone}_bldg_buf1m.tif")
    out_dir = os.path.abspath(f"outputs/{zone}")

    groups = defaultdict(list)
    with ThreadPoolExecutor(max_workers=16) as ex:
        for laz, tx0, ty0 in ex.map(tile_bounds, lazs):
            sx, sy = tx0 // 3000, ty0 // 3000
            groups[f"{sx}_{sy}"].append(os.path.abspath(laz))

    manifest = [
        {"st_id": k, "laz_files": sorted(v), "bldg_tif": bldg_tif, "out_dir": out_dir, "epsg": epsg}
        for k, v in sorted(groups.items())
    ]
    out_p = f"manifests/{zone}_supertiles.json"
    with open(out_p, "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"[{zone}] {len(lazs)} LAZ tiles -> {len(manifest)} super-tiles (3x3 km) written to {out_p}")
