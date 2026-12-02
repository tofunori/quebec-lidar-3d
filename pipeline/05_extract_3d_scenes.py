#!/usr/bin/env python3
"""Extract 1 jaw-dropping Wildland-Urban Interface (WUI) 3D point cloud scene per zone:
  - Finds best 450m/600m WUI window (houses + tall trees + slope relief)
  - Tags buildings via RefBati 1m mask (white dots, NASA Daniel Dixon style!)
  - Exports compact WebGL binary (.bin.gz, up to 1.4M points) + full-res .copc.laz!
"""
import glob, gzip, json, os, shutil, subprocess, sys, tempfile, time
import numpy as np
import laspy
import rasterio
from rasterio.windows import from_bounds
from pyproj import Transformer

def find_best_wui_center(zone, win_m):
    """Score 10m grid for WUI richness: buildings (FBF) * tall trees (P95) * terrain relief (SLP)."""
    work = f"outputs/{zone}/mosaic_mtm"
    with rasterio.open(f"{work}/fbf_10m.tif") as fsrc, \
         rasterio.open(f"{work}/p95_10m.tif") as psrc, \
         rasterio.open(f"{work}/slp_10m.tif") as ssrc:
        fbf = np.where(fsrc.read(1) > 0, fsrc.read(1), 0.0)
        p95 = np.where(psrc.read(1) > 0, psrc.read(1), 0.0)
        slp = np.where(ssrc.read(1) > 0, ssrc.read(1), 0.0)
        tf = fsrc.transform

    # Sliding window sum via integral image (instant!)
    k = max(1, int(win_m // 10))
    def box_mean(a):
        cs = np.pad(a, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
        return (cs[k:, k:] - cs[:-k, k:] - cs[k:, :-k] + cs[:-k, :-k]) / (k * k)

    m_fbf = box_mean(fbf)
    m_p95 = box_mean(p95)
    m_slp = box_mean(slp)
    # Sweet spot: clear presence of houses (0.008..0.12) + strong forest canopy + slope relief
    bldg_score = np.clip(m_fbf / 0.03, 0.0, 1.5) * np.where(m_fbf >= 0.004, 1.0, 0.0) * np.where(m_fbf <= 0.18, 1.0, 0.3)
    veg_score = np.clip(m_p95 / 12.0, 0.0, 1.5)
    slp_score = 0.5 + np.clip(m_slp / 12.0, 0.0, 1.5)
    score = bldg_score * veg_score * slp_score

    bi, bj = np.unravel_index(np.argmax(score), score.shape)
    cx = tf.c + (bj + k / 2.0) * tf.a
    cy = tf.f + (bi + k / 2.0) * tf.e
    print(f"[{zone}] Best WUI window ({win_m}m): center=({cx:.0f},{cy:.0f}) | mean_FBF={m_fbf[bi,bj]:.4f} | mean_P95={m_p95[bi,bj]:.1f}m | mean_SLP={m_slp[bi,bj]:.1f}deg", flush=True)
    return cx, cy


def extract_scene(zone, win_m=450, max_pts=1400000, center_lonlat=None):
    t0 = time.time()
    if center_lonlat is not None:
        with open(f"outputs/{zone}/ref/{zone}_grid.json") as f:
            epsg_tmp = json.load(f)["epsg"]
        tr_fwd = Transformer.from_crs("EPSG:4326", f"EPSG:{epsg_tmp}", always_xy=True)
        cx, cy = tr_fwd.transform(center_lonlat[0], center_lonlat[1])
        print(f"[{zone}] Using explicit center {center_lonlat} -> ({cx:.0f}, {cy:.0f})", flush=True)
    else:
        cx, cy = find_best_wui_center(zone, win_m)
    x0, x1 = cx - win_m / 2.0, cx + win_m / 2.0
    y0, y1 = cy - win_m / 2.0, cy + win_m / 2.0

    # Find intersecting LAZ tiles from manifests/{zone}_tiles.json
    with open(f"outputs/{zone}/ref/{zone}_grid.json") as f:
        grid = json.load(f)
    epsg = grid["epsg"]
    tr_inv = Transformer.from_crs(f"EPSG:{epsg}", "EPSG:4326", always_xy=True)
    lon_c, lat_c = tr_inv.transform(cx, cy)

    # Check which downloaded LAZ tiles overlap [x0,x1]x[y0,y1] via supertiles or direct scan
    laz_candidates = []
    for laz in sorted(glob.glob(f"raw_laz/{zone}/*.laz")):
        # Fast filter from tile name (e.g. 21_3485175F08_DC -> E=348000, N=5175000!)
        bn = os.path.basename(laz)
        parts = bn.split("_")
        if len(parts) >= 2 and len(parts[1]) >= 7 and parts[1][:7].isdigit():
            tx = int(parts[1][:3]) * 1000
            ty = int(parts[1][3:7]) * 1000
            if tx + 1000 >= x0 and tx <= x1 and ty + 1000 >= y0 and ty <= y1:
                laz_candidates.append(laz)
    print(f"[{zone}] Intersecting LAZ tiles for 3D scene: {len(laz_candidates)} -> {[os.path.basename(p) for p in laz_candidates]}", flush=True)
    assert len(laz_candidates) > 0, f"No LAZ tiles found for 3D scene in {zone}"

    out_dir = f"outputs/{zone}/publish/scene3d"
    os.makedirs(out_dir, exist_ok=True)
    tmpdir = tempfile.mkdtemp(prefix=f"scene3d_{zone}_", dir=os.environ.get("SLURM_TMPDIR", tempfile.gettempdir()))
    try:
        hag_las = os.path.join(tmpdir, "scene_hag.las")
        copc_out = f"{out_dir}/{zone}_wui.copc.laz"
        bounds_str = f"([{x0},{x1}],[{y0},{y1}])"

        # 1. PDAL merge + crop + HAG against 1m DTM + export both full-res COPC and temp LAS
        pipe = laz_candidates + [
            {"type": "filters.merge"},
            {"type": "filters.crop", "bounds": bounds_str},
            {"type": "filters.expression", "expression": "Classification != 7 && Classification != 18 && Withheld == 0"},
            {"type": "filters.hag_dem", "raster": f"outputs/{zone}/mosaic_mtm/dtm_1m.tif", "zero_ground": True},
            {"type": "writers.copc", "filename": copc_out},
            {"type": "writers.las", "filename": hag_las, "extra_dims": "HeightAboveGround=float32", "compression": "false"}
        ]
        subprocess.run(["pdal", "pipeline", "--stdin"], input=json.dumps(pipe).encode(), check=True)

        las = laspy.read(hag_las)
        x = np.asarray(las.x, dtype=np.float64)
        y = np.asarray(las.y, dtype=np.float64)
        z = np.asarray(las.z, dtype=np.float64)
        hag = np.asarray(las.HeightAboveGround, dtype=np.float32)
        cls = np.asarray(las.classification, dtype=np.uint8)
        inten = np.asarray(las.intensity, dtype=np.float32)

        ok = np.isfinite(hag) & (hag >= -0.5) & (hag <= 60.0)
        x, y, z, hag, cls, inten = x[ok], y[ok], z[ok], np.maximum(hag[ok], 0.0), cls[ok], inten[ok]

        # Tag buildings using 1m RefBati mask (only above-ground points >= 1.5m become white houses!)
        bldg_tif = f"outputs/{zone}/ref/{zone}_bldg_buf1m.tif"
        is_bldg = (cls == 6)
        with rasterio.open(bldg_tif) as bsrc:
            win = from_bounds(x0 - 2, y0 - 2, x1 + 2, y1 + 2, bsrc.transform)
            bmask = bsrc.read(1, window=win, boundless=True, fill_value=0)
            btf = bsrc.window_transform(win)
            bc = np.clip(np.floor((x - btf.c) / btf.a).astype(np.int32), 0, bmask.shape[1] - 1)
            br = np.clip(np.floor((y - btf.f) / btf.e).astype(np.int32), 0, bmask.shape[0] - 1)
            is_bldg |= ((bmask[br, bc] == 1) & (hag >= 1.5))

        # Semantic tag: 0=ground, 1=vegetation, 2=building (WHITE!), 3=water
        tag = np.ones(len(x), dtype=np.uint8)
        tag[cls == 2] = 0
        tag[cls == 9] = 3
        tag[is_bldg] = 2

        # Stratified subsample if > max_pts: keep 100% of buildings (crisp white houses!), sample rest uniformly
        n_total = len(x)
        if n_total > max_pts:
            rng = np.random.default_rng(42)
            idx_b = np.where(tag == 2)[0]
            idx_o = np.where(tag != 2)[0]
            max_b = min(len(idx_b), int(max_pts * 0.28))
            if len(idx_b) > max_b:
                idx_b = rng.choice(idx_b, size=max_b, replace=False)
            keep_o = max(10000, max_pts - len(idx_b))
            if len(idx_o) > keep_o:
                idx_o = rng.choice(idx_o, size=keep_o, replace=False)
            sel = np.concatenate([idx_b, idx_o])
            rng.shuffle(sel)
            x, y, z, hag, tag, inten = x[sel], y[sel], z[sel], hag[sel], tag[sel], inten[sel]

        # Center coordinates in local meters (x=East, y=Up=Z-zmin, z=-North for Three.js Y-up!)
        z_base = float(np.percentile(z[tag == 0], 1) if np.any(tag == 0) else z.min())
        lx = (x - cx).astype(np.float32)
        ly = (z - z_base).astype(np.float32)
        lz = (-(y - cy)).astype(np.float32)  # Three.js -Z is North
        hag_cm = np.clip(np.round(hag * 100.0), 0, 65535).astype(np.uint16)
        p99_i = float(np.percentile(inten, 99)) if len(inten) else 1.0
        inten_u8 = np.clip(np.round(255.0 * inten / max(p99_i, 1.0)), 0, 255).astype(np.uint8)

        # Interleaved packed struct (16 bytes/point): float32 lx, ly, lz; uint16 hag_cm; uint8 tag; uint8 inten
        dt = np.dtype([("x","<f4"),("y","<f4"),("z","<f4"),("hag_cm","<u2"),("tag","u1"),("inten","u1")])
        buf = np.empty(len(lx), dtype=dt)
        buf["x"] = lx; buf["y"] = ly; buf["z"] = lz
        buf["hag_cm"] = hag_cm; buf["tag"] = tag; buf["inten"] = inten_u8

        bin_gz = f"{out_dir}/{zone}_wui.bin.gz"
        with gzip.open(bin_gz, "wb", compresslevel=6) as gz:
            gz.write(buf.tobytes())

        meta = {
            "zone": zone,
            "n_points_raw": int(n_total),
            "n_points_web": int(len(buf)),
            "n_building_points": int((tag == 2).sum()),
            "window_m": win_m,
            "center_wgs84": [round(lon_c, 5), round(lat_c, 5)],
            "z_base_m": round(z_base, 2),
            "z_max_rel_m": round(float(ly.max()), 2),
            "hag_p99_m": round(float(np.percentile(hag[tag == 1], 99)) if np.any(tag == 1) else 20.0, 2),
            "url_bin": f"https://lidar3d-data.thierrystpierre.com/{zone}/scene3d/{zone}_wui.bin.gz",
            "url_copc": f"https://lidar3d-data.thierrystpierre.com/{zone}/scene3d/{zone}_wui.copc.laz",
            "size_mb_web": round(os.path.getsize(bin_gz) / 1e6, 2),
            "size_mb_copc": round(os.path.getsize(copc_out) / 1e6, 2)
        }
        with open(f"{out_dir}/{zone}_wui.json", "w") as f:
            json.dump(meta, f, indent=2)
        print(f"[{zone}] 3D WUI scene ready in {time.time()-t0:.1f}s: {meta}", flush=True)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        parts = arg.split(":")
        z, w = parts[0], int(parts[1])
        mp = int(parts[2]) if len(parts) >= 3 and parts[2] else 1400000
        cl = tuple(map(float, parts[3].split(","))) if len(parts) >= 4 and parts[3] else None
        extract_scene(z, w, max_pts=mp, center_lonlat=cl)
