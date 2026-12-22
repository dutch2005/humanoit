import {companionBackend,companionEnabled} from '../platform/companion.js'
import {web} from '../platform/host.js'

export const garmentURL='/api/clothing/nedo/garment'
export const supportedBackend=backend=>['metal','cuda','rocm','cpu'].includes(backend)
export const canAutoFit=item=>web?companionEnabled(item.pattern?'garment':'cloth'):import.meta.env?.MODE!=='petite'

// Reading a cached solve must never start a device probe. Web pairing
// supplies a last-known backend to both realms. The local Vite service
// reports it on the solve itself, so pass that hint to new workers too.
const pref='humanoit.dev.garmentBackend'
let localBackend
// A ROCm job can finish on the CPU, so either result is valid while ROCm is
// selected. Discarding one would repeat the same solve forever.
export const sameDevice=(a,b)=>a===b||['rocm','cpu'].includes(a)&&['rocm','cpu'].includes(b)
// Label and look up results under the device that ran last.
const onCPU={garment:false,cloth:false}
const probed=key=>companionBackend(key)==='rocm'&&onCPU[key]?'cpu':companionBackend(key)
function settle(key,device){
  if(device==='rocm'||device==='cpu')onCPU[key]=device==='cpu'
}
export function garmentBackend(){
  if(web)return probed('garment')
  if(localBackend===undefined){
    localBackend=null
    try{
      const saved=globalThis.localStorage?.getItem(pref)
      if(supportedBackend(saved))localBackend=saved
    }catch{}
  }
  return localBackend
}

export function rememberBackend(backend){
  if(web)return settle('garment',backend)
  if(!supportedBackend(backend)||backend===localBackend)return
  localBackend=backend
  try{globalThis.localStorage?.setItem(pref,backend)}catch{}
}

export function garmentKey(key,backend=garmentBackend()){
  if(key&&supportedBackend(backend))return key+'/'+backend
}

export function garmentDevice(){
  const backend=garmentBackend()
  return backend==='metal'?'Apple Metal':backend==='cuda'?'NVIDIA CUDA':backend==='rocm'?'ROCm + CPU':backend==='cpu'?'CPU':'Automatic'
}

// The pullover optimizer and pattern solver have separate self-tests. A Mac
// may have a working pattern interpreter and only a CPU tailored runtime.
const optimizers=['metal','rocm','cpu']
const optimizerPref='humanoit.dev.pulloverOptimizer'
let optimizer
export function pulloverOptimizer(){
  if(web)return probed('cloth')
  if(optimizer===undefined){
    optimizer=null
    try{rememberOptimizer(globalThis.localStorage?.getItem(optimizerPref))}catch{}
  }
  return optimizer
}
export function rememberOptimizer(device){
  if(web)return settle('cloth',device)
  if(device===optimizer||!optimizers.includes(device))return
  optimizer=device
  try{globalThis.localStorage?.setItem(optimizerPref,device)}catch{}
}
export function pulloverKey(key,enabled,device=pulloverOptimizer()){
  if(!enabled)return key
  if(key&&optimizers.includes(device))return key+'/pullover-'+device
}
export function solvedOptimizer(stats){
  return stats?.knit?.find(s=>s.optimizer)?.optimizer
}
