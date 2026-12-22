import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {constants,accessSync,existsSync,readFileSync,statSync} from 'node:fs'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {amdEnvironment} from './compute-backend.mjs'
import {humanoitPaths} from './humanoit-home.mjs'
import {hasHairAssets,installHairAssets} from './safe-hair-assets.mjs'
import {hairPython,hairPythonUnsupportedReason,installHairPython} from './safe-hair-python.mjs'
import {hairPackage,packageVerifier,readHairReceipt,templates,writeHairReceipt} from './safe-hair-package.mjs'

const execute=promisify(execFile)
export const hairWorker=fileURLToPath(new URL('../scripts/hair-studio/safe-hair.py',import.meta.url))
const builder=fileURLToPath(new URL('../scripts/hair-studio/build-safe-template.py',import.meta.url))
const externalFiles=[
  'model/source/SAFE-Hair/safe_hair/wild.py','features/dinov2/models/vision_transformer.py',
  'assets/safehair_hair20k.pt','assets/curl_bank.npz','assets/face_landmarker.task',
  'assets/face-parsing/config.json','assets/face-parsing/preprocessor_config.json','assets/face-parsing/model.safetensors'
]
// Environments contain absolute paths and platform-specific wheels. Keep them
// outside the signed application so they survive an upgrade or a moved bundle.
export function managedHairHome(){
  return humanoitPaths().safeHair
}

function complete(path){
  const s=statSync(path,{throwIfNoEntry:false})
  return s?.isFile()&&s.size>0
}
function installed(home,managed){
  try{
    accessSync(hairPython(home),constants.X_OK)
    if(!complete(hairWorker)||!templates.every(file=>complete(join(home,file))))return false
    return managed?hasHairAssets(home):externalFiles.every(file=>complete(join(home,file)))
  }catch{return false}
}

// Both the source editor and Companion require an explicit opt-in before
// running any interpreter outside the managed per-user installation.
function externalHome(){
  if(process.env.HUMANOIT_SAFE_HAIR_HOME)return resolve(process.env.HUMANOIT_SAFE_HAIR_HOME)
}

// Keep provider secrets out of child processes. Windows needs SystemRoot and
// a temp directory even with Python's isolated mode.
export function hairWorkerOptions(cwd,python){
  const env={PATH:process.platform==='darwin'?dirname(python):process.env.PATH,
    MPL_IGNORE_SYSTEM_FONTS:'1',MPLBACKEND:'Agg',LANG:'en_US.UTF-8',TMPDIR:cwd,TMP:cwd,TEMP:cwd,...amdEnvironment()}
  // The worker compares this with its PyTorch build, also in an external runtime.
  if(process.env.HUMANOIT_BACKEND)env.HUMANOIT_BACKEND=process.env.HUMANOIT_BACKEND
  for(const name of ['SystemRoot','WINDIR','SystemDrive','ComSpec'])
    if(process.env[name])env[name]=process.env[name]
  return {cwd,env,windowsHide:true,killSignal:'SIGKILL',maxBuffer:512*1024}
}

async function runCheck(home,progress,script,args,label,signal){
  // Node owns the scratch directory, including when the worker is killed.
  // Build on the destination volume for atomic file replacements on Windows.
  const root=script===builder?join(home,'assets'):tmpdir()
  const cwd=await mkdtemp(join(root,'.humanoit-hair-check-'))
  try{
    const child=execute(hairPython(home),['-IBu',script,...args,home],{
      ...hairWorkerOptions(cwd,hairPython(home)),signal,timeout:35*60*1000
    })
    let ready,problem
    createInterface({input:child.child.stdout}).on('line',line=>{
      let result
      try{result=JSON.parse(line)}catch{return}
      if(result.stage==='ready')ready=result
      else if(result.stage==='error')problem=result.message
      else if(typeof result.message==='string')progress({message:result.message})
    })
    try{await child}catch(e){
      signal?.throwIfAborted()
      if(e.killed)throw Error(label+' timed out. Try setup again.')
      throw Error(problem||label+' failed. Check the local Python installation and retry.')
    }
    if(!ready)throw Error(problem||label+' did not complete.')
    return ready
  }finally{await rm(cwd,{recursive:true,force:true,maxRetries:3})}
}

async function provision(home,progress,signal){
  progress({message:'Setting up Python and local dependencies…'})
  const {backend:found}=await installHairPython(home,{progress,signal})
  progress({message:'Checking model files…'})
  await installHairAssets(home,{progress,signal})
  progress({message:'Building the head template on this computer…'})
  await runCheck(home,progress,builder,[],'Building the head template',signal)
  progress({message:'Testing the models and compute device…'})
  const test=args=>runCheck(home,progress,hairWorker,['--probe',...args],'Testing SAFE-Hair',signal)
  try{return (await test(found==='cpu'?['--cpu']:[])).backend}
  catch(error){
    signal?.throwIfAborted()
    if(found!=='rocm')throw error
    progress({message:'The AMD GPU failed its test. Testing the CPU…'})
    return (await test(['--cpu'])).backend
  }
}

