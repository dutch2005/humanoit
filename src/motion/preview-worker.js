import tables from '../epic/tables.js'
import {streamSitting} from './sitting-stream.js'
import {garmentKey,rememberBackend,pulloverKey,rememberOptimizer,solvedOptimizer} from '../clothing/cloth-host.js'
import * as versions from 'virtual:dynamic-version'
import {prepareSweater,previewSweater} from './preview-sweater.js'
import {isPullover,usesPulloverGrid} from '../clothing/definitions.js'
import {faceReference,refitPreviewFace} from './preview-face.js'
import {loadPreview,savePreview,loadPatternBase,patternBaseKey,previewBodyKey,previewHairKey,faceKey} from './preview-store.js'
import {fitHairLoop,fitLoopJoin} from '../hair-studio/preview.js'
import {compactContacts} from '../hair-studio/follower-contact.js'
import {packLockMotion,unpackLockMotion} from '../hair-studio/locks/codec.js'
import {previewCloth} from './preview-cloth.js'
import {clips} from './clip.js'
import {routines,routineLength} from './routines.js'
import {joinSections,previewDecoder} from './preview-decode.js'

const {default:bakeVersion,bodyVersion=bakeVersion}=versions

async function bake(input){
  if(input.take||input.template==='Sitting')return streamSitting({...input,bakeVersion,bodyVersion})
  rememberBackend(input.garmentBackend)
  rememberOptimizer(input.pulloverOptimizer)
  // Tabs opened before the toolbar sent a cache policy can still start
  // a new worker. Only reuse frames when the caller explicitly allows it.
  input.rebuild??=true
  const {template}=input
  const {fps}=clips.Idle
  const stride=3,count=routineLength*fps,keys=count/stride
  let rawKey,identity,patternKey
  try{
    input.bakeVersion=bakeVersion
    input.bodyVersion=bodyVersion
    const routine=[routines[template],fps,stride,keys]
    const bodyKey=await previewBodyKey(input,routine)
    ;[identity,patternKey]=await Promise.all([faceKey(input),patternBaseKey(input,routine)])
    // Never read or publish under a partial identity if hashing failed.
    rawKey=bodyKey
  }catch(error){console.warn('Dynamic preview fingerprint failed',error)}
  // A new haircut can be requested while its predecessor is still baking.
  // Serialize publication for the same body so the next worker can reuse
  // the first worker's garment solve. Terminating a worker releases its lock.
  const run=()=>prepare(input,{rawKey,identity,patternKey,fps,count,stride,keys})
  if(rawKey&&navigator.locks?.request)return navigator.locks.request('forma.dynamic.'+(patternKey??rawKey),run)
  return run()
}

