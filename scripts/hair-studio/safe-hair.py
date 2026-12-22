"""Offline SAFE-Hair worker. The caller provides a private scratch directory."""
import argparse
import contextlib
import gc
import hashlib
import json
import os
import platform
import re
import struct
import sys
from pathlib import Path
from types import SimpleNamespace


def report(stage, message, **fields):
    print(json.dumps(dict(stage=stage, message=message, **fields)), flush=True, file=sys.__stdout__)


def reject(message):
    report('error', message)
    raise SystemExit(2)


def configure(home, work):
    # Restrict model discovery to the installed, local runtime.
    sys.path[:0] = [str(home / folder) for folder in (
        'model/source/SAFE-Hair', 'features')]
    # A missing local asset should fail the job, never trigger a Hub download.
    def offline(event, _args):
        if event in ('socket.connect', 'socket.getaddrinfo'):
            raise OSError('SAFE-Hair inference is offline')
    sys.addaudithook(offline)
    # MediaPipe imports Matplotlib. Avoid a full scan of the user's fonts.
    os.environ.update(MPL_IGNORE_SYSTEM_FONTS='1', MPLBACKEND='Agg',
                      HF_HUB_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                      TRANSFORMERS_OFFLINE='1', XFORMERS_DISABLED='1',
                      PYTORCH_ENABLE_MPS_FALLBACK='1', OPENBLAS_NUM_THREADS='1',
                      OMP_NUM_THREADS='4', VECLIB_MAXIMUM_THREADS='1')
    for key in ('TMPDIR', 'HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME',
                'MPLCONFIGDIR', 'HF_HOME', 'TORCH_HOME'):
        folder = work / key
        folder.mkdir()
        os.environ[key] = str(folder)
    if os.name == 'nt':
        os.environ.update(TEMP=os.environ['TMPDIR'], TMP=os.environ['TMPDIR'],
                          USERPROFILE=os.environ['HOME'])


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def previous_solve(home, sha):
    # The optional local study used truncated upload hashes for directory names.
    # Verify the full identity and the unedited asset before using it read-only.
    previous = home / 'studio/jobs' / sha[:32]
    try:
        recipe = json.loads((previous / 'recipe.json').read_text())
        asset = previous / 'groom.npz'
        if (recipe['photo'] == sha and recipe['engine'] == 'SAFE-Hair'
                and recipe['operations'] == [] and recipe['base'] == digest(asset)
                and recipe['template'] == digest(home / 'assets/usc_template.npz')
                and recipe['checkpoint'] == digest(home / 'assets/safehair_hair20k.pt')):
            return asset
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return None


def prepare_image(work):
    from PIL import Image, ImageOps
    source = work / 'source.png'
    try:
        with Image.open(work / 'portrait', formats=['JPEG', 'PNG']) as image:
            if (min(image.size) < 128 or max(image.size) > 6000
                    or image.width * image.height > 20_000_000
                    or getattr(image, 'n_frames', 1) != 1):
                raise ValueError('Invalid dimensions or animated portrait')
            rgb = ImageOps.exif_transpose(image).convert('RGB')
            rgb.info.clear()
            rgb.save(source)
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        reject('Choose a still JPEG or PNG, 128–6000 px per side and up to 20 megapixels.')
    return source


def device_for(torch, cpu, requested=''):
    if cpu:
        return 'cpu'
    device = 'cpu'
    if torch.cuda.is_available():
        device = 'cuda'
    # Intel Mac PyTorch can advertise Metal under Rosetta but its
    # autocast context rejects MPS even when mixed precision is off.
    elif torch.backends.mps.is_available() and platform.machine() == 'arm64':
        device = 'mps'
    # Never run another vendor's GPU in place of the requested one.
    requested = requested.strip().lower()
    if requested in ('metal', 'cuda', 'rocm', 'cpu') and requested != backend_of(torch, device):
        return 'cpu'
    return device


def backend_of(torch, device):
    """ROCm builds of PyTorch also use the cuda device name."""
    if device == 'cuda' and getattr(torch.version, 'hip', None):
        return 'rocm'
    return 'metal' if device == 'mps' else device


