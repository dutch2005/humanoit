"""Optional FP32 learned update for the Warp CUDA garment backend."""
import numpy as np
import torch
import torch.nn.functional as F
import warp as wp

from garment_portable import Solver


@wp.kernel(enable_backward=False)
def neighbor_mean(values: wp.array2d[float], offsets: wp.array[int],
                  neighbors: wp.array[int], inv_degree: wp.array2d[float],
                  result: wp.array2d[float]):
    # Use NeDO's CSR order (including self-loops). No padding to max valence.
    i, j = wp.tid()
    total = float(0.)
    for k in range(offsets[i], offsets[i+1]):
        total += values[neighbors[k], j]
    result[i, j] = total * inv_degree[i, 0]


class DeviceNetwork:
    """Keep the existing checkpoint, gradient and optimizer history on one stream."""
    def __init__(self, solver):
        net, graph = solver.net, solver.graph
        self.grad = wp.to_torch(solver.grad)
        device = self.grad.device
        self.mask = torch.as_tensor(solver.mask[:, None], device=device)
        self.count = max(1, 3 * int((~solver.mask).sum()))
        self.previous = torch.zeros_like(self.grad)
        self.delta = torch.zeros_like(self.grad)
        self.log_scale = torch.as_tensor(solver.history.log_scale, device=device)
        self.width = net.width
        self.weights = {k: torch.as_tensor(v, device=device) for k, v in vars(net).items()
                        if isinstance(v, np.ndarray)}
        self.blocks = [{k: torch.as_tensor(v, device=device) for k, v in block.items()}
                       for block in net.blocks]
        self.adjacency = [wp.array(a) for a in (graph.row_ptr, graph.neighbors, graph.inv_degree)]

    def update(self):
        p = self.weights
        raw = self.grad.masked_fill(self.mask, 0.)
        # As in the native network, rescale before summing squares in FP64.
        peak = raw.abs().amax()
        tiny = torch.finfo(torch.float32).tiny
        scaled = raw / torch.where(peak > 0, peak, 1.)
        m2 = scaled.double().square().sum() / self.count
        rms = (peak * m2.clamp_min(tiny).sqrt().float()).clamp_min(tiny)
        history = self.delta.masked_fill(self.mask, 0.) / self.log_scale.exp().clamp_min(tiny)
        features = torch.cat((raw / rms, self.previous / rms, history), dim=1)
        features = 10. * torch.tanh(.1 * features)
        h = F.silu(features @ p['enc_w0'] + p['enc_b0']) @ p['enc_w2'] + p['enc_b2']
        for b in self.blocks:
            norm = F.layer_norm(h, (self.width,), b['norm1_w'], b['norm1_b'])
            mean = torch.empty_like(norm)
            wp.launch(neighbor_mean, tuple(norm.shape),
                      inputs=[wp.from_torch(norm), *self.adjacency, wp.from_torch(mean)])
            h = h + mean @ b['proj_w'] + b['proj_b']
            norm = F.layer_norm(h, (self.width,), b['norm2_w'], b['norm2_b'])
            expanded = F.gelu(norm @ b['mlp_w0'] + b['mlp_b0'], approximate='tanh')
            h = h + expanded @ b['mlp_w2'] + b['mlp_b2']

        norm = F.layer_norm(h, (self.width,), p['out_norm_w'], p['out_norm_b'])
        hidden = F.silu(norm @ p['dir_w0'] + p['dir_b0'])
        direction = torch.tanh(hidden @ p['dir_w2'] + p['dir_b2'])
        pooled = F.silu(norm.mean(dim=0, keepdim=True) @ p['scl_w0'] + p['scl_b0'])
        control = 2. * torch.tanh(.5 * (pooled @ p['scl_w2'] + p['scl_b2'])) - 1.
        self.log_scale.copy_((self.log_scale + control).clamp_min(-20.))
        self.previous.copy_(raw)
        return (direction * self.log_scale.exp()).masked_fill(self.mask, 0.)


