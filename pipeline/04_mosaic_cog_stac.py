#!/usr/bin/env python3
"""Mosaic 3x3km super-tiles for a pilot zone into:
  1. Canonical NASA WERK science COGs in EPSG:32198 (1m, 10m, 30m) + QA report
  2. Crisp EPSG:3857 RGBA WebP overlays + 20m binary inspection cube for MapLibre GL
  3. STAC 1.0.0 collection metadata pointing to Cloudflare R2
"""
import glob, gzip, json, math, os, subprocess, sys, time
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.warp import calculate_default_transform, reproject
from rasterio.features import rasterize
from shapely.geometry import box
from pyproj import Transformer
from PIL import Image

NODATA = -9999.0
METRIC_NAMES = [
    "STD", "SKE", "KUR",
    "P10", "P25", "P50", "P75", "P90", "P95", "P99",
    "CC1", "CC2", "CC3", "CC4", "CC5", "CC6"
]
R2_BASE = "https://lidar3d-data.thierrystpierre.com"


def run_cmd(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)


def to_cog_32198(src_path, dst_path, res_m, resampling="bilinear", dtype="Float32", nodata=-9999):
    """Reproject to EPSG:32198 and write a true Cloud-Optimized GeoTIFF (DEFLATE)."""
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    tmp_vrt = dst_path + ".tmp.tif"
    run_cmd([
        "gdalwarp", "-q", "-overwrite", "-multi", "-wo", "NUM_THREADS=ALL_CPUS",
        "-t_srs", "EPSG:32198", "-tr", str(res_m), str(res_m), "-tap",
        "-r", resampling, "-ot", dtype, "-dstnodata", str(nodata),
        "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE",
        src_path, tmp_vrt
    ])
    pred = "3" if dtype == "Float32" else "2"
    run_cmd([
        "gdal_translate", "-q", "-of", "COG",
        "-co", "COMPRESS=DEFLATE", "-co", f"PREDICTOR={pred}",
        "-co", "NUM_THREADS=ALL_CPUS", "-co", "OVERVIEWS=IGNORE_EXISTING",
        tmp_vrt, dst_path
    ])
    os.remove(tmp_vrt)


