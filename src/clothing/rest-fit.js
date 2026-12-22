import {fullFitKey} from './drape.js'
import {garmentBackend,pulloverOptimizer,sameDevice} from './cloth-host.js'

// Automatic fits are preview data. They never overwrite the authored
// drape, pins or undo history, even when a local project caches them.
export const samePose=(a,b)=>a?.length===b.length&&b.every((x,i)=>Math.abs(x-a[i])<1e-5)
export function restFit({pattern=false,pullover=false}={}){
  let key,pose,preview,failure,skipped=false,needed=false
  return {
    choose(saved,next,rotations,size,rest){
      // Older derived pattern fits were Metal-only. An authored drape
      // belongs to the project and travels between machines.
      if(pattern&&preview){
        const backend=garmentBackend()
        if(backend&&!sameDevice(preview.backend??'metal',backend))preview=null
      }
      if(pullover&&preview){
        const optimizer=pulloverOptimizer()
        if(optimizer&&!sameDevice(preview.optimizer??'cpu',optimizer))preview=null
      }
      // Old projects hashed the entire portrait. Upgrade a matching
      // result once, without modifying an explicitly authored drape.
      if(!key&&rest){
        const prior=preview??saved
        if(prior&&prior.key!==next&&prior.key===fullFitKey(rest)+next.slice(8)){
          preview={...prior,key:next}
        }
      }
      if(key!==next||!samePose(pose,rotations)){
        key=next;pose=rotations.slice()
        skipped=false;failure=null
      }
      // Only offsets with the same vertex layout may follow a new fit.
      // The middle word of a drape key identifies the cut topology.
      const compatible=r=>r&&r.key.slice(8,16)===key.slice(8,16)&&
        r.rotations.length===pose.length&&(size==null||r.offsets.length===size/3*8)
      if(!compatible(saved))saved=null
      if(!compatible(preview))preview=null
      if(saved?.key===key&&samePose(saved.rotations,pose)){
        preview=null;needed=false
        return saved
      }
      needed=!skipped&&!(preview?.key===key&&samePose(preview.rotations,pose))
      return preview||saved
    },
    apply(record){preview=record;needed=false;failure=null},
    skip(error){skipped=true;needed=false;failure=error;if(!error)preview=null},
    get failure(){return failure},
    snapshot(){return {key,pose,preview}},
    get needed(){return needed},
    get preview(){return preview}
  }
}

// Saving can briefly lock the UI while a native result arrives. Retain it
// until the editor is available and revalidate before displaying it.
export async function waitForEditor(busy,signal){
  while(!signal.aborted&&busy())await new Promise(resolve=>setTimeout(resolve,40))
}

// Run automatic fits one at a time. Wait for edits to stop,
// give explicit bakes and playback priority, and reject stale completions.
export function restQueue({instances,allowed,busy,solve,redraw,failed,status}){
  let timer,active
  const pending=r=>r.instance.rest?.needed&&!r.instance.pinIndices().length
  function stop(){
    clearTimeout(timer)
    if(!active)return
    active.controller.abort()
    active=null
    status?.()
  }
  function schedule(){
    if(!allowed())return stop()
    if(active)return
    clearTimeout(timer)
    if(instances().some(pending))timer=setTimeout(run,350)
  }
  async function run(){
    if(active||!allowed())return
    if(busy())return schedule()
    const record=instances().find(pending)
    if(!record)return
    const {item,instance}=record
    const job=active={controller:new AbortController(),id:item.id}
    let snapshot
    const current=()=>active===job&&allowed()&&instances().includes(record)&&record.item===item&&pending(record)
    // Dynamic may be preparing its first frame without rendering just yet.
    const watch=setInterval(()=>{if(active===job&&(!current()||!snapshot.valid())){stop();schedule()}},100)
    try{
      snapshot=instance.bakeInput()
      status?.()
      const signal=job.controller.signal
      const result=await solve(item,snapshot,signal)
      await waitForEditor(busy,signal)
      if(current()&&snapshot.valid()){
        instance.rest.apply(result)
        redraw(item,result)
      }
    }catch(e){
      if(current()&&(!snapshot||snapshot.valid())&&!job.controller.signal.aborted){
        instance.rest.skip(e)
        failed(e,item)
      }
    }finally{
      clearInterval(watch)
      if(active===job){active=null;status?.();schedule()}
    }
  }
  return {schedule,run,stop,get id(){return active?.id}}
}
