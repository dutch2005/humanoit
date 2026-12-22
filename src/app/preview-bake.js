import {performanceSettings} from '../head/performance.js'
import {footMotionInputs} from '../motion/foot-material.js'
import {attachPack} from '../platform/pack-reader.js'
import {motionOutfit,usesPortrait} from '../motion/preview-outfit.js'
import {captureTake} from '../motion/take.js'
import {fitKey,fullFitKey} from '../clothing/drape.js'
import {garmentBackend,garmentDevice,garmentKey,rememberBackend,pulloverOptimizer,pulloverKey,
  rememberOptimizer,sameDevice,solvedOptimizer} from '../clothing/cloth-host.js'
import {usesPulloverGrid} from '../clothing/definitions.js'
import {attachCompanionWorker} from '../platform/companion.js'
import {previewInput,previewOutfit} from '../motion/preview-input.js'
import {motionSettings} from '../motion/preview-rest-settings.js'
import {previewBodyKey,previewHairKey,loadLockClipChannels} from '../motion/preview-store.js'
import {routines} from '../motion/routines.js'
import {previewJobs} from '../motion/preview-jobs.js'
import {openPreview,previewIndex} from '../motion/preview-cache.js'
import {liveRoutine} from '../motion/preview-live.js'
import {attr,div,span,h} from './ui.js'

// Only simulation inputs matter. Camera, viewport materials, lighting,
// hair visibility and other display-only changes can use the same bake.
function inputs(ctx,template){
  const {s,model}=ctx
  const {look}=s
  const digits=template==='Footsie'?footMotionInputs(s.digits):s.digits
  const outfit=previewOutfit(s,ctx.clothing.previewSnapshot())
  const custom=usesPortrait(outfit.items)
  const surface=fitKey(model.restPositions,ctx.runtime.root,{type:custom?'custom':'body'})
  const studio=ctx.stage.figure.studio
  return JSON.stringify([template,s.pose,s.amount,s.angles,s.translations,s.poseOffsets,s.poseGround,s.fittedArms,model.raw,surface,model.head.scale,s.detail,s.custom,digits,s.correctives,s.dynamics,
    s.attachments.body?.id,s.layers,s.preset,s.targets,s.blend,s.bodyDelta,s.clean,
    look.hair==='studio'&&look.groom&&!look.groom.pending?
      [motionSettings(look.groom),studio.assetId,fullFitKey(model.head.anchor),
        look.groom.renderMode!=='strands'&&studio.locks?.key]:null,
    motionOutfit(outfit.items,template),outfit.cuff])
}

