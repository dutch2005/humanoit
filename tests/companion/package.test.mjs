import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,readdir,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {unzipSync} from 'fflate'
import {stageShared,selectTargets} from '../../companion/build.mjs'
import {buildCli} from '../../companion/cli-build.mjs'

test('package target selection and runtime pins',()=>{
  const targets=selectTargets([],'darwin')
  assert.deepEqual(targets.map(x=>x.platform+'-'+x.arch),['macos-arm64','macos-x64','windows-x64'])
  assert.deepEqual(selectTargets([],'win32'),[targets[2]])
  assert.deepEqual(selectTargets(['macos-x64'],'darwin'),[targets[1]])
  assert.throws(()=>selectTargets(['windows-x64','windows-x64'],'darwin'))
  assert.throws(()=>selectTargets(['../../secrets'],'darwin'))
  assert.throws(()=>selectTargets(['macos-arm64'],'win32'))
  for(const {sha256} of targets)assert.match(sha256,/^[a-f0-9]{64}$/)
})

test('reject invalid hosted origins before staging any files',async()=>{
  for(const origin of ['http://app.example','https://*.example','https://app.example/','https://user:pass@app.example']){
    await assert.rejects(stageShared(null,origin),/origin/i)
  }
})

test('a hosted CLI build is reproducible and independent of the publisher environment',async()=>{
  const origin='https://editor.example'
  const assets=new Map()
  await buildCli(({fileName,source})=>assets.set(fileName,source),origin)
  const manifest=assets.get('companion/manifest.json')
  const {version,downloads:[item]}=JSON.parse(manifest)
  assert.equal(version,JSON.parse(await readFile('package.json')).version)
  assert.equal(assets.size,2)
  const archive=assets.get('companion/'+item.file)
  assert.equal(item.size,archive.length)
  assert.equal(item.sha256,createHash('sha256').update(archive).digest('hex'))
  assert.equal(item.file,'humanoit-companion-cli-'+item.sha256.slice(0,16)+'.zip')
  const files=unzipSync(archive)
  assert.equal(JSON.parse(Buffer.from(files['Humanoit Companion/package.json'])).version,version)
  assert.equal(item.installerSha256,createHash('sha256').update(files['Humanoit Companion/install.mjs']).digest('hex'))
  const paths=Object.keys(files)
  const root=fileURLToPath(new URL('../../',import.meta.url))
  assert.deepEqual(paths,[...paths].sort())
  for(const path of paths){
    assert(path.startsWith('Humanoit Companion/'))
    assert.doesNotMatch(path,/\\|\/\.|credentials|api-keys\.json|\.pem$|\.key$|\/node_modules\/|\/PrivateAssets\//i)
    assert(!Buffer.from(files[path]).includes(root),path)
  }
  assert.deepEqual(JSON.parse(Buffer.from(files['Humanoit Companion/companion/origin.json'])),{origin})
  // The same digest in a second process proves the ZIP contains no build
  // environment, temporary staging path, or local timestamp.
  const other=execFileSync(process.execPath,['--input-type=module','--eval',`
    import {buildCli} from './companion/cli-build.mjs'
    await buildCli(({fileName,source})=>{
      if(fileName.endsWith('.json'))process.stdout.write(source)
    },process.env.HUMANOIT_EDITOR_ORIGIN)
  `],{cwd:root,encoding:'utf8',timeout:30000,
    env:{PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT,TZ:'Pacific/Honolulu',HUMANOIT_EDITOR_ORIGIN:origin,
      RAILWAY_TOKEN:'synthetic-publisher-test',AWS_ACCESS_KEY_ID:'synthetic-user',AWS_SECRET_ACCESS_KEY:'synthetic-secret'}})
  assert.equal(other,manifest)
})

test('a staged companion and MCP run outside the checkout without npm, private data or provider credentials',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'humanoit-companion-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const stage=join(dir,'Humanoit Companion')
  const origin='https://app.example'
  await stageShared(stage,origin)
  const files=await readdir(stage,{recursive:true})
  assert.equal(files.some(path=>/node_modules|\.env|PrivateAssets|api-keys\.json|\.venv|\.uasset|\.bin$|\.humanoit$/.test(path)),false)
  assert.equal(files.some(path=>/(^|[\\/])(tmp|models)([\\/]|$)|\.(pt|pth|safetensors|onnx|ckpt|npz|task)$/i.test(path)),false)
  assert.ok(files.includes(join('services','wizard.mjs')))
  assert.ok(files.includes(join('skills','humanoit-clothing','references','materials.md')))
  for(const name of ['clothing','wizard','fitting','body','hands','feet','face','tripo','smoothing','stylization','anime'])
    assert.ok(files.includes(join('skills','humanoit-'+name,'SKILL.md')))
  assert.ok(files.includes(join('skills','humanoit-fitting','references','first-pass.md')))
  assert.ok(files.includes(join('skills','humanoit-face','references','style.md')))
  assert.ok(files.includes(join('services','safe-hair.mjs')))
  assert.ok(files.includes(join('scripts','hair-studio','safe-hair.py')))
  assert.ok(files.includes(join('scripts','hair-studio','build-safe-template.py')))
  assert.ok(files.includes(join('public','licenses','SAFE-Hair.txt')))
  for(const name of ['macos-arm64','macos-x64','windows-x64','windows-cuda','windows-rocm'])
    assert.ok(files.includes(join('services','hair-python',name+'.txt')))
  for(const path of ['services/compute-backend.mjs','scripts/cloth-bake/rocm_optimizer.py','scripts/cloth-bake/amd_gpu.py','scripts/speech/requirements-directml.txt'])
    assert.ok(files.includes(join(...path.split('/'))),path)
  assert.equal(files.filter(file=>file.endsWith('.png')).length,8)
  const read=file=>readFile(join(stage,file),'utf8')
  assert.deepEqual(JSON.parse(await read('companion/origin.json')),{origin})
  const licenses=await read('mcp/Dependencies.txt')
  for(const name of ['@modelcontextprotocol/sdk','zod','ws'])assert.ok(licenses.includes('\n'+name+' '))
  const options={cwd:stage,encoding:'utf8',timeout:10000,
    env:{PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT,HOME:dir,USERPROFILE:dir,LOCALAPPDATA:dir,XDG_CONFIG_HOME:dir}}
  const entry=execFileSync(process.execPath,['--input-type=module','--eval',`
    import {once} from 'node:events'
    import {companionServer,capabilities} from './companion/main.mjs'
    import {safeHairService} from './services/safe-hair.mjs'
    const server=companionServer({port:0})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    try{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/v1/status',{headers:{Origin:'https://app.example'}})
      const hair=safeHairService()
      console.log(JSON.stringify({status:await response.json(),...await capabilities('mcp'),ready:hair.available,setup:hair.setupStatus}))
    }finally{server.close()}
  `],options)
  const {status,mcp,ready,setup}=JSON.parse(entry)
  assert.equal(ready,false)
  assert.ok(['idle','unsupported'].includes(setup.state))
  if(setup.state==='idle')assert.ok(setup.downloadBytes>0&&setup.pythonDownloadBytes>0)
  assert.equal(status.service,'humanoit-companion')
  assert.equal(status.paired,false)
  const request={jsonrpc:'2.0',id:1,method:'initialize',
    params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'staging-test',version:'1'}}}
  const answer=execFileSync(mcp.command,[...mcp.args,origin],{...options,input:JSON.stringify(request)+'\n'})
  const {result}=JSON.parse(answer)
  assert.equal(result.serverInfo.name,'humanoit')
  assert.equal(result.instructions,await read('mcp/SKILL.md'))
})
