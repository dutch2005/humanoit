import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {nativeRuntime} from '../../companion/native.mjs'
import {amdEnvironment,graphEnabled,hasRocmTorch,requestedBackend} from '../../services/compute-backend.mjs'
import {rocmHairLock} from '../../services/safe-hair-python.mjs'

const linux={platform:'linux',arch:'x64',home:'/home/test',env:{PATH:'/usr/bin'}}
const reply=backend=>Buffer.from(JSON.stringify({backend}))
// Answer like the real probes: each command reports the device it was asked to test.
function runtime(options,{fails=[],...rest}={}){
  const calls=[],warnings=[]
  const native=nativeRuntime({...linux,rocmTorch:()=>true,warn:text=>warnings.push(text),...options,probe:async({args,options:{env}},timeout)=>{
    const at=args.indexOf('--backend')
    const device=at>0?args[at+1]:args.includes('--rocm-optimizer')?'rocm':args.includes('--metal-optimizer')?'metal':
      args.some(arg=>arg.endsWith('garment.py'))?rest.auto??'cpu':'cpu'
    calls.push({device,env,timeout})
    if(fails.includes(device)&&rest.killed)rest.wait?.(timeout)
    if(fails.includes(device))throw Object.assign(Error('exit 1'),{log:Buffer.from(rest.log??''),killed:rest.killed})
    return reply(device)
  }})
  return {calls,warnings,native,async backends(){
    const [{cloth},{garment}]=await Promise.all(['cloth','garment'].map(key=>native.nativeCapabilities(key)))
    return [cloth.backend,garment.backend]
  }}
}

test('the backend choice is validated and the graph flags have a clear order',()=>{
  assert.equal(requestedBackend({}),'auto')
  assert.equal(requestedBackend({HUMANOIT_BACKEND:' ROCm '}),'rocm')
  assert.throws(()=>requestedBackend({HUMANOIT_BACKEND:'vulkan'}),/auto, metal, cuda, rocm, cpu/)
  for(const [env,cuda,rocm] of [
    [{},false,true],
    [{HUMANOIT_CUDA_GRAPH:'1'},true,true],
    [{HUMANOIT_CUDA_GRAPH:'yes'},false,true],
    [{HUMANOIT_GPU_GRAPH:'1'},true,true],
    [{HUMANOIT_GPU_GRAPH:'0'},false,false],
    [{HUMANOIT_GPU_GRAPH:'0',HUMANOIT_ROCM_GRAPH:'1'},false,true],
    [{HUMANOIT_GPU_GRAPH:'1',HUMANOIT_CUDA_GRAPH:'0'},false,true]
  ])assert.deepEqual([graphEnabled('cuda',env),graphEnabled('rocm',env)],[cuda,rocm],JSON.stringify(env))
})

test('ROCm is its own backend for both cloth services and receives the AMD settings',async()=>{
  const {native,calls,backends}=runtime({env:{...linux.env,HSA_OVERRIDE_GFX_VERSION:'10.3.0',HIP_VISIBLE_DEVICES:'0',GEMINI_API_KEY:'private'}})
  assert.deepEqual(await backends(),['rocm','rocm'])
  assert.deepEqual(calls.map(call=>call.device),['rocm','rocm'])
  for(const {env} of calls){
    assert.equal(env.HSA_OVERRIDE_GFX_VERSION,'10.3.0')
    assert.equal(env.HIP_VISIBLE_DEVICES,'0')
    assert.equal(env.GEMINI_API_KEY,undefined)
    assert.equal(env.HUMANOIT_CUDA_GRAPH,undefined)
  }
  assert.deepEqual(native.bakeCommand('rocm').args.slice(-2),['--backend','rocm'])
  assert.deepEqual(native.bakeCommand(null,true,'rocm').args.slice(-2),['--rocm-optimizer','--progress'])
  assert.deepEqual(amdEnvironment({HSA_OVERRIDE_GFX_VERSION:'',PATH:'/bin'}),{})
})

test('a missing or crashing HIP runtime falls back to a separately tested CPU with a useful message',async()=>{
  const broken=runtime({},{fails:['rocm'],log:'noise\nROCm unavailable, using the CPU network: no device HSA_OVERRIDE_GFX_VERSION\n'})
  assert.deepEqual(await broken.backends(),['cpu','cpu'])
  assert.equal(broken.warnings.length,2)
  assert.match(broken.warnings[0],/^ROCm unavailable, .*HSA_OVERRIDE_GFX_VERSION$/)
  // A driver abort leaves no Python message at all.
  const aborted=runtime({},{fails:['rocm']})
  assert.deepEqual(await aborted.backends(),['cpu','cpu'])
  assert.match(aborted.warnings[0],/HSA_OVERRIDE_GFX_VERSION/)
})

test('a hung ROCm probe leaves the CPU check enough time before the editor gives up',async t=>{
  t.mock.timers.enable({apis:['Date']})
  const client=await readFile(new URL('../../src/platform/web/companion.js',import.meta.url),'utf8')
  const limit=Number(client.match(/includes\(key\)\?(\d+):/)[1])
  for(const key of ['cloth','garment'])for(const env of [{},{HUMANOIT_BACKEND:'rocm'}]){
    const {native,calls}=runtime({env},{fails:['rocm'],killed:true,wait:ms=>t.mock.timers.tick(ms)})
    assert.equal((await native.nativeCapabilities(key))[key].backend,'cpu')
    assert.deepEqual(calls.map(call=>call.device),['rocm','cpu'])
    assert.ok(calls.reduce((sum,call)=>sum+call.timeout,0)<limit,key)
  }
  // A quick failure or an explicit CPU keeps the full time for a cold kernel build.
  for(const env of [{},{HUMANOIT_BACKEND:'cpu'}]){
    const {native,calls}=runtime({env},{fails:['rocm']})
    await native.nativeCapabilities('garment')
    assert.equal(calls.at(-1).timeout,35000)
  }
})

