import assert from 'node:assert/strict'
import test from 'node:test'
import {pulloverKey,solvedOptimizer,rememberOptimizer,pulloverOptimizer} from '../../src/clothing/cloth-host.js'
import {restFit} from '../../src/clothing/rest-fit.js'
import {requestBake} from '../../src/clothing/bake-request.js'

test('a pullover probe never relabels a legacy or unrelated cloth result',async t=>{
  let optimizer
  t.mock.method(globalThis,'fetch',async()=>Response.json({stats:{optimizer}}))
  const fit=restFit({pullover:true}),key='e'.repeat(24),rotations=[0,0,0,1]
  const saved={key,rotations}
  const keys=new Set()
  assert.equal(pulloverKey(key,true,null),undefined)
  assert.equal(pulloverKey(key,false,null),key)
  assert.equal(pulloverKey(undefined,true,'metal'),undefined)
  assert.equal(solvedOptimizer({backend:'metal',knit:[{}]}),undefined)
  for(optimizer of ['rocm','metal','cpu']){
    await requestBake('/api/clothing/bake',{type:'knitCrew'})
    assert.equal(pulloverOptimizer(),optimizer)
    assert.equal(solvedOptimizer({knit:[{}, {optimizer}]}),optimizer)
    keys.add(pulloverKey(key,true))
    assert.equal(fit.choose(null,key,rotations),null)
    const record={key,rotations,optimizer}
    fit.apply(record)
    assert.equal(fit.choose(null,key,rotations),record)
    rememberOptimizer('invalid')
    assert.equal(pulloverOptimizer(),optimizer)
  }
  assert.equal(keys.size,3)
  optimizer='metal'
  await requestBake('/api/clothing/bake',{type:'jacket'})
  assert.equal(pulloverOptimizer(),'cpu')
  rememberOptimizer('metal')
  assert.equal(fit.choose(saved,key,rotations),saved)
  assert.equal(fit.needed,false)
})
