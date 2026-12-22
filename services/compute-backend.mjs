// Shared backend choices for the native tools. Python decides whether a device
// works. This module decides which device to try and what a child process sees.
import {readdirSync} from 'node:fs'
import {join} from 'node:path'

export const computeBackends=Object.freeze(['auto','metal','cuda','rocm','cpu'])
export class BackendError extends Error {}

/** @param {Record<string,string|undefined>} env @returns {string} */
export function requestedBackend(env=process.env){
  const value=env.HUMANOIT_BACKEND?.trim().toLowerCase()||'auto'
  if(!computeBackends.includes(value))
    throw new BackendError('Set HUMANOIT_BACKEND to '+computeBackends.join(', ')+'.')
  return value
}

// The variable for one backend wins over HUMANOIT_GPU_GRAPH. CUDA stays opt-in.
// ROCm has no other GPU path, so an installed ROCm PyTorch turns it on.
/** @param {'cuda'|'rocm'} backend @param {Record<string,string|undefined>} env @returns {boolean} */
export function graphEnabled(backend,env=process.env){
  for(const name of ['HUMANOIT_'+backend.toUpperCase()+'_GRAPH','HUMANOIT_GPU_GRAPH']){
    if(env[name]==='1')return true
    if(env[name]==='0')return false
  }
  return backend==='rocm'
}

// The ROCm runtime reads these itself. Child processes get no other AMD settings.
/** @param {Record<string,string|undefined>} env @returns {Record<string,string>} */
export function amdEnvironment(env=process.env){
  return Object.fromEntries(['HSA_OVERRIDE_GFX_VERSION','HIP_VISIBLE_DEVICES','ROCR_VISIBLE_DEVICES']
    .filter(name=>env[name]).map(name=>[name,env[name]]))
}

// A cheap file check. Computers without ROCm PyTorch never start an extra probe.
/** @param {string} venv @param {boolean} windows @returns {boolean} */
export function hasRocmTorch(venv,windows=process.platform==='win32'){
  try{
    const lib=join(venv,windows?'Lib':'lib')
    const folders=windows?[lib]:readdirSync(lib).filter(name=>name.startsWith('python3')).map(name=>join(lib,name))
    return folders.some(folder=>readdirSync(join(folder,'site-packages'))
      .some(name=>/^torch-.+\+rocm.+\.dist-info$/.test(name)))
  }catch{return false}
}
