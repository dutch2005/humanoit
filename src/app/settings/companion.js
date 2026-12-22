import {attr,button,div,h,info,span,toggle} from '../ui.js'
import {currentCompanion,ensureCompanion} from '../../platform/companion.js'
import {hairSetup} from '../../hair-studio/setup.js'
import {projectStore} from '../project-catalog.js'

function projectFolder(signal){
  const name=info(''),error=attr(info(''),{role:'alert'})
  const actions=div('companion-folders')
  const run=fn=>async()=>{
    actions.inert=true
    error.textContent=''
    try{await fn()}catch(e){error.textContent=e.message}
    finally{actions.inert=false}
  }
  const choose=button('Choose Projects folder',run(projectStore.choose),'FolderOpen','secondary')
  const grant=button('Allow access',run(projectStore.authorize),'Link2','secondary')
  const forget=button('Forget folder',run(projectStore.forget),'Unlink','link','Remove the connection and keep all project files')
  actions.append(grant,choose,forget)
  function refresh(){
    const folder=projectStore.projectsName
    const note=!projectStore.connected?' · Access required':projectStore.sessionOnly?' · This session':''
    const companion=projectStore.source==='companion'
    name.textContent=companion?'Using the Projects folder set in Companion on this computer. Choose a folder to use that instead.':
      folder?folder+note:'Choose a folder here or when you open or save a project.'
    choose.lastElementChild.textContent=folder&&!companion?'Change Projects folder':'Choose Projects folder'
    grant.hidden=!folder||projectStore.connected
    forget.hidden=!folder||companion
  }
  window.addEventListener('humanoit-projects-changed',refresh,{signal})
  refresh()
  return div('mcp-pair',h('h3','','Projects folder'),name,actions,error)
}

export function companionPage(session,change){
  const companion=currentCompanion()
  const lifetime=new AbortController()
  const {signal}=lifetime
  const status=attr(span('mcp-status'),{role:'status'})
  const hair=hairSetup(signal)
  const services=[['cloth','Tailored cloth'],['garment','Pattern garments'],['voice','Voice']]
  const names={metal:'Metal',cuda:'CUDA',rocm:'ROCm + CPU',directml:'DirectML',cpu:'CPU'}
  const action=button('Connect',async()=>{
    if(companion.connected)companion.disconnect()
    else await ensureCompanion('connection',{signal})
  },'Link2','secondary')
  const check=button('Check this computer',async()=>{
    check.disabled=true
    check.lastElementChild.textContent='Testing local solvers…'
    try{await Promise.all([companion.checkNative(signal),load()])}
    finally{
      check.disabled=false
      check.lastElementChild.textContent='Check this computer'
    }
  },'RefreshCw','secondary')
  const list=attr(div(''),{'aria-live':'polite'})
  const results=div('mcp-pair',h('h3','','Local processing'),list,check,
    info('Tests sample data. Allow up to a minute for the first check.'))
  const remember=toggle('Remember this connection',session.draft.rememberCompanion,value=>change('rememberCompanion',value))
  const hint=info('')
  const content=div('mcp-page',
    div('setting-row',div('',h('h3','','Humanoit Companion'),status),action),
    div('setting-check',remember,hint),
    projectFolder(signal),hair.card,results,info('Submitted AI jobs may still finish after disconnecting.'))
  let connected=false
  async function load(){
    if(!companion.connected)return
    if(!companion.enabled('hair'))await companion.checkNative(signal,['hair'])
    return hair.load()
  }
  function refresh(){
    if(!session.dirty('rememberCompanion'))remember.querySelector('input').checked=companion.remember
    const paired=!connected&&companion.connected
    connected=companion.connected
    if(paired&&content.isConnected&&!content.closest('[hidden]'))load()
    results.hidden=!connected
    hint.textContent=connected&&companion.supportsRemember===false?
      'Update Companion to reconnect automatically after restarting it.':
      'Reconnect automatically in this browser until you choose Disconnect. Clearing site data removes the saved connection.'
    status.textContent=connected?'Connected to this computer':'Disconnected'
    action.lastElementChild.textContent=connected?'Disconnect':'Connect'
    list.replaceChildren(...services.map(([key,title])=>{
      const result=companion.services[key]
      const name=key==='cloth'&&result?.backend==='metal'?'Metal + CPU':key==='voice'&&result?.backend==='rocm'?'ROCm':names[result?.backend]
      const label=!result?'Unchecked':result.available?name:'Unavailable'
      return div('setting-row',div('',h('h3','',title),result?.reason&&info(result.reason)),span('',label))
    }))
  }
  window.addEventListener('humanoit-companion-changed',refresh,{signal})
  refresh()
  return {id:'companion',title:'Companion',scope:'This browser',fields:['rememberCompanion'],content,
    aliases:'projects folder directory remember connection local server install connect hardware gpu metal cuda rocm amd directml cpu solver safe-hair hair generation',load,dispose:()=>lifetime.abort()}
}