function readOwner(lock){
  try{
    const pid=Number(readFileSync(lock,'utf8'))
    if(Number.isSafeInteger(pid)&&pid>0){
      process.kill(pid,0)
      return pid
    }
  }catch(e){if(e.code==='EPERM')return true}
  return false
}

// The paired service and source editor can be running on the same computer.
// A crash leaves a stale PID, never a successful installation receipt.
async function claim(home,lock){
  await mkdir(home,{recursive:true,mode:0o700})
  if(!readOwner(lock)&&existsSync(lock)&&Date.now()-statSync(lock).mtimeMs>5000)
    await rm(lock,{force:true})
  try{await writeFile(lock,String(process.pid),{flag:'wx',mode:0o600})}
  catch(e){
    if(e.code!=='EEXIST')throw e
    throw Error('Another Companion is setting up hair. Check again when it finishes.')
  }
}

const backends=['metal','cuda','rocm','cpu']
export function hairSetup({external=externalHome(),home=external||managedHairHome(),signal,
    install=provision,check=installed,unsupported=hairPythonUnsupportedReason()}={}){
  const managed=!external
  const receipt=join(home,'ready.json'),lock=join(home,'install.pid')
  const verify=packageVerifier(home)
  let running,controller,problem,damaged
  function status(){
    if(running)return running
    if(!managed)return check(home,false)?
      {state:'ready',source:'external',message:'Using the configured SAFE-Hair runtime.'}:
      {state:'unsupported',message:'Check HUMANOIT_SAFE_HAIR_HOME or remove the override and restart to run setup.'}
    if(unsupported)return {state:'unsupported',message:unsupported}
    if(readOwner(lock))return {state:'installing',message:'Another Companion is setting up hair on this computer…'}
    if(existsSync(receipt)){
      try{
        const {backend}=readHairReceipt(home)
        if(check(home,true)&&damaged!==statSync(receipt).mtimeMs)return {state:'ready',backend}
      }catch{}
      problem??='The local hair package is incomplete or outdated. Review setup to repair it.'
    }
    return {...hairPackage,state:problem?'error':'idle',message:problem}
  }
  async function prepare(){
    if(!managed)return
    try{await verify(signal)}
    catch{
      signal?.throwIfAborted()
      damaged=statSync(receipt,{throwIfNoEntry:false})?.mtimeMs
      problem='SAFE-Hair failed its integrity check. Review setup to repair the installation.'
      throw Error(problem)
    }
  }
  async function setup(job,cancelId){
    await claim(home,lock)
    try{
      job.throwIfAborted()
      await rm(receipt,{force:true})
      const backend=await install(home,({message,bytes,totalBytes})=>{
        if(!job.aborted)running={state:'installing',cancelId,message,bytes,totalBytes}
      },job)
      job.throwIfAborted()
      if(!backends.includes(backend)||!check(home,true))throw Error('The local SAFE-Hair verification failed.')
      running={state:'installing',message:'Recording verified local files…'}
      await writeHairReceipt(home,backend,job)
      damaged=undefined
    }finally{await rm(lock,{force:true})}
  }
  function start(input){
    if(typeof input?.cancel==='string'&&Object.keys(input).length===1){
      if(!running?.cancelId||input.cancel!==running.cancelId)
        throw Error('That installation has already finished. Check setup again.')
      running={state:'installing',message:'Stopping setup…'}
      controller.abort()
      return running
    }
    if(input?.accepted!==true||input.revision!==hairPackage.revision||Object.keys(input).length!==2)
      throw Error('Review and accept the current SAFE-Hair terms to start setup.')
    const current=status()
    if(current.state==='unsupported')throw Error(current.message)
    if(current.state==='ready'||current.state==='installing')return current
    problem=null
    controller=new AbortController()
    const job=signal?AbortSignal.any([signal,controller.signal]):controller.signal
    const cancelId=randomUUID()
    running={state:'installing',cancelId,message:'Starting setup…'}
    setup(job,cancelId).catch(error=>{
      // Do not expose local filesystem paths or child-process command lines.
      problem=controller.signal.aborted?'Setup cancelled. Verified files will be reused when you resume.':
        signal?.aborted?'Setup was interrupted. Start it again to continue.':
        error.code==='ENOSPC'?'Not enough free space. Free up disk space and retry.':
        error.code?'Could not write the local SAFE-Hair installation. Check disk space and permissions.':
        error.message
    }).finally(()=>{running=controller=null})
    return running
  }
  return {home,python:hairPython(home),status,start,prepare}
}