async function prepare(input,{rawKey,identity,patternKey,fps,count,stride,keys}){
  const {body,groom}=input
  // Pattern attachments include the independent pullover trajectory,
  // but can be reused when only the pattern solver changes.
  const pullover=input.items.some(item=>usesPulloverGrid(item.type))
  let loop,key,trackKey
  async function identify(next){
    if(!next){key=trackKey=undefined;return}
    if(next===key)return
    try{
      trackKey=await previewHairKey(input,next)
      key=next
    }catch(error){
      key=undefined
      console.warn('Dynamic hair fingerprint failed',error)
    }
  }
  await identify(pulloverKey(patternKey?garmentKey(rawKey):rawKey,pullover))
  if(key&&!input.rebuild){
    try{loop=await loadPreview(key,keys,trackKey)}
    catch(error){console.warn('Dynamic preview read failed',error)}
  }
  const bodyCached=!!loop
  if(!loop&&patternKey&&!input.rebuild){
    try{loop=await loadPatternBase(pulloverKey(patternKey,pullover),keys,input.items)}
    catch(error){console.warn('Could not restore pattern attachments',error)}
    if(loop){
      const {samples,layouts,stats}=loop
      const pattern=await previewCloth(input,samples,layouts,fraction=>{
        self.postMessage({progress:Math.floor((groom?78:99)*fraction),device:'garment'})
      })
      const knit=stats?.knit?.map(s=>({...s,cached:true,seconds:0}))
      loop.stats={...pattern,knit,sectionsCached:true,garmentCached:!!pattern.cached}
      // The new generation must own a consistent facial reference even
      // when a simultaneous portrait edit changed the previous variant.
      if(loop.face.key!==identity){
        samples.forEach(refitPreviewFace(input,loop.face))
        loop.face={key:identity,...faceReference(input.model,body)}
      }
    }
  }
  if(!loop)loop=await bakeBody(input,fps,stride,keys,identity)
  // Pairing happens only after cache misses. Keep the pre-solve hash:
  // preparing a sweater in the worker can mutate its derived drape.
  const actual=solvedOptimizer(loop.stats)??null
  if(!bodyCached&&(patternKey||pullover)){
    await identify(pulloverKey(patternKey?garmentKey(rawKey,loop.stats.backend):rawKey,pullover,actual))
  }
  loop.patternKey=pulloverKey(patternKey,pullover,actual)
  const {samples,layouts,face,restored=false}=loop
  let published=restored&&loop.generation
  const prior=new WeakMap()
  let update=bodyCached&&face.key!==identity?refitPreviewFace(input,face,prior):null
  if(!restored){
    let packets
    if(groom){
      // A previously saved body may have another facial identity. Use the
      // correct fitted skull for hair, keeping the stored body untouched.
      if(update)samples.forEach(update)
      const start=bodyCached?0:78
      self.postMessage({progress:start,device:'hair'})
      await fitHairLoop(input,samples,layouts,fps/stride,fraction=>{
        self.postMessage({progress:start+Math.floor((99-start)*fraction),device:'hair'})
      })
      if(!groom.rig)await fitLoopJoin(input,samples,layouts,stride)
      else{
        // Decode once even on a cold bake. The playhead and game clip must
        // see the same positions on first play, reload, and a warm restart.
        packets=samples.map(sample=>{
          const packet=packLockMotion(sample.motion,groom.rig)
          unpackLockMotion(packet,sample.motion)
          return packet
        })
      }
    }
    if(!key)self.postMessage({uncached:true})
    else{
      self.postMessage({progress:99,saving:true})
      try{published=await savePreview(key,loop,trackKey,packets)}
      catch(error){console.warn('Dynamic preview storage failed',error);self.postMessage({uncached:true})}
    }
  }
  const stats=loop.stats&&{...loop.stats,bodyCached,hairCached:!!groom&&restored,cached:bodyCached||loop.stats.cached}
  const hairKey=groom&&(groom.rig?groom.lockKey:'strands')
  const gameClip=published&&groom?.rig?{key,trackKey,keys,generation:published,hairKey,
    fps,stride,bakeVersion,bodyVersion}:null
  // Compact the standard strand path only after publishing its canonical
  // sparse corrections. The decoder reuses this index for the whole loop.
  const contactSlots=groom?.fibers&&!groom.rig?compactContacts(samples,groom.fibers.out.length/3):undefined
  const decode=previewDecoder({anchor:body.anchor,triangles:body.triangles},samples,layouts,stride,undefined,0,input.items)
  self.postMessage({ready:true,restored,bodyCached,stats,count,fps,length:routineLength,layouts,hairKey,contactSlots,gameClip},
    contactSlots?[contactSlots.buffer]:[])
  return data=>{
    if(data.face){
      update=refitPreviewFace({...input,...data.face},face,prior)
      return
    }
    if(update){
      const i=Math.floor(data.index/stride)
      update(samples[i])
      update(samples[(i+1)%samples.length])
    }
    return decode(data)
  }
}

