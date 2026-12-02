#!/usr/bin/env python3
"""Process one 3 km x 3 km super-tile (<= 9 LAZ tiles) on Narval ($SLURM_TMPDIR)
producing NASA WERK / ORNL DAAC 2523 exact products:
  - 1-m DTM (TIN ground+water) and 1-m DSM (TIN first-return non-noise)
  - 10-m & 30-m 16 vegetation structure metrics (STD, SKE, KUR, P10..P99, CC1..CC6)
All vectorized in NumPy with zero Python point loops."""
import json, os, shutil, subprocess, sys, tempfile, time
import numpy as np
import laspy
import rasterio
from rasterio.transform import from_origin
from rasterio.windows import from_bounds

NODATA = -9999.0
METRIC_NAMES = [
    "STD", "SKE", "KUR",
    "P10", "P25", "P50", "P75", "P90", "P95", "P99",
    "CC1", "CC2", "CC3", "CC4", "CC5", "CC6"
]

def compute_grid_metrics(x, y, z, is_first, x0, y1, res, nx, ny):
    """Vectorized 16 NASA WERK canopy structure metrics on a regular (ny, nx) grid.
    x0 = west edge, y1 = north edge, res = 10.0 or 30.0.
    Returns (16, ny, nx) float32 array with NODATA where no valid points exist."""
    out = np.full((16, ny, nx), NODATA, dtype=np.float32)
    if len(z) == 0:
        return out

    col = np.floor((x - x0) / res).astype(np.int32)
    row = np.floor((y1 - y) / res).astype(np.int32)
    valid = (col >= 0) & (col < nx) & (row >= 0) & (row < ny)
    if not np.any(valid):
        return out
    col = col[valid]; row = row[valid]; z = z[valid]; is_first = is_first[valid]
    cell = row * nx + col
    ncells = ny * nx

    # --- All-return canopy cover counts (CC1: 2-4m, CC2: 4-8m, CC3: >=2m) ---
    tot_all = np.bincount(cell, minlength=ncells).astype(np.float64)
    c_a_ge2 = np.bincount(cell[z >= 2.0], minlength=ncells).astype(np.float64)
    c_a_2_4 = np.bincount(cell[(z >= 2.0) & (z < 4.0)], minlength=ncells).astype(np.float64)
    c_a_4_8 = np.bincount(cell[(z >= 4.0) & (z < 8.0)], minlength=ncells).astype(np.float64)

    has_all = tot_all > 0
    cc1 = np.full(ncells, NODATA, dtype=np.float32)
    cc2 = np.full(ncells, NODATA, dtype=np.float32)
    cc3 = np.full(ncells, NODATA, dtype=np.float32)
    cc1[has_all] = (100.0 * c_a_2_4[has_all] / tot_all[has_all]).astype(np.float32)
    cc2[has_all] = (100.0 * c_a_4_8[has_all] / tot_all[has_all]).astype(np.float32)
    cc3[has_all] = (100.0 * c_a_ge2[has_all] / tot_all[has_all]).astype(np.float32)
    out[10] = cc1.reshape(ny, nx)
    out[11] = cc2.reshape(ny, nx)
    out[12] = cc3.reshape(ny, nx)

    # --- First-return metrics ---
    zf = z[is_first]
    cf = cell[is_first]
    if len(zf) == 0:
        return out

    tot_f = np.bincount(cf, minlength=ncells).astype(np.float64)
    c_f_ge2 = np.bincount(cf[zf >= 2.0], minlength=ncells).astype(np.float64)
    c_f_2_4 = np.bincount(cf[(zf >= 2.0) & (zf < 4.0)], minlength=ncells).astype(np.float64)
    c_f_4_8 = np.bincount(cf[(zf >= 4.0) & (zf < 8.0)], minlength=ncells).astype(np.float64)

    has_f = tot_f > 0
    cc4 = np.full(ncells, NODATA, dtype=np.float32)
    cc5 = np.full(ncells, NODATA, dtype=np.float32)
    cc6 = np.full(ncells, NODATA, dtype=np.float32)
    cc4[has_f] = (100.0 * c_f_2_4[has_f] / tot_f[has_f]).astype(np.float32)
    cc5[has_f] = (100.0 * c_f_4_8[has_f] / tot_f[has_f]).astype(np.float32)
    cc6[has_f] = (100.0 * c_f_ge2[has_f] / tot_f[has_f]).astype(np.float32)
    out[13] = cc4.reshape(ny, nx)
    out[14] = cc5.reshape(ny, nx)
    out[15] = cc6.reshape(ny, nx)

    # Sort once by (cell, z) for O(N log N) vectorized moments + percentiles!
    order = np.lexsort((zf, cf))
    cf_s = cf[order]
    zf_s = zf[order].astype(np.float64)

    uniq_cells, starts, counts = np.unique(cf_s, return_index=True, return_counts=True)

    # Vectorized mean, std, skewness, kurtosis using np.add.reduceat
    s1 = np.add.reduceat(zf_s, starts)
    mean = s1 / counts
    # Broadcast cell mean back to each point
    mean_pt = np.repeat(mean, counts)
    dz = zf_s - mean_pt
    m2 = np.add.reduceat(dz * dz, starts) / counts
    std = np.sqrt(np.maximum(m2, 0.0))

    std_arr = np.full(ncells, NODATA, dtype=np.float32)
    ske_arr = np.full(ncells, NODATA, dtype=np.float32)
    kur_arr = np.full(ncells, NODATA, dtype=np.float32)
    std_arr[uniq_cells] = std.astype(np.float32)

    ok_mom = (counts >= 3) & (std > 1e-6)
    if np.any(ok_mom):
        m3 = np.add.reduceat(dz * dz * dz, starts) / counts
        m4 = np.add.reduceat((dz * dz) ** 2, starts) / counts
        ske = np.where(ok_mom, m3 / np.maximum(std ** 3, 1e-18), 0.0)
        kur = np.where(ok_mom, m4 / np.maximum(m2 ** 2, 1e-18), 0.0)
        ske_arr[uniq_cells[ok_mom]] = ske[ok_mom].astype(np.float32)
        kur_arr[uniq_cells[ok_mom]] = kur[ok_mom].astype(np.float32)
    # Cells with < 3 points or zero variance get 0 for skew/kurt if has_f (or stay NODATA? Wait: zero variance = flat ground -> 0.0)
    flat_ok = (~ok_mom) & (counts >= 1)
    ske_arr[uniq_cells[flat_ok]] = 0.0
    kur_arr[uniq_cells[flat_ok]] = 0.0

    out[0] = std_arr.reshape(ny, nx)
    out[1] = ske_arr.reshape(ny, nx)
    out[2] = kur_arr.reshape(ny, nx)

    # Vectorized exact linear-interpolated percentiles (identical to numpy.percentile / R type 7!)
    pcts = [0.10, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99]
    n_minus_1 = (counts - 1).astype(np.float64)
    for k, q in enumerate(pcts):
        pos = q * n_minus_1
        lo = np.floor(pos).astype(np.int64)
        hi = np.minimum(lo + 1, counts - 1)
        frac = pos - lo
        val = zf_s[starts + lo] * (1.0 - frac) + zf_s[starts + hi] * frac
        arr = np.full(ncells, NODATA, dtype=np.float32)
        arr[uniq_cells] = val.astype(np.float32)
        out[3 + k] = arr.reshape(ny, nx)

    return out


