#!/usr/bin/env python3
"""Build the UQTR Campus & Boisé 3D Digital Twin (1600m x 1600m):
  1. Crisp vector 3D buildings (RefBati polygons + LiDAR roof heights & DTM base)
  2. Individual Tree Detection (ITD) via local-max + watershed on 1m CHM:
     height, crown radius, Jucker 2017 carbon estimate, distance to nearest building!
  3. Shaded 1m bare-earth terrain grid (DTM)
  4. Multi-LOD progressive point cloud streaming (veg + ground ONLY, buildings stripped so
     vector 3D buildings never clash with raw roof points!):
       - LOD0 overview: 1.0M points (instant 1s load)
       - LOD1 quadtree: 4x4 grid of 400m x 400m high-detail tiles (up to 650k pts each -> ~10M pts total!)
"""
import gzip, json, math, os, sqlite3, subprocess, tempfile, time
import numpy as np
import geopandas as gpd
import laspy
import rasterio
from rasterio.windows import from_bounds
from scipy.ndimage import gaussian_filter, maximum_filter, label
from scipy.spatial import cKDTree
from pyproj import CRS, Transformer

ZONE = "uqtr"
CENTER_LONLAT = (-72.5785, 46.3485)
WIN_M = 1600.0
HALF = WIN_M / 2.0
OUT_DIR = f"outputs/{ZONE}/publish/twin3d"
R2_BASE = "https://lidar3d-data.thierrystpierre.com"