test('NVIDIA, Apple and CPU computers keep their devices and never start a ROCm probe',async()=>{
  const nvidia=runtime({rocmTorch:()=>false},{auto:'cuda'})
  assert.deepEqual(await nvidia.backends(),['cpu','cuda'])
  assert.ok(!nvidia.calls.some(call=>call.device==='rocm'))
  const apple=runtime({platform:'darwin',arch:'arm64'})
  assert.deepEqual(await apple.backends(),['metal','metal'])
  assert.ok(!apple.calls.some(call=>call.device==='rocm'))
  for(const env of [{HUMANOIT_BACKEND:'cpu'},{HUMANOIT_BACKEND:'cuda'},{HUMANOIT_ROCM_GRAPH:'0'},{HUMANOIT_GPU_GRAPH:'0'}])
    assert.ok(!(await runtime({env}).backends()).includes('rocm'),JSON.stringify(env))
  assert.deepEqual(await runtime({platform:'darwin',arch:'arm64',env:{HUMANOIT_BACKEND:'cpu'}}).backends(),['cpu','cpu'])
  assert.deepEqual(await runtime({platform:'darwin',arch:'arm64',env:{HUMANOIT_BACKEND:'rocm'}}).backends(),['cpu','cpu'])
  // An explicit choice still tests the device when the package check finds nothing.
  assert.deepEqual(await runtime({rocmTorch:()=>false,env:{HUMANOIT_BACKEND:'rocm'}}).backends(),['rocm','rocm'])
})

test('an invalid backend is reported instead of silently ignored',async()=>{
  const {native}=runtime({env:{HUMANOIT_BACKEND:'opencl'}})
  const {garment}=await native.nativeCapabilities('garment')
  assert.equal(garment.available,false)
  assert.match(garment.reason,/HUMANOIT_BACKEND/)
})

test('voice reports the provider that ran, and the CPU when none is named',async()=>{
  for(const [log,expected] of [['Voice backend: rocm\n','rocm'],['x\nVoice backend: directml\n','directml'],['','cpu'],['Voice backend: other\n','cpu']]){
    const output=Buffer.alloc(16)
    output.write('UHV1')
    output.writeUInt32LE(3200,4)
    const {nativeCapabilities}=nativeRuntime({...linux,probe:async()=>Object.assign(output,{log:Buffer.from(log)})})
    assert.equal((await nativeCapabilities('voice')).voice.backend,expected)
  }
})

test('voice repeats on the CPU only when an AMD provider ended the process',async()=>{
  const output=Buffer.alloc(16)
  output.write('UHV1')
  output.writeUInt32LE(3200,4)
  for(const [log,available,runs] of [['Voice is trying DmlExecutionProvider\n',true,2],['No module named onnxruntime\n',false,1]]){
    const backends=[]
    const {nativeCapabilities}=nativeRuntime({...linux,warn(){},probe:async({options:{env}})=>{
      backends.push(env.HUMANOIT_BACKEND)
      if(env.HUMANOIT_BACKEND==='cpu')return output
      throw Object.assign(Error('crash'),{log:Buffer.from(log)})
    }})
    assert.equal((await nativeCapabilities('voice')).voice.available,available)
    assert.equal(backends.length,runs)
  }
})

test('only a ROCm build of PyTorch counts as installed',async t=>{
  const venv=await mkdtemp(join(tmpdir(),'humanoit-rocm-'))
  t.after(()=>rm(venv,{recursive:true,force:true}))
  for(const [windows,site] of [[true,'Lib/site-packages'],[false,'lib64/../lib/python3.12/site-packages']]){
    assert.equal(hasRocmTorch(venv,windows),false)
    await mkdir(join(venv,site,'torch-2.11.0+cu128.dist-info'),{recursive:true})
    assert.equal(hasRocmTorch(venv,windows),false)
    await mkdir(join(venv,site,'torch-2.15.0+rocm7.14.dist-info'),{recursive:true})
    assert.equal(hasRocmTorch(venv,windows),true)
    await rm(join(venv,windows?'Lib':'lib'),{recursive:true})
  }
})

test('hair installs pinned ROCm packages for one GPU',async()=>{
  const lock=await readFile(new URL('../../services/hair-python/windows-rocm.txt',import.meta.url),'utf8')
  for(const line of lock.trim().split(/\r?\n/).slice(1))
    assert.match(line,/^https:\/\/stable\.repo\.amd\.com\/rocm\/whl-next\/\S+\.(whl|tar\.gz) --hash=sha256:[a-f0-9]{64}$/)
  const files=rocmHairLock('gfx1031').trim().split('\n').map(line=>line.split(' ')[0].split('/').at(-1))
  assert.equal(files.length,7)
  assert.equal(files.filter(file=>file.includes('gfx1031')).length,2)
  assert.equal(files.filter(file=>file.includes('gfx')).length,2)
  assert.ok(files.some(file=>file.startsWith('torch-2.15.0%2Brocm')))
  assert.deepEqual(files.filter(file=>file.endsWith('.tar.gz')),['rocm-10.2.0.tar.gz'])
  assert.equal(rocmHairLock('gfx1036'),null)
})
