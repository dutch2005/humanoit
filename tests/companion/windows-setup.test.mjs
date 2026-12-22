import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {mkdtemp, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {nativeRuntime} from '../../companion/native.mjs'
import {installCloth} from '../../companion/windows/setup.mjs'

// Keep the real temp directory and command construction. Substitute only
// subprocesses so testing a package cannot install dependencies on the host.
async function setupFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'Humanoit & cloth! '))
  t.after(() => rm(root, {recursive: true, force: true}))
  const runtime = nativeRuntime({env: {FORMA_NEDO_HOME: root}})
  const calls = []
  function run(program, args, options) {
    calls.push({program, args, options})
    if (program === 'git.exe') {
      if (args[2] === 'checkout') writeFileSync(join(args[1], 'revision'), args.at(-1))
      if (args[2] === 'rev-parse') return readFileSync(join(args[1], 'revision'), 'utf8')
      if (args[2] === 'status') return ''
    }
    if (args.includes('--require-hashes')) calls.wheels = readFileSync(args.at(-1), 'utf8')
    if (program === 'uv.exe' && args[0] === 'venv') {
      const python = runtime.bakeCommand(null).program
      mkdirSync(dirname(python), {recursive: true})
      writeFileSync(python, 'mock Python')
    }
  }
  return {runtime, root, calls, run}
}

test('Windows cloth setup pins both sources and tests the exact companion commands', async t => {
  const {runtime, root, calls, run} = await setupFixture(t)
  installCloth(runtime, run)
  assert.deepEqual((await readdir(root)).sort(), ['metal', 'source', 'venv'])
  const refs = calls.filter(({args}) => args[2] === 'checkout').map(({args}) => args.at(-1))
  assert.equal(refs.length, 2)
  const setup = readFileSync(new URL('../../scripts/cloth-bake/setup.sh', import.meta.url), 'utf8')
  for (const revision of refs) {
    assert.match(revision, /^[0-9a-f]{40}$/)
    assert.ok(setup.includes(revision), 'the same upstream revision should be used on macOS and Windows')
  }
  // Every binary is an official wheel with a pinned hash. Nothing builds from
  // source, so setup works without Visual Studio.
  const pins = calls.wheels.trim().split('\n')
  assert.deepEqual(pins.map(line => line.split('==')[0]), ['nedo-blender-native', 'ziglang'])
  for (const line of pins) assert.match(line, /^[a-z-]+==[\d.]+ --hash=sha256:[a-f0-9]{64}$/)
  assert.ok(calls.some(({args}) => args.includes('--require-hashes') && args.includes('--only-binary') && args.includes('--no-deps')))
  assert.ok(!calls.some(({args}) => args[0] === 'pip' && args.includes(join(root, 'source'))))
  const probes = calls.filter(({args}) => args.includes('--probe'))
  assert.deepEqual(probes, [null, 'auto'].map(backend => {
    const {program, args, options} = runtime.bakeCommand(backend)
    return {program, args: [...args, '--probe'], options}
  }))
  // uv keeps its cache and downloaded Python in the Humanoit data root.
  for (const {options} of calls.filter(({program}) => program === 'uv.exe')) {
    assert.equal(options.env.UV_CACHE_DIR, runtime.paths.uvCache)
    assert.equal(options.env.UV_PYTHON_INSTALL_DIR, runtime.paths.python)
    assert.equal(options.env.UV_PYTHON_PREFERENCE, 'only-managed')
  }
  const packages = calls.filter(({program, args}) => program === 'uv.exe' && args[0] === 'pip')
    .flatMap(({args}) => args.filter(arg => arg.includes('==')))
  assert.deepEqual(packages.sort(), setup.match(/[a-z-]+==[\d.]+/g).sort(),
    'macOS and Windows should install matching versions of the Python solver dependencies')
  calls.length = 0
  installCloth(runtime, run)
  assert.ok(!calls.some(({args}) => ['clone', 'venv'].includes(args[0])))
  assert.equal(calls.filter(({args}) => args.includes('--probe')).length, 2)
})

test('Windows cloth setup adds ROCm only for a detected AMD GPU and keeps the CPU when it fails', async t => {
  t.mock.method(console, 'warn', () => {})
  t.mock.method(console, 'log', () => {})
  const {runtime, calls, run} = await setupFixture(t)
  const amd = gpu => (program, args, options) => args.some(arg => arg.endsWith('amd_gpu.py')) ? gpu : run(program, args, options)
  const torch = () => calls.filter(({args}) => args.some(arg => arg.startsWith('torch')))
  for (const [requested, gpu] of [['auto', ''], ['rocm', ''], ['cpu', 'gfx1031'], ['cuda', 'gfx1031']]) {
    installCloth(runtime, amd(gpu), requested)
    assert.equal(torch().length, 0, requested)
  }
  calls.length = 0
  installCloth(runtime, amd('gfx1031'), 'auto')
  assert.ok(torch()[0].args.includes('torch[device-gfx1031]==2.15.0+rocm10.2.0'))
  const probes = calls.filter(({args}) => args.includes('--probe')).map(({args}) => args.slice(-3))
  assert.ok(probes.some(args => args.includes('rocm')) && probes.some(args => args.includes('--rocm-optimizer')))
  assert.doesNotThrow(() => installCloth(runtime, (program, args, options) => {
    if (args.includes('rocm') && args.includes('--probe')) throw new Error('HIP crashed')
    return amd('gfx1031')(program, args, options)
  }, 'auto'))
  assert.match(console.warn.mock.calls.at(-1).arguments[0], /uses the CPU.*HIP crashed/)
})

test('Windows cloth setup preserves an existing unrecognized source checkout', async t => {
  const {runtime, root, calls, run} = await setupFixture(t)
  mkdirSync(join(root, 'source'))
  const existing = join(root, 'source', 'revision')
  writeFileSync(existing, 'user revision')
  assert.throws(() => installCloth(runtime, run), /Expected a clean/)
  assert.equal(readFileSync(existing, 'utf8'), 'user revision')
  assert.ok(!calls.some(({args}) => args.includes('checkout') || args.includes('pip')))
})

test('a failed Windows download can be retried without touching unrelated files', async t => {
  const {runtime, root, run} = await setupFixture(t)
  writeFileSync(join(root, 'unrelated'), 'keep')
  assert.throws(() => installCloth(runtime, (program, args, options) => {
    if (args[0] === 'clone') throw new Error('bad network')
    run(program, args, options)
  }), /bad network/)
  assert.deepEqual(await readdir(root), ['unrelated'])
  installCloth(runtime, run)
  assert.equal(readFileSync(join(root, 'unrelated'), 'utf8'), 'keep')
})