def main():
    t0 = time.time()
    os.makedirs(f"{OUT_DIR}/lod1", exist_ok=True)
    epsg = 2950
    tr_fwd = Transformer.from_crs("EPSG:4326", f"EPSG:{epsg}", always_xy=True)
    tr_inv = Transformer.from_crs(f"EPSG:{epsg}", "EPSG:4326", always_xy=True)
    cx, cy = tr_fwd.transform(*CENTER_LONLAT)
    x0, x1 = cx - HALF, cx + HALF
    y0, y1 = cy - HALF, cy + HALF
    print(f"[Twin UQTR] Center ({cx:.0f}, {cy:.0f}), window={WIN_M}m", flush=True)

    # 1. Read 1m DTM, 1m nDSM, and 1m building mask for exact 1600x1600 window
    dtm_p  = f"outputs/{ZONE}/mosaic_mtm/dtm_1m.tif"
    ndsm_p = f"outputs/{ZONE}/mosaic_mtm/ndsm_1m.tif"
    bldg_p = f"outputs/{ZONE}/ref/{ZONE}_bldg_buf1m.tif"

    with rasterio.open(dtm_p) as dsrc, rasterio.open(ndsm_p) as nsrc, rasterio.open(bldg_p) as bsrc:
        win = from_bounds(x0, y0, x1, y1, dsrc.transform)
        dtm = dsrc.read(1, window=win, boundless=True, fill_value=-9999.0)
        tf = dsrc.window_transform(win)
        ndsm = nsrc.read(1, window=from_bounds(x0, y0, x1, y1, nsrc.transform), boundless=True, fill_value=-9999.0)
        bmask = bsrc.read(1, window=from_bounds(x0, y0, x1, y1, bsrc.transform), boundless=True, fill_value=0)

    H, W = dtm.shape
    valid_d = (dtm > -50) & (dtm < 1000)
    z_base_global = float(np.percentile(dtm[valid_d], 1))
    dtm_clean = np.where(valid_d, dtm, z_base_global).astype(np.float32)
    chm = np.where((ndsm > 0) & (ndsm < 60) & (bmask == 0), ndsm, 0.0).astype(np.float32)
    print(f"[Twin UQTR] Loaded 1m rasters {W}x{H}, z_base={z_base_global:.2f}m", flush=True)

    # 2. Export compact 256x256 bare-earth terrain mesh grid (DTM) for clean ground surface under trees & buildings
    tg_n = 256
    rs = np.linspace(0, H - 1, tg_n).astype(int)
    cs = np.linspace(0, W - 1, tg_n).astype(int)
    dtm_sub = (dtm_clean[np.ix_(rs, cs)] - z_base_global).astype(np.float32)
    with gzip.open(f"{OUT_DIR}/terrain_dtm.bin.gz", "wb", compresslevel=6) as gz:
        gz.write(dtm_sub.tobytes())

    # 3. Extract crisp vector 3D buildings from Referentiel_batiment.gpkg!
    gpkg = "data_ref/refbati/Referentiel_batiment.gpkg"
    con = sqlite3.connect(gpkg)
    layer, srs_id = con.execute("SELECT table_name, srs_id FROM gpkg_contents LIMIT 1").fetchone()
    wkt = con.execute("SELECT definition FROM gpkg_spatial_ref_sys WHERE srs_id = ?", (srs_id,)).fetchone()[0]
    con.close()
    tr_g = Transformer.from_crs(f"EPSG:{epsg}", CRS.from_wkt(wkt), always_xy=True)
    bx0, by0 = tr_g.transform(x0 - 20, y0 - 20)
    bx1, by1 = tr_g.transform(x1 + 20, y1 + 20)
    gdf = gpd.read_file(gpkg, layer=layer, bbox=(min(bx0,bx1), min(by0,by1), max(bx0,bx1), max(by0,by1))).to_crs(f"EPSG:{epsg}")

    buildings_out = []
    bldg_pts_xy = []
    for idx_b, row in gdf.iterrows():
        geom = row.geometry
        if geom is None or geom.is_empty:
            continue
        polys = [geom] if geom.geom_type == "Polygon" else (list(geom.geoms) if geom.geom_type == "MultiPolygon" else [])
        for poly in polys:
            if poly.area < 18.0:  # skip tiny sheds < 18 m2
                continue
            c_pt = poly.centroid
            if not (x0 <= c_pt.x <= x1 and y0 <= c_pt.y <= y1):
                continue
            simp = poly.simplify(0.25, preserve_topology=True)
            if simp.is_empty or simp.geom_type != "Polygon":
                continue
            coords = list(simp.exterior.coords)[:-1]
            if len(coords) < 3:
                continue

            # Sample 1m DTM & nDSM inside building bbox
            minx, miny, maxx, maxy = poly.bounds
            c_min = max(0, int((minx - tf.c) / tf.a))
            c_max = min(W - 1, int((maxx - tf.c) / tf.a) + 1)
            r_min = max(0, int((maxy - tf.f) / tf.e))
            r_max = min(H - 1, int((miny - tf.f) / tf.e) + 1)
            patch_d = dtm_clean[r_min:r_max+1, c_min:c_max+1]
            patch_n = ndsm[r_min:r_max+1, c_min:c_max+1]
            ok_n = patch_n[(patch_n > 2.0) & (patch_n < 60.0)]
            if len(ok_n) >= 4:
                h_roof = float(np.percentile(ok_n, 88))
            else:
                alt_min = row.get("AltMin")
                alt_max = row.get("AltMax")
                h_roof = float(alt_max - alt_min) if (alt_min is not None and alt_max is not None and alt_max > alt_min + 2.0) else 5.5
            h_roof = float(np.clip(h_roof, 3.0, 52.0))
            z_ground = float(np.percentile(patch_d, 15)) - z_base_global

            # Local Three.js coords: lx = x - cx, lz = -(y - cy)
            ring_local = [[round(px - cx, 2), round(-(py - cy), 2)] for px, py in coords]
            # Collect boundary points for exact tree-to-building KDTree distance!
            for px, py in coords:
                bldg_pts_xy.append((px - cx, -(py - cy)))
            bldg_pts_xy.append((c_pt.x - cx, -(c_pt.y - cy)))

            buildings_out.append({
                "id": int(len(buildings_out) + 1),
                "ring": ring_local,
                "z0": round(z_ground, 2),
                "h": round(h_roof, 2),
                "area": round(float(poly.area), 1),
                "cx": round(c_pt.x - cx, 2),
                "cz": round(-(c_pt.y - cy), 2)
            })

    with gzip.open(f"{OUT_DIR}/buildings.json.gz", "wb", compresslevel=6) as gz:
        gz.write(json.dumps(buildings_out, separators=(",", ":")).encode("utf-8"))
    print(f"[Twin UQTR] Extracted {len(buildings_out):,} vector 3D buildings in {time.time()-t0:.1f}s!", flush=True)

    # 4. Individual Tree Detection (ITD) on 1m CHM (Popescu & Wynne / lidR lmf + crown area)
    t_itd = time.time()
    chm_s = gaussian_filter(chm, sigma=0.9)
    # Local max in 5x5m window for trees >= 4.5m; refine tall trees >= 14m with 7x7m suppression
    lm5 = (chm_s == maximum_filter(chm_s, size=5)) & (chm_s >= 4.5) & (chm >= 4.5)
    lm7 = (chm_s == maximum_filter(chm_s, size=7)) & (chm_s >= 14.0)
    # Keep peaks: if height >= 14m must be local max in 7x7, else in 5x5
    peaks_mask = np.where(chm_s >= 14.0, lm7, lm5)
    pr, pc = np.where(peaks_mask)

    # Fast nearest-peak Voronoi crown assignment inside canopy (>= 2.5m) -> exact crown area & radius per tree!
    peak_xy_px = np.column_stack([pr, pc]).astype(np.float32)
    peak_tree = cKDTree(peak_xy_px)
    can_r, can_c = np.where(chm >= 2.5)
    dists_px, nearest_idx = peak_tree.query(np.column_stack([can_r, can_c]).astype(np.float32), workers=4)
    # Assign canopy pixel to nearest tree if within max crown radius (0.35 * H + 1.5 m, capped 9 m)
    peak_h_raw = chm[pr, pc]
    max_r = np.clip(0.32 * peak_h_raw[nearest_idx] + 1.5, 2.0, 9.0)
    in_crown = dists_px <= max_r
    crown_px_count = np.bincount(nearest_idx[in_crown], minlength=len(pr))

    # Distance to nearest building for every single tree (wildfire WUI exposure!)
    bldg_tree = cKDTree(np.array(bldg_pts_xy, dtype=np.float32)) if bldg_pts_xy else None

    # Local coordinates of each tree
    tx_mtm = tf.c + (pc + 0.5) * tf.a
    ty_mtm = tf.f + (pr + 0.5) * tf.e
    tlx = (tx_mtm - cx).astype(np.float32)
    tlz = (-(ty_mtm - cy)).astype(np.float32)
    tz0 = (dtm_clean[pr, pc] - z_base_global).astype(np.float32)
    th  = peak_h_raw.astype(np.float32)
    # Crown radius (m) from assigned canopy area
    tr_m = np.clip(np.sqrt(np.maximum(crown_px_count, 4.0) / math.pi), 1.2, 8.5).astype(np.float32)
    if bldg_tree is not None:
        dist_bldg, _ = bldg_tree.query(np.column_stack([tlx, tlz]), workers=4)
        dist_bldg = dist_bldg.astype(np.float32)
    else:
        dist_bldg = np.full(len(pr), 999.0, dtype=np.float32)

    # Allometric carbon stock (kg C) via Jucker et al. 2017 GCB (AGB_kg = 0.016 * (H * CD)^2.013, C = 0.48 * AGB)
    cd = 2.0 * tr_m
    carbon_kg = (0.48 * 0.016 * np.power(th * cd, 2.013)).astype(np.float32)

    # Pack compact binary for instant WebGL tree-click lookup (28 bytes/tree): lx, z0, lz, h, r, dist_bldg, carbon_kg
    dt_tree = np.dtype([("lx","<f4"),("z0","<f4"),("lz","<f4"),("h","<f4"),("r","<f4"),("db","<f4"),("c_kg","<f4")])
    tbuf = np.empty(len(pr), dtype=dt_tree)
    tbuf["lx"], tbuf["z0"], tbuf["lz"] = tlx, tz0, tlz
    tbuf["h"], tbuf["r"], tbuf["db"], tbuf["c_kg"] = th, tr_m, dist_bldg, carbon_kg
    with gzip.open(f"{OUT_DIR}/trees.bin.gz", "wb", compresslevel=6) as gz:
        gz.write(tbuf.tobytes())

    wui_trees = int((dist_bldg < 15.0).sum())
    print(f"[Twin UQTR] Segmented {len(pr):,} individual trees in {time.time()-t_itd:.1f}s | maxH={th.max():.1f}m | WUI (<15m bldg)={wui_trees:,} | total_C={carbon_kg.sum()/1000:.0f} t C", flush=True)

    # 5. Build Multi-LOD Progressive Point Cloud (Vegetation + Ground ONLY — buildings stripped cleanly!)
    #    LOD0: 1.0M overview points across full 1600x1600m
    #    LOD1: 4x4 grid of 400x400m high-detail chunks (up to 600k points each -> ~9.6M points!)
    t_lod = time.time()
    copc = f"outputs/{ZONE}/publish/scene3d/{ZONE}_wui.copc.laz"
    with tempfile.TemporaryDirectory(dir=os.environ.get("SLURM_TMPDIR", "/tmp")) as td:
        tmp_las = os.path.join(td, "veg_hag.las")
        # Step 4 keeps ~15M points (1/4 of 59M raw = ~6 pts/m2!) -> super fast & ultra-crisp!
        pipe = [
            copc,
            {"type": "filters.decimation", "step": 4},
            {"type": "filters.expression", "expression": "Classification != 6 && Classification != 7 && Classification != 18"},
            {"type": "filters.hag_dem", "raster": dtm_p, "zero_ground": True},
            {"type": "writers.las", "filename": tmp_las, "extra_dims": "HeightAboveGround=float32", "compression": "false"}
        ]
        subprocess.run(["pdal", "pipeline", "--stdin"], input=json.dumps(pipe).encode(), check=True)
        las = laspy.read(tmp_las)
        px = np.asarray(las.x, dtype=np.float64)
        py = np.asarray(las.y, dtype=np.float64)
        pz = np.asarray(las.z, dtype=np.float64)
        phag = np.asarray(las.HeightAboveGround, dtype=np.float32)
        pcls = np.asarray(las.classification, dtype=np.uint8)
        pint = np.asarray(las.intensity, dtype=np.float32)

    # Strip all points inside 1m buffered building polygons (so extruded vector 3D buildings are 100% clean!)
    pc_b = np.clip(np.floor((px - tf.c) / tf.a).astype(np.int32), 0, W - 1)
    pr_b = np.clip(np.floor((py - tf.f) / tf.e).astype(np.int32), 0, H - 1)
    is_bldg_pt = (bmask[pr_b, pc_b] == 1) & (phag >= 1.2)
    keep = np.isfinite(phag) & (phag >= -0.5) & (phag <= 55.0) & (~is_bldg_pt)
    px, py, pz, phag, pcls, pint = px[keep], py[keep], pz[keep], np.maximum(phag[keep], 0.0), pcls[keep], pint[keep]

    lx = (px - cx).astype(np.float32)
    ly = (pz - z_base_global).astype(np.float32)
    lz = (-(py - cy)).astype(np.float32)
    hag_cm = np.clip(np.round(phag * 100.0), 0, 65535).astype(np.uint16)
    tag = np.ones(len(lx), dtype=np.uint8)
    tag[pcls == 2] = 0
    tag[pcls == 9] = 3
    p99_i = float(np.percentile(pint, 99)) if len(pint) else 1.0
    inten_u8 = np.clip(np.round(255.0 * pint / max(p99_i, 1.0)), 0, 255).astype(np.uint8)

    dt_pt = np.dtype([("x","<f4"),("y","<f4"),("z","<f4"),("hag_cm","<u2"),("tag","u1"),("inten","u1")])
    def pack_write(sel_idx, path):
        b = np.empty(len(sel_idx), dtype=dt_pt)
        b["x"], b["y"], b["z"] = lx[sel_idx], ly[sel_idx], lz[sel_idx]
        b["hag_cm"], b["tag"], b["inten"] = hag_cm[sel_idx], tag[sel_idx], inten_u8[sel_idx]
        with gzip.open(path, "wb", compresslevel=6) as gz:
            gz.write(b.tobytes())
        return len(sel_idx), round(os.path.getsize(path) / 1e6, 2)

    rng = np.random.default_rng(42)
    # LOD0 overview: 1,000,000 points across entire 1600x1600m (bias slightly toward vegetation 75% / ground 25%)
    iv = np.where(tag == 1)[0]
    ig = np.where(tag != 1)[0]
    s_v = rng.choice(iv, size=min(len(iv), 780000), replace=False)
    s_g = rng.choice(ig, size=min(len(ig), 220000), replace=False)
    sel0 = np.concatenate([s_v, s_g]); rng.shuffle(sel0)
    n0, mb0 = pack_write(sel0, f"{OUT_DIR}/lod0.bin.gz")

    # LOD1 4x4 spatial quadtree (400m x 400m tiles, up to 600k points each -> up to 9.6M detail points!)
    grid_k = 4
    tile_m = WIN_M / grid_k
    lod1_tiles = []
    tot_lod1_pts = 0
    gx = np.clip(np.floor((lx + HALF) / tile_m).astype(np.int32), 0, grid_k - 1)
    gz_idx = np.clip(np.floor((lz + HALF) / tile_m).astype(np.int32), 0, grid_k - 1)
    for r in range(grid_k):
        for c in range(grid_k):
            idx_cell = np.where((gz_idx == r) & (gx == c))[0]
            if len(idx_cell) < 200:
                continue
            if len(idx_cell) > 600000:
                idx_cell = rng.choice(idx_cell, size=600000, replace=False)
            rng.shuffle(idx_cell)
            tid = f"r{r}_c{c}"
            np_t, mb_t = pack_write(idx_cell, f"{OUT_DIR}/lod1/{tid}.bin.gz")
            tot_lod1_pts += np_t
            tcx = -HALF + (c + 0.5) * tile_m
            tcz = -HALF + (r + 0.5) * tile_m
            lod1_tiles.append({
                "id": tid, "cx": tcx, "cz": tcz, "size_m": tile_m,
                "n_points": np_t, "size_mb": mb_t,
                "url": f"/r2/{ZONE}/twin3d/lod1/{tid}.bin.gz"
            })

    manifest = {
        "zone": ZONE,
        "title": "Jumeau Numérique 3D — Campus & Boisé de l'UQTR",
        "window_m": WIN_M,
        "center_wgs84": list(CENTER_LONLAT),
        "z_base_m": round(z_base_global, 2),
        "z_max_rel_m": round(float(ly.max()), 2),
        "hag_p99_m": round(float(np.percentile(phag[tag == 1], 99)), 2),
        "n_buildings": len(buildings_out),
        "n_trees": int(len(pr)),
        "n_wui_trees_15m": wui_trees,
        "total_carbon_tonnes": round(float(carbon_kg.sum() / 1000.0), 1),
        "max_tree_height_m": round(float(th.max()), 1),
        "terrain_grid_n": tg_n,
        "urls": {
            "buildings": f"/r2/{ZONE}/twin3d/buildings.json.gz",
            "trees":     f"/r2/{ZONE}/twin3d/trees.bin.gz",
            "terrain":   f"/r2/{ZONE}/twin3d/terrain_dtm.bin.gz",
            "lod0":      f"/r2/{ZONE}/twin3d/lod0.bin.gz"
        },
        "lod0_points": n0,
        "lod0_mb": mb0,
        "lod1_total_points": tot_lod1_pts,
        "lod1_tiles": lod1_tiles
    }
    with open(f"{OUT_DIR}/twin_manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)

    print(f"[Twin UQTR] DONE in {time.time()-t0:.1f}s! LOD0={n0:,} pts ({mb0} MB) | LOD1={tot_lod1_pts:,} pts across {len(lod1_tiles)} tiles", flush=True)

if __name__ == "__main__":
    main()
