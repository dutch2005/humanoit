import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {copyFile,mkdir,writeFile} from 'node:fs/promises'
import {release} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {requestedBackend} from './compute-backend.mjs'
import {version,pythonVersion,pythonTargets,installManagedPython,managedPython} from './managed-python.mjs'

export const hairPython=managedPython
const execute=promisify(execFile)
const targets={
  'darwin-arm64':{...pythonTargets['darwin-arm64'],download:365e6},
  'darwin-x64':{...pythonTargets['darwin-x64'],download:550e6},
  'win32-x64':{...pythonTargets['win32-x64'],download:3020e6}, // Includes NVIDIA CUDA.
}

// Include all possible wheels for this platform in the review revision.
export function hairPythonRevision(){
  const target=targets[process.platform+'-'+process.arch]
  if(!target)return null
  const names=process.platform==='win32'?[target.wheels,'windows-cuda','windows-rocm']:[target.wheels]
  const locks=names.map(name=>createHash('sha256')
    .update(readFileSync(new URL('./hair-python/'+name+'.txt',import.meta.url))).digest('hex'))
  return {version,pythonVersion,target,locks}
}

export function hairPythonUnsupportedReason(platform=process.platform,arch=process.arch,os=release()){
  if(!targets[platform+'-'+arch])return 'Hair generation needs a Mac or 64-bit Windows PC (x64).'
  if(platform==='darwin'&&parseInt(os)<23)return 'Hair generation requires macOS 14 or later.'
  if(platform==='win32'&&parseInt(os)<10)return 'Hair generation requires Windows 10 or later.'
  return ''
}

export function hairPythonSupported(){
  return !hairPythonUnsupportedReason()
}

export function hairPythonDownloadBytes(){
  return targets[process.platform+'-'+process.arch]?.download??0
}

// Use the default adapter only. CUDA 12.8 Update 1 requires driver 572.61
// on Windows. The packaged PyTorch CUDA build supports Turing and later.
export function supportsHairCuda(output){
  const [driver,cap]=output.trim().split(/\r?\n/)[0].split(',').map(Number)
  return driver>=572.61&&cap>=7.5
}

async function cudaAvailable(system){
  try{
    const {stdout}=await execute(join(system,'nvidia-smi.exe'),[
      '--query-gpu=driver_version,compute_cap','--format=csv,noheader,nounits',
    ],{timeout:5000,windowsHide:true})
    return supportsHairCuda(stdout)
  }catch{return false}
}

const amdProbe=fileURLToPath(new URL('../scripts/cloth-bake/amd_gpu.py',import.meta.url))
const lockFile=name=>fileURLToPath(new URL('./hair-python/'+name+'.txt',import.meta.url))

// Keep the shared packages from the CPU lock. Replace only torch, and add the
// kernels for one GPU instead of downloading every supported Radeon.
export function rocmHairLocks(gfx){
  const read=name=>readFileSync(lockFile(name),'utf8').split(/\r?\n/).filter(line=>line&&!line.startsWith('#'))
  const devices=read('windows-rocm').filter(line=>!/gfx/.test(line)||line.includes('-device-'+gfx+'/'))
  if(!devices.some(line=>line.includes(gfx)))return null
  return {shared:read('windows-x64').filter(line=>!/\/torch-/.test(line)).join('\n')+'\n',torch:devices.join('\n')+'\n'}
}

// Neither Windows torch wheel includes the C++ standard library. The pinned
// msvc-runtime wheel installs it under Scripts. Torch adds Library/bin to
// its DLL search path before loading msvcp140.dll, including in isolated mode.
async function prepareWindowsLibraries(venv){
  const destination=join(venv,'Library','bin')
  await mkdir(destination,{recursive:true})
  for(const library of ['msvcp140','msvcp140_1','msvcp140_2','msvcp140_atomic_wait',
    'msvcp140_codecvt_ids','concrt140','vcomp140','vcruntime140_threads']){
    await copyFile(join(venv,'Scripts',library+'.dll'),join(destination,library+'.dll'))
  }
}

export async function installHairPython(home,{progress,signal}={}){
  const reason=hairPythonUnsupportedReason()
  if(reason)throw Error(reason)
  let rocm=false
  return installManagedPython(home,{progress,signal,
    async wheels(target,system,{python,run,work}){
      const windows=process.platform==='win32',requested=requestedBackend()
      const cuda=windows&&['auto','cuda'].includes(requested)&&await cudaAvailable(system)
      if(windows&&!cuda&&['auto','rocm'].includes(requested)){
        const gfx=await run(python,['-IB',amdProbe]).catch(()=>'')
        const locks=gfx&&rocmHairLocks(gfx)
        if(locks){
          rocm=true
          const shared=join(work,'shared.txt'),torch=join(work,'rocm.txt')
          await writeFile(shared,locks.shared)
          await writeFile(torch,locks.torch)
          return [{requirements:shared,message:'Installing local hair packages'},
            {requirements:torch,message:'Installing AMD ROCm for '+gfx,source:'rocm'}]
        }
        if(requested==='rocm')progress?.({message:'No supported AMD GPU found. Installing the CPU packages'})
      }
      const lock=cuda?'windows-cuda':target.wheels
      return {
        requirements:lockFile(lock),
        message:cuda?'Installing NVIDIA CUDA and local hair packages':'Installing local hair packages'
      }
    },
    async check({python,run}){
      if(process.platform==='win32')await prepareWindowsLibraries(dirname(dirname(python)))
      const backend=await run(python,['-IBu','-c',
        "import platform, torch; print(('rocm' if torch.version.hip else 'cuda') if torch.cuda.is_available() else 'metal' if platform.machine() == 'arm64' and torch.backends.mps.is_available() else 'cpu')"])
        // An unsupported AMD driver can end the process. The CPU still works.
        .catch(error=>{if(rocm&&!signal?.aborted)return 'cpu';throw error})
      if(!['cuda','rocm','metal','cpu'].includes(backend))throw Error('Unable to identify the local compute backend.')
      return {backend}
    }
  })
}