def local_backbone(name):
    # The Hair20K checkpoint includes the fine-tuned DINOv2 parameters. Build
    # only its architecture here, bypassing SAFE-Hair's torch.hub downloader.
    from dinov2.models.vision_transformer import vit_base
    if name != 'dinov2_vitb14':
        reject('The installed SAFE-Hair checkpoint needs a different image encoder.')
    backbone = vit_base(img_size=518, patch_size=14, init_values=1.0, block_chunks=0,
                        ffn_layer='mlp', num_register_tokens=0,
                        interpolate_antialias=False, interpolate_offset=0.1)
    return backbone, backbone.embed_dim


def load_model(assets, device):
    import torch
    from omegaconf import OmegaConf
    from safe_hair import system
    from safe_hair.curl import CurlBank
    from safe_hair.models import conditioning

    checkpoint = assets / 'safehair_hair20k.pt'
    curls = assets / 'curl_bank.npz'
    if (digest(checkpoint) != 'bbb1edfd0abfb1bf16ecd806aabd5d37f368c1b49d3cb958bd9a568b9813974e'
            or digest(curls) != 'f4555061c4d0ccd217073a0adb7af947af17a2b359655a63819e002e9f882b82'):
        reject('The SAFE-Hair model files are damaged. Run hair setup again.')
    # Intel Mac PyTorch 2.2 requires a string filename for a mapped checkpoint.
    weights = torch.load(str(checkpoint), map_location='cpu', weights_only=True, mmap=True)
    cfg = OmegaConf.create(weights['cfg'])
    cfg.template.cache = (assets / 'usc_template.npz').as_posix()
    conditioning.load_dino = local_backbone
    model = system.build_system(cfg, with_flow=True, device='cpu')
    model.load_state_dict(weights.get('ema') or weights['model'], strict=True)
    if device == 'mps':
        # Older Metal backends lack the 3D grid sampler used for visibility.
        check = model.template.visibility

        def visibility(points, camera):
            return check(points.cpu(), camera.cpu()).to(points.device)

        model.template.visibility = visibility
    model.eval().requires_grad_(False).to(device)
    return model, cfg, CurlBank.load(str(curls))


def nearest_distance(target, projected):
    """The pinned refiner consumes only cdist(...).min(1).values.

    Avoid a 3,000 by 60,000 matrix and its backward pass. Select nearest
    neighbors without gradients, then differentiate their distances normally.
    """
    import torch
    if projected.is_cuda:
        with torch.no_grad():
            indices = torch.cat([torch.cdist(chunk, projected).argmin(1)
                                 for chunk in target.split(256)])
    else:
        from scipy.spatial import cKDTree
        tree = cKDTree(projected.detach().numpy(), leafsize=32, compact_nodes=False, balanced_tree=False)
        indices = torch.from_numpy(tree.query(target.detach().numpy(), workers=-1)[1])
    return torch.linalg.vector_norm(target - projected[indices], dim=1, keepdim=True)


def landmarks_for(assets):
    import numpy as np
    from safe_hair import wild
    with np.load(assets / 'usc_template_landmarks.npz', allow_pickle=False) as template:
        xyz, valid = template['lm3d'], template['ok']
    if (xyz.shape != (478, 3) or valid.shape != (478,) or not valid[wild.CHIN]
            or valid.sum() <= 200 or not np.isfinite(xyz[valid]).all()):
        reject('The SAFE-Hair template landmarks are incomplete.')
    return xyz, valid


def detect(assets, image):
    from safe_hair import wild
    detector = wild.Landmarker(str(assets / 'face_landmarker.task'))
    try:
        return detector(image)
    finally:
        detector.close()


def segment(assets, image, device):
    from safe_hair import wild
    parser = wild.FaceParser(device='cuda' if device == 'cuda' else 'cpu',
                             model=str(assets / 'face-parsing'))
    return wild.parse_masks(parser(image))


