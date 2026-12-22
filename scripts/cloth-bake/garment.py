"""Humanoit pattern garments. Pinned, sewn meshes share one NeDO contact scene."""
import argparse
import base64
import contextlib
import importlib.util
import json
import sys
import time

import numpy as np

HZ = 300  # Both NeDO garment backends use a fixed 1/300 s timestep.
ITERATIONS = 5
STRIDE = HZ // 10


def send(**message):
    print(json.dumps(message, allow_nan=False), file=sys.__stdout__, flush=True)


def xyz(encoded):
    data = np.frombuffer(base64.b64decode(encoded, validate=True), dtype='<f4').reshape(-1, 3)
    if not len(data) or not np.isfinite(data).all() or np.abs(data).max() > 20:
        raise ValueError('Invalid garment or body coordinates')
    return data


def indices(values, size):
    result = np.asarray(values, dtype=np.int64)
    if result.size and (result.min() < 0 or result.max() >= size):
        raise ValueError('Out of range triangle or pin')
    return result.astype(np.int32)


def mesh(values, positions):
    faces = indices(values, len(positions)).reshape(-1, 3)
    if not len(faces):
        raise ValueError('Empty collision surface')
    return faces


def constraints(data, size):
    """Validate welded indices and SI coefficients before any device gather."""
    def rows(name, cols):
        values = np.asarray(data.get(name, []), np.float32)
        if not values.size:
            return None
        if (values.ndim != 2 or values.shape[1] != cols + 2 or len(values) > 3*size
                or not np.isfinite(values).all()):
            raise ValueError('Invalid pleat constraints')
        ids = values[:, :cols]
        if (ids.min() < 0 or ids.max() >= size or np.any(ids != np.floor(ids))
                or np.any(np.diff(np.sort(ids, axis=1), axis=1) == 0)):
            raise ValueError('Invalid pleat vertices')
        return values

    folds, tacks = rows('folds', 4), rows('tacks', 2)
    if folds is not None and (np.abs(folds[:, 4]).max() > np.pi or
                              folds[:, 5].min() < 0 or folds[:, 5].max() > 1):
        raise ValueError('Invalid crease angle or strength')
    if tacks is not None and (tacks[:, 2].min() <= 0 or tacks[:, 2].max() > 10 or
                              tacks[:, 3].min() < 0 or tacks[:, 3].max() > 12):
        raise ValueError('Invalid stitch length or stiffness')
    return folds, tacks


