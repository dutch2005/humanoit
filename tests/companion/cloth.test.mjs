import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {chromium} from 'playwright-core'
import {encode,solveGarments} from '../../src/clothing/nedo.js'
import {garmentBackend,garmentDevice,garmentKey,garmentURL} from '../../src/clothing/cloth-host.js'
import {restFit} from '../../src/clothing/rest-fit.js'
import {previewJobs} from '../../src/motion/preview-jobs.js'

test('garment jobs validate the selected device and keep authored drapes portable',async t=>{
  let backend
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,garmentURL)
    assert.equal(options.headers['Cache-Control'],'no-cache')
    return Response.json({result:encode(Float32Array.of(1,2,3)),stats:{backend}})
  })
  const solve=()=>solveGarments({input:{count:1,fabric:[1,1,1,1]},maps:[[0]]},undefined,undefined,true)
  const preview=restFit({pattern:true}),key='a'.repeat(24),pose=[0,0,0,1]
  const keys=new Set()
  for(const [device,label] of [['metal','Apple Metal'],['cuda','NVIDIA CUDA'],['rocm','ROCm + CPU'],['cpu','CPU']]){
    backend=device
    const result=await solve(),positions=[]
    result.read(0,0,positions)
    assert.deepEqual(positions,[1,2,3])
    assert.equal(garmentBackend(),device)
    assert.equal(garmentDevice(),label)
    keys.add(garmentKey('build/packet'))
    const fit={key,rotations:pose,backend}
    if(device!=='metal')assert.equal(preview.choose(null,key,pose),null)
    preview.apply(fit)
    assert.equal(preview.choose(null,key,pose),fit)
  }
  assert.equal(keys.size,4)
  assert.equal(garmentKey('build/packet',null),undefined)
  const saved={key,rotations:pose}
  preview.apply(saved)
  assert.equal(preview.choose(null,key,pose),null,'a legacy Metal preview never supplies a CPU fit')
  assert.equal(preview.choose(saved,key,pose),saved)
  backend='unknown'
  await assert.rejects(solve(),/Invalid NeDO/)
  assert.equal(garmentBackend(),'cpu')
})

test('only an attached explicit preview can prompt, and worker cancellation dismisses its request',async()=>{
  let owner,worker
  const jobs=previewJobs(options=>{
    owner=options
    return worker={postMessage(){},terminate(){}}
  },{canReuse:info=>info.stats.backend==='cuda'})
  const open=(interactive=true)=>jobs.acquire('loop',()=>({input:{}}),false,{interactive})
  open(false).release()
  assert.equal(owner.interactive(),false)
  const client=open()
  assert.equal(owner.interactive(),true)
  client.release()
  assert.equal(owner.interactive(),false)
  const again=open()
  const failure=new Promise(resolve=>{again.onerror=resolve})
  worker.onmessage({data:{error:'Dismissed',name:'AbortError'}})
  assert.equal((await failure).name,'AbortError')
  assert.ok(owner.signal.aborted)
  const old=open(),first=owner
  old.onmessage=()=>{}
  worker.onmessage({data:{ready:true,stats:{backend:'metal'}}})
  old.release()
  const next=open()
  assert.ok(first.signal.aborted)
  assert.notEqual(owner,first)
  next.release(true)
  assert.ok(owner.signal.aborted)
})