def probe(assets, device):
    """Check the real installed models on a neutral frame without a user photo."""
    import numpy as np
    import torch
    from safe_hair.infer import reconstruct
    from safe_hair.render.camera import canonical_camera
    blank = np.full((512, 512, 3), 128, dtype=np.uint8)
    detect(assets, blank)
    segment(assets, blank, device)
    landmarks_for(assets)
    model, cfg, _ = load_model(assets, device)
    camera = canonical_camera(cfg.render).to(device)
    result = reconstruct(model, torch.full((3, 512, 512), 0.5), camera, 1, 1., 0., 0)
    if not result['pts'].numel() or not result['pts'].isfinite().all():
        reject('The SAFE-Hair test produced invalid strands.')
    backend = backend_of(torch, device)
    label = {'cuda': 'NVIDIA CUDA', 'rocm': 'AMD ROCm', 'metal': 'Apple Metal', 'cpu': 'CPU'}[backend]
    report('ready', 'SAFE-Hair is ready on ' + label + '.', backend=backend)


def estimate_pigment(points, frame, hair, visible, project):
    """Optional color evidence in the *reframed* camera. All lengths are mm.

    The upstream fit fills hidden colors and suppresses its darkest values.
    Use its visibility to reject unseen fibers. Recheck depth per sample to
    measure dark roots only where the photograph and the fit both show hair.
    """
    import numpy as np
    from scipy.ndimage import binary_erosion, minimum_filter, uniform_filter

    if points.ndim != 3 or points.shape[2] != 3:
        return
    n, steps, _ = points.shape
    if not (480 <= n <= 32768 and steps in (48, 64) and frame.shape == (512, 512, 3)
            and frame.dtype == np.uint8 and hair.shape == frame.shape[:2] and visible.shape == (n,)
            and np.isfinite(points).all() and hair.dtype == np.bool_
            and np.isfinite(visible).all() and np.all((visible >= 0) & (visible <= 1))):
        return
    visible = visible >= 6 / steps
    if visible.sum() < 24:
        return

    # Accumulate the depth of *all* strands, including those without
    # reliable pigment. Bound projection temporaries to 512 source rows.
    near = np.full(hair.shape, np.inf, dtype=np.float32)
    pixel = np.empty((n, steps), dtype=np.int32)
    depth = np.empty((n, steps), dtype=np.float32)
    for start in range(0, n, 512):
        block = slice(start, start + 512)
        xy, z = project(points[block])
        if xy.size != points[block].shape[0] * steps * 2 or z.size != xy.size // 2:
            return
        xy = np.rint(xy.reshape(-1, steps, 2))
        z = z.reshape(-1, steps)
        valid = ((xy >= 0) & (xy < 512)).all(2) & (z > 0) & np.isfinite(z)
        xy[~valid] = 0
        at = pixel[block] = (512 * xy[..., 1] + xy[..., 0]).astype(np.int32)
        depth[block] = np.where(valid, z, np.inf)
        np.minimum.at(near.ravel(), at, depth[block])

    # A broad, local bright-hair estimate cancels exposure when deciding
    # whether an adjacent lock is a lowlight. Exclude clipping and borders.
    rgb = frame.astype(np.float32) / 255
    rgb = np.where(rgb < .04045, rgb / 12.92, ((rgb + .055) / 1.055) ** 2.4)
    weights = np.array([.2126, .7152, .0722], np.float32)
    y = rgb @ weights
    interior = binary_erosion(hair, np.ones((3, 3), bool))
    interior &= (frame.max(2) < 250) & (frame.min(2) > 2) & (y > .002)
    ok = np.isfinite(depth) & (depth <= minimum_filter(near, 3).ravel()[pixel] + 4)
    ok &= interior.ravel()[pixel] & visible[:, None]
    ids, = np.nonzero(ok.sum(1) >= 6)
    if len(ids) < 24:
        return
    w = (y * interior)[..., None]
    local = uniform_filter(rgb * w, (31, 31, 1)) / uniform_filter(w, (31, 31, 1)).clip(.001)
    local = local.reshape(-1, 3)
    rgb, y = rgb.reshape(-1, 3), y.ravel()
    pixel, ok = pixel[ids], ok[ids]
    row = np.arange(len(ids))
    arc = np.zeros(ok.shape, np.float32)
    for start in range(0, len(ids), 512):
        block = slice(start, start + 512)
        delta = np.diff(points[ids[block]], axis=1)
        arc[block, 1:] = np.cumsum(np.linalg.norm(delta, axis=2), axis=1)
    light = y[pixel]

    def median_sample(begin, end):
        take = ok & (arc >= begin) & (arc <= end)
        count = take.sum(1)
        order = np.where(take, light, np.inf).argsort(axis=1, kind='stable')
        return order[row, count // 2], count

    def chroma(x):
        return np.log((x[:, [0, 2]] + .0002) / (x[:, 1:2] + .0002))

    def tiles(at):
        return len(np.unique((at // 2048) * 128 + at % 512 // 4))

    # Compare a sustained dark start and a lighter shaft on the same strand.
    # A brightness change alone is indistinguishable from neutral lighting.
    first = ok.argmax(1)
    second = (ok & (arc >= arc[row, first, None] + 3)).argmax(1)
    body, count = median_sample(60, 145)
    root = .5 * (rgb[pixel[row, first]] + rgb[pixel[row, second]])
    shaft = rgb[pixel[row, body]]
    paired = (count >= 4) & (second > first) & (arc[row, first] <= 14) & (arc[row, second] <= 26)
    # Multiple front fibers can hit the very same pair of camera pixels.
    # Count that observation once, both for inference and for guide votes.
    valid, = np.nonzero(paired)
    key = pixel[row, first].astype(np.int64) * hair.size + pixel[row, body]
    _, unique = np.unique(key[valid], return_index=True)
    paired[valid] = False
    paired[valid[unique]] = True
    contrast = np.log((shaft @ weights).clip(.002) / (root @ weights).clip(.002))
    change = chroma(root) - chroma(shaft)
    eligible = paired & (contrast > 1.35) & ((shaft @ weights) > .14)
    if eligible.sum() < 24:
        return

    # Interpolate two crossings in optical density. A smoothstep reaches
    # 15% and 85% at ~24.44% and ~75.56% of its blend length.
    signal = np.log(light.clip(.002) / (root @ weights)[:, None].clip(.002)) / contrast[:, None].clip(1)
    station = np.arange(steps)

    def crossing(level):
        hi = (ok & (signal >= level)).argmax(1)
        lo = np.where(ok & (station < hi[:, None]), station, 0).max(1)
        a, b = arc[row, lo], arc[row, hi]
        s = signal[row, lo]
        f = ((level - s) / (signal[row, hi] - s).clip(.001)).clip(0, 1)
        p, q = pixel[row, lo], pixel[row, hi]
        x = (1 - f) * (p % 512) + f * (q % 512)
        y = (1 - f) * (p // 512) + f * (q // 512)
        return a + (b - a) * f, (hi > lo) & (b - a <= 19) & ok[row, lo], np.column_stack((x, y))

    early, seen_a, front = crossing(.15)
    late, seen_b, _ = crossing(.85)
    feather = (late - early) / .5112
    length = early - feather * .2444
    mid = (ok & (signal > .15) & (signal < .85) & (arc <= late[:, None])).any(1)
    eligible &= seen_a & seen_b & mid & (length >= 4) & (length <= 65) & (feather >= 6) & (feather <= 52)
    if eligible.sum() < 24:
        return
    shift = np.median(change[eligible], axis=0)
    magnitude = np.linalg.norm(shift)
    if magnitude < .18:
        return
    direction = shift / magnitude
    center = (late + early) * .5
    pairs = eligible & (change @ direction > .1) & (np.abs(center - np.median(center[eligible])) < 15)
    # An image-space shadow edge often cuts across unrelated root
    # distances or forms a straight boundary on one side of the part.
    if (pairs.sum() < max(24, .35 * paired.sum())
            or np.ptp(np.percentile(center[pairs], [10, 90])) > 20):
        return
    dx = pixel[row, body] % 512 - pixel[row, first] % 512
    for side in (pairs & (dx < -8), pairs & (dx > 8)):
        xy = front[side]
        if (len(xy) < max(6, .12 * pairs.sum()) or len(np.unique(xy // 4, axis=0)) < 5
                or np.linalg.eigvalsh(np.cov(xy.T))[0] < 4):
            return

    # Carry one global palette and only *relative* local variation. Never
    # store projected pixel colors on individual fibers or copy a highlight.
    base = np.median(shaft[pairs], axis=0)
    dye = base * np.median(root[pairs] / shaft[pairs].clip(.002), axis=0)
    if (base @ weights) <= .13 or (dye @ weights) >= .4 * (base @ weights):
        return

    # Invert smoothstep on well-resolved transitions. Interpolation at
    # the flat ends otherwise overestimates width on widely spaced knots.
    sample = ok & (arc > early[:, None] - 7) & (arc < late[:, None] + 7)
    sample &= (signal > .04) & (signal < .96)
    lo = sample.argmax(1)
    hi = np.where(sample, station, 0).max(1)

    def progress(i):
        return .5 - np.sin(np.arcsin((1 - 2 * signal[row, i]).clip(-1, 1)) / 3)

    span = progress(hi) - progress(lo)
    width = (arc[row, hi] - arc[row, lo]) / span.clip(.001)
    resolved = pairs & (span > .3) & (width >= 6) & (width <= 52) & (np.abs(width - feather) < 13)
    if resolved.sum() >= max(24, .25 * pairs.sum()):
        blend = np.median(width[resolved])
    else:
        blend = np.median(feather[pairs])

    # The editor has one blend width. Preserve each observed midpoint
    # when reducing varying per-strand widths to this common setting.
    onset = np.rint((center[pairs] - .5 * blend).clip(4, 65))
    values = np.zeros((n, 2), np.uint8)
    values[ids[pairs], 0] = onset

    def ratio(begin, end):
        j, count = median_sample(begin, end)
        at = pixel[row, j]
        c, ref = rgb[at], local[at]
        relative = (c @ weights) / (ref @ weights).clip(.002)
        observed = (count >= 3) & ((ref @ weights) > .08)
        dark = (relative < .68) & ((chroma(c) - chroma(ref)) @ direction > .065)
        return observed, dark, c / ref.clip(.002), relative, at

    # A lowlight must remain distinct from neighbors across two disjoint
    # windows. Zero means unknown, one means observed with no tint.
    a, dark_a, ra, ya, pa = ratio(58, 98)
    b, dark_b, rb, yb, pb = ratio(113, 175)
    # A shadow across a whole lock also darkens its root. Require a
    # *smaller* increase from that root to its shaft than on bright locks.
    seen = a & b & paired
    lift = np.exp(contrast) * (dye @ weights) / (base @ weights)
    dark = (seen & dark_a & dark_b & (np.abs(ya - yb) < .22)
            & (lift < .8) & (np.abs(lift - .5 * (ya + yb)) < .24))
    accent = np.zeros(3)
    if 12 <= dark.sum() <= .4 * seen.sum() and min(tiles(pa[dark]), tiles(pb[dark])) >= 5:
        accent = base * np.median((ra[dark] + rb[dark]) * .5, axis=0).clip(.05, .86)
        strength = (1 - .5 * (ya[dark] + yb[dark])) / (1 - (accent @ weights) / (base @ weights))
        values[ids[seen], 1] = 1
        values[ids[dark], 1] = 1 + np.rint(254 * strength.clip(0, 1))

    def packed(linear):
        c = linear.clip(0, 1)
        srgb = np.where(c < .0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - .055)
        return int.from_bytes(np.rint(srgb * 255).astype(np.uint8).tobytes(), 'big')

    root_rgb = packed(dye)
    if not root_rgb:
        return
    return struct.pack('<4IHBB', 0x31474950, packed(base), root_rgb, packed(accent), n,
                       round(float(onset.mean())), round(float(blend))) + values.tobytes()


def optional_pigment(points, frame, mask, visible, camera):
    # Color estimation is an optional enhancement. Keep the completed
    # geometry usable if a local package lacks the optional observations.
    if visible is None:
        return None
    try:
        import torch

        def project(block):
            p, z = camera.project(torch.from_numpy(block).reshape(1, -1, 3))
            return p.cpu().numpy(), z.cpu().numpy()

        return estimate_pigment(points, frame, mask, visible.cpu().numpy(), project)
    except Exception as error:
        print('Portrait colors unavailable (' + type(error).__name__ + ').', file=sys.stderr)
        return None


def solve(source, assets, device, pigment=False):
    import numpy as np
    import torch
    import trimesh
    from safe_hair import refine, wild
    from safe_hair.appearance import estimate_hair_colors, linear_to_srgb
    from safe_hair.curl import add_curls
    from safe_hair.infer import reconstruct
    from safe_hair.infer_wild import to_tensor
    from torch.optim.optimizer import register_optimizer_step_post_hook

    image = wild.load_square(str(source), 512)
    report('face', 'Locating the face')
    landmarks = detect(assets, image)
    if landmarks is None or landmarks.shape != (478, 3) or not np.isfinite(landmarks).all():
        reject('No face detected. Use a portrait with visible eyes, nose and chin.')
    xyz, valid = landmarks_for(assets)
    fit = wild.fit_camera(landmarks, xyz, valid, 512)

    report('segment', 'Separating the hair from the face and body')
    hair, face, body = segment(assets, image, device)
    gc.collect()
    if not hair.any():
        reject('No hair detected. Include the full hairstyle against a clear background.')

    report('infer', 'Generating strands')
    model, cfg, curls = load_model(assets, device)
    head = model.template
    frame, view, (mask,) = wild.reframe(image, fit, [hair], head_height=float(cfg.render.head_height))
    photo, camera = to_tensor(frame, 512), wild.camera(view)
    params = cfg.infer
    prediction = reconstruct(model, photo, camera.to(device), int(params.steps),
                             float(params.cfg_scale), float(params.tau_occ), 0)
    if backend_of(torch, device) == 'rocm' and not prediction['pts'].isfinite().all():
        # A GPU fault, not a bad portrait. Companion repeats the job on the CPU.
        raise RuntimeError('The AMD GPU returned invalid strands.')
    if not prediction['pts'].numel() or not prediction['pts'].isfinite().all():
        reject('No usable strands found. Try a portrait with the full hairstyle visible.')
    ids = prediction['fol_idx'].cpu().numpy()
    strands = add_curls(prediction['pts'].cpu(), prediction['desc'][:, 1].cpu(),
                        curls, gain=1.3, head=head, generator=torch.Generator().manual_seed(0))
    del model, prediction, curls
    gc.collect()
    if device != 'cpu':
        getattr(torch, device).empty_cache()

    report('fit', 'Fitting the strands to the portrait', iteration=0)
    torso = refine.Torso()
    bust = trimesh.util.concatenate([head.mesh, torso.mesh()])
    cues = refine.Cues(hair, face, body, *wild.gabor_orientation(image, hair))
    # The fitting model needs gradients through 3D grid sampling. Use CUDA
    # where supported, CPU for Metal and non-accelerated installations.
    target = refine.Target(cues, wild.camera(fit), fit['head_scale'], bust,
                           device='cuda' if device == 'cuda' else 'cpu')

    # Override just this module's distance kernel in the private job process.
    refine.torch = SimpleNamespace(**vars(torch))
    refine.torch.cdist = nearest_distance

    # Count actual fitting steps, independent of the upstream log format.
    steps = 0

    def progress(_optimizer, _args, _kwargs):
        nonlocal steps
        steps += 1
        if steps % 10 == 0:
            report('fit', 'Fitting the strands to the portrait', iteration=steps)

    with register_optimizer_step_post_hook(progress):
        points, info = refine.refine(strands.numpy(), target, head, torso, float(xyz[wild.CHIN, 1]),
                                     iters=500, seed=0)
    moved = np.abs(points[:, 0] - strands[:, 0].numpy()).max() > .0001
    if backend_of(torch, device) == 'rocm' and (moved or not np.isfinite(points).all() or np.abs(points).max() > 5000):
        raise RuntimeError('The AMD GPU returned invalid fitted strands.')
    if moved:
        reject('SAFE-Hair lost the original strand roots during fitting.')
    appearance = estimate_hair_colors(torch.from_numpy(points), photo, camera, head.surface_samples(),
                                      hair_mask=torch.from_numpy(mask))
    rgb = (linear_to_srgb(appearance['color']) * 255).round().int().tolist()
    result = points, ids, ''.join(f'{value:02x}' for value in rgb), info.get('grow_to')
    if pigment:
        visible = appearance.get('visible')
        del appearance  # Release the much larger per-knot array before reprojection.
        return (*result, optional_pigment(points, frame, mask, visible, camera))
    return result


def cached_strands(asset, sha):
    import numpy as np
    meta = json.loads(asset.with_suffix('.json').read_text())
    if (meta.get('upload_sha256', meta.get('source_sha256')) != sha or meta['units'] != 'mm'
            or meta['refine']['iterations'] != 500):
        reject('The SAFE-Hair result does not match this portrait.')
    with np.load(asset, allow_pickle=False) as groom:
        return groom['points'], groom['follicle_id'], meta['hair_color_srgb'], meta['refine'].get('grow_to')


def export(work, points, ids, color, edge, colors=None):
    import numpy as np
    n, t, dims = points.shape
    if (not 0 < n <= 32768 or t not in (48, 64) or dims != 3
            or not np.isfinite(points).all() or np.abs(points).max() > 5000
            or ids.shape != (n,) or ids.dtype.kind not in 'iu'
            or ids.min() < 0 or ids.max() >= 32768 or len(np.unique(ids)) != n
            or not re.fullmatch('[0-9a-fA-F]{6}', color)):
        reject('The local model returned invalid strands.')
    report('export', 'Preparing the strands', edge=edge)
    with (work / 'strands.bin').open('wb') as out:
        out.write(struct.pack('<IIII', n, t, int(color, 16), 0x31464853))
        ids.astype('<u4', copy=False).tofile(out)
        points.astype('<f4', copy=False).tofile(out)
        if colors is not None:
            out.write(colors)


def main():
    os.umask(0o077)
    args = argparse.ArgumentParser()
    args.add_argument('--probe', action='store_true')
    args.add_argument('--cpu', action='store_true')
    args.add_argument('home', type=Path)
    options = args.parse_args()
    home, work = options.home.resolve(), Path.cwd()
    configure(home, work)
    if not options.probe:
        sha = digest(work / 'portrait')
        asset = None if options.cpu else previous_solve(home, sha)
        if asset is not None:
            return export(work, *cached_strands(asset, sha))
        source = prepare_image(work)
        report('loading', 'Loading the local model')

    import cv2
    import numpy as np
    import torch
    import trimesh

    if not trimesh.ray.has_embree:
        reject('The SAFE-Hair ray tracer could not load. Run hair setup again.')
    torch.set_num_threads(3)
    cv2.setNumThreads(1)
    torch.manual_seed(0)
    np.random.seed(0)
    if getattr(torch.version, 'hip', None) and not options.cpu:
        # Companion repeats the job with --cpu if the GPU fails after this line.
        print('SAFE-Hair is trying ROCm', file=sys.stderr, flush=True)
    device = device_for(torch, options.cpu, os.environ.get('HUMANOIT_BACKEND', ''))
    assets = home / 'assets'
    if options.probe:
        return probe(assets, device)
    pigment = os.environ.get('HUMANOIT_HAIR_PIGMENT') == '1'
    export(work, *solve(source, assets, device, pigment))


if __name__ == '__main__':
    try:
        with contextlib.redirect_stdout(sys.stderr):
            main()
    except Exception:
        if '--probe' in sys.argv:
            import traceback
            traceback.print_exc(file=sys.stderr)
            reject('SAFE-Hair could not load its local models. Check the installation and run setup again.')
        raise