def write_tif(path, arr, transform, crs, nodata=NODATA, dtype="float32"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    prof = dict(
        driver="GTiff", height=arr.shape[0], width=arr.shape[1], count=1,
        dtype=dtype, crs=crs, transform=transform, tiled=True,
        compress="DEFLATE", nodata=nodata
    )
    with rasterio.open(path, "w", **prof) as dst:
        dst.write(arr.astype(dtype), 1)


def make_lut(stops):
    """Interpolate 256-entry RGB LUT from list of (t in [0,1], (r,g,b))."""
    lut = np.zeros((256, 3), dtype=np.uint8)
    ts = np.linspace(0.0, 1.0, 256)
    xs = [s[0] for s in stops]
    for ch in range(3):
        ys = [s[1][ch] for s in stops]
        lut[:, ch] = np.clip(np.interp(ts, xs, ys), 0, 255).astype(np.uint8)
    return lut


LUTS = {
    # NASA-inspired deep forest emerald/lime for CHM / P95 / P50
    "canopy": make_lut([
        (0.00, (18, 22, 34)), (0.08, (35, 30, 82)), (0.25, (32, 82, 138)),
        (0.45, (24, 146, 134)), (0.68, (72, 198, 98)), (0.88, (184, 232, 76)), (1.00, (248, 249, 165))
    ]),
    # Hypsometric relief for DTM
    "terrain": make_lut([
        (0.00, (32, 62, 95)), (0.18, (46, 114, 98)), (0.40, (124, 166, 94)),
        (0.62, (206, 186, 116)), (0.82, (176, 118, 86)), (0.94, (215, 206, 202)), (1.00, (250, 250, 252))
    ]),
    # Wildfire ladder fuels (amber -> orange -> crimson -> magenta-white)
    "fuel": make_lut([
        (0.00, (18, 16, 28)), (0.15, (68, 20, 84)), (0.38, (158, 42, 98)),
        (0.62, (226, 92, 52)), (0.84, (252, 178, 48)), (1.00, (255, 245, 180))
    ]),
    # Canopy cover (slate -> teal -> bright green)
    "cover": make_lut([
        (0.00, (20, 24, 34)), (0.20, (24, 62, 78)), (0.45, (28, 118, 96)),
        (0.72, (74, 176, 88)), (1.00, (192, 238, 112))
    ]),
    # Slope (magma)
    "slope": make_lut([
        (0.00, (16, 14, 26)), (0.25, (82, 24, 112)), (0.50, (172, 48, 112)),
        (0.75, (240, 108, 72)), (1.00, (252, 232, 152))
    ]),
    # Aspect (cyclic twilight-like)
    "aspect": make_lut([
        (0.00, (56, 128, 224)), (0.25, (72, 196, 148)), (0.50, (242, 168, 72)),
        (0.75, (196, 78, 148)), (1.00, (56, 128, 224))
    ]),
    # Structural complexity STD (plasma-cyan)
    "std": make_lut([
        (0.00, (18, 18, 36)), (0.28, (76, 28, 142)), (0.56, (168, 52, 148)),
        (0.80, (238, 122, 86)), (1.00, (252, 236, 142))
    ]),
    # Buildings (bright crisp white-gold)
    "bldg": make_lut([
        (0.00, (20, 24, 34)), (0.05, (92, 168, 255)), (0.30, (186, 224, 255)), (1.00, (255, 255, 255))
    ]),
    # Year
    "year": make_lut([
        (0.00, (58, 92, 188)), (0.50, (46, 186, 162)), (1.00, (248, 206, 72))
    ]),
}


def compute_hillshade(arr, cellsize, az=315.0, alt=45.0):
    """Fast NumPy multi-directional hillshade in [0.45, 1.15] for crisp 3D relief."""
    valid = np.isfinite(arr)
    filled = np.where(valid, arr, np.nanmedian(arr) if np.any(valid) else 0.0)
    dy, dx = np.gradient(filled, cellsize)
    slope = np.arctan(np.hypot(dx, dy))
    aspect = np.arctan2(-dx, dy)
    alt_r = math.radians(alt)
    hs = np.zeros_like(filled, dtype=np.float32)
    for az_d, w in [(315.0, 0.55), (270.0, 0.25), (15.0, 0.20)]:
        az_r = math.radians(az_d)
        h = np.sin(alt_r) * np.cos(slope) + np.cos(alt_r) * np.sin(slope) * np.cos(az_r - aspect)
        hs += w * np.clip(h, 0.0, 1.0)
    return 0.55 + 0.58 * hs


def render_webp_3857(src_tif, dst_webp, lut_name, vmin, vmax, max_dim=2048, hillshade_src=None, alpha_min=None):
    """Warp to EPSG:3857, apply LUT + optional hillshade, save RGBA WebP + return WGS84 bounds."""
    with rasterio.open(src_tif) as src:
        dst_crs = "EPSG:3857"
        t, w, h = calculate_default_transform(src.crs, dst_crs, src.width, src.height, *src.bounds)
        scale = max(w, h) / float(max_dim)
        if scale > 1.0:
            w = int(round(w / scale))
            h = int(round(h / scale))
            t = from_origin(t.c, t.f, t.a * scale, -t.e * scale)
        arr = np.full((h, w), np.nan, dtype=np.float32)
        reproject(
            source=rasterio.band(src, 1), destination=arr,
            src_transform=src.transform, src_crs=src.crs, src_nodata=src.nodata,
            dst_transform=t, dst_crs=dst_crs, dst_nodata=np.nan,
            resampling=Resampling.bilinear
        )
        hs = None
        if hillshade_src is not None:
            with rasterio.open(hillshade_src) as hsrc:
                harr = np.full((h, w), np.nan, dtype=np.float32)
                reproject(
                    source=rasterio.band(hsrc, 1), destination=harr,
                    src_transform=hsrc.transform, src_crs=hsrc.crs, src_nodata=hsrc.nodata,
                    dst_transform=t, dst_crs=dst_crs, dst_nodata=np.nan,
                    resampling=Resampling.bilinear
                )
                hs = compute_hillshade(harr, abs(t.a))

    valid = np.isfinite(arr)
    if alpha_min is not None:
        valid &= (arr > alpha_min)
    norm = np.clip((np.nan_to_num(arr, nan=vmin) - vmin) / max(vmax - vmin, 1e-6), 0.0, 1.0)
    idx = (norm * 255.0).astype(np.uint8)
    rgb = LUTS[lut_name][idx].astype(np.float32)
    if hs is not None:
        rgb = np.clip(rgb * hs[:, :, None], 0, 255)
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[:, :, :3] = rgb.astype(np.uint8)
    rgba[:, :, 3] = np.where(valid, 238, 0).astype(np.uint8)
    os.makedirs(os.path.dirname(dst_webp), exist_ok=True)
    Image.fromarray(rgba, mode="RGBA").save(dst_webp, format="WEBP", quality=88, method=4)

    # Return exact WGS84 corner bounds for MapLibre image source: [[W,N],[E,N],[E,S],[W,S]]
    tr = Transformer.from_crs("EPSG:3857", "EPSG:4326", always_xy=True)
    x0, y1 = t.c, t.f
    x1, y0 = x0 + w * t.a, y1 + h * t.e
    w_lon, n_lat = tr.transform(x0, y1)
    e_lon, s_lat = tr.transform(x1, y0)
    return [[w_lon, n_lat], [e_lon, n_lat], [e_lon, s_lat], [w_lon, s_lat]], [w, h], (x0, y0, x1, y1)


def process_zone(zone):
    t0 = time.time()
    base = f"outputs/{zone}"
    work = f"{base}/mosaic_mtm"
    pub = f"{base}/publish"
    os.makedirs(work, exist_ok=True)
    os.makedirs(f"{pub}/cog_1m", exist_ok=True)
    os.makedirs(f"{pub}/cog_10m", exist_ok=True)
    os.makedirs(f"{pub}/cog_30m", exist_ok=True)
    os.makedirs(f"{pub}/web", exist_ok=True)

    with open(f"{base}/ref/{zone}_grid.json") as f:
        grid = json.load(f)
    epsg = grid["epsg"]
    crs = f"EPSG:{epsg}"

    # 1. Build 1m DTM & DSM mosaics in native MTM
    dtms = sorted(glob.glob(f"{base}/st_1m/*_dtm.tif"))
    dsms = sorted(glob.glob(f"{base}/st_1m/*_dsm.tif"))
    assert len(dtms) > 0, f"No super-tiles found for {zone}"
    print(f"[{zone}] Mosaicking {len(dtms)} super-tiles...", flush=True)

    for name, files in [("dtm_1m", dtms), ("dsm_1m", dsms)]:
        vrt = f"{work}/{name}.vrt"
        tif = f"{work}/{name}.tif"
        run_cmd(["gdalbuildvrt", "-q", "-overwrite", "-srcnodata", str(NODATA), "-vrtnodata", str(NODATA), vrt] + files)
        run_cmd(["gdal_translate", "-q", "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=3", "-co", "NUM_THREADS=ALL_CPUS", vrt, tif])

    # Load 1m DTM & DSM -> enforce DSM >= DTM -> compute nDSM 1m
    with rasterio.open(f"{work}/dtm_1m.tif") as dsrc, rasterio.open(f"{work}/dsm_1m.tif") as ssrc:
        dtm1 = dsrc.read(1)
        dsm1 = ssrc.read(1)
        tf1 = dsrc.transform
        h1, w1 = dtm1.shape
        bounds1 = dsrc.bounds

    valid1 = (dtm1 != NODATA) & np.isfinite(dtm1) & (dtm1 > -50) & (dtm1 < 1500)
    dtm1 = np.where(valid1, dtm1, NODATA).astype(np.float32)
    valid_s1 = valid1 & (dsm1 != NODATA) & np.isfinite(dsm1)
    dsm1 = np.where(valid_s1, np.maximum(dsm1, dtm1), NODATA).astype(np.float32)
    ndsm1 = np.where(valid_s1, np.clip(dsm1 - dtm1, 0.0, 120.0), NODATA).astype(np.float32)
    write_tif(f"{work}/dtm_1m.tif", dtm1, tf1, crs)
    write_tif(f"{work}/dsm_1m.tif", dsm1, tf1, crs)
    write_tif(f"{work}/ndsm_1m.tif", ndsm1, tf1, crs)

    # 1m Slope & Aspect via gdaldem
    run_cmd(["gdaldem", "slope", "-q", "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE", f"{work}/dtm_1m.tif", f"{work}/slp_1m.tif"])
    run_cmd(["gdaldem", "aspect", "-q", "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE", f"{work}/dtm_1m.tif", f"{work}/asp_1m.tif"])

    # 2. Block-average 1m DTM & DSM to 10m and 30m (exact NASA WERK method!), recompute nDSM, SLP, ASP
    for res in (10, 30):
        for var in ("dtm", "dsm"):
            run_cmd([
                "gdalwarp", "-q", "-overwrite", "-r", "average",
                "-tr", str(res), str(res),
                "-te", str(bounds1.left), str(bounds1.bottom), str(bounds1.right), str(bounds1.top),
                "-srcnodata", str(NODATA), "-dstnodata", str(NODATA),
                "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE",
                f"{work}/{var}_1m.tif", f"{work}/{var}_{res}m.tif"
            ])
        with rasterio.open(f"{work}/dtm_{res}m.tif") as dsrc, rasterio.open(f"{work}/dsm_{res}m.tif") as ssrc:
            dr = dsrc.read(1); sr = ssrc.read(1); tfr = dsrc.transform
            vr = (dr != NODATA) & (sr != NODATA)
            sr = np.where(vr, np.maximum(sr, dr), NODATA).astype(np.float32)
            nr = np.where(vr, np.clip(sr - dr, 0.0, 120.0), NODATA).astype(np.float32)
        write_tif(f"{work}/dsm_{res}m.tif", sr, tfr, crs)
        write_tif(f"{work}/ndsm_{res}m.tif", nr, tfr, crs)
        run_cmd(["gdaldem", "slope", "-q", "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE", f"{work}/dtm_{res}m.tif", f"{work}/slp_{res}m.tif"])
        run_cmd(["gdaldem", "aspect", "-q", "-co", "TILED=YES", "-co", "COMPRESS=DEFLATE", f"{work}/dtm_{res}m.tif", f"{work}/asp_{res}m.tif"])

    # 3. Mosaic 10m & 30m 16 vegetation metrics, align to DTM footprint, weight CC1-CC6 by (1 - FBF)
    qa = {"zone": zone, "epsg_native": epsg, "epsg_science": 32198, "qa_checks": {}}
    for res in (10, 30):
        mfiles = sorted(glob.glob(f"{base}/st_{res}m/*_metrics{res}.tif"))
        vrt = f"{work}/metrics_{res}m.vrt"
        run_cmd(["gdalbuildvrt", "-q", "-overwrite", "-srcnodata", str(NODATA), "-vrtnodata", str(NODATA),
                 "-te", str(bounds1.left), str(bounds1.bottom), str(bounds1.right), str(bounds1.top),
                 "-tr", str(res), str(res), vrt] + mfiles)
        # Align FBF to exact bounds1
        fbf_aligned = f"{work}/fbf_{res}m.tif"
        run_cmd(["gdalwarp", "-q", "-overwrite", "-r", "bilinear",
                 "-te", str(bounds1.left), str(bounds1.bottom), str(bounds1.right), str(bounds1.top),
                 "-tr", str(res), str(res), "-dstnodata", str(NODATA),
                 f"{base}/ref/{zone}_fbf_{res}m.tif", fbf_aligned])

        with rasterio.open(f"{work}/dtm_{res}m.tif") as dsrc, rasterio.open(vrt) as msrc, rasterio.open(fbf_aligned) as fsrc:
            dtm_mask = (dsrc.read(1) != NODATA)
            tfr = dsrc.transform
            fbf = np.where(dtm_mask, np.clip(fsrc.read(1), 0.0, 1.0), NODATA).astype(np.float32)
            write_tif(fbf_aligned, fbf, tfr, crs)
            veg_weight = np.where(dtm_mask, 1.0 - np.clip(fbf, 0.0, 1.0), 0.0)

            bands = msrc.read()  # (16, H, W)
            for idx, mname in enumerate(METRIC_NAMES):
                arr = bands[idx]
                ok = dtm_mask & (arr != NODATA) & np.isfinite(arr)
                if mname.startswith("CC"):
                    arr = np.where(ok, np.clip(arr * veg_weight, 0.0, 100.0), NODATA).astype(np.float32)
                else:
                    arr = np.where(ok, arr, NODATA).astype(np.float32)
                write_tif(f"{work}/{mname.lower()}_{res}m.tif", arr, tfr, crs)

            # QA assertions (NASA WERK Table 3 checks)
            p_arrs = [rasterio.open(f"{work}/{p.lower()}_{res}m.tif").read(1) for p in ["P10","P25","P50","P75","P90","P95","P99"]]
            vp = np.all([a != NODATA for a in p_arrs], axis=0)
            p_stack = np.stack([a[vp] for a in p_arrs], axis=0)
            mono_ok = bool(np.all(np.diff(p_stack, axis=0) >= -1e-4))
            cc = {k: rasterio.open(f"{work}/{k.lower()}_{res}m.tif").read(1) for k in ["CC1","CC2","CC3","CC4","CC5","CC6"]}
            vc = (cc["CC3"] != NODATA) & (cc["CC6"] != NODATA)
            cc_ok = bool(
                np.all(cc["CC3"][vc] >= cc["CC1"][vc] - 1e-3) and
                np.all(cc["CC3"][vc] >= cc["CC2"][vc] - 1e-3) and
                np.all(cc["CC6"][vc] >= cc["CC4"][vc] - 1e-3) and
                np.all(cc["CC6"][vc] >= cc["CC5"][vc] - 1e-3)
            )
            qa["qa_checks"][f"{res}m"] = {
                "valid_pixels": int(vp.sum()),
                "percentiles_monotonic": mono_ok,
                "canopy_cover_hierarchy_valid": cc_ok,
                "p95_median_m": round(float(np.median(p_arrs[5][vp])), 2),
                "p95_max_m": round(float(np.max(p_arrs[5][vp])), 2),
                "cc6_ge2m_mean_pct": round(float(np.mean(cc["CC6"][vc])), 1),
                "cc4_2_4m_mean_pct": round(float(np.mean(cc["CC4"][vc])), 1),
                "cc5_4_8m_mean_pct": round(float(np.mean(cc["CC5"][vc])), 1),
            }
            print(f"[{zone} {res}m QA] {qa['qa_checks'][f'{res}m']}", flush=True)

    # 4. Rasterize pixel-level metadata: YEAR, SEASON (1=Printemps, 2=Été, 3=Automne, 4=Mixte), DENSITY (pts/m2)
    with open(f"manifests/{zone}_tiles.json") as f:
        tiles_meta = json.load(f)
    tr_to_mtm = Transformer.from_crs("EPSG:4617", crs, always_xy=True)
    season_map = {"Printemps": 1, "Été": 2, "Automne": 3}
    shapes_yr, shapes_sn, shapes_dn = [], [], []
    for t in tiles_meta:
        x0, y0 = tr_to_mtm.transform(t["minx"], t["miny"])
        x1, y1 = tr_to_mtm.transform(t["maxx"], t["maxy"])
        poly = box(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        yr = int(str(t["dates"])[:4])
        sn = season_map.get(t["season"], 4)
        dn = float(str(t["density"]).split()[0].replace(",", "."))
        shapes_yr.append((poly, yr))
        shapes_sn.append((poly, sn))
        shapes_dn.append((poly, dn))

    for res in (10, 30):
        with rasterio.open(f"{work}/dtm_{res}m.tif") as dsrc:
            h, w, tfr = dsrc.height, dsrc.width, dsrc.transform
            dmask = dsrc.read(1) != NODATA
        yr_r = np.where(dmask, rasterize(shapes_yr, out_shape=(h, w), transform=tfr, fill=0, dtype="int16"), -9999)
        sn_r = np.where(dmask, rasterize(shapes_sn, out_shape=(h, w), transform=tfr, fill=0, dtype="int16"), -9999)
        dn_r = np.where(dmask, rasterize(shapes_dn, out_shape=(h, w), transform=tfr, fill=0.0, dtype="float32"), NODATA)
        write_tif(f"{work}/year_{res}m.tif", yr_r, tfr, crs, nodata=-9999, dtype="int16")
        write_tif(f"{work}/season_{res}m.tif", sn_r, tfr, crs, nodata=-9999, dtype="int16")
        write_tif(f"{work}/density_{res}m.tif", dn_r, tfr, crs, nodata=NODATA, dtype="float32")

    # 5. Export canonical EPSG:32198 COGs (1m: 5 vars; 10m & 30m: 25 vars)
    print(f"[{zone}] Exporting canonical EPSG:32198 COGs...", flush=True)
    for var in ["dtm", "dsm", "ndsm", "slp", "asp"]:
        to_cog_32198(f"{work}/{var}_1m.tif", f"{pub}/cog_1m/QC3D.{zone}.{var.upper()}.1m.tif", 1)

    all_vars = ["dtm","dsm","ndsm","slp","asp"] + [m.lower() for m in METRIC_NAMES] + ["fbf","year","season","density"]
    for res in (10, 30):
        for var in all_vars:
            is_int = var in ("year", "season")
            to_cog_32198(
                f"{work}/{var}_{res}m.tif",
                f"{pub}/cog_{res}m/QC3D.{zone}.{var.upper()}.{res}m.tif",
                res,
                resampling="nearest" if is_int else "bilinear",
                dtype="Int16" if is_int else "Float32",
                nodata=-9999
            )

    # 6. Render crisp EPSG:3857 RGBA WebP overlays for MapLibre GL!
    print(f"[{zone}] Rendering EPSG:3857 WebP overlays & 20m inspection cube...", flush=True)
    with rasterio.open(f"{work}/dtm_10m.tif") as dsrc:
        d_vals = dsrc.read(1)
        dv = d_vals[d_vals != NODATA]
        dtm_min, dtm_max = float(np.percentile(dv, 1)), float(np.percentile(dv, 99))
    with rasterio.open(f"{work}/year_10m.tif") as ysrc:
        yv = ysrc.read(1); yv = yv[yv > 0]
        yr_min, yr_max = float(yv.min()), float(max(yv.max(), yv.min() + 1))

    layer_specs = [
        ("chm_1m",  f"{work}/ndsm_1m.tif",  "canopy",  0.0, 28.0, 4096, f"{work}/dsm_1m.tif", None),
        ("dtm_1m",  f"{work}/dtm_1m.tif",   "terrain", dtm_min, dtm_max, 4096, f"{work}/dtm_1m.tif", None),
        ("p95_10m", f"{work}/p95_10m.tif",  "canopy",  0.0, 26.0, 2048, f"{work}/dtm_10m.tif", None),
        ("p50_10m", f"{work}/p50_10m.tif",  "canopy",  0.0, 18.0, 2048, f"{work}/dtm_10m.tif", None),
        ("std_10m", f"{work}/std_10m.tif",  "std",     0.0, 8.0,  2048, None, None),
        ("cc6_10m", f"{work}/cc6_10m.tif",  "cover",   0.0, 100.0,2048, f"{work}/dtm_10m.tif", None),
        ("cc4_10m", f"{work}/cc4_10m.tif",  "fuel",    0.0, 40.0, 2048, f"{work}/dtm_10m.tif", None),
        ("cc5_10m", f"{work}/cc5_10m.tif",  "fuel",    0.0, 55.0, 2048, f"{work}/dtm_10m.tif", None),
        ("slp_10m", f"{work}/slp_10m.tif",  "slope",   0.0, 40.0, 2048, None, None),
        ("asp_10m", f"{work}/asp_10m.tif",  "aspect",  0.0, 360.0,2048, None, None),
        ("fbf_10m", f"{work}/fbf_10m.tif",  "bldg",    0.0, 0.5,  2048, None, 0.005),
        ("year_10m",f"{work}/year_10m.tif", "year",    2018.0, 2025.0, 2048, None, 2000),
    ]
    web_layers = {}
    coords_wgs84 = None
    merc_bbox = None
    for lid, spath, lut, lo, hi, mdim, hs_p, amin in layer_specs:
        c, wh, mb = render_webp_3857(spath, f"{pub}/web/{lid}.webp", lut, lo, hi, max_dim=mdim, hillshade_src=hs_p, alpha_min=amin)
        coords_wgs84 = c
        merc_bbox = mb
        web_layers[lid] = {
            "url": f"{R2_BASE}/{zone}/web/{lid}.webp",
            "min": round(lo, 2), "max": round(hi, 2), "lut": lut, "size_px": wh
        }

    # 7. Build compact 20-m EPSG:3857 multi-channel Int16 inspection cube for instant 0-ms click/hover profile!
    inspect_vars = [
        ("DTM",    f"{work}/dtm_10m.tif",  10.0),   # 0.1 m
        ("DSM",    f"{work}/dsm_10m.tif",  10.0),
        ("nDSM",   f"{work}/ndsm_10m.tif", 100.0),  # 0.01 m
        ("SLP",    f"{work}/slp_10m.tif",  10.0),   # 0.1 deg
        ("ASP",    f"{work}/asp_10m.tif",  10.0),
        ("STD",    f"{work}/std_10m.tif",  100.0),
        ("P10",    f"{work}/p10_10m.tif",  100.0),
        ("P25",    f"{work}/p25_10m.tif",  100.0),
        ("P50",    f"{work}/p50_10m.tif",  100.0),
        ("P75",    f"{work}/p75_10m.tif",  100.0),
        ("P90",    f"{work}/p90_10m.tif",  100.0),
        ("P95",    f"{work}/p95_10m.tif",  100.0),
        ("P99",    f"{work}/p99_10m.tif",  100.0),
        ("CC1",    f"{work}/cc1_10m.tif",  10.0),   # 0.1 %
        ("CC2",    f"{work}/cc2_10m.tif",  10.0),
        ("CC3",    f"{work}/cc3_10m.tif",  10.0),
        ("CC4",    f"{work}/cc4_10m.tif",  10.0),
        ("CC5",    f"{work}/cc5_10m.tif",  10.0),
        ("CC6",    f"{work}/cc6_10m.tif",  10.0),
        ("FBF",    f"{work}/fbf_10m.tif",  1000.0), # 0.001 frac
        ("YEAR",   f"{work}/year_10m.tif", 1.0),
        ("SEASON", f"{work}/season_10m.tif", 1.0),
    ]
    x0m, y0m, x1m, y1m = merc_bbox
    # Target ~600 px on longest side (~25-35 m grid in Web Mercator -> ~2-3 MB gzipped!)
    span_x, span_y = x1m - x0m, y1m - y0m
    cell_m = max(span_x, span_y) / 600.0
    iw = int(round(span_x / cell_m))
    ih = int(round(span_y / cell_m))
    itf = from_origin(x0m, y1m, span_x / iw, span_y / ih)
    cube = np.full((len(inspect_vars), ih, iw), -32768, dtype=np.int16)
    for ci, (cname, spath, scale) in enumerate(inspect_vars):
        with rasterio.open(spath) as src:
            dst = np.full((ih, iw), np.nan, dtype=np.float32)
            reproject(
                source=rasterio.band(src, 1), destination=dst,
                src_transform=src.transform, src_crs=src.crs, src_nodata=src.nodata,
                dst_transform=itf, dst_crs="EPSG:3857", dst_nodata=np.nan,
                resampling=Resampling.nearest if cname in ("YEAR","SEASON") else Resampling.bilinear
            )
            ok = np.isfinite(dst)
            q = np.clip(np.round(np.nan_to_num(dst, nan=0.0) * scale), -32767, 32767).astype(np.int16)
            cube[ci] = np.where(ok, q, -32768)

    with gzip.open(f"{pub}/web/inspect.bin.gz", "wb", compresslevel=6) as gz:
        gz.write(cube.tobytes())

    # 8. Write zone web manifest + STAC 1.0.0 Item + QA report
    qa["dtm_range_m"] = [round(dtm_min, 1), round(dtm_max, 1)]
    qa["year_range"] = [int(yr_min), int(yr_max)]
    qa["n_tiles_1km"] = len(tiles_meta)
    qa["n_buildings"] = grid["n_buildings"]
    qa["coordinates_wgs84"] = coords_wgs84
    qa["mercator_bbox"] = [x0m, y0m, x1m, y1m]
    qa["inspect"] = {
        "url": f"{R2_BASE}/{zone}/web/inspect.bin.gz",
        "width": iw, "height": ih, "nodata": -32768,
        "mercator_bbox": [x0m, y0m, x1m, y1m],
        "channels": [{"name": n, "scale": sc} for n, _, sc in inspect_vars]
    }
    qa["web_layers"] = web_layers
    qa["stac_item_url"] = f"{R2_BASE}/{zone}/stac_item.json"
    with open(f"{pub}/qa_report.json", "w") as f:
        json.dump(qa, f, indent=2)

    # STAC 1.0.0 Item listing all 55 COGs!
    w_lon, n_lat = coords_wgs84[0]
    e_lon, s_lat = coords_wgs84[2]
    assets = {}
    for res, vlist in [("1m", ["dtm","dsm","ndsm","slp","asp"]), ("10m", all_vars), ("30m", all_vars)]:
        for v in vlist:
            key = f"{v.upper()}_{res}"
            assets[key] = {
                "href": f"{R2_BASE}/{zone}/cog_{res}/QC3D.{zone}.{v.upper()}.{res}.tif",
                "type": "image/tiff; application=geotiff; profile=cloud-optimized",
                "title": f"{v.upper()} ({res}, EPSG:32198 COG)",
                "roles": ["data"]
            }
    stac_item = {
        "stac_version": "1.0.0",
        "type": "Feature",
        "id": f"qc3d-{zone}-v1",
        "bbox": [w_lon, s_lat, e_lon, n_lat],
        "geometry": {"type": "Polygon", "coordinates": [[[w_lon,s_lat],[e_lon,s_lat],[e_lon,n_lat],[w_lon,n_lat],[w_lon,s_lat]]]},
        "properties": {
            "title": f"Québec LiDAR 3D — {zone.title()} (NASA WERK / ORNL 2523 spec)",
            "datetime": f"{int(yr_max)}-07-01T00:00:00Z",
            "proj:epsg": 32198,
            "qc3d:n_tiles_1km": len(tiles_meta),
            "qc3d:n_buildings": grid["n_buildings"],
            "qc3d:qa": qa["qa_checks"]
        },
        "assets": assets,
        "links": [
            {"rel": "self", "href": f"{R2_BASE}/{zone}/stac_item.json", "type": "application/json"},
            {"rel": "root", "href": f"{R2_BASE}/stac/catalog.json", "type": "application/json"}
        ]
    }
    with open(f"{pub}/stac_item.json", "w") as f:
        json.dump(stac_item, f, indent=2)

    print(f"[{zone}] ALL COGs, WebP overlays, inspection cube & STAC done in {time.time()-t0:.1f}s!", flush=True)


if __name__ == "__main__":
    for z in sys.argv[1:]:
        process_zone(z)