export function previewBake(ctx,swap,failed,live=liveRoutine){
  const matches=stats=>(!stats?.backend||sameDevice(stats.backend,garmentBackend()))&&
    (!solvedOptimizer(stats)||sameDevice(solvedOptimizer(stats),pulloverOptimizer()))
  const jobs=previewJobs(options=>{
    const worker=attachPack(new Worker(new URL('../motion/preview-worker.js',import.meta.url),{type:'module',name:'Dynamic preview'}))
    attachCompanionWorker(worker,options)
    return worker
  },{canReuse:info=>matches(info.stats)})
  // Retain only the publication receipt when the preview is stopped.
  // A streamed take or a different actor can never supply the game loop.
  let receipt
  async function gameHairClip(){
    const last=receipt
    if(!last)return null
    const {template,scope,key,clip}=last
    const valid=()=>last===receipt&&!ctx.pending&&!ctx.loading&&!pending&&
      ctx.motion.template===template&&ctx.s.hairHistoryId===scope&&
      ctx.stage.figure.studio?.locks?.key===clip.hairKey&&inputs(ctx,template)===key
    if(!valid())return null
    // Recompute the worker's content digests as well as the quick edit key.
    // Reading the model this way does not refit the live hair or move playback.
    const {model,state}=previewInput(ctx,template,true)
    const {rig}=ctx.stage.figure.studio.locks
    const input={body:ctx.runtime.root,model,state,template,...previewOutfit(ctx.s,ctx.clothing.previewSnapshot()),
      bodyVersion:clip.bodyVersion,bakeVersion:clip.bakeVersion,
      groom:{settings:ctx.s.look.groom,scale:model.head.scale,lockKey:clip.hairKey,rig}}
    const raw=await previewBodyKey(input,[routines[template],clip.fps,clip.stride,clip.keys])
    // Another routine may have ended on a different device since this clip was published.
    const body=pulloverKey(input.items.some(item=>item.pattern)?garmentKey(raw,last.backend):raw,
      input.items.some(item=>usesPulloverGrid(item.type)),last.optimizer)
    if(body!==clip.key||await previewHairKey(input,body)!==clip.trackKey)return null
    const channels=await loadLockClipChannels(clip,rig.frames.centers.length/3*4)
    if(!channels||!valid())return null
    return {...channels,clipName:routines[template].label,fps:clip.fps/clip.stride,loop:true}
  }
  let player,active,faceTimer,liveTemplate,generation=0
  const identity=()=>JSON.stringify([performanceSettings(ctx.s),ctx.s.attachments.face?.id])
  function refreshFace(template){
    clearTimeout(faceTimer)
    if(!player||identity()===active.face)return
    const update=()=>{
      if(ctx.pending||ctx.loading){faceTimer=setTimeout(update,80);return}
      try{
        player.updateFace(previewInput(ctx,template,true))
        active.face=identity()
      }catch(e){failed(e)}
    }
    faceTimer=setTimeout(update,100)
  }
  let caption,connection,fitWatch,timer,overlay,bar,label,percent,current,pending,activeStats,handoff=false
  function progress(value,device,saving,coverage){
    if(!overlay){
      label=span();percent=span()
      bar=attr(h('progress'),{max:100,'aria-label':'Dynamic bake'})
      overlay=div('dynamic-progress',div('split',label,percent),bar)
      ctx.dom.host.parentElement.append(overlay)
    }
    if(value&&label.textContent&&bar.value===value&&!device&&!saving&&!coverage)return
    const solver=device==='both'||device==='garment'?garmentDevice():null
    label.textContent=saving?'Saving motion':device==='hair'?'Settling hair':device==='sweater'?'Settling sweater · NeDO':
      solver?'NeDO · '+solver+(device==='both'&&solver!=='CPU'?' + CPU':''):
      !value?'Preparing motion':current?'Updating motion':'Baking motion'
    if(coverage?.fullTake)label.textContent='Baking '+caption+' · '+coverage.done+' / '+coverage.total
    bar.value=value;percent.textContent=value?value+'%':''
  }
  function detach(cancel=false){
    generation++
    clearTimeout(timer)
    clearTimeout(faceTimer)
    fitWatch?.abort();fitWatch=null
    connection?.release(cancel)
    connection=null;pending=null;handoff=false
    overlay?.remove();overlay=null
  }
  function request(template,{immediate=false,rebuild=false,direction=1,bodyOnly=false,fullTake=false,take,automatic=false}={}){
    const timeline=template==='Sitting'||!!take
    caption=take?.label??template
    const {keys,override,ring,probe,supportPlane}=take?ctx.dynamics.tools():{}
    const controls=take?{keys,override,ring,probe,supportPlane}:undefined
    const settings=take?ctx.dynamics.settings():undefined
    const keyForView=()=>inputs(ctx,template)+(timeline?JSON.stringify([settings,controls,take?.id,take?.clip.revision,take?.body,take?.face,take?.clip.planted,ctx.dynamics.enabled,bodyOnly,fullTake,identity()]):'')
    const key=keyForView()
    // Keep even a paused or rebuilding player and its future stream layouts
    // on the latest appearance while their physical inputs are unchanged.
    const reuse=!rebuild&&key===current&&matches(activeStats)
    if(reuse)player.updateOutfit(previewOutfit(ctx.s,ctx.clothing.previewSnapshot()).items)
    if(!rebuild&&key===pending)return
    // Superseded anatomy edits should not queue full offline bakes.
    detach(template==='Footsie'&&!!pending)
    if(reuse)return refreshFace(template)
    pending=key
    const token=generation
    const start=async()=>{
      if(token!==generation)return
      if(ctx.pending||ctx.loading){timer=setTimeout(start,150);return}
      const fail=error=>{
        if(token!==generation)return
        detach()
        failed(error)
      }
      try{
        let info,index,starting=false,client=null
        // Real progress is a cache miss. Disk hits and parked decoders go
        // straight to their final first frame without flashing a live pose.
        // A manual rebuild of the same loop can keep its exact player.
        async function startLive(){
          // Clothing picks the decoded, posed surface. Keep the fitting pose
          // during a cache miss instead of solving the full outfit twice.
          if(token!==generation||!direction||timeline||ctx.motion.clothing||starting||info||key===current||liveTemplate===template)return
          starting=true
          try{
            const result=await live(ctx,template)
            if(token!==generation||connection!==client||info)return
            if(ctx.loading||ctx.pending||keyForView()!==key){starting=false;return}
            swap(result)
            liveTemplate=template
            player=active=current=activeStats=null
          }catch(error){
            // The exact worker is independent of this temporary player.
            if(token===generation)console.warn('Live routine unavailable',error)
          }
        }
        const restart=()=>request(template,{immediate:true,rebuild,direction,bodyOnly,fullTake,take,automatic})
        if(keyForView()!==key)return restart()
        // A worker may still be fitting the hidden hairstyle. A quick
        // A → B → A edit is a different request even if its key matches.
        const {hair,groom}=ctx.s.look
        if(hair==='studio'&&groom&&!groom.pending&&groom.renderMode!=='strands'){
          const {studio}=ctx.stage.figure
          const preparing=studio.prepareMotion(ctx.model,groom)
          if(preparing){
            progress(0)
            label.textContent='Preparing hair'
            // Freshly cut hair can still be assembling its locks. Begin
            // the routine on a confirmed generation miss too. A disk
            // restore can take its direct path to the final decoder.
            const watch=fitWatch=new AbortController()
            if(!timeline)studio.watchLocks?.(status=>{
              if(status.generating)startLive()
            },watch.signal)
            try{await preparing}
            catch(error){
              if(token!==generation)return
              if(error.name!=='AbortError')throw error
              timer=setTimeout(start,150)
              return
            }finally{
              watch.abort()
              if(fitWatch===watch)fitWatch=null
            }
            if(token!==generation)return
            if(ctx.pending||ctx.loading){timer=setTimeout(start,150);return}
            if(keyForView()!==key)return restart()
          }
        }
        client=connection=jobs.acquire(key,()=>{
          const input=previewInput(ctx,template)
          input.rebuild=rebuild
          if(!timeline&&input.items.some(item=>item.pattern))input.garmentBackend=garmentBackend()
          if(!timeline&&input.items.some(item=>usesPulloverGrid(item.type)))input.pulloverOptimizer=pulloverOptimizer()
          if(timeline){
            input.fullTake=fullTake
            input.startTime=ctx.motion.time
            input.direction=direction||1
            if(take){
              input.state.dynamics=settings
              input.state.controls=controls
              input.take=captureTake(ctx,take.clip,take)
            }
            else input.state.sittingBodyOnly=bodyOnly
          }
          return {input,face:identity()}
        },rebuild,{interactive:!automatic})
        if(client.queued){
          progress(0)
          label.textContent='Motion queued'
          startLive()
        }else if(immediate&&!client.ready)progress(0)
        client.onerror=fail
        client.onmessage=({data})=>{
          if(connection!==client)return
          try{
            if(data.uncached){ctx.notify(timeline?'Not enough local cache space. Baking in sections.':'Local storage unavailable. Motion will play for this session only.');return}
            if(data.progress!=null){
              progress(data.progress,data.device,data.saving,data.coverage)
              startLive()
              return
            }
            if(data.ready){
              info=data
              if(!info.restored)rememberBackend(info.stats?.backend)
              if(!info.restored)rememberOptimizer(solvedOptimizer(info.stats))
              if(!timeline&&client.face!==identity()){
                client.postMessage({face:previewInput(ctx,template,true)})
                client.face=identity()
              }
              index=previewIndex(info,ctx.motion.time)
              handoff=!timeline&&!!liveTemplate
              client.postMessage({index,direction:direction||1})
              return
            }
            // A decoder may still be returning the previous view's
            // look-ahead frame, or buffering a seek into another page.
            if(!info||data.index!==index)return
            // Rebind the latest appearance only to a matching physical bake.
            if(keyForView()!==key)return restart()
            // A scrub can land while the first exact frame is in flight.
            if(handoff&&index!==previewIndex(info,ctx.motion.time)){
              index=previewIndex(info,ctx.motion.time)
              client.postMessage({index,buffer:data.buffer},[data.buffer])
              return
            }
            const {items}=previewOutfit(ctx.s,ctx.clothing.previewSnapshot())
            const result=openPreview(ctx.runtime.root,ctx.model,items,client,info,data,ctx.stage.figure.studio?.prepareOrder)
            connection=null
            detach()
            activeStats=info.stats&&{...info.stats,cached:info.restored||info.stats.cached}
            current=key;active=client;player=result;liveTemplate=null
            try{swap(result)}catch(error){
              result.dispose()
              player=active=current=activeStats=null
              failed(error)
              return
            }
            if(!timeline)receipt=info.gameClip?{template,key,scope:ctx.s.hairHistoryId,clip:info.gameClip,
              backend:info.stats?.backend,optimizer:solvedOptimizer(info.stats)}:null
            refreshFace(template)
          }catch(e){fail(e)}
        }
      }catch(e){fail(e)}
    }
    if(immediate)start()
    else timer=setTimeout(start,650)
  }
  return {request,gameHairClip,stop(cancel=false){detach(cancel);player=active=current=activeStats=liveTemplate=null},
    get handoff(){return handoff},get stats(){return activeStats},get pending(){return !!pending}}
}