def process_single_laz(laz_path, bldg_tif, tmpdir, epsg):
    """Run PDAL 1m DTM TIN, 1m DSM TIN, and HAG extraction on one 1km LAZ tile."""
    # Read tile bounds from PDAL quickinfo
    qi = json.loads(subprocess.check_output(["pdal", "info", "--summary", laz_path]))
    b = qi["summary"]["bounds"]
    tx0 = int(np.floor((b["minx"] + 50.0) / 1000.0) * 1000)
    ty0 = int(np.floor((b["miny"] + 50.0) / 1000.0) * 1000)
    tx1, ty1 = tx0 + 1000, ty0 + 1000

    dtm_path = os.path.join(tmpdir, "dtm.tif")
    dsm_path = os.path.join(tmpdir, "dsm.tif")
    hag_path = os.path.join(tmpdir, "hag.las")

    # 1. DTM 1m (TIN over ground class 2 + water class 9 to avoid lake TIN artifacts)
    pipe_dtm = [
        laz_path,
        {"type": "filters.expression", "expression": "(Classification == 2 || Classification == 9) && Withheld == 0"},
        {"type": "filters.delaunay"},
        {"type": "filters.faceraster", "resolution": 1.0, "origin_x": tx0, "origin_y": ty0, "width": 1000, "height": 1000},
        {"type": "writers.raster", "filename": dtm_path, "data_type": "float32", "nodata": NODATA}
    ]
    subprocess.run(["pdal", "pipeline", "--stdin"], input=json.dumps(pipe_dtm).encode(), check=True)

    # 2. DSM 1m (TIN over non-noise first returns; 0.25m voxel thinning on ultra-dense tiles for 6-8x speed at zero 1m loss)
    n_pts_tile = qi["summary"].get("num_points") or qi["summary"].get("metadata", {}).get("count", 0)
    if n_pts_tile == 0 and os.path.getsize(laz_path) > 60_000_000: n_pts_tile = 20_000_000
    dsm_stages = [
        laz_path,
        {"type": "filters.expression", "expression": "Classification != 7 && Classification != 18 && Withheld == 0 && ReturnNumber == 1"},
    ]
    if n_pts_tile > 10000000:
        dsm_stages.append({"type": "filters.voxelcenternearestneighbor", "cell": 0.25})
    pipe_dsm = dsm_stages + [
        {"type": "filters.delaunay"},
        {"type": "filters.faceraster", "resolution": 1.0, "origin_x": tx0, "origin_y": ty0, "width": 1000, "height": 1000},
        {"type": "writers.raster", "filename": dsm_path, "data_type": "float32", "nodata": NODATA}
    ]
    subprocess.run(["pdal", "pipeline", "--stdin"], input=json.dumps(pipe_dsm).encode(), check=True)

    # 3. HAG normalization against 1m DTM (keep classes 1,2,3,4,5; exclude noise 7,18, water 9, building 6)
    pipe_hag = [
        laz_path,
        {"type": "filters.expression", "expression": "(Classification == 1 || Classification == 2 || Classification == 3 || Classification == 4 || Classification == 5) && Withheld == 0"},
        {"type": "filters.hag_dem", "raster": dtm_path, "zero_ground": True},
        {"type": "writers.las", "filename": hag_path, "extra_dims": "HeightAboveGround=float32", "compression": "false"}
    ]
    subprocess.run(["pdal", "pipeline", "--stdin"], input=json.dumps(pipe_hag).encode(), check=True)

    with rasterio.open(dtm_path) as src:
        dtm = src.read(1)
    with rasterio.open(dsm_path) as src:
        dsm = src.read(1)
    # Enforce DSM >= DTM where both valid (NASA WERK QA)
    both = (dtm != NODATA) & (dsm != NODATA)
    dsm[both] = np.maximum(dsm[both], dtm[both])

    # Read normalized points with laspy (ultra-fast on uncompressed local .las)
    las = laspy.read(hag_path)
    x = np.asarray(las.x, dtype=np.float64)
    y = np.asarray(las.y, dtype=np.float64)
    hag = np.asarray(las.HeightAboveGround, dtype=np.float32)
    ret = np.asarray(las.return_number, dtype=np.uint8)
    os.remove(hag_path)

    # Mask buildings via 1-m buffered RefBati mask
    keep = np.isfinite(hag) & (hag <= 120.0)
    if bldg_tif is not None and os.path.exists(bldg_tif):
        with rasterio.open(bldg_tif) as bsrc:
            win = from_bounds(tx0, ty0, tx1, ty1, bsrc.transform)
            bmask = bsrc.read(1, window=win, boundless=True, fill_value=0)
            if bmask.shape == (1000, 1000) and np.any(bmask == 1):
                bc = np.clip(np.floor(x - tx0).astype(np.int32), 0, 999)
                br = np.clip(np.floor(ty1 - y).astype(np.int32), 0, 999)
                keep &= (bmask[br, bc] == 0)

    x = x[keep]; y = y[keep]
    hag = np.maximum(hag[keep], 0.0)
    is_first = (ret[keep] == 1)

    return tx0, ty0, dtm, dsm, x, y, hag, is_first