// COMPANION_BROWSER=1 node --test tests/companion/cloth.test.mjs
// Real worker, bridge, NDJSON response stream, locks and IndexedDB. The
// connection and one-particle native results are synthetic.
if(process.env.COMPANION_BROWSER==='1')test('web cloth misses resume after pairing and hits need no connection',{timeout:30000},async t=>{
  const bundle=async contents=>(await build({
    stdin:{resolveDir:process.cwd(),contents},bundle:true,write:false,format:'esm',
    define:{'import.meta.env.MODE':'"web"'},external:['virtual:dynamic-version']
  })).outputFiles[0].text.replaceAll('virtual:dynamic-version','/version.js')
  const files={
    '/version.js':'export const bodyVersion="cloth-test"',
    '/page.js':await bundle(`
      export {installCompanion,attachCompanionWorker} from './src/platform/companion.js'
      export {previewJobs} from './src/motion/preview-jobs.js'
      export {canAutoFit} from './src/clothing/cloth-host.js'
      export {solveDrape} from './src/clothing/drape.js'
    `),
    '/worker.js':await bundle(`
      import {solveGarments} from './src/clothing/nedo.js'
      self.onmessage=async({data})=>{
        try{
          const packet={input:{count:1,fabric:[1,1,1,1]},maps:[[0]]}
          const {stats}=await solveGarments(packet,undefined,progress=>postMessage({progress}),data.force)
          postMessage({ready:true,stats})
        }catch(e){postMessage({error:e.message,name:e.name})}
      }
    `)
  }
  const browser=await chromium.launch({channel:'chrome',headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage(),unexpected=[]
  page.on('pageerror',e=>unexpected.push(e.message))
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname
    if(path==='/')return route.fulfill({body:'<title>Cloth test</title>',contentType:'text/html'})
    if(files[path])return route.fulfill({body:files[path],contentType:'text/javascript'})
    unexpected.push(path)
    return route.abort()
  })
  await page.goto('https://editor.test/')
  const results=await page.evaluate(async()=>{
    const {installCompanion,attachCompanionWorker,previewJobs,canAutoFit,solveDrape}=await import('/page.js')
    const calls=[],connected=new Set()
    let backend=null,approve=false
    installCompanion({
      enabled:key=>connected.has(key),
      backend:key=>key==='garment'?backend:'cpu',
      async ensure(key,{interactive}){
        if(connected.has(key))return true
        if(!interactive)return false
        calls.push('pair '+key)
        if(!approve)return false
        connected.add(key)
        if(key==='garment')backend='cuda'
        window.dispatchEvent(new Event('humanoit-companion-changed'))
        return true
      },
      request(key,url,options){
        calls.push(options.method+' '+url+(options.headers['Cache-Control']?' forced':''))
        if(key==='cloth')return Response.json({positions:[1,2,3],stats:{backend:'cpu'}})
        const result={result:'AACAPwAAAEAAAEBA',stats:{backend}}
        return new Response('{"progress":0.25}\n'+JSON.stringify(result)+'\n',
          {headers:{'Content-Type':'application/x-ndjson'}})
      }
    })
    const jobs=previewJobs(options=>{
      const worker=new Worker('/worker.js',{type:'module'})
      attachCompanionWorker(worker,options)
      return worker
    },{warm:0})
    const dynamic=(interactive,force=false)=>new Promise(resolve=>{
      const client=jobs.acquire('loop',()=>({input:{force}}),force,{interactive})
      client.onerror=e=>resolve(e.name)
      client.onmessage=({data})=>{
        if(data.ready){
          client.release()
          resolve(data.stats.backend+(data.stats.cached?' cached':' fresh'))
        }else calls.push('progress '+data.progress)
      }
    })
    const idle=[canAutoFit({pattern:{}}),canAutoFit({type:'sweater'}),await dynamic(false)]
    const before=calls.slice(),cancelled=await dynamic(true)
    approve=true
    const states=[await dynamic(true),canAutoFit({pattern:{}}),canAutoFit({type:'sweater'})]
    connected.clear()
    states.push(await dynamic(false))
    connected.add('garment')
    backend='metal'
    states.push(await dynamic(true),await dynamic(true),await dynamic(true,true))
    const {positions}=await solveDrape({positions:[0,0,0]},undefined,undefined,true)
    return {idle,before,cancelled,states,calls,positions}
  })
  assert.deepEqual(results.idle,[false,false,'AbortError'])
  assert.deepEqual(results.before,[])
  assert.equal(results.cancelled,'AbortError')
  assert.deepEqual(results.states,['cuda fresh',true,false,'cuda cached','metal fresh','metal cached','metal fresh'])
  assert.deepEqual(results.positions,[1,2,3])
  assert.deepEqual(results.calls,['pair garment','pair garment','POST '+garmentURL,'progress 0.25',
    'POST '+garmentURL,'progress 0.25','POST '+garmentURL+' forced','progress 0.25','pair cloth','POST /api/clothing/bake forced'])
  assert.deepEqual(unexpected,[])
})