async function bakeBody(input,fps,stride,keys,identity){
  const {body}=input
  self.postMessage({progress:0})
  const parts=Math.max(1,Math.min(6,Math.floor((navigator.hardwareConcurrency||4)/2)))
  const overlap=3,warm=3
  const workers=[]
  const clothEnd=input.groom?78:99
  const sweaters=input.items.filter(item=>isPullover(item.type))
  // The pullover trajectory has its own warm-up. Applying both that and the
  // automatic static drape would add gravity twice. Preserve authored fits.
  for(const item of sweaters){
    if(usesPulloverGrid(item.type)&&Object.hasOwn(item,'authoredDrape'))item.drape=item.authoredDrape
  }
  const settle=sweaters.filter(item=>!usesPulloverGrid(item.type))
  const hasPatterns=input.items.some(item=>item.pattern)
  const motionStart=settle.length?8:0
  const motionShare=hasPatterns||sweaters.length?25:clothEnd
  const report=(start,end,i)=>fraction=>self.postMessage({device:'sweater',
    progress:start+Math.floor((end-start)*(i+fraction)/settle.length)})
  for(const [i,item] of settle.entries())await prepareSweater(input,item,report(0,motionStart,i))
  let done=0
  function section(i){
    return new Promise((resolve,reject)=>{
      const worker=new Worker(new URL('./section-worker.js',import.meta.url),{type:'module',name:'Motion section '+(i+1)})
      workers.push(worker)
      worker.onerror=e=>reject(Error(e.message||'Motion section failed'))
      worker.onmessageerror=()=>reject(Error('Could not read motion section'))
      worker.onmessage=({data})=>{
        if(data.error){reject(Error(data.error));return}
        if(data.step){
          const progress=motionStart+Math.floor((motionShare-motionStart)*++done/(keys+parts*(warm+overlap)))
          self.postMessage({progress})
          return
        }
        worker.terminate()
        resolve(data)
      }
      worker.postMessage({...input,groom:undefined,tables,overlap,warm,fps:fps/stride,
        start:Math.floor(i*keys/parts),end:Math.floor((i+1)*keys/parts)})
    })
  }
  try{
    const sections=await Promise.all(Array.from({length:parts},(_,i)=>section(i)))
    const {samples,layouts}=joinSections(sections,overlap)
    // Both solvers read the stitched skin. The pattern scene owns only its
    // own slots, never the sweater slots. Wait for both before hair contact.
    let cpu=0,garment=0
    const progress=()=>{
      const fraction=hasPatterns&&sweaters.length?(cpu+garment)/2:hasPatterns?garment:cpu
      const device=hasPatterns&&garment<1&&sweaters.length&&cpu<1?'both':
        sweaters.length&&cpu<1?'sweater':'garment'
      if((!hasPatterns||garment===1)&&(!sweaters.length||cpu===1))return
      self.postMessage({progress:motionShare+Math.floor((clothEnd-motionShare)*fraction),device})
    }
    const started=performance.now()
    async function knitLoop(){
      const results=[]
      for(const [i,item] of sweaters.entries()){
        results.push(await previewSweater(input,item,samples,layouts,value=>{
          cpu=(i+value)/sweaters.length;progress()
        }))
        cpu=(i+1)/sweaters.length;progress()
      }
      return results
    }
    const [pattern,knit]=await Promise.all([
      previewCloth(input,samples,layouts,value=>{garment=value;progress()}).then(stats=>{
        garment=1
        if(hasPatterns)progress()
        return stats
      }),
      knitLoop()
    ])
    let stats=pattern
    if(knit.length){
      const cached=(!pattern||!!pattern.cached)&&knit.every(s=>s.cached)
      stats={...pattern,knit,cached,garmentCached:!!pattern?.cached,garmentSeconds:pattern?.seconds,
        device:pattern&&pattern.backend!=='cpu'?pattern.device+' + CPU':
          knit.some(s=>s.optimizer==='metal')?'Metal + CPU':knit.some(s=>s.optimizer==='rocm')?'ROCm + CPU':'CPU',
        seconds:cached?0:+((performance.now()-started)/1000).toFixed(2)}
    }
    return {samples,layouts,stats,face:{key:identity,...faceReference(input.model,body)}}
  }finally{for(const worker of workers)worker.terminate()}
}

let decoder
self.onmessage=async({data})=>{
  try{
    // A request for frame zero can arrive between posting ready and the
    // Web Lock release. Queue it on this bake rather than starting another.
    if(!decoder){decoder=bake(data);await decoder;return}
    const decode=await decoder,frame=decode(data)
    if(frame)self.postMessage(frame,[frame.buffer])
  }catch(e){self.postMessage({error:e.message||'Dynamic preview stopped',name:e.name,stack:e.stack})}
}
