#!/bin/bash
#SBATCH --account=def-ckinnard_cpu
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=16
#SBATCH --mem=140G
#SBATCH --time=02:00:00
#SBATCH --output=logs/slurm_%x_%A_%a.out
#SBATCH --error=logs/slurm_%x_%A_%a.err

set -euo pipefail
ZONE="${1:?Usage: sbatch --array=0-3 slurm/run_zone_array.sh <zone> <n_shards>}"
NSHARDS="${2:-4}"
SHARD="${SLURM_ARRAY_TASK_ID:-0}"

export OMP_NUM_THREADS=1
export OPENBLAS_NUM_THREADS=1
export MKL_NUM_THREADS=1
export GDAL_NUM_THREADS=1

cd $SCRATCH/quebec-lidar-3d
module --force purge
module load StdEnv/2026 gcc/15.3.0 pdal/2.10.2 gdal/3.13.3 python/3.14.7
source .venv/bin/activate

python3 - << PY
import json, os, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed

zone = "${ZONE}"
nshards = int("${NSHARDS}")
shard = int("${SHARD}")
manifest_path = f"manifests/{zone}_supertiles.json"
with open(manifest_path) as f:
    groups = json.load(f)

my_idxs = [i for i in range(len(groups)) if i % nshards == shard]
n_workers = min(int(os.environ.get("MAX_WORKERS", "12")), max(1, len(my_idxs)))
print(f"[{zone} shard {shard}/{nshards}] {len(my_idxs)}/{len(groups)} super-tiles across {n_workers} workers on {os.uname().nodename}", flush=True)

t0 = time.time()
def run_idx(idx):
    cmd = [sys.executable, "pipeline/02_process_supertile.py", zone, manifest_path, str(idx)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"idx={idx} failed:\n{r.stdout}\n{r.stderr}")
    return idx, r.stdout.strip()

ok = 0
with ThreadPoolExecutor(max_workers=n_workers) as ex:
    futs = {ex.submit(run_idx, i): i for i in my_idxs}
    for fut in as_completed(futs):
        idx, out = fut.result()
        ok += 1
        print(f"[{ok}/{len(my_idxs)}] {out}", flush=True)

print(f"Shard {shard} completed {ok} super-tiles in {time.time()-t0:.1f}s!", flush=True)
PY
