#!/bin/sh
# The source tree contains the Python modules and verified NeDO checkpoint.
# pip builds only the native accelerator from the same pinned checkout.
set -eu
scripts=$(CDPATH='' cd "$(dirname "$0")" && pwd)
. "$scripts/paths.sh"
backend=${HUMANOIT_BACKEND:-auto}
while [ $# -gt 0 ]; do
  case $1 in
    --backend=*) backend=${1#*=}; shift ;;
    --backend) backend=${2:-}; shift; [ $# -eq 0 ] || shift ;;
    *) echo 'Usage: setup.sh [--backend auto|metal|cuda|rocm|cpu]' >&2; exit 2 ;;
  esac
done
case $backend in auto|metal|cuda|rocm|cpu) ;; *) echo 'Choose auto, metal, cuda, rocm or cpu.' >&2; exit 2 ;; esac
machine=$(uname -s)-$(uname -m)
export NEDO_PATH="$root/source" PYTHONNOUSERSITE=1
rev=50feb2ca5fa6e9c20010ca0a78c32f7b3c757720
mkdir -p "$root"
if [ ! -e "$root/source" ]; then
  git clone --no-local "${NEDO_REPO:-https://github.com/Ni-zav/nedo-blender.git}" "$root/source"
  git -C "$root/source" checkout --detach "$rev"
fi
test "$(git -C "$root/source" rev-parse HEAD)" = "$rev" && git -C "$root/source" diff --quiet HEAD -- ||
  { echo 'Unexpected or modified NeDO checkout. Your files were left in place.' >&2; exit 1; }
if [ ! -x "$root/venv/bin/python" ]; then uv venv --python 3.12 "$root/venv"; fi
uv pip install --python "$root/venv/bin/python" numpy==2.5.5 scipy==1.18.1 "$root/source"
PYTHONPATH="$root/source" "$root/venv/bin/python" -B "$scripts/solve.py" --probe
echo
if [ "$machine" = Darwin-x86_64 ]; then
  echo 'Tailored cloth installed. Pattern baking requires Warp, unavailable on Intel Macs.'
  exit 0
fi

metal_rev=6322482fb651c9f0c5016c982587b8d3acc442a2
if [ ! -e "$root/metal" ]; then
  git clone https://github.com/eDeveloperOZ/NeDO-Metal.git "$root/metal"
  git -C "$root/metal" checkout --detach "$metal_rev"
fi
test "$(git -C "$root/metal" rev-parse HEAD)" = "$metal_rev" && git -C "$root/metal" diff --quiet HEAD -- ||
  { echo 'Unexpected or modified NeDO-Metal checkout. Your files were left in place.' >&2; exit 1; }
uv pip install --python "$root/venv/bin/python" warp-lang==1.18.0
# Test the solver Companion will use for this choice.
case $machine-$backend in *-cpu|*-rocm|Darwin-*-cuda|Linux-*-metal) portable=cpu ;; *) portable= ;; esac
if [ -n "$portable" ]; then
  set -- --backend cpu
elif [ "$machine" = Darwin-arm64 ]; then
  if (cd "$root/metal" && uv sync --locked --python 3.12 --extra garments) &&
      PYTHONPATH='' "$root/metal/.venv/bin/python" -B "$scripts/garment.py" --probe --backend metal; then
    exit 0
  fi
  echo 'Metal unavailable. Checking the portable solver.' >&2
  set -- --backend cpu
else
  set --
fi
PYTHONPATH="$root/source:$root/metal/src" "$root/venv/bin/python" -B "$scripts/garment.py" --probe "$@"
echo

# The CPU solver works at this point. A ROCm problem never undoes that.
case $machine-$backend in Linux-x86_64-auto) auto=--auto ;; Linux-x86_64-rocm) auto= ;; *) exit 0 ;; esac
gpu=$("$root/venv/bin/python" -B "$scripts/amd_gpu.py" $auto) || gpu=
# An explicit choice also covers GPUs that need HSA_OVERRIDE_GFX_VERSION.
if [ -z "$gpu" ] && [ "$backend" = auto ]; then exit 0; fi
echo "Installing PyTorch for AMD ROCm (${gpu:-unlisted GPU}). This is a download of several GB."
rocm_torch=2.15.0+rocm7.14 # The full version also replaces a CUDA or CPU build.
if uv pip install --python "$root/venv/bin/python" --index-url https://download.pytorch.org/whl/rocm7.14 "torch==$rocm_torch" &&
    PYTHONPATH="$root/source:$root/metal/src" "$root/venv/bin/python" -B "$scripts/garment.py" --probe --backend rocm &&
    PYTHONPATH="$root/source" "$root/venv/bin/python" -B "$scripts/solve.py" --probe --rocm-optimizer; then
  echo
  echo 'Cloth baking is ready on ROCm + CPU.'
else
  echo 'ROCm is unavailable, cloth baking uses the CPU. Check the AMD driver and access to /dev/kfd.' >&2
  echo 'An unlisted consumer GPU may need HSA_OVERRIDE_GFX_VERSION, such as 10.3.0 for RX 6000.' >&2
fi
