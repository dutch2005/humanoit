import {execFile} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {hairSetup,hairWorker,hairWorkerOptions} from './safe-hair-setup.mjs'
import {hairPackage,readPortrait,readStrandResult,writePortrait} from './safe-hair-package.mjs'
import {promisify} from 'node:util'

const execute=promisify(execFile)
class SolveError extends Error {}
async function run(python,home,raw,job,signal,cpu){
  // Scratch files include the portrait and masks. Keep them outside Vite's
  // document root, discard on every exit, and cache only the strand export.
  const cwd=await mkdtemp(join(tmpdir(),'humanoit-safe-hair-'))
  try{
    await writePortrait(cwd,raw,signal)
    // Older workers ignore this variable and still return plain SHF1.
    const options=hairWorkerOptions(cwd,python)
    options.env.HUMANOIT_HAIR_PIGMENT='1'
    const proc=execute(python,['-IBu',hairWorker,...cpu?['--cpu']:[],home],{
      ...options,signal,timeout:20*60*1000,
    })
    let edge,rejection
    createInterface({input:proc.child.stdout}).on('line',line=>{
      let event
      try{event=JSON.parse(line)}catch{return}
      const {stage,message,iteration}=event
      if(typeof stage!=='string'||typeof message!=='string')return
      if(stage==='error')rejection=message
      else job.status={stage,message,...(Number.isInteger(iteration)?{iteration}:{})}
      if(Number.isFinite(event.edge))edge=event.edge
    })
    try{await proc}catch(error){
      if(error.killed)throw new SolveError('The local SAFE-Hair solve timed out.')
      if(rejection)throw new SolveError(rejection)
      signal.throwIfAborted()
      if(!cpu&&/^SAFE-Hair is trying ROCm/m.test(error.stderr)){
        console.warn('ROCm could not finish the portrait hair, using the CPU. '+error.stderr.trim().split('\n').at(-1).slice(0,300))
        job.status={stage:'loading',message:'The AMD GPU could not finish. Starting again on the CPU'}
        return await run(python,home,raw,job,signal,true)
      }
      throw error
    }
    return await readStrandResult(cwd,edge,true)
  }finally{
    await rm(cwd,{recursive:true,force:true})
  }
}

export function safeHairService(external){
  const lifetime=new AbortController()
  const setup=hairSetup({external,signal:lifetime.signal})
  const {home,python}=setup
  const available=()=>setup.status().state==='ready'
  // Setup records the CPU when the GPU failed its test. A different requested
  // backend also uses the CPU instead of silently running the installed one.
  function useCPU({backend}){
    const requested=process.env.HUMANOIT_BACKEND?.trim().toLowerCase()
    return backend==='cpu'||requested==='cpu'||
      !!backend&&['metal','cuda','rocm'].includes(requested)&&requested!==backend
  }

  // One local model at a time across all tabs. Four retained jobs bound the
  // result cache to less than 100 MiB, without persisting user photos.
  const jobs=new Map()
  let active
  async function start(input){
    if(!input||Object.keys(input).length!==1)throw Error('Choose a JPEG or PNG portrait.')
    const raw=readPortrait(input.image)
    const hash=createHash('sha256').update(raw).digest('hex')
    for(const [task,job] of jobs){
      if(job.hash===hash&&!job.error)return {task}
    }
    if(active)throw Error('A SAFE-Hair solve is already running. Wait for it to finish.')
    if(!available())throw Error('Install the local SAFE-Hair runtime or set HUMANOIT_SAFE_HAIR_HOME.')
    if(jobs.size>=4)jobs.delete(jobs.keys().next().value)
    const task=randomUUID()
    const job={hash,status:{stage:'loading',message:'Reading the portrait'}}
    jobs.set(task,job)
    const cpu=useCPU(setup.status())
    active=setup.prepare().then(()=>run(python,home,raw,job,lifetime.signal,cpu),
      error=>{throw new SolveError(error.message)}).then(bytes=>{job.bytes=bytes},error=>{
      job.error=error instanceof SolveError?error.message:
        'SAFE-Hair failed while '+job.status.message.toLowerCase()+'. Check the local runtime.'
    }).finally(()=>{active=null})
    return {task}
  }
  async function poll({task,pigment}={}){
    const job=jobs.get(task)
    if(!job)throw Error('Unknown or expired SAFE-Hair job. Choose the portrait again.')
    if(job.error)throw Error(job.error)
    // Only v1-aware clients request the optional evidence. Reuse the
    // same immutable solve on resume, including from an older editor.
    if(job.bytes?.legacySize&&pigment!==1){
      const bytes=job.bytes.subarray(0,job.bytes.legacySize)
      if(Number.isFinite(job.bytes.edge))bytes.edge=job.bytes.edge
      return bytes
    }
    return job.bytes??job.status
  }
  return {
    get busy(){return !!active||setup.status().state==='installing'},
    get available(){return available()},
    get setupStatus(){
      const state=setup.status()
      return state.state==='ready'?{...state,...useCPU(state)?{backend:'cpu'}:{},notice:hairPackage.notice,pigment:1}:state
    },
    install:setup.start,start,poll,close:()=>lifetime.abort()
  }
}
