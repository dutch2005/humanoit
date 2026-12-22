import {requiresUpdate} from './companion-compatibility.js'
import {supportsPackageRoute} from '../../../services/package-catalog.mjs'
import {companionCommand} from './install-command.js'
import {companionPurpose} from './install-instructions.js'
import {installCompanion} from '../companion.js'
import {companionAccess} from './companion-access.js'
import {accessNotice} from '../../app/companion-access.js'
import {newGrant,validGrant,loadGrant,saveGrant,forgetGrant,rememberPreference} from './companion-grant.js'

const base='http://127.0.0.1:5868'
const features={
  packages:[null,companionPurpose],
  connection:[null,companionPurpose],
  cloth:['Cloth baking','Companion fits cloth to your character using a local solver.'],
  garment:['Garment baking','Companion tests your GPU and CPU to find a working garment solver on this computer.'],
  voice:['Voice baking','Companion animates your character from audio using your local MetaHuman speech models.'],
  wizard:['New Human','Generating images sends references to Google. Optional scans send approved views to Tripo. Both can incur charges.'],
  keys:['Provider settings','Companion stores your API keys on this computer. Generating with Google or Tripo can incur charges.'],
  hair:['Hair generation','SAFE-Hair processes portraits on this computer. Generating a portrait with Nano Banana sends your prompt and any reference image to Google and may incur charges.'],
  lips:['Lip texture generation','Companion uses your local settings. Generating a texture sends the chart to Google and can incur charges.'],
  mcp:['AI assistant (MCP)','Companion includes the local MCP server and its guide. You choose which assistant can control this tab.']
}
const routes={
  cloth:['/api/clothing/bake'],garment:['/api/clothing/nedo/garment'],voice:['/api/voice/bake'],
  wizard:['/api/humanoit/wizard/generate','/api/humanoit/wizard/scan','/api/humanoit/wizard/poll'],
  projects:['/api/humanoit/projects','/api/humanoit/projects/hairstyles'],
  keys:['/api/humanoit/keys'],lips:['/api/forma-lips/status','/api/forma-lips/height'],
  hair:['/api/forma-hair/status','/api/forma-hair/concept','/api/forma-hair/shape','/api/forma-hair/poll',
    '/api/forma-hair/safe-start','/api/forma-hair/safe-poll','/api/forma-hair/safe-setup']
}
const storageKey=key=>'humanoit.last-backend.'+key
function lastBackend(key){
  try{
    const value=localStorage.getItem(storageKey(key))
    if(['metal','cuda','rocm','directml','cpu'].includes(value))return value
  }catch{}
  return null
}

async function installer(){
  const os=navigator.userAgentData?.platform||navigator.platform
  const platform=/mac/i.test(os)?'macos':/win/i.test(os)?'windows':/linux/i.test(os)?'linux':'unknown'
  try{
    const response=await fetch('/companion/manifest.json',{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(5000)})
    if(response.ok){
      const manifest=await response.json()
      const install=companionCommand(manifest,location.origin,platform)
      const item=manifest.downloads.find(row=>row?.platform==='cli'&&row.arch==='any')
      return {platform,install,sha256:item.sha256}
    }
  }catch{} // A running service can still be connected when the manifest is unavailable.
  return {platform}
}

function approve(signal,remember,offline){
  // This must be the synchronous part of a click on Connect.
  const nonce=crypto.randomUUID()
  const query=new URLSearchParams({origin:location.origin,nonce})
  const popup=window.open('about:blank',nonce,'popup,width=490,height=515')
  if(!popup)throw Error('Allow pop-ups for this editor and choose Connect again.')
  popup.document.title='Humanoit Companion'
  popup.document.body.textContent='Looking for Humanoit Companion on this computer…'
  return new Promise((resolve,reject)=>{
    let done=false
    function finish(grant,reason){
      if(done)return
      done=true
      clearInterval(timer)
      window.removeEventListener('message',receive)
      signal.removeEventListener('abort',abort)
      popup.close()
      if(grant)resolve(grant)
      else reject(Error(reason||'Connection was not approved. Check that Companion is running and try again.'))
    }
    function receive(event){
      if(event.origin!==base||event.source!==popup||event.data?.type!=='humanoit-connected'||
        event.data.nonce!==nonce||!/^[-\w]{43}$/.test(event.data.token))return
      finish(newGrant(event.data.token,query.has('remember')))
    }
    const abort=()=>finish()
    const deadline=Date.now()+120000
    const timer=setInterval(()=>{if(popup.closed||Date.now()>deadline)finish()},500)
    window.addEventListener('message',receive)
    signal.addEventListener('abort',abort,{once:true})
    // Keep the click's user activation, but avoid navigating to a browser
    // error page when the app has not started yet or loopback is blocked.
    send('/v1/status',null,{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])})
      .then(response=>response.json()).then(data=>{
        if(done)return
        if(data.service!=='humanoit-companion'||data.protocol!==1)throw Error()
        if(remember&&data.supportsRemember===true)query.set('remember','1')
        popup.location.replace(base+'/connect?'+query)
      }).catch(()=>finish(null,offline))
  })
}

