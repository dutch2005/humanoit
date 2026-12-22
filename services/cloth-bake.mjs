import {createHash} from 'node:crypto'
import {statSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {bakeCommand,nativeCapabilities} from '../companion/native.mjs'
import {graphEnabled} from './compute-backend.mjs'

const limit=64*1024*1024
const local=/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const fail=(status,message)=>Object.assign(Error(message),{status})

const garment=new URL('../scripts/cloth-bake/garment.py',import.meta.url)
const portable=new URL('../scripts/cloth-bake/garment_portable.py',import.meta.url)
const cuda=new URL('../scripts/cloth-bake/garment_cuda.py',import.meta.url)
const rocm=new URL('../scripts/cloth-bake/rocm_optimizer.py',import.meta.url)

export function runBake(input,signal,device,write,optimizer){
  return new Promise((accept,reject)=>{
    const {program,args,options}=bakeCommand(device,!!write,optimizer)
    const child=spawn(program,args,options)
    let output='',log='',failure,bytes=0
    function stop(error){
      failure=error
      child.kill('SIGKILL')
    }
    const cancel=()=>stop(fail(499,'Bake cancelled.'))
    // Garments report progress every 15 substeps. A five-second garment
    // trajectory may take longer than a still when the GPU is shared.
    const timeout=()=>stop(fail(504,'The local cloth bake timed out.'))
    const timer=setTimeout(timeout,180000)
    const deadline=device?setTimeout(timeout,600000):null
    signal?.addEventListener('abort',cancel,{once:true})
    if(signal?.aborted)cancel()
    child.on('error',()=>{failure=fail(503,'Install the local NeDO solver with the cloth setup tool.')})
    child.stderr.on('data',chunk=>{
      log=(log+chunk).slice(-1024)
      const notice=/^ROCm unavailable.*/m.exec(chunk)
      if(notice)console.warn(notice[0].slice(0,600))
    })
    child.stdout.on('data',chunk=>{
      if(device)timer.refresh()
      if((bytes+=chunk.length)>limit)return stop(fail(500,'NeDO returned too much data.'))
      if(write)write(chunk)
      else output+=chunk
    })
    child.stdin.on('error',()=>{}) // Early exit reports its cause on close.
    child.on('close',code=>{
      clearTimeout(timer)
      clearTimeout(deadline)
      signal?.removeEventListener('abort',cancel)
      if(failure)return reject(failure)
      if(code!==0)return reject(fail(422,log.trim().split('\n').at(-1).slice(0,220)||'The local cloth solve failed.'))
      if(write)return accept()
      try{accept(JSON.parse(output))}
      catch{reject(fail(500,'Invalid result from NeDO.'))}
    })
    child.stdin.end(input)
  })
}

// One request owns one job. Closing it cancels native work. No mesh files,
// persistent queues, remote credentials or always-on Python server.
function install(server){
  const jobs=new Set()
  // The two solvers run in independent processes. Bound each backend to a
  // single job across all tabs, including while an aborted process exits.
  const tails={garment:Promise.resolve(),cloth:Promise.resolve()}
  // Small RAM-only cache. The complete trajectory, constraints, material
  // coefficients, solver revision and backend must match byte for byte.
  const recent=new Map()
  server.httpServer?.once('close',()=>{for(const job of jobs)job.abort()})
  server.middlewares.use(async(req,res,next)=>{
    const metal=req.url==='/api/clothing/nedo/metal'
    const pattern=metal||req.url==='/api/clothing/nedo/garment'
    if(!pattern&&req.url!=='/api/clothing/bake')return next()
    res.setHeader('Content-Type','application/json')
    res.setHeader('Cache-Control','no-store')
    const reply=(status,data)=>{
      if(res.destroyed)return
      res.statusCode=status
      res.end(JSON.stringify(data))
    }
    const {host,origin}=req.headers
    if(!local.test(host)||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)||
       (origin&&origin!=='http://'+host&&origin!=='https://'+host))return reply(403,{error:'Local requests only.'})
    if(req.method!=='POST'||req.headers['content-type']!=='application/json')return reply(400,{error:'POST application/json required.'})
    const job=new AbortController()
    jobs.add(job)
    res.once('close',()=>job.abort())
    let release
    try{
      let size=0
      const chunks=[]
      for await(const chunk of req){
        if((size+=chunk.length)>limit)throw fail(413,'The mesh exceeds the 64 MiB bake limit.')
        chunks.push(chunk)
      }
      const data=Buffer.concat(chunks)
      if(!data.length)throw fail(400,'A garment and a body are required.')
      // An aborted fetch can overlap the next request while the native
      // process exits. Hold its slot until close, including across tabs.
      const lane=pattern?'garment':'cloth'
      const previous=tails[lane]
      tails[lane]=new Promise(resolve=>{release=resolve})
      await previous
      if(job.signal.aborted||res.destroyed)return
      const stream=pattern||req.headers.accept==='application/x-ndjson'
      if(stream)res.setHeader('Content-Type','application/x-ndjson')
      if(pattern){
        const status=metal?{backend:'metal'}:(await nativeCapabilities('garment')).garment
        if(job.signal.aborted||res.destroyed)return
        const device=status.backend
        if(!device)throw fail(503,status.reason)
        const revision=[statSync(garment).mtimeMs,device==='metal'?0:statSync(portable).mtimeMs]
        if(device==='cuda'&&graphEnabled('cuda'))revision.push(statSync(cuda).mtimeMs)
        if(device==='rocm')revision.push(statSync(rocm).mtimeMs)
        const key=createHash('sha256').update(device).update(String(revision)).update(data).digest('hex')
        const hit=req.headers['cache-control']!=='no-cache'&&recent.get(key)
        if(hit)return res.end(hit)
        const result=[]
        res.write(JSON.stringify({progress:0})+'\n')
        await runBake(data,job.signal,device,chunk=>{
          if(!res.destroyed)res.write(chunk)
          result.push(chunk)
        })
        res.end()
        const lines=Buffer.concat(result).toString().trimEnd().split('\n')
        const last=lines.at(-1)
        if(last?.length<8*1024*1024){
          const message=JSON.parse(last)
          if(message.result&&message.stats?.backend===device){
            if(recent.size>=4)recent.delete(recent.keys().next().value)
            message.stats.cached=true
            message.stats.originalSeconds=message.stats.seconds
            message.stats.seconds=0
            recent.set(key,JSON.stringify(message)+'\n')
          }
        }
      }else{
        const {cloth}=await nativeCapabilities('cloth')
        if(job.signal.aborted||res.destroyed)return
        if(!cloth.available)throw fail(503,cloth.reason)
        if(stream){
          res.write('{"progress":0}\n')
          await runBake(data,job.signal,null,chunk=>{if(!res.destroyed)res.write(chunk)},cloth.backend)
          res.end('\n')
        }else reply(200,await runBake(data,job.signal,null,null,cloth.backend))
      }
    }catch(e){
      if(res.writableEnded||res.destroyed)return
      if(res.headersSent)res.end(JSON.stringify({error:e.message})+'\n')
      else reply(e.status||500,{error:e.message})
    }finally{jobs.delete(job);release?.()}
  })
}
export const clothService={name:'local-cloth-bake',configureServer:install,configurePreviewServer:install}
