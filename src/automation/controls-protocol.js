import {z} from 'zod'
import {animeFields,realisticFields} from '../studio/preview-fields.js'

// Keep the MCP limits and labels in sync with the viewport without bundling
// the render passes into Companion.
const previewSettings=fields=>Object.fromEntries(fields.map(f=>[f.id,
  f.type==='boolean'?z.boolean().describe(f.label+' (default '+f.default+')'):
  z.number().min(f.min).max(f.max).describe(f.label+' ('+f.unit+', step '+f.step+', default '+f.default+')')
]))
const realistic=previewSettings(realisticFields),anime=previewSettings(animeFields)
const renderStyle=z.enum(['realistic','anime'])
const mode=z.enum(['studio','clay','wire','rig'])
const preview=z.strictObject({
  mode,renderStyle,animeFace:z.boolean(),animeFaceAvailable:z.boolean(),animeFaceActive:z.boolean(),
  settings:z.strictObject({realistic:z.strictObject(realistic),anime:z.strictObject(anime)})
})

const id=z.string().min(1).max(128)
const int=z.number().int().nonnegative()
const text=z.string().max(160)
const change=z.strictObject({id,value:z.number()})
const control=change.extend({
  label:text,group:text,unit:text,min:z.number(),max:z.number(),step:z.number().positive(),readOnly:z.boolean()
})
const optionalValue=z.number().nullable()
const measurement=z.strictObject({
  id,group:text,label:text,unit:text,target:optionalValue,fitted:optionalValue,value:optionalValue,
  min:optionalValue,max:optionalValue,readOnly:z.boolean()
})
const landmark=z.strictObject({id,label:text,x:z.number(),y:z.number(),z:z.number()})
const extremity={area:z.enum(['hands','feet']),side:z.enum(['left','right'])}
const mm=z.number().nonnegative()
const section=mm.nullable()
const digit=z.strictObject({
  id,label:text,segmentsMm:z.array(mm).min(2).max(3),lengthMm:mm,widthMm:section,depthMm:section,
  pipWidthMm:section,midShaftWidthMm:section,pipToShaft:z.number().nonnegative().nullable()
})
const size=z.number().int().min(64).max(2048)
const capture={
  angle:z.enum(['front','threeQuarter','45','left','right','back','top','bottom','triptych','current']),
  focus:z.enum(['full','far','head','eyes','mouth','torso','hips','handPair','hands','legs','feet']),
  side:z.enum(['left','right','both']),width:size,height:size
}
const coordinate=z.number().min(0).max(1)
const faceVertex=int.lt(24049) // Welded head range, checked again against the fitted skin.
const facePoint=z.strictObject({
  x:coordinate.describe('Fraction from the left of the capture or tile.'),
  y:coordinate.describe('Fraction from the top of the capture or tile.'),
  focus:z.enum(['head','mouth','eyes']).default('head'),
  side:capture.side.default('both'),
  angle:z.enum(['front','threeQuarter','45','left','right']).default('front'),
  width:size.default(1024),height:size.default(1024)
})
export const commands={
  humanoit_get_preview:{
    description:'Read the preview mode, saved fill, both sets of adjustments and saved, available and visible Anime face rig flags. Studio means Full. Requires control.',
    inputSchema:z.strictObject({}),outputSchema:preview,readOnly:true
  },
  humanoit_set_preview:{
    description:'Select Realistic or Anime in Full and patch only that fill’s settings in one undoable edit. Omit animeFace to preserve the rig choice. The illustrated head hides native face edits. Read humanoit://stylization. Requires control.',
    inputSchema:z.strictObject({
      renderStyle,mode:mode.default('studio').describe('Full by default. Use the previous mode to restore a diagnostic view.'),
      animeFace:z.boolean().optional().describe('Switch the illustrated head on or off with Anime fill.'),
      settings:z.strictObject({...realistic,...anime}).partial().optional().describe('Only fields of the requested fill. Face shading requires the Anime face rig.'),
      expected:preview.optional().describe('Pass the complete latest humanoit_get_preview result to reject stale edits.')
    }),outputSchema:preview
  },
  humanoit_list_controls:{
    description:'Search sliders and color channels by ID, label or group. Query pose. for local clavicle, arm, hand and leg rotations. Query posture for local neck and head pitch. Query iris for the active eye material on each side, baseColor for skin, lipColor or browColor for face pigments. Returns values, ranges and units. Query eyebrow for individual hairs, browFill for the skin tint under them, lidShade and lipDepth for shading, lashes for shape, grooms and dye, beard for fitted-head facial hair. Raise beardDensity for stubble. Use beardChin for chin coverage and beardMustacheDensity for independent mustache density (-1 links to beard). beardChin scales chin coverage. beardSoulPatchDensity sets local density directly below the lower lip, 0–100 or −1 to follow the chin. beardMustacheDensity 0–100 overrides beard density and beardMustache coverage, −1 restores linked behavior. Use appearance.faceFidelity 1 to enable fitted-face strands and expression detail. Set length in mm (0 for shaved) independently from density (0 for bare). Use fiberOutput for GLB export options. Legacy mesh exports omit facial hair. For exact reads pass ids. Requires control.',
    inputSchema:z.strictObject({
      query:z.string().max(100).optional(),ids:z.array(id).min(1).max(128).optional(),
      offset:int.default(0),limit:int.min(1).max(128).default(50)
    }),
    outputSchema:z.strictObject({total:int,offset:int,controls:z.array(control).max(128)}),readOnly:true
  },
  humanoit_set_controls:{
    description:'Apply character sliders together as one undoable edit. Use IDs and units from humanoit_list_controls. Pass expected from the latest read to reject stale batches. Body measurements set pins. Sculpt edits enable sculpt. Hand and foot surface edits enable detail on that side. Color channels use whole sRGB bytes (0–255). Color edits select Studio shading and preserve the active eye material. Use innerMix, lipTint and lipLowerMix for pigment strength. Requires control.',
    inputSchema:z.strictObject({changes:z.array(change.extend({expected:z.number().optional()})).min(1).max(128)}),
    outputSchema:z.strictObject({applied:z.array(change).max(128)})
  },
  humanoit_smooth_face:{
    description:'Smooth a local patch of facial skin or restore earlier brush work. One undoable edit. Requires control. Supply either a welded vertex or a point on exposed skin in a humanoit_capture image (also requires capture permission). Match the head, mouth or eyes focus, side and image dimensions. For a triptych use one tile and its angle. Preview first to check the location and displacement without editing.',
    inputSchema:z.strictObject({
      vertex:faceVertex.optional().describe('Editable face vertex ID, for example from a preview.'),
      point:facePoint.optional(),
      expectedVertex:faceVertex.optional().describe('For point edits, reject the edit if the pick differs from this preview vertex.'),
      radiusMm:z.number().min(2).max(40).default(12),strength:z.number().min(1).max(100).default(40),
      mirror:z.boolean().default(false),passes:z.number().int().min(1).max(32).default(1),
      mode:z.enum(['smooth','restore']).default('smooth'),preview:z.boolean().default(false)
    }).refine(({vertex,point,expectedVertex})=>point?vertex===undefined:vertex!==undefined&&expectedVertex===undefined,
      'Use exactly one vertex or point. Only a point accepts expectedVertex.'),
    outputSchema:z.strictObject({
      vertex:faceVertex,count:int.describe('Number of distinct vertices moved across all passes.'),
      peakMm:z.number().nonnegative().describe('Largest displacement in millimetres across all passes.'),
      applied:z.boolean()
    })
  },
  humanoit_measurements:{
    description:'Read the current measurement CSV values plus named landmarks in posed model space (millimetres, Y up). Requires control.',
    inputSchema:z.strictObject({}),
    outputSchema:z.strictObject({
      measurements:z.array(measurement).max(512),landmarks:z.array(landmark).max(1024),
      space:z.literal('posed'),unit:z.literal('mm'),up:z.literal('Y')
    }),readOnly:true
  },
  humanoit_measure_extremity:{
    description:'Read one MetaHuman hand or foot in the rest pose (mm). Length follows the digit chain. Width and depth use the middle of the distal segment. PIP to shaft is a unitless ratio. Missing sections and inapplicable ratios are null. Use humanoit_list_controls for slider units and locks. Requires control.',
    inputSchema:z.strictObject(extremity),
    outputSchema:z.strictObject({
      ...extremity,space:z.literal('rest'),unit:z.literal('mm'),
      overall:z.array(z.strictObject({id,label:text,mm:section,controlId:id.nullable()})).min(3).max(4),
      digits:z.array(digit).length(5)
    }),readOnly:true
  },
  humanoit_check_garment_motion:{
    description:'Check the visible sewn and surface-bound project garments in the current Body Dynamic routine. Open Body or Clothing and stop playback first. Returns three decoded poses, solver and pin counts. With wizard, publish front then left as review evidence and read the resulting images using wizard_image. Requires control and viewport capture.',
    inputSchema:z.strictObject({
      version:z.uuidv4(),angle:z.enum(['front','left','right','back','threeQuarter']).default('front'),
      wizard:z.strictObject({wizardId:z.uuid(),revision:z.int().nonnegative(),nodeId:z.string().regex(/^(clothing|apparel-\d+)$/)}).optional()
    }).refine(a=>!a.wizard||['front','left'].includes(a.angle),'Use front or left for wizard motion evidence.'),
    outputSchema:z.strictObject({
      id:z.uuid().optional(),revision:z.int().nonnegative().optional(),
      version:z.uuidv4(),routine:z.string(),backend:z.enum(['metal','cpu','cuda','rocm','surface']),cached:z.boolean(),
      times:z.array(z.number()).length(3),angle:z.string(),
      layers:z.array(z.strictObject({id,binding:z.literal('surface').optional(),edges:int,pinnedEdges:int,pointPins:int})),
      image:z.strictObject({mimeType:z.literal('image/png'),data:z.string().max(24*1024*1024)}).optional()
    })
  },
  humanoit_capture:{
    description:'Render a PNG at the requested angle, focus and size, then restore the editor view. Use angle triptych for front, threeQuarter and left across one image (try 1536x512). Use handPair for both hands. Angle current skips auto-framing, ignores focus and side and uses the requested aspect. Pause playback and spin. Compare cameraKey across captures to detect camera drift. With Face fidelity enabled, current and single head, eyes or mouth captures return faceBrush for humanoit_paint_face_hair. Requires control and viewport capture permission.',
    inputSchema:z.strictObject({
      angle:capture.angle.default('front'),focus:capture.focus.default('full'),side:capture.side.default('both'),
      width:size.default(1024),height:size.default(1024)
    }),
    outputSchema:z.strictObject({...capture,faceBrush:z.uuidv4().optional(),cameraKey:z.string().max(1024).optional(),image:z.strictObject({mimeType:z.literal('image/png'),data:z.string().max(24*1024*1024)})}),
    readOnly:true
  }
}
