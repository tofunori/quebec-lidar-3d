#!/bin/bash
#SBATCH --account=def-ckinnard_cpu
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=32
#SBATCH --mem=120G
#SBATCH --time=02:00:00
#SBATCH --output=logs/slurm_%x_%j.out
#SBATCH --error=logs/slurm_%x_%j.err

set -euo pipefail
ZONE="${1:?Usage: sbatch slurm/run_zone_supertiles.sh <zone>}"

export OMP_NUM_THREADS=1
export OPENBLAS_NUM_THREADS=1
export MKL_NUM_THREADS=1
export GDAL_NUM_THREADS=1

cd $SCRATCH/quebec-lidar-3d
module --force purge
module load StdEnv/2026 gcc/15.3.0 pdal/2.10.2 gdal/3.13.3 python/3.14.7
source .venv/bin/activate

echo "=== Running zone=${ZONE} on $(hostname) with ${SLURM_CPUS_PER_TASK} CPUs, SLURM_TMPDIR=${SLURM_TMPDIR} ==="
python3 - << PY
import json, os, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed

zone = "${ZONE}"
manifest_path = f"manifests/{zone}_supertiles.json"
with open(manifest_path) as f:
    groups = json.load(f)

t0 = time.time()
n_workers = min(int(os.environ.get("MAX_WORKERS", os.environ.get("SLURM_CPUS_PER_TASK", "32"))), len(groups))
print(f"Dispatching {len(groups)} super-tiles across {n_workers} workers...", flush=True)

def run_idx(idx):
    cmd = [sys.executable, "pipeline/02_process_supertile.py", zone, manifest_path, str(idx)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"idx={idx} failed:\n{r.stdout}\n{r.stderr}")
    return idx, r.stdout.strip()

ok = 0
with ThreadPoolExecutor(max_workers=n_workers) as ex:
    futs = {ex.submit(run_idx, i): i for i in range(len(groups))}
    for fut in as_completed(futs):
        idx, out = fut.result()
        ok += 1
        print(f"[{ok}/{len(groups)}] {out}", flush=True)

print(f"ALL {ok} super-tiles for {zone} completed in {time.time()-t0:.1f}s!", flush=True)
PY