def pleat_gradient(x, folds, tacks):
    """Build incident lists once. One Metal pass gathers the analytic gradient
    per vertex without atomics or extra host synchronisation during a step."""
    import mlx.core as mx

    ids, params, vertices, corners = [], [], [], []
    if folds is not None:
        ids.append(folds[:, :4].astype(np.int32))
        edge = x[ids[0][:, 2]] - x[ids[0][:, 3]]
        # Added torsional stiffness scales with actual crease length.
        rigidity = .006 * folds[:, 5]**2 * np.linalg.norm(edge, axis=1)
        params.append(np.column_stack((folds[:, 4], rigidity)))
        vertices.append(ids[0].ravel())
        corners.append(np.arange(4*len(folds)))
    if tacks is not None:
        offset = 0 if folds is None else len(folds)
        ids.append(np.pad(tacks[:, :2].astype(np.int32), ((0, 0), (0, 2)), constant_values=-1))
        params.append(tacks[:, 2:])
        vertices.append(ids[-1][:, :2].ravel())
        corners.append(((offset+np.arange(len(tacks))[:, None])*4 + [0, 1]).ravel())
    vertices = np.concatenate(vertices)
    order = np.argsort(vertices, kind='stable')
    offsets = np.r_[0, np.bincount(vertices, minlength=len(x)).cumsum()]
    buffers = [mx.array(np.concatenate(ids)), mx.array(np.concatenate(params), mx.float32),
               mx.array(offsets, mx.int32), mx.array(np.concatenate(corners)[order], mx.int32)]
    kernel = mx.fast.metal_kernel(
        name='forma_pleat_gradient',
        input_names=['p', 'ids', 'coeff', 'offsets', 'corners'],
        output_names=['grad'],
        source=r"""
        int i = thread_position_in_grid.x;
        if (i >= p_shape[0]) return;
        auto pos = [&](int k) { return float3(p[3*k],p[3*k+1],p[3*k+2]); };
        float3 sum = float3(0);
        for (int s=offsets[i]; s<offsets[i+1]; ++s) {
            int slot=corners[s], row=slot/4, corner=slot%4;
            int a=ids[4*row+2], b=ids[4*row+3];
            float target=coeff[2*row], stiffness=coeff[2*row+1];
            float3 l=pos(ids[4*row]), r=pos(ids[4*row+1]);
            if (a<0) {
                float3 d=l-r;
                float len=length(d);
                if (len>1e-7f) sum+=(corner==0?1.f:-1.f)*stiffness*(len-target)*d/len;
                continue;
            }
            // Project the two wings onto the plane normal to the crease.
            float3 origin=pos(a), e=pos(b)-origin;
            float ee=dot(e,e);
            if (ee<1.e-14f) continue;
            float3 axis=e*rsqrt(ee);
            float tl=dot(l-origin,e)/ee, tr=dot(r-origin,e)/ee;
            float3 u=l-origin-e*tl, v=r-origin-e*tr;
            float uu=dot(u,u), vv=dot(v,v);
            if (min(uu,vv)<1.e-12f) continue;
            float angle=atan2(-dot(axis,cross(u,v)),-dot(u,v));
            float delta=angle-target;
            delta-=6.283185307f*round(delta/6.283185307f);
            // Derivative of 0.5*k*(signed dihedral - pressed angle)^2.
            float3 gl=-cross(axis,u)/uu, gr=cross(axis,v)/vv;
            float3 gb=-tl*gl-tr*gr;
            float3 g=corner==0?gl:corner==1?gr:corner==2?-gl-gr-gb:gb;
            sum+=stiffness*delta*g;
        }
        grad[3*i]=sum.x;grad[3*i+1]=sum.y;grad[3*i+2]=sum.z;
        """)
    def gradient(p):
        return kernel(inputs=[p, *buffers], grid=(len(x), 1, 1), threadgroup=(128, 1, 1),
                      output_shapes=[(len(x), 3)], output_dtypes=[mx.float32])[0]
    return gradient


class PressedCloth:
    """Apply the seam and fold forces inside each contact-constrained iteration."""
    def __init__(self, base, extra):
        self.base = base
        self.extra = extra

    def evaluate(self, x, *args):
        return self.base.evaluate(x, *args) + self.extra(x)


def metal(x, faces, mask, bodies, body_faces, fabric, folds=None, tacks=None):
    import mlx.core as mx
    import warp as wp
    from nedo_metal.network import load_optimizer, graph_neighbors, initial_history
    from nedo_metal.two_layers.scene import Sequence
    from nedo_metal.two_layers.garment_network import GarmentOptimizer
    from nedo_metal.two_layers.metal_solver import MetalSolver
    from nedo_metal.two_layers.collision import array

    if not mx.metal.is_available():
        raise RuntimeError('NeDO requires Apple Metal on this Mac')
    mx.set_default_device(mx.gpu)
    wp.config.quiet = True
    wp.init()
    scene = Sequence(x, x, np.zeros_like(x), faces, np.zeros(len(faces), np.int32),
                     bodies, np.arange(len(bodies)) / 10, body_faces)
    solver = MetalSolver(scene)
    # The released kernels use 250 g/m². Keep material overrides local to
    # this job, including the bending coefficient of each interior hinge.
    solver.force.mass = solver.force.mass * mx.array(fabric[:, 0] / 250)
    elastic = solver.force.elastic
    tri, hinges, dm, area, weights = elastic.inputs
    bend = mx.array(fabric[:, 1])[hinges[:, 2:]].mean(axis=1)
    elastic.inputs = tri, hinges, dm, area * mx.array(fabric[faces, 2].mean(axis=1)), weights * bend
    if folds is not None or tacks is not None:
        solver.force = PressedCloth(solver.force, pleat_gradient(x, folds, tacks))
    network = load_optimizer(GarmentOptimizer)
    for name in ('input_encoder', 'blocks', 'output_norm', 'direction_head'):
        layers = getattr(network, name)
        for layer in layers if isinstance(layers, list) else [layers]:
            layer.set_dtype(mx.float16)
    mx.eval(network.parameters())
    graph = graph_neighbors(solver.edge_ids, solver.n)
    pinned = mx.array(mask)

    @mx.compile
    def predict(g, hist):
        update, (raw, _, scale) = network(g, hist, pinned, graph)
        return mx.where(pinned[:, None], 0, update), raw, scale

    history = initial_history(mx.array(x))

    def advance(prev, body, next_body, inertia):
        nonlocal history
        old = array(prev, wp.vec3)
        solver.prepare_body(old, body, next_body)
        nxt, history = solver.advance(old, inertia, history, predict, ITERATIONS)
        return nxt

    return advance, mx.device_info()['device_name']