def process_supertile(zone, st_id, laz_list, bldg_tif, out_dir, epsg):
    t0 = time.time()
    sx, sy = map(int, st_id.split("_"))
    sx0, sy0 = sx * 3000, sy * 3000
    sx1, sy1 = sx0 + 3000, sy0 + 3000

    os.makedirs(os.path.join(out_dir, "st_1m"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "st_10m"), exist_ok=True)
    os.makedirs(os.path.join(out_dir, "st_30m"), exist_ok=True)

    done_flag = os.path.join(out_dir, "st_30m", f"{st_id}_metrics30.tif")
    if os.path.exists(done_flag):
        print(f"[{zone} {st_id}] Already done, skipping.", flush=True)
        return

    dtm_st = np.full((3000, 3000), NODATA, dtype=np.float32)
    dsm_st = np.full((3000, 3000), NODATA, dtype=np.float32)
    met10_st = np.full((16, 300, 300), NODATA, dtype=np.float32)

    xs_all, ys_all, zs_all, fs_all = [], [], [], []
    base_tmp = os.environ.get("SLURM_TMPDIR", tempfile.gettempdir())
    tmpdir = tempfile.mkdtemp(prefix=f"qc_{zone}_{st_id}_", dir=base_tmp)
    try:
        for laz_path in laz_list:
            tx0, ty0, dtm, dsm, x, y, hag, is_first = process_single_laz(laz_path, bldg_tif, tmpdir, epsg)
            # Place 1m tile into 3000x3000 super-tile
            c0 = tx0 - sx0
            r0 = sy1 - (ty0 + 1000)
            if 0 <= c0 <= 2000 and 0 <= r0 <= 2000:
                dtm_st[r0:r0+1000, c0:c0+1000] = dtm
                dsm_st[r0:r0+1000, c0:c0+1000] = dsm
                # Compute exact 10m metrics for this 1km tile
                m10 = compute_grid_metrics(x, y, hag, is_first, float(tx0), float(ty0 + 1000), 10.0, 100, 100)
                met10_st[:, r0//10:r0//10+100, c0//10:c0//10+100] = m10
            # Keep compact arrays for exact seam-free 30m super-tile metrics
            xs_all.append(x); ys_all.append(y); zs_all.append(hag); fs_all.append(is_first)

        # Compute exact seam-free 30m metrics over entire 3km x 3km super-tile (100x100)
        if xs_all:
            x30 = np.concatenate(xs_all)
            y30 = np.concatenate(ys_all)
            z30 = np.concatenate(zs_all)
            f30 = np.concatenate(fs_all)
            met30_st = compute_grid_metrics(x30, y30, z30, f30, float(sx0), float(sy1), 30.0, 100, 100)
        else:
            met30_st = np.full((16, 100, 100), NODATA, dtype=np.float32)

        # Write 1m DTM & DSM
        p1 = dict(driver="GTiff", height=3000, width=3000, count=1, dtype="float32",
                  crs=f"EPSG:{epsg}", transform=from_origin(sx0, sy1, 1.0, 1.0),
                  tiled=True, compress="DEFLATE", predictor=3, nodata=NODATA)
        with rasterio.open(os.path.join(out_dir, "st_1m", f"{st_id}_dtm.tif"), "w", **p1) as dst:
            dst.write(dtm_st, 1)
        with rasterio.open(os.path.join(out_dir, "st_1m", f"{st_id}_dsm.tif"), "w", **p1) as dst:
            dst.write(dsm_st, 1)

        # Write 10m & 30m 16-band metrics
        for res, arr, sub in [(10, met10_st, "st_10m"), (30, met30_st, "st_30m")]:
            pr = dict(driver="GTiff", height=arr.shape[1], width=arr.shape[2], count=16, dtype="float32",
                      crs=f"EPSG:{epsg}", transform=from_origin(sx0, sy1, float(res), float(res)),
                      tiled=True, compress="DEFLATE", predictor=3, nodata=NODATA)
            path = os.path.join(out_dir, sub, f"{st_id}_metrics{res}.tif")
            with rasterio.open(path, "w", **pr) as dst:
                dst.write(arr)
                dst.descriptions = tuple(METRIC_NAMES)

        print(f"[{zone} {st_id}] {len(laz_list)} tiles done in {time.time()-t0:.1f}s", flush=True)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    # Usage: 02_process_supertile.py <zone> <supertile_manifest.json> <index>
    zone = sys.argv[1]
    st_manifest = sys.argv[2]
    idx = int(sys.argv[3])
    with open(st_manifest) as f:
        groups = json.load(f)
    item = groups[idx]
    process_supertile(zone, item["st_id"], item["laz_files"], item["bldg_tif"], item["out_dir"], item["epsg"])
