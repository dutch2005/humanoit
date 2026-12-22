"""AMD detection and voice providers. Needs NumPy only. No GPU, driver or model files."""
import importlib.util
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


amd_gpu = load('amd_gpu', 'cloth-bake/amd_gpu.py')
with patch.dict(sys.modules, onnxruntime=SimpleNamespace()):
    voice = load('voice', 'speech/metahuman.py')


class DetectionTests(unittest.TestCase):
    def test_desktop_radeon_names(self):
        for name, target in {
                'AMD Radeon RX 6700 XT': 'gfx1031', 'AMD Radeon RX 6900 XT': 'gfx1030',
                'AMD Radeon RX 7900 XTX': 'gfx1100', 'AMD Radeon RX 7600': 'gfx1102',
                'AMD Radeon RX 9070 XT': 'gfx1201',
                'AMD Radeon RX 7700S': None, 'AMD Radeon RX 6800M': None, 'AMD Radeon RX 580': None,
                'AMD Radeon(TM) Graphics': None, 'NVIDIA GeForce RTX 4070': None, 'Intel(R) Arc(TM) A770': None}.items():
            self.assertEqual(amd_gpu.radeon_target(name), target, name)

    def test_windows_skips_virtual_and_other_adapters(self):
        with patch.object(amd_gpu, 'adapters', return_value=['Virtual Display Adapter', 'AMD Radeon RX 6700 XT']):
            self.assertEqual(amd_gpu.detect('win32'), 'gfx1031')
        with patch.object(amd_gpu, 'adapters', return_value=['NVIDIA GeForce RTX 4070']):
            self.assertIsNone(amd_gpu.detect('win32'))

    def linux(self, tools, driver=True):
        with (patch.object(amd_gpu.os.path, 'exists', return_value=driver),
              patch.object(amd_gpu, 'output', side_effect=lambda name, *_: tools.get(name, ''))):
            return amd_gpu.detect('linux')

    def test_linux_uses_rocminfo_then_rocm_smi(self):
        self.assertEqual(self.linux({'rocminfo': '  Name:  gfx1031\n'}), 'gfx1031')
        self.assertEqual(self.linux({'rocm-smi': 'GFX Version: GFX90A'}), 'gfx90a')
        self.assertIsNone(self.linux({}))
        self.assertIsNone(self.linux({'rocminfo': 'gfx1031'}, driver=False))

    def test_integrated_graphics_never_trigger_a_download(self):
        self.assertIsNone(self.linux({'rocminfo': 'Name: gfx1036'}))
        self.assertEqual(self.linux({'rocminfo': 'Name: gfx1036\nName: gfx1100'}), 'gfx1100')

    def test_missing_or_failing_tools_are_quiet(self):
        with patch.object(amd_gpu.shutil, 'which', return_value=None):
            self.assertEqual(amd_gpu.output('rocminfo'), '')
        for error in (OSError(), subprocess.CalledProcessError(1, 'rocminfo'), subprocess.TimeoutExpired('rocminfo', 15)):
            with (patch.object(amd_gpu.shutil, 'which', return_value='tool'),
                  patch.object(amd_gpu.subprocess, 'run', side_effect=error)):
                self.assertEqual(amd_gpu.output('rocminfo'), '')

    def test_automatic_setup_finds_cuda_without_nvidia_smi(self):
        def warp(devices):
            return patch.dict(sys.modules, warp=SimpleNamespace(get_cuda_devices=lambda: devices))

        with patch.object(amd_gpu, 'output', return_value=''):
            with warp(['cuda:0']):
                self.assertTrue(amd_gpu.has_cuda())
            with warp([]):
                self.assertFalse(amd_gpu.has_cuda())
            with patch.dict(sys.modules, warp=None):
                self.assertFalse(amd_gpu.has_cuda())
        with patch.object(amd_gpu, 'output', return_value='GPU 0: NVIDIA'):
            self.assertTrue(amd_gpu.has_cuda())

    def test_other_platforms_have_no_rocm(self):
        self.assertIsNone(amd_gpu.detect('darwin'))


class VoiceProviderTests(unittest.TestCase):
    CPU = ['CPUExecutionProvider']

    def test_provider_order_and_filter(self):
        everything = ['MIGraphXExecutionProvider', 'ROCMExecutionProvider', 'DmlExecutionProvider',
                      'CUDAExecutionProvider', *self.CPU]
        choose = voice.execution_providers
        self.assertEqual(choose(everything, 'linux'), ['ROCMExecutionProvider', 'MIGraphXExecutionProvider', *self.CPU])
        self.assertEqual(choose(['ROCMExecutionProvider', *self.CPU], 'linux'), ['ROCMExecutionProvider', *self.CPU])
        self.assertEqual(choose(everything, 'win32'), ['DmlExecutionProvider', *self.CPU])
        for platform in ('linux', 'win32', 'darwin'):
            self.assertEqual(choose(self.CPU, platform), self.CPU)
        # Existing NVIDIA installs keep using the CPU, as before.
        self.assertEqual(choose(['CUDAExecutionProvider', *self.CPU], 'linux'), self.CPU)
        self.assertEqual(choose(everything, 'linux', 'cpu'), self.CPU)
        self.assertEqual(choose(everything, 'win32', ' ROCm '), ['DmlExecutionProvider', *self.CPU])

    def test_failed_provider_repeats_on_cpu(self):
        calls = []

        def run(providers):
            calls.append(providers)
            if len(providers) > 1:
                raise RuntimeError('HIP error')
            return 'done'

        self.assertEqual(voice.with_fallback(run, ['ROCMExecutionProvider', *self.CPU]), 'done')
        self.assertEqual(calls, [['ROCMExecutionProvider', *self.CPU], self.CPU])

    def test_cpu_failure_is_not_hidden(self):
        with self.assertRaisesRegex(ValueError, 'broken'):
            voice.with_fallback(lambda _: (_ for _ in ()).throw(ValueError('broken')), self.CPU)


if __name__ == '__main__':
    unittest.main()
