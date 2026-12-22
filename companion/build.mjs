import {copyFile,cp,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,writeFile} from 'node:fs/promises'
import {isBuiltin} from 'node:module'
import {basename,dirname,join,resolve} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {buildMac} from './macos/build.mjs'
import {buildWindows} from './windows/build.mjs'
import {digest,installRuntime,targets} from './runtimes.mjs'
import pkg from '../package.json' with {type:'json'}
import {editorOrigin} from './server.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
const output=join(root,'output/companion')
const json=value=>JSON.stringify(value,null,2)+'\n'
async function checkedSource(name){
  const path=join(root,name)
  if(!path.startsWith(root)||await realpath(path)!==path||!(await stat(path)).isFile())
    throw Error('Unexpected companion source '+name)
  return path
}
const read=async name=>readFile(await checkedSource(name),'utf8')

// Do not copy the checkout recursively. A developer machine can contain
// credentials, private character packs, exports and local Python environments.
const sources=[
  'companion/main.mjs','companion/update.mjs','companion/ports.mjs','companion/native.mjs','companion/server.mjs','companion/pairing.mjs',
  'services/humanoit-home.mjs','services/compute-backend.mjs','services/character-catalog.mjs','services/character-pins.json','services/character-download.mjs','services/character-install.mjs',
  'services/character-maps/index.mjs','services/character-maps/bake.mjs','services/character-maps/recipe.json',
  'services/managed-python.mjs',
  'services/character-tools/setup.mjs','services/character-tools/python.mjs','services/character-tools/projection.py','services/character-tools/results.mjs',
  ...['macos-arm64','macos-x64','windows-x64','linux-x64','linux-arm64'].map(name=>'services/character-tools/'+name+'.txt'),
  'services/character-head/index.mjs','services/character-head/convert.py',
  ...['rig','dna'].flatMap(group=>['index.mjs','convert.py','recipe.json'].map(file=>'services/character-'+group+'/'+file)),
  'src/math/mesh.js','src/platform/portrait-pigment.js','services/package-download.mjs','services/safe-hair-package.mjs',
  'services/content-catalog.mjs','services/accessory-catalog.json','services/content-store.mjs','services/package-catalog.mjs','services/anatomy-source.mjs','services/package-service.mjs','services/package-store.mjs','services/pack-files.json',
  'services/epic-paths.mjs','services/epic-runtime.json','services/epic-tables.json',
  'services/cloth-bake.mjs','services/speech.mjs','services/api-keys.mjs','services/wizard.mjs','services/hair-studio.mjs','services/lips.mjs',
  'scripts/hair-studio/turnaround.mjs','services/safe-hair.mjs','scripts/hair-studio/safe-hair.py',
  'services/safe-hair-setup.mjs','services/safe-hair-assets.mjs','services/safe-hair-python.mjs',
  'scripts/hair-studio/build-safe-template.py','public/licenses/SAFE-Hair.txt',
  ...['macos-arm64','macos-x64','windows-x64','windows-cuda','windows-rocm'].map(name=>'services/hair-python/'+name+'.txt'),
  'scripts/speech/metahuman.py',...['requirements','requirements-directml','requirements-rocm'].map(name=>'scripts/speech/'+name+'.txt'),
  ...['solve.py','body.py','body.cpp','fold.py','knit_motion.py','pullover.py','apple_optimizer.py','garment.py','garment_portable.py','garment_cuda.py','rocm_optimizer.py','amd_gpu.py','setup.sh','paths.sh']
    .map(file=>'scripts/cloth-bake/'+file),
  ...['lime','magenta'].flatMap(key=>['front','back','wearerLeft','wearerRight'].map(view=>'public/hair-bust/'+key+'-'+view+'.png')),
  'skills/humanoit-clothing/references/materials.md','skills/humanoit-clothing/SKILL.md',
  'skills/humanoit-hair/references/photo.md',
  'skills/humanoit-hair/references/beard.md','mcp/SKILL.md',...['wizard','fitting','body','hands','feet','face','tripo','smoothing','stylization','anime'].map(name=>'skills/humanoit-'+name+'/SKILL.md'),
  'skills/humanoit-fitting/references/first-pass.md','skills/humanoit-face/references/style.md','AUTHORS','LICENSE','LICENSES.md','public/body/NOTICE.txt','public/body/LICENSE.txt',
  'public/hair-solver/NOTICE.txt','public/hair-solver/LICENSE',
  ...['index.html','GroomLab-LICENSE.txt','GroomLab-NOTICE.txt','Humanoit.txt','Unreal-Engine.txt','OpenRigLogic.txt','NixieFX.txt','BodyParts3D.txt',
    'MediaPipe.txt','Native-Web.txt','SeparableSSS.txt','Dependencies.txt'].map(file=>'public/licenses/'+file)
]

// Use the actual bundle graph, including transitive packages the browser
// build does not use. Never ship all of node_modules or host-native addons.
const entries=['companion/unpack.mjs','mcp/server.mjs','services/package-convert.mjs','services/character-body/index.mjs','services/character-head/archive.mjs',
  'services/character-tools/archive.mjs','services/projects.mjs']
const bundledSources=new Set([...entries,'services/humanoit-home.mjs','src/platform/hairstyles.js','services/anatomy-source.mjs','companion/ports.mjs','mcp/bridge.mjs','mcp/paired-editor.mjs','mcp/discovery.mjs','src/automation/protocol.js',
  'src/clothing/shader-settings.js','src/automation/garment-maps-protocol.js','src/automation/sewing-protocol.js',
  'src/automation/garment-fit-protocol.js','src/automation/garment-capture-protocol.js',
  'src/automation/garment-import-protocol.js','src/automation/garment-bake-protocol.js',
  'src/automation/wizard-protocol.js','src/automation/groom-protocol.js','src/automation/outfit-protocol.js',
  'src/automation/face-groom-protocol.js',
  'src/automation/tool-catalog.js','src/automation/hair-guidance.js','src/automation/design-protocol.js','src/hair-studio/design/schema.js',
  'src/studio/preview-fields.js','src/automation/controls-protocol.js','src/automation/files-protocol.js','src/rig/bone-names.js','src/automation/fit-protocol.js','src/automation/headfit-protocol.js','src/platform/project-file.js',
  ...['dna','geometry','rig','archive'].map(name=>'services/character-body/'+name+'.mjs')])

