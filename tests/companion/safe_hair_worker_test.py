"""Run with Companion's hair venv. Set HUMANOIT_SAFE_HAIR_HOME for a real probe."""
import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import torch

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/hair-studio/safe-hair.py'
SPEC = importlib.util.spec_from_file_location('hair_worker', SCRIPT)
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)
HOME = os.environ.get('HUMANOIT_SAFE_HAIR_HOME')
PORTRAIT = os.environ.get('HUMANOIT_SAFE_HAIR_TEST_PORTRAIT')


class SafeHairWorkerTests(unittest.TestCase):
    def test_device_selection(self):
        def available(value):
            return SimpleNamespace(is_available=lambda: value)

        for cuda, metal, expected in ((True, False, 'cuda'), (False, True, 'mps'), (False, False, 'cpu')):
            runtime = SimpleNamespace(cuda=available(cuda), backends=SimpleNamespace(mps=available(metal)))
            with patch.object(worker.platform, 'machine', return_value='arm64'):
                self.assertEqual(worker.device_for(runtime, False), expected)
                self.assertEqual(worker.device_for(runtime, True), 'cpu')
            with patch.object(worker.platform, 'machine', return_value='x86_64'):
                self.assertEqual(worker.device_for(runtime, False), 'cuda' if cuda else 'cpu')

    def test_rocm_has_its_own_name_and_repeats_a_failed_job_on_the_cpu(self):
        def runtime(hip):
            return SimpleNamespace(version=SimpleNamespace(hip=hip), cuda=SimpleNamespace(empty_cache=lambda: None))

        self.assertEqual(worker.backend_of(runtime('7.14'), 'cuda'), 'rocm')
        self.assertEqual(worker.backend_of(runtime(None), 'cuda'), 'cuda')
        self.assertEqual(worker.backend_of(runtime('7.14'), 'cpu'), 'cpu')
        self.assertEqual(worker.backend_of(runtime(None), 'mps'), 'metal')

        def solve(device):
            if device != 'cpu':
                raise torch.OutOfMemoryError('HIP out of memory')
            return device

        with patch.object(worker, 'report') as report:
            self.assertEqual(worker.with_cpu_fallback(runtime('7.14'), 'cuda', solve), 'cpu')
            report.assert_called_once()
            # NVIDIA errors surface exactly as before.
            with self.assertRaises(torch.OutOfMemoryError):
                worker.with_cpu_fallback(runtime(None), 'cuda', solve)

    def test_bounded_refinement_distances_and_gradients_match_full_matrix(self):
        for device in ['cpu'] + (['cuda'] if torch.cuda.is_available() else []):
            with self.subTest(device=device):
                generator = torch.Generator().manual_seed(42)
                targets = torch.randn(515, 2, generator=generator, dtype=torch.float64).to(device)
                strands = torch.randn(701, 2, generator=generator, dtype=torch.float64).to(device).requires_grad_()
                baseline = torch.cdist(targets, strands).min(1).values
                result = worker.nearest_distance(targets, strands).min(1).values
                torch.testing.assert_close(result, baseline)
                torch.testing.assert_close(torch.autograd.grad(result.sum(), strands),
                                           torch.autograd.grad(baseline.sum(), strands))

    def test_fiber_identity_and_binary_layout(self):
        points = np.arange(2 * 48 * 3, dtype=np.float32).reshape(2, 48, 3)
        with tempfile.TemporaryDirectory() as work, patch.object(worker, 'report') as report:
            path = Path(work) / 'strands.bin'
            with self.assertRaises(SystemExit):
                worker.export(Path(work), points, np.array([2, 2]), 'abcdef', -120.)
            self.assertFalse(path.exists())
            worker.export(Path(work), points, np.array([2, 8]), 'abcdef', -120.)
            report.assert_called_with('export', 'Preparing the strands', edge=-120.)
            self.assertEqual(path.read_bytes(), struct.pack('<6I', 2, 48, 0xabcdef, 0x31464853, 2, 8)
                             + points.astype('<f4').tobytes())

    def run_worker(self, home, *args, portrait=None):
        with tempfile.TemporaryDirectory() as work:
            if portrait:
                (Path(work) / 'portrait').write_bytes(Path(portrait).read_bytes())
            job = subprocess.run([sys.executable, '-IBu', SCRIPT, *args, Path(home).resolve()],
                                 cwd=work, text=True, capture_output=True, timeout=1200)
            path = Path(work) / 'strands.bin'
            return job, [json.loads(line) for line in job.stdout.splitlines()], path.read_bytes() if path.exists() else None

    @unittest.skipUnless(HOME, 'Set HUMANOIT_SAFE_HAIR_HOME to an installed runtime')
    def test_installed_runtime_probe(self):
        job, messages, data = self.run_worker(HOME, '--probe')
        self.assertEqual(job.returncode, 0, job.stderr)
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0]['stage'], 'ready')
        expected = worker.device_for(torch, False)
        self.assertEqual(messages[0]['backend'], worker.backend_of(torch, expected))
        self.assertIsNone(data)

    @unittest.skipUnless(HOME and PORTRAIT, 'Set HUMANOIT_SAFE_HAIR_TEST_PORTRAIT to a local portrait')
    def test_full_portrait(self):
        job, messages, data = self.run_worker(HOME, portrait=PORTRAIT)
        self.assertEqual(job.returncode, 0, job.stderr)
        self.assertEqual(messages[-1]['stage'], 'export')
        iterations = [event['iteration'] for event in messages if event['stage'] == 'fit']
        self.assertEqual(iterations, sorted(iterations))
        self.assertEqual((iterations[0], iterations[-1]), (0, 500))
        n, t, _, magic = struct.unpack_from('<4I', data)
        self.assertEqual(magic, 0x31464853)
        self.assertIn(t, (48, 64))
        self.assertTrue(0 < n <= 32768)
        ids = np.frombuffer(data, '<u4', n, offset=16)
        self.assertEqual(len(np.unique(ids)), n)
        self.assertTrue(np.isfinite(np.frombuffer(data, '<f4', offset=16 + 4 * n).reshape(n, t, 3)).all())


if __name__ == '__main__':
    unittest.main()
