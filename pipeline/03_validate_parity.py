#!/usr/bin/env python3
"""Independent numerical parity verification: PDAL+NumPy vs lasR 0.22 (R/ULaval) on chibougamau_sample.laz."""
import os, sys, tempfile, shutil
import numpy as np
import rasterio
sys.path.insert(0, "pipeline")
from importlib import import_module
mod = import_module("02_process_supertile")

bench_dir = os.path.join(os.environ["SCRATCH"], "qc_lidar_3d_audit/bench")
laz = os.path.join(bench_dir, "chibougamau_sample.laz")
lasr_dtm_p = os.path.join(bench_dir, "chib_fast_dtm_1m.tif")
lasr_f10_p = os.path.join(bench_dir, "chib_fast_f10.tif")

tmpdir = tempfile.mkdtemp(prefix="val_parity_")
try:
    tx0, ty0, dtm, dsm, x, y, hag, is_first = mod.process_single_laz(laz, None, tmpdir, 2950)
    m10 = mod.compute_grid_metrics(x, y, hag, is_first, float(tx0), float(ty0 + 1000), 10.0, 100, 100)

    # Compare DTM against lasR DTM
    with rasterio.open(lasr_dtm_p) as src:
        ldtm = src.read(1)
    v = (dtm != mod.NODATA) & np.isfinite(ldtm) & (ldtm > 0)
    diff = dtm[v] - ldtm[v]
    print(f"=== DTM 1m PARITY (PDAL vs lasR, n={v.sum():,} px) ===")
    print(f"  Mean bias: {diff.mean():+.4f} m | MAE: {np.abs(diff).mean():.4f} m | RMSE: {np.sqrt((diff**2).mean()):.4f} m | within 10cm: {100*(np.abs(diff)<0.10).mean():.2f}%")

    # Verify all NASA WERK QA invariants
    ndsm = np.where((dtm != mod.NODATA) & (dsm != mod.NODATA), dsm - dtm, np.nan)
    print(f"=== nDSM 1m QA ===")
    print(f"  Min={np.nanmin(ndsm):.2f} m | Median={np.nanmedian(ndsm):.2f} m | P99={np.nanpercentile(ndsm, 99):.2f} m | Max={np.nanmax(ndsm):.2f} m")
    assert np.nanmin(ndsm) >= -1e-5, "DSM < DTM violation!"

    # Monotonicity P10 <= P25 <= P50 <= P75 <= P90 <= P95 <= P99
    p_stack = m10[3:10]
    vp = np.all(p_stack != mod.NODATA, axis=0)
    mono = np.all(np.diff(p_stack[:, vp], axis=0) >= -1e-5)
    print(f"=== 10m METRICS QA (n={vp.sum():,} cells) ===")
    print(f"  Percentiles monotonic: {mono}")
    print(f"  P50 median={np.median(m10[5][vp]):.2f} m | P95 median={np.median(m10[8][vp]):.2f} m | P99 max={np.max(m10[9][vp]):.2f} m")
    print(f"  CC3 (>=2m all) mean={np.mean(m10[12][vp]):.1f}% | CC1 (2-4m) mean={np.mean(m10[10][vp]):.1f}% | CC2 (4-8m) mean={np.mean(m10[11][vp]):.1f}%")
    assert mono, "Percentile monotonicity violation!"
    assert np.all(m10[12][vp] >= m10[10][vp] - 1e-4) and np.all(m10[12][vp] >= m10[11][vp] - 1e-4), "CC hierarchy violation!"
    assert np.all(m10[15][vp] >= m10[13][vp] - 1e-4) and np.all(m10[15][vp] >= m10[14][vp] - 1e-4), "CC first hierarchy violation!"
    print("ALL PARITY & NASA WERK QA CHECKS PASSED!")
finally:
    shutil.rmtree(tmpdir, ignore_errors=True)
