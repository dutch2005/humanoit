import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import test from 'node:test'

// Run the shared cloth modules as the hosted web editor.
registerHooks({load(url,context,next){
  if(url.endsWith('/src/platform/host.js'))return {format:'module',shortCircuit:true,source:'export const web=true;export let packVersion;export function setPackVersion(){}'}
  return next(url,context)
}})
const {installCompanion}=await import('../../src/platform/companion.js')
const {garmentBackend,garmentDevice,pulloverOptimizer,rememberBackend,rememberOptimizer,sameDevice}=await import('../../src/clothing/cloth-host.js')
const {restFit}=await import('../../src/clothing/rest-fit.js')

const key='e'.repeat(24),rotations=[0,0,0,1]
let device='rocm'
installCompanion({enabled:()=>true,backend:()=>device})

test('a ROCm job that finished on the CPU is kept instead of solved again',()=>{
  for(const [options,remember,field] of [[{pattern:true},rememberBackend,'backend'],[{pullover:true},rememberOptimizer,'optimizer']]){
    const fit=restFit(options)
    for(const result of ['rocm','cpu','rocm']){
      remember(result)
      const record={key,rotations,[field]:result}
      fit.apply(record)
      assert.equal(fit.choose(null,key,rotations),record,field+' '+result)
      assert.equal(fit.needed,false)
    }
  }
})

test('two garments on different devices never invalidate each other',()=>{
  for(const [options,remember,field] of [[{pattern:true},rememberBackend,'backend'],[{pullover:true},rememberOptimizer,'optimizer']]){
    const fits=['cpu','rocm'].map(result=>{
      const fit=restFit(options),record={key,rotations,[field]:result}
      remember(result)
      fit.apply(record)
      return {fit,record}
    })
    for(const last of ['cpu','rocm']){
      remember(last)
      for(const {fit,record} of fits)assert.equal(fit.choose(null,key,rotations),record)
    }
  }
  assert.ok(!sameDevice('cuda','cpu')&&!sameDevice('metal','cpu')&&!sameDevice('cuda','rocm'))
})

test('the CPU label follows the result, and only a ROCm probe can be overridden',()=>{
  rememberBackend('cpu')
  assert.equal(garmentDevice(),'CPU')
  assert.equal(pulloverOptimizer(),'rocm')
  for(device of ['cuda','metal','cpu'])assert.equal(garmentBackend(),device)
  device='rocm'
  rememberBackend('rocm')
  assert.equal(garmentDevice(),'ROCm + CPU')
})
