import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {confirmTerms,insideCheckout,install,parseArgs,plan,setEnvValue} from '../../scripts/local-setup.mjs'
import {loadIsolated} from '../../scripts/character-runtime/isolated.mjs'
import {mountMaterials} from '../../scripts/character-runtime/material-routes.mjs'
import {maskNames} from '../../src/portrait/mask-source.js'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const names=['model.json','calibration.bin','body.student','face.student','skinning.student','pose.student','detail.student',
  'foot.gz','lining.bin',...maskNames.map(id=>'makeup-'+id+'.gz'),'layout.bin','studio/epic.ao']

// Synthetic files stand in for the real private data.
function remote(overrides={}){
  const blobs=new Map(),files={}
  for(const name of names){
    const bytes=Buffer.from('synthetic '+name)
    files[name]={bytes:bytes.length,sha256:sha(bytes)}
    blobs.set(files[name].sha256,bytes)
  }
  const hits=[]
  const request=async url=>{
    hits.push(url)
    if(url.endsWith('/manifest.json'))return new Response(JSON.stringify({version:1,files}))
    const bytes=overrides[url.split('/').pop()]||blobs.get(url.split('/').pop())
    return bytes?new Response(bytes):new Response(null,{status:404})
  }
  return {request,files,hits,blobs}
}
const source='https://example.test/character'

test('install writes the folders that the loader accepts',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const {request,files}=remote()
  await install({home,source,request,log(){}})
  const runtime=join(home,'PrivateAssets/CharacterRuntime'),materials=join(home,'PrivateAssets/Materials')
  assert.equal((await readdir(runtime)).length,8)
  assert.deepEqual((await readdir(join(home,'PrivateAssets/Library'))),[])
  assert.equal(JSON.parse(await readFile(join(runtime,'sha256.json')))['pose.student'],files['pose.student'].sha256)
  // The loader must pass the inventory and digest checks. Synthetic bytes then fail at the model parse.
  await assert.rejects(loadIsolated(home),error=>!/inventory|digest|directory/.test(error.message))
  const routes=new Map()
  const foot=await mountMaterials(home,routes)
  assert.equal(foot.sha256,files['foot.gz'].sha256)
})

test('install does not download or save the generated and studio files',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const {request,hits,files}=remote()
  await install({home,source,request,log(){}})
  assert.ok(!hits.some(url=>url.endsWith(files['layout.bin'].sha256)||url.endsWith(files['studio/epic.ao'].sha256)))
  assert.ok(!(await readdir(join(home,'PrivateAssets/CharacterRuntime'))).includes('layout.bin'))
})

test('a second run keeps valid files and replaces a changed file',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const {request,hits}=remote()
  await install({home,source,request,log(){}})
  const first=hits.length
  await install({home,source,request,log(){}})
  assert.equal(hits.length-first,1,'only the manifest is requested')
  const path=join(home,'PrivateAssets/CharacterRuntime/pose.student')
  await writeFile(path,'changed')
  await install({home,source,request,log(){}})
  assert.equal(hits.length-first,3,'one manifest and one file are requested')
  assert.equal((await readFile(path,'utf8')),'synthetic pose.student')
})

test('a file with a wrong hash is not saved',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const {files}=remote()
  const {request}=remote({[files['body.student'].sha256]:Buffer.from('tampered body.student')})
  await assert.rejects(install({home,source,request,log(){}}),/Hash check failed for body\.student/)
  assert.ok(!(await readdir(join(home,'PrivateAssets/CharacterRuntime'))).includes('body.student'))
})

test('a failed download reports the status',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  await assert.rejects(install({home,source,request:async()=>new Response(null,{status:503})}),/HTTP 503/)
})

test('plan rejects a manifest with a missing model file',()=>{
  const {files}=remote()
  delete files['detail.student']
  assert.throws(()=>plan({version:1,files}),/detail\.student/)
  assert.throws(()=>plan({version:2,files}),/unexpected format/)
})

test('setEnvValue replaces or appends one key and keeps other lines',()=>{
  assert.equal(setEnvValue('','K','/a'),'K=/a\n')
  assert.equal(setEnvValue('A=1\nK=/old\nB=2\n','K','/new'),'A=1\nK=/new\nB=2\n')
  assert.equal(setEnvValue('A=1','K','/a'),'A=1\nK=/a\n')
})

test('parseArgs reads the options and rejects unknown ones',()=>{
  assert.deepEqual(parseArgs(['--home','/h','--source=https://x','--yes']),{home:'/h',source:'https://x',yes:true})
  assert.throws(()=>parseArgs(['--force']),/Unknown option/)
})

test('the terms need a typed agreement or the explicit flag',async()=>{
  const seen=[],log=text=>seen.push(text)
  await confirmTerms({ask:async()=>' I Agree ',log})
  await confirmTerms({accepted:true,ask:()=>assert.fail('asked'),log})
  assert.equal(seen.length,2)
  assert.ok(seen.every(text=>text.includes('https://www.unrealengine.com/eula/unrealengine')))
  for(const answer of ['','y','yes','no'])
    await assert.rejects(confirmTerms({ask:async()=>answer,log}),/not accepted/)
  await assert.rejects(confirmTerms({log}),/--accept-terms/)
  assert.equal(parseArgs(['--yes']).acceptTerms,undefined)
  assert.equal(parseArgs(['--accept-terms']).acceptTerms,true)
})

test('an unattended run with --yes stops before any request or file',async t=>{
  const home=await mkdtemp(join(await realpath(tmpdir()),'humanoit-setup-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const script=fileURLToPath(new URL('../../scripts/local-setup.mjs',import.meta.url))
  // An unreachable source would report a download error if it were requested.
  const run=spawnSync(process.execPath,[script,'--yes','--home',home,'--source','http://127.0.0.1:9/character'],{encoding:'utf8',input:''})
  assert.equal(run.status,1)
  assert.match(run.stderr,/--accept-terms/)
  assert.deepEqual(await readdir(home),[])
})

test('plan ignores a name field in a manifest entry',()=>{
  const {files}=remote()
  files['model.json'].name='../../../victim'
  assert.equal(plan({version:1,files}).CharacterRuntime[0].name,'model.json')
})

test('insideCheckout rejects the checkout and its folders but not a sibling',()=>{
  assert.equal(insideCheckout(resolve('/work/app'),resolve('/work/app')),true)
  assert.equal(insideCheckout(resolve('/work/app/data'),resolve('/work/app')),true)
  assert.equal(insideCheckout(resolve('/work/app-data'),resolve('/work/app')),false)
  assert.equal(insideCheckout(resolve('/other'),resolve('/work/app')),false)
})
