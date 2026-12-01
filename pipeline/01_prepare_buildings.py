#!/usr/bin/env python3
"""Clip Referentiel quebecois sur les batiments to each pilot zone, buffer by 1 m,
and rasterize 1-m binary mask + 10-m and 30-m Building Fraction Rasters (FBF)."""
import json, os, sqlite3, sys, time
import numpy as np
import geopandas as gpd
import rasterio
from rasterio.features import rasterize
from rasterio.transform import from_origin
from pyproj import CRS, Transformer

def prepare_zone(zone: str, gpkg_path: str, manifests_dir: str, out_dir: str):
    t0 = time.time()
    with open(os.path.join(manifests_dir, f"{zone}_tiles.json")) as f:
        tiles = json.load(f)
    epsg = int(tiles[0]["epsg"])
    tr = Transformer.from_crs("EPSG:4617", f"EPSG:{epsg}", always_xy=True)
    xs, ys = [], []
    for t in tiles:
        for lon in (t["minx"], t["maxx"]):
            for lat in (t["miny"], t["maxy"]):
                x, y = tr.transform(lon, lat)
                xs.append(x); ys.append(y)
    # Snap outward to 3000 m super-tile grid so 1m, 10m, 30m align with zero seams
    minx30 = int(np.floor(min(xs) / 3000.0) * 3000)
    miny30 = int(np.floor(min(ys) / 3000.0) * 3000)
    maxx30 = int(np.ceil(max(xs) / 3000.0) * 3000)
    maxy30 = int(np.ceil(max(ys) / 3000.0) * 3000)

    w = min(t["minx"] for t in tiles) - 0.03
    s = min(t["miny"] for t in tiles) - 0.03
    e = max(t["maxx"] for t in tiles) + 0.03
    n = max(t["maxy"] for t in tiles) + 0.03

    con = sqlite3.connect(gpkg_path)
    layer, srs_id = con.execute("SELECT table_name, srs_id FROM gpkg_contents LIMIT 1").fetchone()
    wkt = con.execute("SELECT definition FROM gpkg_spatial_ref_sys WHERE srs_id = ?", (srs_id,)).fetchone()[0]
    con.close()
    src_crs = CRS.from_wkt(wkt)
    tr_b = Transformer.from_crs("EPSG:4617", src_crs, always_xy=True)
    bx0, by0 = tr_b.transform(w, s)
    bx1, by1 = tr_b.transform(e, n)
    bbox = (min(bx0, bx1), min(by0, by1), max(bx0, bx1), max(by0, by1))

    gdf = gpd.read_file(gpkg_path, layer=layer, bbox=bbox)
    print(f"[{zone}] Loaded {len(gdf):,} buildings from {layer} in {time.time()-t0:.1f}s", flush=True)

    os.makedirs(out_dir, exist_ok=True)
    w1, h1 = maxx30 - minx30, maxy30 - miny30
    transform_1m = from_origin(minx30, maxy30, 1.0, 1.0)

    if len(gdf) > 0:
        gdf = gdf.to_crs(f"EPSG:{epsg}")
        geoms = [geom for geom in gdf.geometry if geom is not None and not geom.is_empty]
        bldg_raw = rasterize(
            [(g, 1) for g in geoms],
            out_shape=(h1, w1), transform=transform_1m, fill=0, dtype="uint8", all_touched=False
        )
        bldg_buf = rasterize(
            [(g.buffer(1.0), 1) for g in geoms],
            out_shape=(h1, w1), transform=transform_1m, fill=0, dtype="uint8", all_touched=True
        )
    else:
        bldg_raw = np.zeros((h1, w1), dtype="uint8")
        bldg_buf = np.zeros((h1, w1), dtype="uint8")

    profile1 = dict(driver="GTiff", height=h1, width=w1, count=1, dtype="uint8",
                    crs=f"EPSG:{epsg}", transform=transform_1m, tiled=True, compress="DEFLATE", nodata=255)
    with rasterio.open(os.path.join(out_dir, f"{zone}_bldg_buf1m.tif"), "w", **profile1) as dst:
        dst.write(bldg_buf, 1)

    for res in (10, 30):
        hr, wr = h1 // res, w1 // res
        fbf = bldg_raw[:hr*res, :wr*res].reshape(hr, res, wr, res).mean(axis=(1, 3)).astype("float32")
        prof = dict(driver="GTiff", height=hr, width=wr, count=1, dtype="float32",
                    crs=f"EPSG:{epsg}", transform=from_origin(minx30, maxy30, float(res), float(res)),
                    tiled=True, compress="DEFLATE", nodata=-9999.0)
        with rasterio.open(os.path.join(out_dir, f"{zone}_fbf_{res}m.tif"), "w", **prof) as dst:
            dst.write(fbf, 1)

    area_km2 = float(bldg_raw.sum() / 1e6)
    meta = dict(zone=zone, epsg=epsg, minx30=minx30, miny30=miny30, maxx30=maxx30, maxy30=maxy30,
                n_buildings=int(len(gdf)), bldg_area_km2=area_km2)
    with open(os.path.join(out_dir, f"{zone}_grid.json"), "w") as f:
        json.dump(meta, f, indent=2)
    print(f"[{zone}] Done in {time.time()-t0:.1f}s | grid={w1}x{h1} m | buildings={len(gdf):,} ({area_km2:.3f} km2)", flush=True)

if __name__ == "__main__":
    gpkg = sys.argv[1]
    for z in sys.argv[2:]:
        prepare_zone(z, gpkg, "manifests", f"outputs/{z}/ref")