def prepare(backend, x, faces, mask, bodies, body_faces, fabric, folds, tacks):
    args = x, faces, mask, bodies, body_faces, fabric, folds, tacks
    if backend == 'metal':
        advance, device = metal(*args)
    else:
        from garment_portable import portable
        advance, device = portable(backend, ITERATIONS, *args)

    # Dissipate residual swings for a static fit. Keep the material's
    # original damping throughout Dynamic, including its warm-up.
    relaxation = 60 if len(bodies) == 1 else 0
    damping = np.exp(-(fabric[:, 3:4] + relaxation) / HZ)
    velocity = np.zeros_like(x)

    def step(prev, body, next_body, targets):
        nonlocal velocity
        inertia = prev + velocity
        inertia[mask] = targets
        nxt = advance(prev, body, next_body, inertia)
        nxt[mask] = targets
        velocity = (nxt - prev) * damping
        return nxt

    step.optimizer = getattr(advance, 'optimizer', None)
    return step, device


def outcome(step, backend, device):
    """Never label a solve as ROCm after its learned update moved to the CPU."""
    if step.optimizer is None or step.optimizer.active:
        return dict(backend=backend, device=device)
    return dict(backend='cpu', device='CPU')


def backends(requested):
    if requested:
        yield requested
        return
    if sys.platform == 'darwin' and importlib.util.find_spec('mlx'):
        yield 'metal'
    import warp as wp
    wp.init()
    if wp.get_cuda_devices():
        yield 'cuda'
    yield 'cpu'


def probe(requested):
    """Run all five updates on two nearby panels before advertising a device."""
    panel = np.array([[0, .1, 0], [.05, .1, 0], [0, .05, 0], [.05, .05, 0]], np.float32)
    x = np.vstack([panel, panel + np.array([0, 0, .004], np.float32)])
    faces = np.array([[0, 2, 1], [1, 2, 3], [4, 6, 5], [5, 6, 7]], np.int32)
    body = np.array([[-1, -1, -1], [1, -1, -1], [0, 1, -1], [0, 0, -.1]], np.float32)
    body_faces = np.array([[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]], np.int32)
    mask = np.arange(len(x)) % 4 < 2
    fabric = np.tile(np.array([250, 1, 1, 1], np.float32), (len(x), 1))
    folds = np.array([[0, 3, 1, 2, .1, .5]], np.float32)
    tacks = np.array([[3, 7, .004, 1]], np.float32)
    for backend in backends(requested):
        try:
            step, device = prepare(backend, x, faces, mask, body[None], body_faces,
                                   fabric, folds, tacks)
            result = step(x, body, body, x[mask])
            if not np.isfinite(result).all() or not np.any(result[~mask] != x[~mask]):
                raise RuntimeError('Invalid NeDO probe result')
            if outcome(step, backend, device)['backend'] != backend:
                raise RuntimeError(f'The {backend} device failed its self-test')
        except Exception as error:
            if requested or backend == 'cpu':
                raise
            print(f'{backend} unavailable: {error}', file=sys.stderr)
            continue
        send(backend=backend, device=device)
        return


def check_stable(x, start, step):
    """Name the step and the largest movement, so a failed bake can be diagnosed."""
    if np.isfinite(x).all() and np.abs(x).max() <= 20:
        return
    # Diverged vertices can overflow. Measure those that still have a position.
    finite = np.isfinite(x).all(axis=1)
    moved = np.linalg.norm(x[finite].astype(np.float64) - start[finite], axis=1)
    lost = len(x) - int(finite.sum())
    if not moved.size:
        detail = 'no valid positions'
    elif moved.max() > 1000:
        detail = 'largest displacement over 1 km'
    else:
        detail = f'largest displacement {moved.max() * 1000:.0f} mm'
    if lost and moved.size:
        detail += f', {lost} of {len(x)} vertices lost'
    raise ValueError(f'Unstable NeDO result at step {step}, {detail}')


