"""ROCm cloth checks. Use the same venv and PYTHONPATH as garment_portable_test, plus any PyTorch.

Most checks mock the AMD driver and run the network on the CPU. The last class needs a ROCm GPU.
"""
import contextlib
import io
import json
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import torch

from garment_portable_test import command, fixture
from nedo_sim.core import LearnedOptimizer, MeshGraph, load_weights
from nedo_sim.core.native_bridge import get_native_backend
import rocm_optimizer
from rocm_optimizer import RocmOptimizer, torch_backend

ROCM = torch_backend(torch) == 'rocm'


def fake(available=True, hip=None, cuda=None):
    return SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: available),
                           version=SimpleNamespace(hip=hip, cuda=cuda))


def cpu_optimizer(native):
    """The real network code on the CPU device, with only the driver mocked."""
    with (patch.object(rocm_optimizer, 'torch_backend', return_value='rocm'),
          patch.object(torch.cuda, 'get_device_name', return_value='AMD Test GPU')):
        optimizer = RocmOptimizer(native)
    optimizer.device = torch.device('cpu')
    return optimizer


class OptimizerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.native = get_native_backend()
        cls.net = LearnedOptimizer(*load_weights())
        side = 12
        grid = np.arange(side * side).reshape(side, side)
        edges = np.concatenate([np.stack([grid[:, :-1], grid[:, 1:]], -1).reshape(-1, 2),
                                np.stack([grid[:-1], grid[1:]], -1).reshape(-1, 2)])
        cls.n = side * side
        cls.graph = MeshGraph.build(edges, cls.n)
        cls.pinned = np.arange(cls.n) < side

    def test_hip_is_never_reported_as_cuda(self):
        self.assertEqual(torch_backend(fake(hip='7.14', cuda=None)), 'rocm')
        self.assertEqual(torch_backend(fake(hip='7.14', cuda='12.8')), 'rocm')
        self.assertEqual(torch_backend(fake(cuda='12.8')), 'cuda')
        self.assertIsNone(torch_backend(fake(available=False, hip='7.14')))
        self.assertIsNone(torch_backend(fake()))

    def test_network_matches_the_native_solver_over_several_steps(self):
        optimizer = cpu_optimizer(self.native)
        rng = np.random.default_rng(3)
        expected = actual = self.net.initial_history(self.n)
        for scale in (1., 1e-3, 1e12, 0.):
            grad = (rng.normal(size=(self.n, 3)) * scale).astype(np.float32)
            want, expected = self.native.network_forward(self.net, grad, expected, self.pinned, self.graph)
            got, actual = optimizer.network_forward(self.net, grad, actual, self.pinned, self.graph)
            np.testing.assert_allclose(got[~self.pinned], want[~self.pinned], rtol=2e-3, atol=1e-7)
            np.testing.assert_allclose(actual.log_scale, expected.log_scale, atol=1e-4)
            np.testing.assert_array_equal(actual.last_gradient, expected.last_gradient)
        self.assertEqual(optimizer.calls, 4)
        self.assertIn('ROCm (AMD Test GPU)'.split()[0], optimizer.name)

    def test_gpu_failure_continues_on_the_cpu_from_the_same_history(self):
        optimizer = cpu_optimizer(self.native)
        grad = np.ones((self.n, 3), np.float32)
        _, history = optimizer.network_forward(self.net, grad, self.net.initial_history(self.n), self.pinned, self.graph)
        log = io.StringIO()
        with patch.object(optimizer, 'forward', side_effect=RuntimeError('HIP out of memory')), contextlib.redirect_stderr(log):
            got, _ = optimizer.network_forward(self.net, grad, history, self.pinned, self.graph)
        want, _ = self.native.network_forward(self.net, grad, history, self.pinned, self.graph)
        np.testing.assert_array_equal(got, want)
        self.assertFalse(optimizer.active)
        self.assertEqual(optimizer.name, self.native.name)
        self.assertRegex(log.getvalue(), r'^ROCm unavailable, .*HIP out of memory.*HSA_OVERRIDE_GFX_VERSION')

    def test_missing_or_non_amd_torch_uses_the_cpu(self):
        for module in (None, fake(cuda='12.8'), fake(available=False, hip='7.14')):
            with patch.dict(sys.modules, torch=module), contextlib.redirect_stderr(io.StringIO()):
                optimizer = RocmOptimizer(self.native)
            self.assertFalse(optimizer.active)
            _, history = optimizer.network_forward(self.net, np.ones((self.n, 3), np.float32),
                                                   self.net.initial_history(self.n), self.pinned, self.graph)
            self.assertTrue(np.isfinite(history.last_update).all())


@unittest.skipIf(ROCM, 'Covers computers without a ROCm GPU')
class UnavailableTests(unittest.TestCase):
    def test_probe_fails_but_a_job_finishes_on_the_cpu(self):
        result = command('--backend', 'rocm', '--probe')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        result = command('--backend', 'rocm', data=fixture(1))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout.splitlines()[-1])['stats']['backend'], 'cpu')


@unittest.skipUnless(ROCM, 'Needs an AMD GPU and ROCm PyTorch')
class RocmTests(unittest.TestCase):
    def test_probe_still_and_dynamic(self):
        for count in (0, 1, 50):
            data = fixture(count) if count else None
            result = command('--backend', 'rocm', *([] if data else ['--probe']), data=data)
            self.assertEqual(result.returncode, 0, result.stderr)
            reply = json.loads(result.stdout.splitlines()[-1])
            reply = reply.get('stats', reply)
            self.assertEqual(reply['backend'], 'rocm', result.stderr)
            self.assertIn('ROCm', reply['device'])


if __name__ == '__main__':
    unittest.main()
