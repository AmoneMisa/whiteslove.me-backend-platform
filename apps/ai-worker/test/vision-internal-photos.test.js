import test from 'node:test';
import assert from 'node:assert/strict';

// Telegram photos are served by flats-api under its Docker service name. Every
// provider was sent that link and answered that the host does not exist.
process.env.VISION_PROVIDERS = 'groq,mistral';
process.env.GROQ_API_KEY = 'test-groq-key';
process.env.MISTRAL_API_KEY = 'test-mistral-key';

const { emptyVisionResult } = await import('../src/schemas/vision.js');
const { analyzePhotos } = await import('../src/services/vision.js');
const { isInternalUrl } = await import('../src/services/vision-providers.js');

test('only addresses inside the deployment count as internal', () => {
  for (const url of ['http://flats-api:4000/api/tg-photo/a/1', 'http://localhost/a.jpg', 'http://127.0.0.1:4000/a', 'http://10.0.0.5/a', 'http://172.18.0.3/a', 'http://192.168.1.2/a', 'http://[::1]/a']) {
    assert.equal(isInternalUrl(url), true, url);
  }
  for (const url of ['https://example.com/a.jpg', 'http://8.8.8.8/a', 'http://172.32.0.1/a', 'data:image/jpeg;base64,AAAA', 'not a url']) {
    assert.equal(isInternalUrl(url), false, url);
  }
});

test('an internal photo is sent as a file, a public one as a link, and downloaded once for the whole chain', async () => {
  const internal = 'http://flats-api:4000/api/tg-photo/channel/1';
  const broken = 'http://flats-api:4000/api/tg-photo/channel/2';
  const open = 'https://photos.example.com/3.jpg';
  const downloads = [];
  const bodies = {};
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const { hostname } = new URL(String(url));
    if (hostname === 'flats-api') {
      downloads.push(String(url));
      if (String(url) === broken) return new Response('gone', { status: 404 });
      return new Response(Buffer.from('jpeg'), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    bodies[hostname] = JSON.parse(options.body);
    if (hostname === 'api.groq.com') return new Response('down', { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(emptyVisionResult()) } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const result = await analyzePhotos([internal, broken, open]);
    assert.equal(result.provider, 'mistral');
    for (const body of Object.values(bodies)) {
      const [text, ...images] = body.messages[0].content;
      assert.deepEqual(images.map((part) => part.image_url.url), [`data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`, open]);
      // The prompt names only the photos that were actually sent.
      assert.match(text.text, /Photo labels in request order: photo_1, photo_3\.$/);
    }
    assert.equal(Object.keys(bodies).length, 2);
    assert.equal(downloads.filter((url) => url === internal).length, 1);
  } finally {
    global.fetch = originalFetch;
  }
});
