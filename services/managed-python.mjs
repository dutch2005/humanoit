// Only run from the explicit Companion setup action. A private managed Python
// keeps the user's Python, PATH, registry and other Companion features intact.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {promisify} from 'node:util'

const execute=promisify(execFile)
export const version='0.12.23',pythonVersion='3.12.15'
// Astral's published release digests. This uv release also pins the
// SHA-256 of the managed CPython archive for each supported architecture.
export const pythonTargets={
  'darwin-arm64':{
    archive:'uv-aarch64-apple-darwin.tar.gz',size:17044217,
    sha256:'50487ae565ccd96e499056b4674d438f4c53170202617b4c759defe0c6a1b544',
    wheels:'macos-arm64',
  },
  'darwin-x64':{
    archive:'uv-x86_64-apple-darwin.tar.gz',size:21263712,
    sha256:'960da44cb4b73685206ddd250b19e0a117fa41095710c1038f081f5cb613efb4',
    wheels:'macos-x64',
  },
  'win32-x64':{
    archive:'uv-x86_64-pc-windows-msvc.zip',size:18043715,
    sha256:'75d05de6762778c31ee183398de7dd15093fad0ed90b1f236d8205ea5ec00c90',
    wheels:'windows-x64',
  },
  'linux-x64':{
    archive:'uv-x86_64-unknown-linux-gnu.tar.gz',size:19906150,
    sha256:'9167d72b3319674b6303c4cbe071854bba13ebdf3d76b1a7cbdc175471fb66d6',
    wheels:'linux-x64',
  },
  'linux-arm64':{
    archive:'uv-aarch64-unknown-linux-gnu.tar.gz',size:18965616,
    sha256:'6524bd338177ed50d035d39354e12545e993bbeba2ecbddf0480c5b3a81d313f',
    wheels:'linux-arm64',
  },
}

export function managedPython(home,platform=process.platform){
  return resolve(home,'env/.venv',platform==='win32'?'Scripts/python.exe':'bin/python')
}

async function downloadUv(target,work,signal){
  const url='https://github.com/astral-sh/uv/releases/download/'+version+'/'+target.archive
  const timeout=AbortSignal.timeout(180000)
  const response=await fetch(url,{signal:signal?AbortSignal.any([timeout,signal]):timeout})
  if(!response.ok)throw Error('Could not download the Python installer. Check access to GitHub and try again.')
  const data=Buffer.alloc(target.size)
  let offset=0
  for await(const chunk of response.body){
    if(offset+chunk.length>data.length)throw Error('Unexpected Python installer size.')
    data.set(chunk,offset);offset+=chunk.length
  }
  if(offset!==target.size||createHash('sha256').update(data).digest('hex')!==target.sha256)
    throw Error('The Python installer failed its integrity check. Try setup again.')
  await writeFile(join(work,target.archive),data)
}

export async function installManagedPython(home,{progress=()=>{},signal,wheels,check}){
  signal?.throwIfAborted()
  const target=pythonTargets[process.platform+'-'+process.arch]
  if(!target)throw Error('Unsupported platform for automatic Python installation.')
  const windows=process.platform==='win32'
  const system=windows?join(process.env.SystemRoot||'C:\\Windows','System32'):'/usr/bin'
  const root=resolve(home,'env'),python=managedPython(home)
  await mkdir(root,{recursive:true,mode:0o700})
  const work=await mkdtemp(join(root,'.setup-'))
  // Deliberately don't inherit pip indexes, Python environment variables,
  // UV_* overrides, access tokens or application secrets.
  const env={
    LANG:'en_US.UTF-8',HOME:work,TMPDIR:work,PATH:system,
    UV_NO_CONFIG:'1',UV_NO_PROGRESS:'1',UV_CACHE_DIR:join(work,'cache'),
    UV_PYTHON_INSTALL_DIR:join(root,'python'),UV_HTTP_TIMEOUT:'240',
    HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',
  }
  if(windows)Object.assign(env,{SystemRoot:process.env.SystemRoot||'C:\\Windows',
    USERPROFILE:work,TEMP:work,TMP:work,LOCALAPPDATA:work,APPDATA:work})
  async function run(program,args,timeout=300000){
    return (await execute(program,args,{cwd:work,env,signal,timeout,windowsHide:true})).stdout.trim()
  }
  let action='Downloading the Python installer'
  function stage(message){action=message;progress({message})}
  try{
    stage(action)
    await downloadUv(target,work,signal)
    const binary=windows?'uv.exe':target.archive.slice(0,-7)+'/uv'
    await run(join(system,windows?'tar.exe':'tar'),['-xf',target.archive,binary])
    const uv=join(work,binary)
    stage('Installing Python '+pythonVersion)
    await run(uv,['python','install','--no-bin','--no-registry',pythonVersion])
    await run(uv,['venv','--managed-python','--no-python-downloads','--python',pythonVersion,
      '--allow-existing',join(root,'.venv')])
    const packages=(command,...options)=>run(uv,['pip',...command,'--python',python,'--no-index',
      '--require-hashes',...options],3600000)
    async function verify(){
      stage('Checking the installed Python packages')
      await run(uv,['pip','check','--python',python])
      return check({python,run})
    }
    const {requirements,message,gpu}=await wheels(target,system,{python,run,work})
    stage(message)
    // The lock lists every package. Sync also removes an earlier ROCm installation.
    const base=['sync',requirements]
    await packages(base,'--no-build')
    const result=await verify()
    if(!gpu)return result
    try{
      stage(gpu.message)
      // Only a named, hash-pinned source package may build, with the installed setuptools.
      // The first step installed the dependencies. The check finds any that are missing.
      await packages(['install','--requirements',gpu.requirements],'--no-deps','--only-binary',':all:','--no-binary',gpu.source,'--no-build-isolation')
      return await verify()
    }catch(error){
      signal?.throwIfAborted()
      console.warn(action+' failed, using the CPU packages. '+(error.stderr?.trim().split('\n').at(-1).slice(0,300)??''))
      stage('Restoring the CPU packages')
      await packages(base,'--no-build','--reinstall-package',gpu.replaces)
      return await verify()
    }
  }catch(error){
    signal?.throwIfAborted()
    if(error.name==='AbortError')throw error
    if(error.stderr===undefined&&error.code===undefined&&!(error instanceof TypeError))throw error
    const storage=/no space|disk full|not enough space/i.test(error.stderr??'')
    const advice=storage?'Free up disk space and try setup again.':
      windows&&action.startsWith('Checking')?'Check the Microsoft Visual C++ x64 runtime, then try again.':
      'Check your connection and free disk space, then try setup again.'
    throw Error(action+' failed. '+advice,{cause:error})
  }finally{
    await rm(work,{recursive:true,force:true,maxRetries:3})
  }
}