const send=(path,token,options={})=>{
  const headers=new Headers(options.headers)
  if(token)headers.set('Authorization','Bearer '+token)
  return fetch(base+path,{...options,headers,credentials:'omit',mode:'cors',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'})
}

export function createConnection(){
  let grant,services={},pending,session=new AbortController()
  let remember=rememberPreference(),restoring,supportsRemember=false
  const access=companionAccess(signal=>send('/v1/status',null,{signal}))
  const offline=()=>access.unknown?
    'Check that Companion is running. In Chrome, open the site controls beside the address and allow Apps on device or Local network access.':
    'Check that Companion is running on this computer.'
  const checked=new Map()
  const change=()=>window.dispatchEvent(new Event('humanoit-companion-changed'))
  access.watch(()=>{
    if(access.needed&&services.connection)clear(true)
  })
  function clear(offline=false){
    if(!offline)grant=null
    services={}
    checked.clear()
    session.abort()
    session=new AbortController()
    window.dispatchEvent(new Event('humanoit-companion-disconnected'))
    change()
  }
  function revoke(previous){
    if(previous)return send('/v1/disconnect',previous.token,{method:'POST',keepalive:true,signal:AbortSignal.timeout(3000)}).catch(()=>{})
  }
  async function disconnect(){
    const previous=grant
    clear()
    await Promise.all([revoke(previous),forgetGrant(previous?.id)])
  }
  const enabled=key=>validGrant(grant)&&!!services[key]?.available&&!requiresUpdate(key,services[key])
  async function sessionOnly(current){
    if(current?.expires!==null)return
    const result=await send('/v1/session',current.token,{method:'POST',signal:AbortSignal.timeout(3000)})
    if(!result.ok)throw Error('Could not change Companion access. Reconnect and try again.')
    if(current===grant)grant=newGrant(current.token,false)
  }
  async function persist(){
    if(!remember||!enabled('connection'))return
    const current=grant
    try{await saveGrant(current)}
    catch{
      // A blocked or full database still allows this approval in memory.
      if(current===grant){
        remember=false
        change()
        await sessionOnly(current).catch(()=>{})
      }
      await forgetGrant(current.id)
    }
  }
  async function setRemember(value){
    if(value===remember)return remember
    const previous=grant
    if(!value&&previous){
      if(enabled('connection'))await sessionOnly(previous)
      else await disconnect()
    }else if(value&&enabled('connection')&&supportsRemember&&previous.expires!==null){
      // Never promote a temporary session without another explicit approval.
      const next=await approve(session.signal,true,offline())
      if(previous!==grant){await revoke(next);return remember}
      grant=next
      await revoke(previous)
    }
    remember=rememberPreference(!!value)
    change()
    if(remember)await persist()
    else await forgetGrant(previous?.id)
    return remember
  }
  async function restore(){
    if(!remember||grant)return
    const {signal}=session
    restoring??=loadGrant().then(saved=>{
      // No capabilities are enabled until the service confirms this grant.
      if(saved&&!grant&&remember&&!signal.aborted)grant=saved
    }).catch(()=>{remember=false;change()})
    await restoring
  }
  async function status(key,signal,{probe=false}={}){
    if(access.needed)return {}
    const previous=grant
    const timeout=AbortSignal.timeout(previous&&!['packages','connection'].includes(key)?45000:2500)
    try{
      const result=await send('/v1/status?feature='+key,previous?.token,{signal:AbortSignal.any([timeout,signal])})
      const data=result.ok?await result.json():null
      if(previous!==grant||signal.aborted||access.needed)return {}
      if(result.status!==401&&(data?.service!=='humanoit-companion'||data.protocol!==1))throw Error()
      supportsRemember=data?.supportsRemember===true
      if(previous&&data?.paired===true){
        const feature=data.capabilities?.[key]
        if(typeof feature?.available!=='boolean')throw Error()
        const changed=!services.connection||JSON.stringify(services[key])!==JSON.stringify(feature)
        services.connection??={available:true}
        services[key]=feature
        // Older versions, and any Companion without a configured folder,
        // simply omit it. Never probe for the service separately.
        if(key==='connection'){
          const {projects}=feature
          if(/^companion-[a-f0-9]{16}$/.test(projects))services.projects={available:true,folder:projects}
          else delete services.projects
        }
        checked.set(key,Date.now())
        if(feature.available&&['cloth','garment','voice'].includes(key)){
          try{localStorage.setItem(storageKey(key),feature.backend)}catch{}
        }
        // If the first check after approval was interrupted, a later status
        // poll can still confirm and save the same grant.
        if(previous.fresh){
          previous.fresh=false
          await persist()
          if(previous!==grant||signal.aborted)return {}
        }
        if(changed)change()
        return {...feature,connected:true,running:true}
      }
      if(result.status!==401&&data.paired!==false)throw Error()
      if(previous){
        clear()
        await forgetGrant(previous.id)
      }
      return {running:true,connected:false,supportsRemember}
    }catch{
      if(!probe&&previous&&previous===grant&&!signal.aborted&&services.connection)clear(true)
      return {running:false,connected:false,reason:offline()}
    }
  }
  async function prompt(key,signal,startup,migration){
    const controller=new AbortController()
    const close=signal?AbortSignal.any([signal,controller.signal]):controller.signal
    let connecting=false
    try{
      const [{showCompanion},installation]=await Promise.all([import('../../app/companion-dialog.js'),installer()])
      const [title,description]=migration&&key==='packages'
        ?['Open older project','Connect once to read this character’s original format. Companion checks for local DNA files first. The editor keeps the original project unchanged.']
        :features[key]
      return await showCompanion({feature:{key,title,description},...installation,signal:close,startup,access,
        remember,returning:grant&&(grant.expires===null?'saved':'session'),
        setRemember:enabled('connection')?undefined:setRemember,
        async connect(){
          connecting=true
          try{
            if(!grant){
              const next=await approve(close,remember,offline())
              if(close.aborted){await revoke(next);return {}}
              grant={...next,fresh:true}
            }
            return await status(key,close)
          }finally{connecting=false}
        },
        watch(notify){
          let timer
          async function poll(){
            clearTimeout(timer)
            if(close.aborted||access.needed)return
            if(!connecting){
              const result=await status(key,close)
              if(!close.aborted&&!connecting&&!access.needed)notify(result)
            }
            if(!close.aborted&&!access.needed)timer=setTimeout(poll,enabled('connection')?4500:1800)
          }
          access.watch(poll,close)
          poll()
          return ()=>{clearTimeout(timer);controller.abort()}
        }
      })
    }finally{controller.abort()}
  }
  async function ensure(key,{signal,interactive=true,startup=false,migration=false,report=()=>{}}={}){
    if(!Object.hasOwn(features,key)||signal?.aborted)return false
    // Wizard permissions survive reloads, but the capability cache does not.
    // Allow a status check with an existing grant, never a silent new pairing.
    if(!interactive&&!enabled(key)&&!['packages','connection','mcp','wizard'].includes(key))return false
    await Promise.all([restore(),access.ready])
    if(signal?.aborted)return false
    if(grant&&!validGrant(grant)){
      const expired=grant
      clear()
      await forgetGrant(expired.id)
    }
    if(key!=='mcp'&&enabled(key)&&Date.now()-checked.get(key)<45000)return true
    if(pending){
      if(!interactive)return false
      const ok=await pending
      return ok&&ensure(key,{signal,interactive,startup,migration,report})
    }
    if(grant)await status(key,signal??new AbortController().signal)
    if(signal?.aborted)return false
    if(!services[key]?.available&&!requiresUpdate(key,services[key])){
      if(!interactive||signal?.aborted)return false
      if(!pending)pending=prompt(key,signal,startup,migration).finally(()=>{pending=null})
      if(!await pending)return false
    }
    if(signal?.aborted||!grant)return false
    if(!requiresUpdate(key,services[key]))return enabled(key)
    if(!interactive)return false
    // Never install from a background probe. Recheck the requested capability
    // after an automatic reload or an explicit manual retry.
    if(!services.packages)await status('packages',signal??session.signal)
    while(grant&&!signal?.aborted){
      const retry=await update(report,signal)
      if(!grant||signal?.aborted)return false
      await status(key,signal??session.signal)
      if(!retry||!requiresUpdate(key,services[key]))return enabled(key)
    }
    return false
  }
  // A checksum identifies a download, never a compatibility requirement.
  async function update(report,signal){
    const current=services.packages
    if(!current||current.updates==='standalone'||!grant)return
    const {install,sha256}=await installer()
    if(signal?.aborted||!install||current!==services.packages||!grant||current.release===sha256.slice(0,16))return
    const channel=location.protocol==='http:'?'local':location.origin
    let reason='This feature needs a newer Companion. Install the current version to continue.'
    if(current.updates===channel&&grant){
      report('Updating Humanoit Companion…')
      const before=grant
      try{
        const result=await send('/v1/update',before.token,{method:'POST',headers:{'X-Humanoit':sha256},
          signal:AbortSignal.any([session.signal,AbortSignal.timeout(65000)])})
        if(result.status===409){
          report('Companion is busy. The update will retry next time.')
          return
        }
      }catch{/* A reconnect below determines which version is active. */}
      if(grant!==before)return
      report('Reconnecting to Humanoit Companion…')
      services={}
      checked.clear()
      const connected=await status('packages',new AbortController().signal)
      if(connected.release===sha256.slice(0,16))return
      reason='Companion could not complete its automatic update. You can retry or use the verified installer.'
    }
    const {showUpdate}=await import('../../app/companion-dialog.js')
    return showUpdate(install,reason)
  }
  async function request(key,url,options={}){
    let path=url.replace(/^\.\//,'/')
    if(path==='/api/clothing/nedo/metal')path='/api/clothing/nedo/garment'
    const supported=key==='packages'?supportsPackageRoute(path,services.packages):
      routes[key]?.includes(key==='projects'?path.split('?')[0]:path)
    if(!supported||!enabled(key))throw Error('Unavailable companion request.')
    const current=grant
    const signal=options.signal?AbortSignal.any([options.signal,session.signal]):session.signal
    // Never replay a POST. A lost response may correspond to a paid job.
    try{
      const response=await send(path,current.token,{...options,signal})
      if(response.status!==401)return response
      if(current===grant){clear();await forgetGrant(current.id)}
    }catch(e){
      if(signal.aborted)throw e
      if(current===grant)clear(true)
    }
    throw Error('Companion disconnected. Check the job before trying again.')
  }
  async function checkNative(signal,keys=['cloth','garment','voice']){
    if(!enabled('connection'))return
    const check=AbortSignal.any([signal,session.signal])
    await Promise.all(keys.map(key=>status(key,check)))
  }
  // Only an open workspace needs a continuous connection. Check the cheap
  // status endpoint, never retry an interrupted download or provider job.
  function monitor(signal){
    let timer,paused,banner
    function showBanner(){
      if(grant&&access.needed){
        banner??=accessNotice(access,signal)
        if(!banner.isConnected)document.body.prepend(banner)
      }else banner?.remove()
    }
    function schedule(delay){
      clearTimeout(timer)
      if(!signal.aborted&&!access.needed)timer=setTimeout(check,delay)
    }
    async function check(){
      try{
        if(document.hidden||pending||!grant||access.needed)return
        const current=grant
        let result=await status('connection',signal,{probe:true})
        if(signal.aborted||pending||access.needed)return
        if(result.running&&!result.connected&&!grant){
          // A running replacement may have lost the saved approval.
          await ensure('connection',{signal})
          return
        }
        if(grant!==current)return
        if(result.connected){paused=null;return}
        // A slow response alone must not interrupt a bake. Confirm the
        // outage before clearing services or offering recovery.
        if(paused===current)return
        result=await status('connection',signal)
        if(signal.aborted||pending||access.needed||grant!==current||result.connected)return
        if(!await ensure('connection',{signal}))paused=current
      }finally{
        schedule(12000)
      }
    }
    access.watch(()=>{
      showBanner()
      paused=null
      schedule(0)
    },signal)
    document.addEventListener('visibilitychange',()=>{
      if(!document.hidden&&grant&&!services.connection)schedule(0)
    },{signal})
    window.addEventListener('humanoit-companion-changed',showBanner,{signal})
    showBanner()
    schedule(12000)
    signal.addEventListener('abort',()=>{clearTimeout(timer);banner?.remove()},{once:true})
  }
  return {enabled,ensure,request,disconnect,checkNative,setRemember,monitor,installer,backend:key=>services[key]?.backend??lastBackend(key),
    get remember(){return remember},get supportsRemember(){return supportsRemember},get services(){return services},get connected(){return enabled('connection')}}
}

export const companion=createConnection()
installCompanion(companion)
if(typeof window!=='undefined')window.addEventListener('pagehide',()=>{
  if(!companion.remember&&companion.connected)companion.disconnect()
})
