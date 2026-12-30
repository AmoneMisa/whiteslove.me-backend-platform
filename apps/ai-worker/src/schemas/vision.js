import { z } from 'zod';

export const EvidenceField = z.object({
  value: z.union([z.boolean(), z.number().int().nonnegative(), z.string(), z.null()]),
  confidence: z.number().min(0).max(1).catch(0),
  evidence: z.array(z.string()).max(12).catch([]),
}).strict();

// Keep this list aligned with the image-observable part of Flat Finder's public
// Listing contract. Fields whose meaning is contractual/textual (petsAllowed,
// commission, lease term, etc.) deliberately stay in text extraction instead of
// being guessed from photos.
export const VISION_FIELDS = [
  'roomsVisible',
  'bedroomsVisible',
  'bathroomsVisible',
  'bathroomLayoutVisible',
  'airConditioner',
  'balcony',
  'terrace',
  'privateYard',
  'furnished',
  'parkingVisible',
  'closedYard',
  'elevatorVisible',
  'kitchenVisible',
  'washingMachineVisible',
  'dishwasherVisible',
  'tvVisible',
  'microwaveVisible',
  'ovenVisible',
  'bidetVisible',
  'walkInClosetVisible',
  'bathtubVisible',
  'showerVisible',
  'gasVisible',
  'heatingVisible',
  'hotWaterVisible',
  'internetEquipmentVisible',
  'gasWaterHeaterVisible',
  'waterBoilerVisible',
  'euroLayoutVisible',
  'newBuildingVisible',
  'renovationLevel',
];

// Every field is optional: a model that reports twenty-five of the thirty-one
// fields has told us twenty-five things, and requiring the whole set threw all
// of them away over the six it left out. sanitizeVision already fills the gaps
// from emptyVisionResult, so a partial answer needs no special handling here.
// The JSON Schema sent to providers still asks for all of them -- this governs
// what we accept back, not what we request.
export const VisionSchema = z.object(
  Object.fromEntries(VISION_FIELDS.map((field) => [field, EvidenceField.optional()])),
).strict();

// JSON Schema embedded in the provider payload (Structured Outputs, mirrors VisionSchema).
function evidenceFieldSchema(valueSchema) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      value: valueSchema,
      confidence: { type: 'number' },
      evidence: { type: 'array', items: { type: 'string' } },
    },
    required: ['value', 'confidence', 'evidence'],
  };
}

const integerFields = new Set(['roomsVisible', 'bathroomsVisible', 'bedroomsVisible']);
const booleanFields = new Set(VISION_FIELDS.filter((field) => ![
  ...integerFields,
  'bathroomLayoutVisible',
  'renovationLevel',
].includes(field)));

const visionProperties = Object.fromEntries(VISION_FIELDS.map((field) => {
  if (integerFields.has(field)) {
    return [field, evidenceFieldSchema({ type: ['integer', 'null'] })];
  }
  if (field === 'bathroomLayoutVisible') {
    return [field, evidenceFieldSchema({ type: ['string', 'null'], enum: ['combined', 'separate', 'mixed', null] })];
  }
  if (field === 'renovationLevel') {
    return [field, evidenceFieldSchema({
      type: ['string', 'null'],
      enum: ['basic', 'good', 'modern', 'luxury', 'needs_renovation', null],
    })];
  }
  return [field, evidenceFieldSchema({ type: ['boolean', 'null'] })];
}));

export const visionJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: visionProperties,
  required: VISION_FIELDS,
};

/**
 * The same facts as a list of only what was found.
 *
 * Google's Gemma models refuse visionJsonSchema ("a constraint that has too
 * many states for serving"), whatever its details: thirty-one objects are too
 * many. The list is accepted, and an answer is about 150 tokens long.
 */
export const visionListJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    found: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          field: { type: 'string', enum: VISION_FIELDS },
          // One type for flags, counts and words: a union is what makes the schema grow.
          value: { type: 'string' },
          confidence: { type: 'number' },
          evidence: { type: 'array', items: { type: 'string' } },
        },
        required: ['field', 'value', 'confidence', 'evidence'],
      },
    },
  },
  required: ['found'],
};

function listValue(field, raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (booleanFields.has(field)) return text === 'true' ? true : text === 'false' ? false : null;
  if (integerFields.has(field)) return /^\d{1,3}$/.test(text) ? Number(text) : null;
  return text || null;
}

/** A visionListJsonSchema answer in the shape of visionJsonSchema; any other answer unchanged. */
export function expandVisionList(answer) {
  if (!Array.isArray(answer?.found)) return answer;
  const out = emptyVisionResult();
  for (const item of answer.found) {
    if (!VISION_FIELDS.includes(item?.field)) continue;
    const value = listValue(item.field, item.value);
    if (value == null) continue;
    const entry = { value, confidence: item.confidence, evidence: item.evidence };
    if (out[item.field].value == null || Number(entry.confidence) > Number(out[item.field].confidence)) out[item.field] = entry;
  }
  return out;
}

export function emptyVisionResult() {
  return Object.fromEntries(VISION_FIELDS.map((field) => [field, { value: null, confidence: 0, evidence: [] }]));
}

export function sanitizeVision(value) {
  const out = emptyVisionResult();

  for (const field of VISION_FIELDS) {
    const item = value?.[field];
    if (!item) continue;
    const evidence = [...new Set((item.evidence || []).map(String))].slice(0, 12);
    const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
    let v = item.value ?? null;

    if (integerFields.has(field) && v != null) {
      v = Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : null;
    }

    if (field === 'bathroomLayoutVisible' && v != null) {
      const layout = String(v).toLowerCase().trim();
      v = ['combined', 'separate', 'mixed'].includes(layout) ? layout : null;
    }

    if (field === 'renovationLevel' && v != null) {
      const raw = String(v).toLowerCase().trim();
      const aliases = { standard: 'good', unfinished: 'needs_renovation' };
      const level = aliases[raw] || raw;
      v = ['basic', 'good', 'modern', 'luxury', 'needs_renovation'].includes(level) ? level : null;
    }

    // A negative fact is almost never provable from listing photos. Convert weak
    // false claims to unknown instead of treating "not visible" as "does not exist".
    if (booleanFields.has(field) && v === false && confidence < 0.98) v = null;

    out[field] = { value: v, confidence: v == null ? 0 : confidence, evidence: v == null ? [] : evidence };
  }
  return out;
}
