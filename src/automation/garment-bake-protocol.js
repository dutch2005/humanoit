import {z} from 'zod'

const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)
const version=z.uuidv4()
const job=z.uuidv4()
const report=z.strictObject({
  id,version,job:job.optional(),
  status:z.enum(['idle','baking','baked','stale','cancelled','error']),
  progress:z.int().min(0).max(100),applied:z.boolean(),
  backend:z.enum(['cpu','cuda','metal','rocm']).optional(),movementMm:z.number().nonnegative().optional(),
  message:z.string().max(180).optional()
})

export const commands={
  humanoit_bake_garment:{
    description:'Start one local NeDO drape bake for a visible sewn pattern on the current pose. Use the outfit version. One undoable commit, no file save. Poll humanoit_garment_bake_status with the returned id and job. Requires control.',
    inputSchema:z.strictObject({id,version}),outputSchema:report
  },
  humanoit_garment_bake_status:{
    description:'Check a local pattern bake. Supply id alone after reconnect to inspect the applied drape on this layer. An automatic preview is not an authored bake. Requires control.',
    inputSchema:z.strictObject({id,job:job.optional()}),outputSchema:report,readOnly:true
  },
  humanoit_cancel_garment_bake:{
    description:'Stop this assistant’s active garment bake. Keeps any earlier drape. Cannot cancel a manual bake. Requires control.',
    inputSchema:z.strictObject({id,job}),outputSchema:report
  }
}
