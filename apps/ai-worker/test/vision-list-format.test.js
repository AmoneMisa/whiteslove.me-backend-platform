import test from 'node:test';
import assert from 'node:assert/strict';

// Gemma, where freellmapi often routes photos, refuses the thirty-one-object
// schema ("too many states for serving"), so freellmapi is asked for a list of
// what was found. Direct providers keep the full schema.
process.env.VISION_PROVIDERS = 'freellmapi,groq';
process.env.FREELLMAPI_API_KEY = 'test-key';
process.env.GROQ_API_KEY = 'test-key';

const { VISION_FIELDS, emptyVisionResult, expandVisionList } = await import('../src/schemas/vision.js');
const { VISION_PROVIDERS } = await import('../src/services/vision-providers.js');
const { visionPrompt } = await import('../src/prompts/vision.js');

async function ask(provider, answer) {
  let body;
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    body = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const data = await VISION_PROVIDERS[provider]([{ id: 'photo_1', url: 'https://photos.example.com/1.jpg' }]);
    return { data, body, prompt: body.messages[0].content[0].text };
  } finally {
    global.fetch = originalFetch;
  }
}

test('freellmapi is asked for a list and its answer comes back in the usual shape', async () => {
  const { data, body, prompt } = await ask('freellmapi', {
    found: [
      { field: 'kitchenVisible', value: 'true', confidence: 1, evidence: ['photo_1'] },
      { field: 'roomsVisible', value: '2', confidence: 0.8, evidence: ['photo_1'] },
      { field: 'renovationLevel', value: 'Good', confidence: 0.8, evidence: ['photo_1'] },
    ],
  });
  const { schema, strict } = body.response_format.json_schema;
  assert.equal(strict, true);
  assert.deepEqual(Object.keys(schema.properties), ['found']);
  assert.deepEqual(schema.properties.found.items.properties.field.enum, VISION_FIELDS);
  assert.match(prompt, /\{"found": \[\.\.\.\]\}/);
  assert.doesNotMatch(prompt, /Every key maps to an OBJECT/);

  assert.deepEqual(Object.keys(data).sort(), [...VISION_FIELDS].sort());
  assert.deepEqual(data.kitchenVisible, { value: true, confidence: 1, evidence: ['photo_1'] });
  assert.equal(data.roomsVisible.value, 2);
  assert.equal(data.renovationLevel.value, 'good');
  assert.equal(data.balcony.value, null);
});

test('an empty list means the photos show nothing, not a failed answer', async () => {
  assert.deepEqual((await ask('freellmapi', { found: [] })).data, emptyVisionResult());
});

test('an upstream that ignores the schema and answers in the usual shape is still read', async () => {
  const { data } = await ask('freellmapi', { balcony: { value: true, confidence: 0.9, evidence: ['photo_1'] } });
  assert.equal(data.balcony.value, true);
});

test('values that do not fit their field are dropped, and the surer of two answers wins', () => {
  const out = expandVisionList({
    found: [
      { field: 'balcony', value: 'maybe', confidence: 1, evidence: [] },
      { field: 'roomsVisible', value: 'several', confidence: 1, evidence: [] },
      { field: 'price', value: '100', confidence: 1, evidence: [] },
      { field: 'tvVisible', value: 'true', confidence: 0.6, evidence: ['photo_1'] },
      { field: 'tvVisible', value: 'false', confidence: 0.99, evidence: ['photo_2'] },
      null,
    ],
  });
  assert.equal(out.balcony.value, null);
  assert.equal(out.roomsVisible.value, null);
  assert.equal('price' in out, false);
  assert.deepEqual(out.tvVisible, { value: false, confidence: 0.99, evidence: ['photo_2'] });
});

test('direct providers keep the full schema and prompt', async () => {
  const { body, prompt } = await ask('groq', emptyVisionResult());
  assert.deepEqual(Object.keys(body.response_format.json_schema.schema.properties).sort(), [...VISION_FIELDS].sort());
  assert.equal(prompt, visionPrompt(['photo_1']));
  assert.match(prompt, /Every key maps to an OBJECT/);
});
