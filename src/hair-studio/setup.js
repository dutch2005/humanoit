import {web} from '../platform/host.js'
import {companionEnabled} from '../platform/companion.js'
import {attr,button,div,h,info,span} from '../app/ui.js'
import {hairRequest} from './service.js'
import './setup.css'
import './progress.css'

// Settings can open over the hair panel. Both observe one installation and
// one status poll. Closing the last view stops polling, not the local job.
const views=new Set()
let timer,request,posting=false
function stop(){
  clearTimeout(timer)
  request?.abort()
  request=null
  posting=false
}
async function refresh(command){
  if(request||!views.size||!companionEnabled('hair'))return
  clearTimeout(timer)
  posting=!!command
  request=new AbortController()
  const {signal}=request
  let status,error
  try{
    if(command)await hairRequest('safe-setup',command,signal)
    status=await hairRequest('status',undefined,signal)
  }catch(e){
    // Offer a status check on a lost response. Never replay an installation.
    error=e.message||'Check the local hair service and try again.'
  }
  if(signal.aborted)return
  request=null
  posting=false
  for(const view of views)view(status,error)
  if(views.size&&status?.safeHairSetup?.state==='installing')timer=setTimeout(refresh,1500)
}

const credits=(label='Package terms and credits')=>attr(h('a','',label),{
  'aria-label':'Package terms and credits',
  href:'./licenses/SAFE-Hair.txt',target:'_blank',rel:'noopener noreferrer'
})
const backends={metal:'Metal',mps:'Metal',cuda:'CUDA',rocm:'ROCm',cpu:'CPU'}
export const hairDevice=status=>backends[status?.safeHairSetup?.backend]
function size(bytes){
  return bytes>=1e9?(bytes/1e9).toFixed(1)+' GB':bytes<1e6?Math.ceil(bytes/1e3)+' KB':(bytes/1e6).toFixed(1)+' MB'
}

function components(list,details){
  const rows=[],runtime=[]
  for(const {name,note,host,bytes} of details.terms){
    const label=span('',name)
    label.title=[name,host,note].filter(Boolean).join(' · ')
    if(note)label.setAttribute('aria-description',note)
    if(!bytes&&!note&&details.pythonDownloadBytes>0)runtime.push(name)
    else rows.push(h('li','hair-setup-row',label,span('hair-setup-source',host||''),span('hair-setup-count',bytes?size(bytes):'')))
  }
  if(runtime.length)rows.push(h('li','hair-setup-row',span('',runtime.join(' + ')),span('hair-setup-source','Runtime'),
    span('hair-setup-count','≤ '+size(details.pythonDownloadBytes))))
  list.replaceChildren(...rows)
}

export function hairSetup(signal,onStatus){
  const title=h('h3','','3D hair generation')
  const state=span('hair-setup-state')
  const message=attr(info(''),{role:'status'})
  const bar=attr(h('progress'),{'aria-label':'SAFE-Hair installation'})
  const count=span('hair-setup-count')
  const progress=div('hair-setup-progress',div('hair-fit-track',bar),count)
  const terms=attr(h('ul','hair-setup-terms'),{'aria-label':'SAFE-Hair components'})
  const notice=h('p','hint hair-setup-notice','By clicking Download, you accept the ',credits('package terms'),
    ' and agree to use SAFE-Hair only for internal, noncommercial research.')
  notice.id='hair-terms-'+crypto.randomUUID()
  let revision,cancelId
  const install=button('Download',async()=>{
    if(install.disabled||request||review.hidden)return
    install.disabled=check.disabled=true
    review.hidden=true
    message.hidden=false
    message.textContent='Starting SAFE-Hair installation…'
    card.scrollIntoView({block:'nearest'})
    await refresh({accepted:true,revision})
  },'Download','primary')
  install.setAttribute('aria-describedby',notice.id)
  const summary=span('hair-setup-state')
  const review=div('hair-setup-confirm',terms,notice,div('hair-setup-actions',install,summary))
  const check=button('Check again',()=>load(),'RefreshCw','link')
  const stopInstall=button('Cancel installation',async()=>{
    if(!cancelId||stopInstall.disabled||posting)return
    // Only a status GET may be in flight while this action is available.
    stop()
    stopInstall.disabled=true
    await refresh({cancel:cancelId})
  },'','link')
  const actions=div('hair-setup-actions',check,stopInstall)
  const header=div('hair-setup-heading',title,state)
  const scope=h('p','hint','SAFE-Hair is for internal, noncommercial research only. ',credits())
  const card=div('hair-setup',header,message,scope,progress,review,actions)
  card.hidden=true
  function update(status,error){
    const details=status?.safeHairSetup,ready=status?.safeHair===true
    const phase=details?.state,working=phase==='installing'
    revision=details?.revision
    cancelId=working&&details?.cancelId
    const canInstall=!ready&&(phase==='idle'||phase==='error')&&details.notice&&details.terms?.length
    const device=hairDevice(status)
    card.hidden=ready&&!!onStatus&&!details?.notice
    review.hidden=!canInstall
    scope.hidden=!ready
    header.hidden=ready&&!!onStatus
    message.hidden=header.hidden||canInstall&&!details.message
    state.textContent=ready?('Ready'+(device?' · '+device:'')):
      working?'Installing…':error||phase==='error'?'Check setup':canInstall?'Optional':'Unavailable'
    const upgrade=web?'Update Humanoit Companion to use SAFE-Hair. Quit the old app, disconnect, then choose Connect to get the latest version.':
      'Set HUMANOIT_SAFE_HAIR_HOME to the local SAFE-Hair folder and restart the hair service.'
    const text=error||details?.message||(ready?'SAFE-Hair runs on this computer.':
      !details?upgrade:working?'Setting up SAFE-Hair on this computer…':canInstall?
        'Install SAFE-Hair to turn portraits into editable strands on this computer.':'SAFE-Hair is unavailable on this computer.')
    if(message.textContent!==text)message.textContent=text
    progress.hidden=!working
    actions.hidden=working&&!cancelId||header.hidden||!!canInstall
    check.hidden=working
    stopInstall.hidden=!cancelId
    stopInstall.disabled=false
    install.disabled=!canInstall
    check.disabled=false
    if(working){
      const {bytes,totalBytes}=details
      if(Number.isFinite(bytes)&&totalBytes>0){
        bar.max=totalBytes
        bar.value=bytes
        count.textContent=size(bytes)+' of '+size(totalBytes)
      }else{
        bar.removeAttribute('value')
        count.textContent=bytes>0?size(bytes):''
      }
    }
    if(canInstall){
      const {downloadBytes,pythonDownloadBytes}=details
      const total=(downloadBytes||0)+(pythonDownloadBytes||0)
      summary.textContent=total?(pythonDownloadBytes?'Up to ':'')+size(total):''
      notice.title=details.notice
      components(terms,details)
    }
    onStatus?.(status)
  }
  function load(){
    if(signal.aborted||!companionEnabled('hair'))return
    views.add(update)
    check.disabled=true
    return refresh()
  }
  function dispose(){
    views.delete(update)
    if(!views.size)stop()
    card.hidden=true
    review.hidden=true
    install.disabled=true
  }
  signal.addEventListener('abort',dispose,{once:true})
  if(web)window.addEventListener('humanoit-companion-disconnected',dispose,{signal})
  return {card,load}
}
