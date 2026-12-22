"""Run the learned NeDO update on ROCm. Physics and contacts stay on the CPU.

Warp has no ROCm device, so this mirrors the hybrid Metal optimizer. ROCm builds
of PyTorch use the torch.cuda API. Only torch.version.hip identifies them.
"""
import sys

import numpy as np
from nedo_sim.core.network import History, MIN_LOG_SCALE

HINT = ('Check the AMD driver and the ROCm PyTorch install. On Linux an unlisted consumer GPU may need '
        'HSA_OVERRIDE_GFX_VERSION, such as 10.3.0 for RX 6000 or 11.0.0 for RX 7000.')


def torch_backend(torch) -> str | None:
    """Name the GPU behind torch.cuda. Check HIP first, ROCm also reports CUDA as available."""
    if not torch.cuda.is_available():
        return None
    if getattr(torch.version, 'hip', None):
        return 'rocm'
    return 'cuda' if getattr(torch.version, 'cuda', None) else None


class RocmOptimizer:
    """Replace the optimizer call on one solver, never globally.

    The next input must use the motion after CPU collision projection, so the
    history stays in NumPy with the caller. The CPU can take over at any step.
    """
    def __init__(self, native):
        self.native = native
        self.calls = 0
        self.active = False
        self.state = None
        try:
            import torch
            if torch_backend(torch) != 'rocm':
                raise RuntimeError('This environment has no working ROCm build of PyTorch.')
            self.torch = torch
            self.device = torch.device('cuda')
            self.gpu = f'{torch.cuda.get_device_name(0)} (ROCm)'
            self.active = True
        except (ImportError, OSError, RuntimeError) as error:
            self.disable(error)

    def __getattr__(self, key):
        return getattr(self.native, key)

    @property
    def name(self):
        return f'NeDO ROCm ({self.gpu}) + CPU contacts' if self.active else self.native.name

    def disable(self, error):
        self.active = False
        self.state = None
        print(f'ROCm unavailable, using the CPU network: {error} {HINT}', file=sys.stderr)

    def network_forward(self, network, grad, history, pinned, graph, pinned_u8=None):
        if self.active:
            try:
                result = self.forward(network, grad, history, pinned, graph)
                self.calls += 1
                return result
            except RuntimeError as error: # Includes HIP errors and running out of memory.
                self.disable(error)
        extra = () if pinned_u8 is None else (pinned_u8,)
        return self.native.network_forward(network, grad, history, pinned, graph, *extra)

    def tensor(self, value):
        return self.torch.tensor(value, device=self.device)

    def prepare(self, network, graph):
        weights = {k: self.tensor(v) for k, v in vars(network).items() if isinstance(v, np.ndarray)}
        blocks = [{k: self.tensor(v) for k, v in block.items()} for block in network.blocks]
        links = [self.tensor(a) for a in (graph.neighbors, graph.dst_indices, graph.inv_degree)]
        return network, graph, weights, blocks, links

    def forward(self, network, grad, history, pinned, graph):
        """The same FP32 network as garment_cuda.DeviceNetwork, without Warp or graph capture."""
        torch = self.torch
        F = torch.nn.functional
        with torch.no_grad():
            if self.state is None or self.state[0] is not network or self.state[1] is not graph:
                self.state = self.prepare(network, graph)
            _, _, p, blocks, (neighbors, targets, inv_degree) = self.state
            mask = self.tensor(np.asarray(pinned, bool)[:, None])
            count = max(1, 3 * int(np.count_nonzero(~np.asarray(pinned, bool))))
            raw, previous, delta, log_scale = (self.tensor(np.asarray(a, np.float32)) for a in (
                grad, history.last_gradient, history.last_update, history.log_scale))
            raw = raw.masked_fill(mask, 0.)
            tiny = torch.finfo(torch.float32).tiny
            # Rescale before summing squares so large forces cannot overflow.
            peak = raw.abs().amax()
            scaled = raw / torch.where(peak > 0, peak, 1.)
            mean = scaled.double().square().sum() / count
            rms = (peak * mean.clamp_min(tiny).sqrt().float()).clamp_min(tiny)
            features = torch.cat((raw / rms, previous.masked_fill(mask, 0.) / rms,
                                  delta.masked_fill(mask, 0.) / log_scale.exp().clamp_min(tiny)), dim=1)
            h = F.silu((10. * torch.tanh(.1 * features)) @ p['enc_w0'] + p['enc_b0']) @ p['enc_w2'] + p['enc_b2']
            width = (network.width,)
            for b in blocks:
                norm = F.layer_norm(h, width, b['norm1_w'], b['norm1_b'])
                total = torch.zeros_like(norm).index_add_(0, targets, norm[neighbors])
                h = h + (total * inv_degree) @ b['proj_w'] + b['proj_b']
                norm = F.layer_norm(h, width, b['norm2_w'], b['norm2_b'])
                h = h + F.gelu(norm @ b['mlp_w0'] + b['mlp_b0'], approximate='tanh') @ b['mlp_w2'] + b['mlp_b2']
            norm = F.layer_norm(h, width, p['out_norm_w'], p['out_norm_b'])
            direction = torch.tanh(F.silu(norm @ p['dir_w0'] + p['dir_b0']) @ p['dir_w2'] + p['dir_b2'])
            pooled = F.silu(norm.mean(dim=0, keepdim=True) @ p['scl_w0'] + p['scl_b0'])
            control = 2. * torch.tanh(.5 * (pooled @ p['scl_w2'] + p['scl_b2'])) - 1.
            log_scale = (log_scale + control).clamp_min(MIN_LOG_SCALE)
            # One transfer each way per step. Everything between stays on the GPU.
            packed = torch.cat((direction * log_scale.exp(), raw, log_scale)).cpu().numpy()
        n = len(raw)
        update = packed[:n].copy()
        if not np.isfinite(update).all():
            raise RuntimeError('The GPU returned invalid values.')
        return update, History(packed[n:2*n].copy(), update, packed[2*n:].copy())
