// Local SAFE-Hair package boundary. Publisher files and derived geometry never
// leave the runtime folder. Jobs exchange only a portrait and SHF1 strands.
import {createHash,randomUUID} from 'node:crypto'
import {createReadStream,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {lstat,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {hairAssets,hairAssetBytes,hairAssetTerms,verifyHairAssets} from './safe-hair-assets.mjs'
import {hairPythonDownloadBytes,hairPythonRevision} from './safe-hair-python.mjs'
import {maxPigmentBytes,readPortraitPigment} from '../src/platform/portrait-pigment.js'

export const templates=Object.freeze(['assets/usc_template.npz','assets/usc_template_landmarks.npz'])
const notice='For internal, noncommercial research only. Setup builds the head template locally. Do not redistribute the USC data or template.'
const terms=[
  ...hairAssetTerms.map(term=>{
    const files=hairAssets.filter(file=>file.publisher===term.name)
    const bytes=files.reduce((n,file)=>n+(file.compressed??file.bytes),0)
    const host=new URL(files[0].url).hostname
    return {...term,host,bytes,files:files.length}
  }),
  {name:'Python',url:'https://docs.python.org/3/license.html'},
  {name:'uv',url:'https://docs.astral.sh/uv/reference/policies/license/'},
  ...process.platform==='win32'?[
    {name:'Visual C++ runtime',url:'https://pypi.org/project/msvc-runtime/'},
    {name:'NVIDIA CUDA',url:'https://docs.nvidia.com/cuda/eula/index.html'},
    {name:'NVIDIA cuDNN',url:'https://docs.nvidia.com/cudnn/reference/eula/'},
    {name:'AMD ROCm',url:'https://rocm.docs.amd.com/en/latest/about/license.html'}
  ]:[]
]
const digest=(terms,python)=>createHash('sha256')
  .update(JSON.stringify({format:1,notice,terms,inputs:hairAssets,python,outputs:templates})).digest('hex')
const revision=digest(terms,hairPythonRevision())
// ROCm only adds packages. CPU and CUDA installations made before it stay valid.
const beforeROCm=digest(terms.filter(term=>term.name!=='AMD ROCm'),hairPythonRevision(false))
export const hairPackage=Object.freeze({
  id:'safe-hair',revision,notice,terms:Object.freeze(terms.map(Object.freeze)),
  downloadBytes:hairAssetBytes,pythonDownloadBytes:hairPythonDownloadBytes()
})

function managedFile(home,key){
  const path=join(home,key)
  if(realpathSync(path)!==join(realpathSync(home),key))throw Error('Unexpected SAFE-Hair package link.')
  const info=lstatSync(path)
  if(!info.isFile()||!info.size)throw Error('Missing SAFE-Hair package file.')
  return info
}

async function templateHashes(home,signal){
  const results=[]
  for(const key of templates){
    managedFile(home,key)
    const hash=createHash('sha256')
    for await(const chunk of createReadStream(join(home,key),{signal}))hash.update(chunk)
    results.push(hash.digest('hex'))
  }
  return results
}

// Template data can vary with platform and backend. The builder checks the
// output geometry and the offline probe loads it before recording local hashes.
export async function writeHairReceipt(home,backend,signal){
  const hashes=await templateHashes(home,signal)
  const temp=join(home,'.ready-'+randomUUID()+'.tmp')
  try{
    await writeFile(temp,JSON.stringify({backend,revision,hashes}),{flag:'wx',mode:0o600,signal})
    signal.throwIfAborted()
    await rename(temp,join(home,'ready.json'))
  }finally{await rm(temp,{force:true})}
}

export function readHairReceipt(home){
  managedFile(home,'ready.json')
  const record=JSON.parse(readFileSync(join(home,'ready.json'),'utf8'))
  if(!['metal','cuda','rocm','cpu'].includes(record?.backend))throw Error('Invalid SAFE-Hair backend.')
  // Existing installations predate the receipt format. Never record consent
  // retroactively. The same publisher files are still verified before solving.
  if(Object.keys(record).length===1)return record
  const current=record.revision===revision||record.revision===beforeROCm&&record.backend!=='rocm'
  if(!current||!Array.isArray(record.hashes)||record.hashes.length!==templates.length||
     !record.hashes.every(hash=>/^[a-f0-9]{64}$/.test(hash)))throw Error('Review the latest SAFE-Hair package.')
  return record
}

function stamp(home){
  return ['ready.json',...templates,...hairAssets.map(file=>file.path)].map(key=>{
    const {ino,size,mtimeMs,ctimeMs}=managedFile(home,key)
    return [ino,size,mtimeMs,ctimeMs].join('/')
  }).join(';')
}

// Status polls do not rehash a gigabyte of files. Verify before execution,
// then reuse verification while the file identities and timestamps match.
export function packageVerifier(home){
  let verified
  return async signal=>{
    const before=stamp(home)
    if(before===verified)return
    const receipt=readHairReceipt(home)
    if(receipt.hashes){
      const hashes=await templateHashes(home,signal)
      if(hashes.some((hash,i)=>hash!==receipt.hashes[i]))throw Error('Invalid SAFE-Hair template.')
    }
    if(!await verifyHairAssets(home,signal))throw Error('Invalid SAFE-Hair source or model.')
    if(before!==stamp(home))throw Error('SAFE-Hair files changed during verification.')
    verified=before
  }
}

export function readPortrait(image){
  const invalid='Choose a JPEG or PNG up to 12 MiB.'
  if(typeof image!=='string'||image.length>16*1024*1024+23)throw Error(invalid)
  const match=image.match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/)
  if(!match||match[2].length%4)throw Error(invalid)
  const raw=Buffer.from(match[2],'base64')
  const signature=match[1]==='png'?'89504e470d0a1a0a':'ffd8ff'
  if(raw.toString('hex',0,signature.length/2)!==signature)throw Error(invalid)
  return raw
}

export async function writePortrait(cwd,raw,signal){
  await writeFile(join(cwd,'portrait'),raw,{flag:'wx',mode:0o600,signal})
}

export async function readStrandResult(cwd,edge,colors=false){
  const path=join(cwd,'strands.bin')
  const info=await lstat(path)
  const invalid='Invalid SAFE-Hair export.'
  if(!info.isFile()||info.size<16||info.size>16+32768*(4+64*12)+(colors?maxPigmentBytes:0))throw Error(invalid)
  const bytes=await readFile(path)
  const n=bytes.readUInt32LE(0),t=bytes.readUInt32LE(4)
  const legacy=16+n*(4+t*12)
  if(bytes.readUInt32LE(12)!==0x31464853||n<1||n>32768||![48,64].includes(t)||
     bytes.readUInt32LE(8)>0xffffff||bytes.length<legacy)throw Error(invalid)
  if(bytes.length>legacy){
    if(!colors)throw Error(invalid)
    readPortraitPigment(new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),legacy,n,t)
    bytes.legacySize=legacy
  }
  const ids=new Uint8Array(32768)
  for(let i=0;i<n;i++){
    const id=bytes.readUInt32LE(16+i*4)
    if(id>=ids.length||ids[id])throw Error(invalid)
    ids[id]=1
  }
  for(let i=16+4*n;i<legacy;i+=4){
    const x=bytes.readFloatLE(i)
    if(!Number.isFinite(x)||Math.abs(x)>5000)throw Error(invalid)
  }
  if(Number.isFinite(edge))bytes.edge=edge
  return bytes
}
