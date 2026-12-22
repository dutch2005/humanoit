import {resolveTable} from './epic-paths.mjs'
import tables from './epic-tables.json' with {type:'json'}
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {build} from 'esbuild'

async function inputs(root,entryPoints){
  const {metafile}=await build({
    absWorkingDir:root,entryPoints,
    bundle:true,packages:'external',format:'esm',metafile:true,write:false,outdir:'out'
  })
  return [...Object.keys(metafile.inputs),'package-lock.json']
}

async function versions(root,watch,files,privateInputs=new Map()){
  const hash=createHash('sha256'),body=createHash('sha256')
  for(const file of [...files,...privateInputs.keys()].sort()){
    const path=privateInputs.get(file)??resolve(root,file)
    // Vite resolves watched files as imports in dev. A Companion install
    // can leave the optional unpacked paths absent. Keep their hash marker.
    let bytes
    try{bytes=await readFile(path)}catch(error){
      if(error.code!=='ENOENT'||!privateInputs.has(file))throw error
    }
    if(bytes)watch(path)
    else bytes=Buffer.from('unavailable')
    const header=file+'\0'+bytes.length+'\0'
    hash.update(header).update(bytes)
    // Separate worker data versions so a hair solver update can reuse
    // stitched body sections and expensive final garment trajectories.
    if(!file.startsWith('src/hair-studio/')&&file!=='src/motion/sitting-hair.js'&&
      file!=='src/motion/preview-rest-settings.js')body.update(header).update(bytes)
  }
  return {hash:hash.digest('hex'),bodyVersion:body.digest('hex')}
}

const garmentSources=['garment.py','garment_portable.py','garment_cuda.py','rocm_optimizer.py']

async function clothVersions(root,watch){
  const version=async files=>(await versions(root,watch,['setup.sh',...files].map(f=>'scripts/cloth-bake/'+f))).hash
  return {
    '/api/clothing/nedo/garment':await version(garmentSources),
    '/api/clothing/bake':await version(['solve.py','knit_motion.py','pullover.py','apple_optimizer.py','rocm_optimizer.py','fold.py','body.py','body.cpp'])
  }
}

// Section workers are created by URL. Include the common layout contract
// explicitly so both body caches follow codec changes across worker splits.
async function previewVersions(root,watch,web=false){
  const files=await inputs(root,['src/motion/section-worker.js','src/motion/preview-worker.js',
    'src/motion/preview-input.js','src/motion/preview-layout.js'])
  // The generated data and the source modules that load it are distinct inputs.
  const pack=new Map(tables.map(key=>['Tables/'+key,resolveTable('src/'+key)]))
  return versions(root,watch,[...files,
    ...['setup.sh',...garmentSources,'solve.py','knit_motion.py','pullover.py','apple_optimizer.py','fold.py','body.py','body.cpp'].map(f=>'scripts/cloth-bake/'+f)],web?new Map():pack)
}
export const previewVersion=async(root,watch)=>(await previewVersions(root,watch)).hash

// A single version module is shared with the editor. Existing dev servers
// expose just the default export, so both consumers can read those too.
export function previewVersionPlugin(web=false){
  const id='virtual:dynamic-version'
  let root
  return {
    name:'dynamic-version',
    configResolved(config){root=config.root},
    resolveId(source){if(source===id)return '\0'+source},
    async load(source){
      if(source!=='\0'+id)return
      const watch=path=>this.addWatchFile(path)
      const [{hash,bodyVersion},{hash:lockVersion},cloth]=await Promise.all([
        previewVersions(root,watch,web),
        inputs(root,['src/hair-studio/locks/build.js']).then(files=>versions(root,watch,files)),
        clothVersions(root,watch)
      ])
      return 'export default '+JSON.stringify(hash)+'\nexport const bodyVersion='+JSON.stringify(bodyVersion)+
        '\nexport const lockVersion='+JSON.stringify(lockVersion)+
        '\nexport const clothVersions='+JSON.stringify(cloth)
    }
  }
}
