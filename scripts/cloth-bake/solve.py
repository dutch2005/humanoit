"""Settle one Humanoit tailored mesh against its posed body. JSON on stdin/stdout.

Uses the NeDO learned optimizer. Simulation geometry is in metres, Y up.
"""
import base64
import contextlib
import json
import sys
import time

import numpy as np
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from body import Body, mesh
from fold import neck_grid, separate_fold, close_facing
from pullover import Pullover, Supports
from nedo_sim.core import (LearnedOptimizer, NedoSolver, SimConfig, SimControl,
                           build_cloth_model, load_weights)


def read_regions(groups, f, torso='bodice'):
    if not isinstance(groups, list) or not 2 <= len(groups) <= 64:
        raise ValueError('Missing or invalid garment regions')
    regions = {}
    cursor = 0
    for group in groups:
        start, count, name = group['start'], group['count'], group['name']
        if (not isinstance(start, int) or not isinstance(count, int)
                or count <= 0 or start != cursor or count % 3 or name in regions):
            raise ValueError('Invalid garment index ranges')
        cursor += count
        regions[name] = f[start//3:cursor//3]
    if cursor != f.size or not {torso, 'sleeves'}.issubset(regions):
        raise ValueError('Incomplete garment regions')
    return regions


def stations(rows, spacing=.022):
    # Sample by average arc length. The pattern uses denser rows near folds.
    lengths = np.linalg.norm(np.diff(rows, axis=0), axis=2).mean(axis=1)
    arc = np.r_[0, np.cumsum(lengths)]
    count = min(len(rows), max(3, 1 + round(arc[-1] / spacing)))
    return np.unique(np.rint(np.interp(np.linspace(0, arc[-1], count), arc,
                                     np.arange(len(rows)))).astype(int))


def panel_proxy(p, regions, knit=False):
    """Sample each authored quad grid in pattern space, keeping UV closures."""
    points, triangles, zones, grip = [], [], [], []
    offset = 0
    for name in ('bodice', 'sleeves'):
        faces = regions[name]
        ids = np.unique(faces)
        # jacketBuilder emits each panel as a contiguous grid with the first
        # quad spanning columns+1. Decorations occupy the gaps between panels.
        panels = np.split(ids, np.flatnonzero(np.diff(ids) > 1) + 1)
        if len(panels) > 8:
            raise ValueError('Too many tailored panels')
        for panel_index, ids in enumerate(panels):
            first = faces[faces[:, 0] == ids[0]]
            if len(first) != 2:
                raise ValueError('Expected a rectangular pattern grid')
            cols = int(first.max() - ids[0]) - 1
            if cols < 3 or len(ids) % cols or len(ids) < 3*cols:
                raise ValueError(f'Unsupported {name} pattern topology')
            grid = p[ids].reshape(-1, cols, 3)
            row = stations(grid)
            col = stations(grid.transpose(1, 0, 2))
            if knit:
                # sweaterBody and sweaterSleeves share 40 intervals on each
                # half of the armhole. Sample those exact vertices so the
                # weld below joins both panels. Independent arc lengths make
                # open edges that repel one another during self-contact.
                arm = np.arange(0, 41, 4)
                if name == 'bodice':
                    underarm = len(grid) - 41
                    if underarm <= 0:
                        raise ValueError('Missing sweater armhole')
                    row = np.r_[np.arange(0, underarm, 4), underarm + arm]
                else:
                    if cols != 81:
                        raise ValueError('Invalid sweater sleeve seam')
                    col = np.r_[arm, 80 - arm[-2::-1]]
            pts = grid[row][:, col]
            cuff_rows = 0
            if knit and name == 'sleeves' and 'cuffs' in regions:
                # The end of the sleeve grid is the joint with the ribbed
                # cuff, not the wrist opening. Continue over the outer face
                # only, omitting its doubled-back lining and rolled trim.
                cuffs = np.unique(regions['cuffs']).reshape(len(panels), 16, cols)
                binding = p[cuffs[panel_index, [4, 7]]][:, col]
                cuff_rows = len(binding)
                pts = np.concatenate((pts, binding))
            nr, nc = pts.shape[:2]
            points.append(pts.reshape(-1, 3))
            index = offset + np.arange(nr * nc).reshape(nr, nc)
            offset += nr * nc
            if offset > 5000:
                raise ValueError('Simulation grid is too large')
            a, b = index[:-1, :-1].ravel(), index[1:, :-1].ravel()
            tris = np.vstack([np.stack([a, a+1, b+1], axis=1),
                              np.stack([a, b+1, b], axis=1)])
            if first[0, 1] != ids[0] + 1:
                tris = tris[:, ::-1]
            triangles.append(tris)
            zones.extend([int(name == 'sleeves')] * ((nr - cuff_rows) * nc))
            zones.extend([2] * (cuff_rows * nc))
            # Distributed cloth attachment at wrist and waist. Keep shoulders
            # free to bear on the body instead of pinning the whole top edge.
            v = np.linspace(0, 1, nr)
            grip.extend(np.repeat(v**6 if name == 'sleeves' else (1-v)**6, nc))

    q = np.vstack(points)
    # Weld near-coincident seam samples and remove collapsed triangles.
    i, j = cKDTree(q).query_pairs(.0035, output_type='ndarray').T
    graph = coo_matrix((np.ones(len(i)), (i, j)), shape=(len(q), len(q)))
    _, labels = connected_components(graph, directed=False)
    _, unique = np.unique(labels, return_index=True)
    f = labels[np.vstack(triangles)]
    x, y, z = q[unique][f].transpose(1, 0, 2)
    valid = np.linalg.norm(np.cross(y-x, z-x), axis=1) > .000017
    if valid.sum() < 8:
        raise ValueError('Collapsed garment geometry')
    used, indices = np.unique(f[valid], return_inverse=True)
    idx = unique[used]
    rest, faces = q[idx], indices.reshape(-1, 3).astype('i4')
    regions_id, hold = np.array(zones)[idx], np.array(grip, 'f4')[idx]
    if knit and 'neckline' in regions:
        # Sample the outer sheet of the turned rib. Close the UV seam by
        # index, never weld the return lining into the sleeve underneath.
        grid = neck_grid(regions)
        strip = p[grid[:-1:4][:, NECK_ROWS]]
        nr, nc = strip.shape[:2]
        ids = len(rest) + np.arange(nr * nc).reshape(nr, nc)
        a, b = ids[:, :-1].ravel(), np.roll(ids, -1, axis=0)[:, :-1].ravel()
        faces = np.vstack([faces, np.c_[a, b, b+1], np.c_[a, b+1, a+1]]).astype('i4')
        rest = np.vstack([rest, strip.reshape(-1, 3)])
        regions_id = np.r_[regions_id, np.full(ids.size, 3)]
        hold = np.r_[hold, np.zeros(ids.size, 'f4')]
    return rest, faces, regions_id, hold


# The two rolled edges and three interior courses of sweaterCollar().
NECK_ROWS = [3, 7, 8, 9, 13]


def neckline_constraints(rest, zones):
    # Sew the upper edge to the nearest knit panel with a short compliant
    # stitch. Elastic ribbing has negative ease around the opening.
    grid = np.flatnonzero(zones == 3).reshape(-1, len(NECK_ROWS))
    edge = grid[:, -1]
    ids = np.flatnonzero(zones < 2)
    distance, nearest = cKDTree(rest[ids]).query(rest[edge])
    near = distance < .045
    a = np.r_[edge[near], grid.ravel()]
    b = np.r_[ids[nearest[near]], np.roll(grid, 1, axis=0).ravel()]
    lengths = np.linalg.norm(rest[a] - rest[b], axis=1)
    lengths[:near.sum()] = np.minimum(distance[near], .013)
    lengths[near.sum():] *= .86
    return a, b, lengths


def transfer_knit(p, regions, rest, zones, change, stencil=None):
    # Do not smear the movement of the underlying sleeve onto the fold.
    panel = zones != 3
    out = transfer(p, rest[panel], change[panel], stencil)
    if not panel.all():
        grid = neck_grid(regions)
        d = change[~panel].reshape(-1, len(NECK_ROWS), 3)
        # The inside rows return along the outside in reverse order.
        v = np.array([0,0,0,0,.1,.35,.6,1,2,3,3.46,3.72,3.9,4,4,4,3.9,3.32,1.72,0])
        i = np.minimum(v.astype(int), 3)
        ring = d[:, i] + (d[:, i+1] - d[:, i]) * (v-i)[None,:,None]
        u = np.arange(len(grid))/4
        j = u.astype(int) % len(ring)
        out[grid] = ring[j] + (ring[(j+1)%len(ring)]-ring[j]) * (u%1)[:,None,None]
    return out


class TailoredSolver(NedoSolver):
    def compute_gradient(self, candidate, *args):
        gradient = super().compute_gradient(candidate, *args)
        gradient += (candidate - self.target) * self.strength
        if self.stitches is not None:
            a, b, lengths = self.stitches
            diff = candidate[a] - candidate[b]
            stretch = 1 - lengths / np.maximum(1e-6, np.linalg.norm(diff, axis=1))
            force = (48 * stretch[:, None]) * diff
            np.add.at(gradient, a, force)
            np.add.at(gradient, b, -force)
        return gradient


def make_solver(rest, faces, zones, grip, pins, physical, knit, pullover=None):
    materials = ('bodice', 'sleeves', 'cuffs') if 2 in zones else ('bodice', 'sleeves')

    if pullover is not None:
        materials = pullover.materials
    elif 3 in zones:
        materials = ('bodice', 'sleeves', 'cuffs', 'neckline')

    def values(key, low, high):
        pair = [physical[r][key] for r in materials]
        values = np.clip(np.asarray(pair, dtype='f4'), low, high)
        if not np.isfinite(values).all():
            raise ValueError('Invalid fabric properties')
        return values[zones]

    # NeDO uses isotropic in-plane moduli. Average warp/weft for extension
    # and map shear separately. Weight is g/m² in the editor.
    density = values('weight', 10, 1200) / 1000
    shear = 15 + 1.6 * values('shear', 0, 100)
    stretch = 20 + .7 * (values('warp', 0, 100) + values('weft', 0, 100))
    bend = .0001 + .000021 * values('bend', 0, 100)
    friction = float(values('friction', 0, 100).mean()) / 100
    damping = float(values('damping', 0, 100).mean())
    margin = float(values('thickness', .1, 15).mean()) * .0005 + .0018
    collision = any(physical[r]['selfCollision'] for r in materials)
    cfg = SimConfig(dt=1/120, iterations=6, gravity=9.81, damping_rate=11+.19*damping,
                    enable_self_collision=collision, enable_dat=True, preserve_rest_angles=True,
                    density=1., tri_ke=1., tri_ka=1., edge_ke=1., friction=friction,
                    body_contact_radius=margin+.0015, body_contact_stiffness=1250.,
                    cloth_friction=.68*friction, cloth_contact_radius=margin,
                    cloth_contact_stiffness=1120., query_radius=max(.012, 2*margin))
    model = build_cloth_model(rest, faces, pinned=pins, preserve_rest_angles=True,
                              vertex_density_scale=density, vertex_bending_scale=bend,
                              face_tri_ke_scale=shear[faces].mean(axis=1),
                              face_tri_ka_scale=stretch[faces].mean(axis=1))
    sim = TailoredSolver(model, LearnedOptimizer(*load_weights()), cfg)
    if sim._native is None:
        raise RuntimeError('NeDO native CPU extension unavailable. Reinstall the cloth runtime.')
    if '--metal-optimizer' in sys.argv and (pullover is not None or '--probe' in sys.argv):
        from apple_optimizer import AppleOptimizer
        sim._native = AppleOptimizer(sim)
    elif '--rocm-optimizer' in sys.argv and (pullover is not None or '--probe' in sys.argv):
        from rocm_optimizer import RocmOptimizer
        sim._native = RocmOptimizer(sim._native)
    # Mass-scaled restoring forces model the constraint from the fitted cut
    # and the unmeshed fasteners. Knit has more slack than the lined jacket.
    omega = (18 if knit else 25) + 22 * grip
    if pullover is not None:
        omega = pullover.support()
    elif knit:
        # The wrist is supported by contact with the arm. The previous
        # 40 rad/s wrist spring suspended the knit around its starting ring.
        omega[zones != 0] = 8
        omega[zones == 3] = 22
    sim.strength = (sim.vertex_mass * omega**2)[:, None]
    sim.stitches = neckline_constraints(rest, zones) if 'neckline' in materials else None
    sim.target = rest.copy()
    return sim, margin


def advance(sim, state, body, pins, margin):
    cfg = sim.config
    rest = sim.target
    gap, foot, normal = body.closest(state.positions)
    miss = gap >= .04
    normal[miss, 1] = 1.
    foot[miss, 1] = -2.
    control = SimControl(pin_targets=rest[pins], body_points=foot, body_normals=normal,
                         body_disp=np.zeros_like(foot))
    sim.step(state, control)
    if not np.isfinite(state.positions).all():
        raise ValueError('Non-finite NeDO result')
    # Recover clearance after the finite number of learned iterations.
    separation = np.einsum('ij,ij->i', state.positions-foot, normal)
    push = np.maximum(0, margin-separation) * ~pins
    correction = push[:, None]*normal
    state.positions += correction
    state.velocity += correction * (.32/cfg.dt)


def gpu_optimizer():
    return next((name for name in ('metal', 'rocm') if f'--{name}-optimizer' in sys.argv), None)


def settle(rest, faces, zones, grip, body, pins, physical, knit, steps, pullover=None):
    sim, margin = make_solver(rest, faces, zones, grip, pins, physical, knit, pullover)
    state = sim.create_state()
    for step in range(1, steps + 1):
        advance(sim, state, body, pins, margin)
        if '--progress' in sys.argv and step % 3 == 0:
            # Transfer and clearance checks still follow the integration.
            print(json.dumps({'progress': step / steps}), file=sys.__stdout__, flush=True)
    if '--probe' in sys.argv and gpu_optimizer() and sim._native.calls != steps * sim.config.iterations:
        raise RuntimeError('NeDO did not execute the requested GPU updates')
    return state.positions - rest, sim.backend_name, margin


def transfer_weights(p, coarse):
    # One continuous displacement field across pattern edges and ornaments.
    # A compact radial kernel preserves small details like ribs and piping.
    tree = cKDTree(coarse)
    for i in range(0, len(p), 4096):
        block = p[i:i+4096]
        d, j = tree.query(block, k=min(24, len(coarse)))
        w = np.maximum(0, 1-(d/(d[:, -1:] + .00001))**2)**3
        w /= w.sum(axis=1, keepdims=True)
        yield i, j, w


def transfer(p, coarse, change, stencil=None):
    out = np.empty_like(p)
    for i, j, w in (stencil if stencil is not None else transfer_weights(p, coarse)):
        out[i:i+len(j)] = np.einsum('ij,ijk->ik', w, change[j])
    return out


def finish(p, delta, regions, body, margin, fixed, folded):
    result = p + delta
    if folded:
        separate_fold(result, regions, body, margin, fixed)
    result[fixed] = p[fixed]
    ids = np.flatnonzero(~fixed)
    for _ in range(4):
        gap, foot, n = body.closest(result[ids])
        hit = gap < margin
        if not hit.any():
            break
        ids = ids[hit]
        result[ids] = foot[hit] + n[hit]*margin
    if folded:
        close_facing(result, regions, fixed)
    return result


def pattern(job, p, f):
    if job['type'] in ('knitCrew', 'hoodie'):
        regions = read_regions(job['groups'], f, 'body')
        pullover = Pullover(job['type'], p, regions)
        return regions, pullover.proxy(), pullover
    regions = read_regions(job['groups'], f)
    return regions, panel_proxy(p, regions, job['type'] == 'sweater'), None


def solve(job):
    result = solve_job(job)
    if job.get('type') in ('knitCrew', 'hoodie'):
        stats = result['stats']
        backend = stats['backend']
        optimizer = 'metal' if backend.startswith('NeDO MLX Metal') else 'rocm' if backend.startswith('NeDO ROCm') else 'cpu'
        stats.update(optimizer=optimizer, device=dict(metal='Metal + CPU', rocm='ROCm + CPU', cpu='CPU')[optimizer])
    return result


def field(value, dtype):
    if isinstance(value, str):
        return np.frombuffer(base64.b64decode(value, validate=True), dtype=dtype)
    return value


def solve_job(job):
    if 'motion' in job:
        from knit_motion import bake_motion
        return bake_motion(job, sys.modules[__name__])
    started = time.perf_counter()
    if job['type'] not in ('jacket', 'sweater', 'knitCrew', 'hoodie'):
        raise ValueError('Choose a jacket, sweater or pullover')
    knit = job['type'] != 'jacket'
    p, f = mesh(field(job['positions'], '<f4'), field(job['indices'], '<u4'))
    body = Body(field(job['bodyPositions'], '<f4'), field(job['bodyIndices'], '<u4'))
    regions, (rest, faces, zones, grip), pullover = pattern(job, p, f)
    if pullover is not None and 'supports' in job:
        body = Supports(body, job['supports'])
    fixed = np.zeros(len(p), bool)
    manual = np.asarray(job['pins'])
    if manual.ndim != 1 or (manual.size and (manual.dtype.kind not in 'iu'
            or manual.min() < 0 or manual.max() >= len(p))):
        raise ValueError('Invalid garment pin')
    manual = manual.astype('i4')
    fixed[manual] = True
    pins = np.zeros(len(rest), bool)
    if len(manual):
        if pullover is not None:
            fixed = pullover.pins(manual)
        pins[cKDTree(rest).query(p[manual])[1]] = True
    steps = 90 if knit else 36
    delta, backend, margin = settle(rest, faces, zones, grip, body, pins,
                                    job['physical'], knit, steps, pullover)
    if pullover is not None:
        change = transfer(p, rest, delta)
    else:
        change = transfer_knit(p, regions, rest, zones, delta)
    result = finish(p, change, regions, body, margin, fixed, pullover is None and 3 in zones)
    if pullover is not None:
        pullover.preserve_faces(p, result, f, body, margin, fixed, packed=not len(manual))
    # For unpinned garments audit the exact 0.01 mm displacement precision
    # that drape.js stores. A pin can have a different unpulled base.
    if not len(manual):
        result = p + np.rint((result-p)*100000) / np.float32(100000)
    # Report the actual wearer gap, not the conservative rolling contact
    # used during integration around pleats.
    wearer = body.skin if isinstance(body, Supports) else body
    gap, _, _ = wearer.closest(result)
    crossings = body.crossings(result, f)
    if len(crossings):
        raise ValueError(f'Bake rejected, {len(crossings)} body triangle crossings')
    if gap.min() < -.0001:
        raise ValueError('Bake rejected, fabric inside the body')
    movement = 1000*np.linalg.norm(result-p, axis=1)
    if not np.isfinite(result).all() or movement.max() > 100:
        raise ValueError('Unstable bake, adjust fit and try again')
    stats = dict(backend=backend, steps=steps, particles=len(rest),
                 crossings=len(crossings), minGapMm=float(gap.min()*1000),
                 meanMovementMm=float(movement.mean()), maxMovementMm=float(movement.max()),
                 seconds=round(time.perf_counter()-started, 3))
    if isinstance(body, Supports) and body.cloth:
        stats.update(supports=len(body.cloth), supportCrossings=body.support_crossings)
    return dict(positions=result.ravel().tolist(), stats=stats)


def probe():
    """Exercise contact queries, weights and the compiled optimizer together."""
    body = Body([-1, 0, -1, 0, 0, 1, 1, 0, -1], [0, 1, 2])
    rest = np.array([[x, .02, z] for z in (0, .02) for x in (0, .02)], 'f4')
    faces = np.array([[0, 2, 3], [0, 3, 1]], 'i4')
    material = dict(weight=160, warp=85, weft=72, shear=30, bend=25,
                    friction=45, damping=40, thickness=2, selfCollision=True)
    change, _, _ = settle(rest, faces, np.array([0, 0, 1, 1]), np.zeros(4, 'f4'),
                          body, np.zeros(4, bool), dict(bodice=material, sleeves=material),
                          knit=True, steps=1)
    if not np.isfinite(change).all() or not np.any(change[:, 1] < 0):
        raise RuntimeError('NeDO cloth self-test failed')
    return dict(backend=gpu_optimizer() or 'cpu')


if __name__ == '__main__':
    with contextlib.redirect_stdout(sys.stderr):
        output = probe() if '--probe' in sys.argv else solve(json.load(sys.stdin))
    json.dump(output, sys.stdout, separators=(',', ':'), allow_nan=False)