class CudaSolver(Solver):
    def __init__(self, *args):
        if not torch.cuda.is_available() or getattr(torch.version, 'hip', None) or torch.get_float32_matmul_precision() != 'highest':
            raise RuntimeError('Requires CUDA PyTorch with IEEE FP32 matmul')
        super().__init__(*args)
        self.stream = wp.stream_to_torch()
        self.previous = wp.empty_like(self.grad)
        self.inertial = wp.empty_like(self.grad)
        self.previous_body = wp.empty_like(self.body)
        self.points = wp.empty_like(self.grad)
        self.proposed = wp.empty_like(self.grad)
        self.counts = wp.zeros(2, dtype=int)
        self.recording = None
        self.initial = self.forces = None
        with torch.cuda.stream(self.stream):
            self.network = DeviceNetwork(self)
            self.x, self.y = wp.to_torch(self.points), wp.to_torch(self.proposed)
            self.flag = torch.empty(1, dtype=torch.int32, pin_memory=True)
            self.refresh_gpu = wp.to_torch(self.refresh)
            self.needs_refresh = self.flag.numpy()

    def detect(self, x):
        # Keep the reference address fixed. A growing pair list replaces
        # buffers, so invalidate the replay before it can use old addresses.
        vt, ee = self.vt.buffers, self.ee.buffers
        super().detect(x)
        if vt is not self.vt.buffers or ee is not self.ee.buffers:
            self.recording = self.initial = None
        wp.copy(self.counts, self.vt.count, count=1)
        wp.copy(self.counts, self.ee.count, dest_offset=1, count=1)

    def initial_projection(self):
        self.body_planes(self.previous, self.previous_body)
        wp.copy(self.points, self.inertial)
        self.project_device(self.previous, self.points, self.counts)
        self.flag.copy_(self.refresh_gpu, non_blocking=True)

    def update_and_project(self):
        torch.add(self.x, self.network.update(), out=self.y)
        self.project_device(self.points, self.proposed, self.counts)
        # History stores the accepted displacement, not the proposed one.
        torch.sub(self.y, self.x, out=self.network.delta)
        self.x.copy_(self.y)
        self.flag.copy_(self.refresh_gpu, non_blocking=True)

    def capture(self):
        # The first step ran eagerly to load kernels. Only the projections
        # depend on pair buffer addresses. Torch owns the graph with temporaries.
        if self.forces is None:
            with wp.ScopedCapture(force_module_load=False) as forces:
                self.base_gradient(self.points, self.inertial, self.previous)
            self.forces = forces.graph
        with wp.ScopedCapture(force_module_load=False) as initial:
            self.initial_projection()
        self.initial = initial.graph
        graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(graph, stream=self.stream, capture_error_mode='thread_local'):
            with wp.ScopedCapture(external=True, force_module_load=False):
                self.update_and_project()
        self.recording = graph

    def check_contacts(self):
        self.stream.synchronize()
        if self.needs_refresh[0]:
            self.detect(self.points)

    @torch.no_grad()
    def advance(self, prev, body, next_body, inertia, iterations):
        with torch.cuda.stream(self.stream):
            self.previous.assign(prev)
            self.inertial.assign(inertia)
            self.previous_body.assign(body)
            self.body.assign(next_body)
            self.mesh.refit()
            if self.reference is None:
                self.detect(self.previous)
            if self.initial is None:
                self.initial_projection()
            else:
                wp.capture_launch(self.initial)
            self.check_contacts()
            for _ in range(iterations):
                if self.forces is None:
                    self.base_gradient(self.points, self.inertial, self.previous)
                else:
                    wp.capture_launch(self.forces)
                # Launch the unmodified contact kernels for the current rows.
                self.contact_gradient(self.points, self.previous)
                if self.recording is None:
                    self.update_and_project()
                    self.capture()
                else:
                    self.recording.replay()
                self.check_contacts()
            return self.points.numpy()