async function bundleMcp(stage){
  const {metafile}=await build({
    absWorkingDir:root,entryPoints:entries,outdir:stage,outbase:root,
    outExtension:{'.js':'.mjs'},
    bundle:true,metafile:true,platform:'node',format:'esm',target:'node22.12',
    define:{'process.env.WS_NO_BUFFER_UTIL':'true','process.env.WS_NO_UTF_8_VALIDATE':'true'},
    banner:{js:"import {createRequire as createBundleRequire} from 'node:module';const require=createBundleRequire(import.meta.url);"}
  })
  for(const {imports} of Object.values(metafile.outputs)){
    for(const {path} of imports)if(!isBuiltin(path))throw Error('Unbundled MCP dependency '+path)
  }
  const packages=new Set()
  for(const path of Object.keys(metafile.inputs)){
    const dir=path.match(/^node_modules\/(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+/)?.[0]
    if(dir)packages.add(dir)
    else if(!bundledSources.has(path))throw Error('Unexpected Companion bundle input '+path)
  }
  const lock=JSON.parse(await read('package-lock.json'))
  const notices=['Humanoit MCP and package converter dependencies']
  for(const dir of [...packages].sort()){
    const {name,version}=JSON.parse(await read(dir+'/package.json'))
    if(lock.packages[dir]?.version!==version)throw Error('Unexpected version for '+name)
    const files=(await readdir(join(root,dir))).filter(file=>/^(license|notice|copying)(\..+)?$/i.test(file))
    if(!files.length)throw Error('Missing notices for '+name)
    notices.push(name+' '+version)
    for(const file of files.sort()){
      if(!/^(license|notice|copying)(\.(md|txt))?$/i.test(file))throw Error('Review unexpected notice file for '+name)
      notices.push((await read(dir+'/'+file)).trim())
    }
    if(name==='pako'){
      // Preserve the zlib notice from the source as well as the MIT file.
      const text=await read(dir+'/lib/zlib/deflate.js')
      const notice=text.match(/\/\/ \(C\) 1995-[\s\S]*?from any source distribution\./)?.[0]
      if(!notice)throw Error('Review the pako zlib notice.')
      notices.push(notice.replace(/^\/\/ ?/gm,''))
    }
  }
  await writeFile(join(stage,'mcp/Dependencies.txt'),notices.join('\n\n')+'\n')
}

export async function stageShared(stage,origin){
  if(origin&&!origin.startsWith('https://'))
    throw Error('HUMANOIT_EDITOR_ORIGIN must be one exact HTTPS origin without a trailing slash.')
  if(origin)editorOrigin(origin)
  await mkdir(stage)
  for(const name of sources){
    const source=await checkedSource(name)
    const destination=join(stage,name)
    await mkdir(dirname(destination),{recursive:true})
    await copyFile(source,destination)
  }
  await writeFile(join(stage,'package.json'),json({private:true,type:'module',version:pkg.version}))
  if(origin)await writeFile(join(stage,'companion/origin.json'),json({origin}))
  await bundleMcp(stage)
  // A bundled module may parse differently from its source after a dependency
  // update. Exercise the actual entry point before creating any downloads.
  for(const path of ['package-convert.mjs','projects.mjs','character-body/index.mjs','character-install.mjs','character-tools/setup.mjs',
    ...['head','rig','dna','maps'].map(group=>'character-'+group+'/index.mjs')]){
    await import(pathToFileURL(join(stage,'services',path)))
  }
}

export function selectTargets(args,host=process.platform){
  const selected=targets.filter(({platform,arch})=>args.length?args.includes(platform+'-'+arch):platform==='windows'||host==='darwin')
  if(args.length&&selected.length!==args.length)throw Error('Choose unique targets from macos-arm64, macos-x64 and windows-x64.')
  if(host!=='darwin'&&selected.some(t=>t.platform==='macos'))throw Error('The macOS launchers must be built on a Mac.')
  return selected
}

async function packageCompanions(selected){
  await mkdir(output,{recursive:true})
  const work=await mkdtemp(join(output,'.build-'))
  try{
    const shared=join(work,'shared')
    await stageShared(shared,process.env.HUMANOIT_EDITOR_ORIGIN)
    const downloads=[]
    for(const target of selected){
      const {platform,arch,label}=target
      const stage=join(work,platform+'-'+arch)
      console.log('Packaging '+label)
      await cp(shared,stage,{recursive:true})
      await installRuntime(stage,target)
      const pack=platform==='macos'?buildMac:buildWindows
      const zip=await pack({stage,out:work,arch})
      downloads.push({platform,arch,label,file:basename(zip),size:(await stat(zip)).size,sha256:await digest(zip)})
      await rm(stage,{recursive:true})
    }
    await writeFile(join(work,'manifest.json'),json({protocol:1,version:pkg.version,downloads}))
    for(const {file} of downloads)await rename(join(work,file),join(output,file))
    await rename(join(work,'manifest.json'),join(output,'manifest.json'))
    console.log('Wrote '+join(output,'manifest.json'))
  }finally{
    await rm(work,{recursive:true,force:true})
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  await packageCompanions(selectTargets(process.argv.slice(2)))
}
