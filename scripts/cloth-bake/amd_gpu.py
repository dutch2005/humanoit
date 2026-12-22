"""Print the LLVM target of a dedicated AMD GPU with a ROCm PyTorch build, or nothing."""
import contextlib
import os
import re
import shutil
import subprocess
import sys

# Integrated GPUs are left out on purpose. Many NVIDIA PCs have one in the CPU.
TARGETS = {'gfx1030', 'gfx1031', 'gfx1032', 'gfx1034', 'gfx1100', 'gfx1101', 'gfx1102',
           'gfx1200', 'gfx1201', 'gfx908', 'gfx90a', 'gfx942', 'gfx950'}
# Desktop Radeon models. Some mobile parts reuse a number with a different chip.
RADEON = {'6400': 'gfx1034', '6500': 'gfx1034', '6600': 'gfx1032', '6650': 'gfx1032',
          '6700': 'gfx1031', '6750': 'gfx1031', '6800': 'gfx1030', '6900': 'gfx1030',
          '6950': 'gfx1030', '7600': 'gfx1102', '7700': 'gfx1101', '7800': 'gfx1101',
          '7900': 'gfx1100', '9060': 'gfx1200', '9070': 'gfx1201'}


def output(*command: str) -> str:
    """Return the text of a system tool, or an empty string if it is missing or fails."""
    if not shutil.which(command[0]):
        return ''
    try:
        return subprocess.run(command, capture_output=True, text=True, timeout=15, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return ''


def adapters() -> list[str]:
    """Read display adapter names from the Windows registry."""
    import winreg
    names = []
    path = r'SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path) as group:
        for index in range(winreg.QueryInfoKey(group)[0]):
            try:
                with winreg.OpenKey(group, winreg.EnumKey(group, index)) as device:
                    names.append(winreg.QueryValueEx(device, 'DriverDesc')[0])
            except OSError:
                continue
    return names


def radeon_target(name: str) -> str | None:
    model = re.search(r'\bRadeon RX (\d{4})\b', name)
    return RADEON.get(model[1]) if model else None


def windows_target() -> str | None:
    return next(filter(None, map(radeon_target, adapters())), None)


def linux_target() -> str | None:
    if not os.path.exists('/dev/kfd'):
        return None
    for command in (('rocminfo',), ('rocm-smi', '--showhw')):
        for target in re.findall(r'\bgfx[0-9a-f]{3,4}\b', output(*command).lower()):
            if target in TARGETS:
                return target
    return None


def detect(platform: str = sys.platform) -> str | None:
    if platform == 'win32':
        return windows_target()
    return linux_target() if platform.startswith('linux') else None


def has_cuda() -> bool:
    """Ask the driver tool, then Warp, which setup has already installed."""
    if output('nvidia-smi', '-L').strip():
        return True
    try:
        with contextlib.redirect_stdout(sys.stderr):
            import warp
            return bool(warp.get_cuda_devices())
    except Exception: # A broken Warp install must not hide the AMD GPU.
        return False


if __name__ == '__main__':
    # Automatic setup keeps the existing CUDA path on a computer with both vendors.
    if '--auto' not in sys.argv or not has_cuda():
        print(detect() or '')
