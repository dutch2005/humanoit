// Explicit setup only. The listener never installs software or runs this module.
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {nativeRuntime} from '../native.mjs'
import {requestedBackend} from '../../services/compute-backend.mjs'

const amdProbe = fileURLToPath(new URL('../../scripts/cloth-bake/amd_gpu.py', import.meta.url))

function execute(program, args, {capture = false, env = process.env} = {}) {
  const result = spawnSync(program, args, {
    env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  })
  if (result.error?.code === 'ENOENT') throw new Error(`Could not find ${program}. Check the prerequisites in README.txt.`)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${program} failed. Review the output above, then try setup again.`)
  return result.stdout?.trim()
}

// Keep a failed clone out of the live directory and never reset existing work.
function checkout(root, name, url, revision, run) {
  const dir = join(root, name)
  function verify(path) {
    const head = run('git.exe', ['-C', path, 'rev-parse', 'HEAD'], {capture: true})
    const changes = run('git.exe', ['-C', path, 'status', '--porcelain', '--untracked-files=no'], {capture: true})
    if (head !== revision || changes) throw new Error(`Expected a clean ${revision} checkout in ${path}. Your files were left in place.`)
  }
  if (existsSync(dir)) {
    verify(dir)
  } else {
    const temp = mkdtempSync(join(root, `.${name}-`))
    try {
      run('git.exe', ['clone', '--no-checkout', url, temp])
      run('git.exe', ['-C', temp, 'checkout', '--detach', revision])
      verify(temp)
      renameSync(temp, dir)
    } finally {
      rmSync(temp, {recursive: true, force: true})
    }
  }
  return dir
}

// Official wheels, so nothing here needs Visual Studio. The accelerator is
// NeDO's own release of the pinned source. Zig compiles our contact library
// (scripts/cloth-bake/body.cpp) when cl.exe is not on the path.
const wheels = `nedo-blender-native==1.6.2 --hash=sha256:f286c2d9905618a5513de81ed7a940fdc37487eb8028101e220c6c68de2033cc
ziglang==0.17.1 --hash=sha256:69c3dfc3aff6a297ec4017aa904782c0e450eb988982d7f675d83edce27526fb
`

// uv keeps its cache and the Python it downloads in the Humanoit data root.
export function uvEnv(paths, env = process.env) {
  return {...env, UV_CACHE_DIR: paths.uvCache, UV_PYTHON_INSTALL_DIR: paths.python, UV_PYTHON_PREFERENCE: 'only-managed'}
}

// The CPU solver already works here, so a ROCm problem is a warning.
function installRocm({python, requested, bakeCommand, uv, run}) {
  try {
    const gpu = run(python, ['-B', amdProbe, ...requested === 'auto' ? ['--auto'] : []], {capture: true})
    if (!gpu) {
      if (requested === 'rocm') console.warn('No AMD GPU with a Windows ROCm build of PyTorch was found. Cloth baking uses the CPU.')
      return
    }
    console.log(`Installing PyTorch for AMD ROCm (${gpu}). This is a download of about 1.2 GB.`)
    // rocm is a small Python package that AMD publishes only as source.
    uv(['pip', 'install', '--python', python, '--only-binary', ':all:', '--no-binary', 'rocm',
      '--index', 'https://stable.repo.amd.com/rocm/whl-next/', `torch[device-${gpu}]==2.15.0+rocm10.2.0`])
    for (const {program, args, options} of [bakeCommand('rocm'), bakeCommand(null, false, 'rocm')])
      run(program, [...args, '--probe'], options)
    console.log('Cloth baking is ready on ROCm + CPU.')
  } catch (error) {
    console.warn(`ROCm is unavailable, cloth baking uses the CPU. Update the AMD driver and run setup again. ${error.message}`)
  }
}

export function installCloth({root, paths, bakeCommand} = nativeRuntime(), run = execute, requested = requestedBackend()) {
  const uv = (args, options) => run('uv.exe', args, {...options, env: uvEnv(paths)})
  run('git.exe', ['--version'])
  uv(['--version'])
  mkdirSync(root, {recursive: true})
  checkout(root, 'source', 'https://github.com/Ni-zav/nedo-blender.git',
    '50feb2ca5fa6e9c20010ca0a78c32f7b3c757720', run)
  // The portable Warp kernels live in this checkout alongside the Mac backend.
  checkout(root, 'metal', 'https://github.com/eDeveloperOZ/NeDO-Metal.git',
    '6322482fb651c9f0c5016c982587b8d3acc442a2', run)
  const venv = join(root, 'venv')
  const cloth = bakeCommand(null)
  const garment = bakeCommand(['auto', 'cuda'].includes(requested) ? 'auto' : 'cpu')
  const python = cloth.program
  if (!existsSync(python)) {
    if (existsSync(venv)) throw new Error(`Incomplete Python environment in ${venv}. Move it aside and run setup again.`)
    uv(['venv', '--python', '3.12', venv])
  }
  uv(['pip', 'install', '--python', python, 'numpy==2.5.5', 'scipy==1.18.1'])
  const pins = join(root, '.wheels.txt')
  try {
    writeFileSync(pins, wheels)
    uv(['pip', 'install', '--python', python, '--no-deps', '--only-binary', ':all:', '--require-hashes', '-r', pins])
  } finally {
    rmSync(pins, {force: true})
  }
  run(python, [...cloth.args, '--probe'], cloth.options)
  uv(['pip', 'install', '--python', python, 'warp-lang==1.18.0'])
  run(garment.program, [...garment.args, '--probe'], garment.options)
  if (['auto', 'rocm'].includes(requested)) installRocm({python, requested, bakeCommand, uv, run})
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'win32') throw new Error('Use this setup on Windows.')
    const {backend} = parseArgs({options: {backend: {type: 'string'}}}).values
    if (backend) process.env.HUMANOIT_BACKEND = backend
    installCloth()
    console.log('Cloth baking is ready. Restart Humanoit Companion and connect in the editor.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
