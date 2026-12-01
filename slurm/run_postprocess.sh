#!/bin/bash
#SBATCH --account=def-ckinnard_cpu
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=16
#SBATCH --mem=64G
#SBATCH --time=01:00:00
#SBATCH --output=logs/slurm_%x_%j.out
#SBATCH --error=logs/slurm_%x_%j.err

set -euo pipefail
ZONE="${1:?Usage: sbatch slurm/run_postprocess.sh <zone> <scene_win_m>}"
WIN="${2:-450}"

cd $SCRATCH/quebec-lidar-3d
module --force purge
module load StdEnv/2026 gcc/15.3.0 pdal/2.10.2 gdal/3.13.3 python/3.14.7
source .venv/bin/activate

python3 pipeline/04_mosaic_cog_stac.py "${ZONE}"
python3 pipeline/05_extract_3d_scenes.py "${ZONE}:${WIN}"