def settle_still(x, pinned, body, targets, advance, progress):
    """Stop after three quiet 100 ms intervals, or return the quietest late frame."""
    limit = HZ * 2
    start = x.copy()
    free = ~pinned
    previous = x.copy()
    quiet = 0
    best = None
    for step in range(1, limit + 1):
        x = advance(x, body, body, targets)
        check_stable(x, start, step)
        if step % STRIDE:
            continue
        movement = np.linalg.norm(x[free] - previous[free], axis=1)
        distance = float(np.percentile(movement, 95) * 1000) if movement.size else 0.
        quiet = quiet + 1 if distance < 3 else 0
        previous = x.copy()
        progress(step / limit)
        if step >= HZ // 2 and quiet >= 3:
            return x, step, distance
        if step >= HZ and (best is None or distance < best[0]):
            best = (distance, x.copy())
    return best[1], limit, best[0]


def run(data, backend='metal'):
    start = time.monotonic()
    count = data['count']
    if count not in (1, 50):
        raise ValueError('Expected a still or five seconds at 10 Hz')
    x = xyz(data['positions']).copy()
    bodies = xyz(data['body']).reshape(count, -1, 3)
    if len(x) > 40000 or len(bodies[0]) > 100000:
        raise ValueError('NeDO mesh limit exceeded')
    faces = mesh(data['indices'], x)
    body_faces = mesh(data['bodyIndices'], bodies[0])
    mask = np.zeros(len(x), bool)
    mask[indices(data['pins'], len(x))] = True
    targets = xyz(data['targets']).reshape(count, mask.sum(), 3)
    fabric = np.asarray(data['fabric'], np.float32).reshape(len(x), 4)
    if not np.isfinite(fabric).all() or fabric.min() < 0 or (fabric[:, 0].max() > 2400 or fabric[:, 1:].max() > 2000):
        raise ValueError('Invalid physical properties')
    advance, device = prepare(backend, x, faces, mask, bodies, body_faces, fabric, *constraints(data, len(x)))
    send(progress=0, backend=backend, device=device)
    if count == 1:
        result, steps, motion = settle_still(x, mask, bodies[0], targets[0], advance,
                                             lambda value: send(progress=value))
        send(result=base64.b64encode(result.astype('<f4').tobytes()).decode(),
             stats=dict(**outcome(advance, backend, device), seconds=round(time.monotonic()-start, 3),
                        steps=steps, motionMm=motion, vertices=len(x), triangles=len(faces)))
        return
    output = []
    # Settle the first pose, then run uninterrupted through the loop boundary.
    # Crossfade matching poses so playback wraps with the final solver state.
    overlap = 3
    settle = 60
    initial = x.copy()
    total = settle + (count + overlap - 1) * STRIDE
    body = bodies[0]
    for step in range(1, total + 1):
        key, rem = divmod(max(0, step - settle), STRIDE)
        a, b = key % count, (key + 1) % count
        t = np.float32(rem / STRIDE)
        next_body = bodies[a] + t * (bodies[b] - bodies[a]) if rem else bodies[a]
        pins = targets[a] + t * (targets[b] - targets[a])
        x = advance(x, body, next_body, pins)
        body = next_body
        check_stable(x, initial, step)
        if step % 15 == 0:
            send(progress=step / total)
        if step >= settle and not rem:
            if key < count:
                output.append(x.copy())
            else:
                output[a] += (x - output[a]) * (1 - a / overlap)
    send(result=base64.b64encode(np.asarray(output, '<f4').tobytes()).decode(),
         stats=dict(**outcome(advance, backend, device), seconds=round(time.monotonic()-start, 3),
                    steps=total, vertices=len(x), triangles=len(faces)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--backend', choices=('metal', 'cuda', 'rocm', 'cpu'))
    parser.add_argument('--probe', action='store_true')
    options = parser.parse_args()
    with contextlib.redirect_stdout(sys.stderr):
        if options.probe:
            probe(options.backend)
        else:
            run(json.load(sys.stdin), next(backends(options.backend)))
