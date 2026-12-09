/**
 * src/azureAsr.js talks to Azure through globalThis.fetch, shells out to ffmpeg through
 * ytdlp.execRaw and waits through ytdlp.sleep. All three are mocked through the module
 * objects (azureAsr reads them at call time), and the chunk files are real files in a
 * temp dir so the readdir / stat / openAsBlob paths run for real.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const cfg = require('../src/config');
const ytdlp = require('../src/ytdlp');
const azureAsr = require('../src/azureAsr');

const { MediaError } = ytdlp;
const API_KEY = 'sk-test-SECRET-do-not-leak-42';
const URL_WITH_QUERY =
  'https://res.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview';
const CFG_KEYS = [
  'AZURE_ASR_URL',
  'AZURE_ASR_API_KEY',
  'AZURE_ASR_MODEL',
  'AZURE_ASR_MAX_RETRIES',
  'AZURE_ASR_CONCURRENCY',
  'AZURE_ASR_TIMEOUT_MS',
  'AZURE_ASR_CHUNK_SEC',
  'BACKOFF_MS',
];

function setCfg(t, overrides = {}) {
  const prev = Object.fromEntries(CFG_KEYS.map((k) => [k, cfg[k]]));
  Object.assign(
    cfg,
    {
      AZURE_ASR_URL: URL_WITH_QUERY,
      AZURE_ASR_API_KEY: API_KEY,
      AZURE_ASR_MODEL: '',
      AZURE_ASR_MAX_RETRIES: 3,
      AZURE_ASR_CONCURRENCY: 2,
      AZURE_ASR_TIMEOUT_MS: 300_000,
      AZURE_ASR_CHUNK_SEC: 600,
      BACKOFF_MS: 1,
    },
    overrides,
  );
  t.after(() => Object.assign(cfg, prev));
}

/** A temp dir holding a small input WAV. Removed when the test ends. */
async function tmpWork(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'azure-asr-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const wav = path.join(dir, 'in.wav');
  await fsp.writeFile(wav, Buffer.alloc(44 + 32000));
  return { dir, wav };
}

/**
 * Mock ffmpeg: writes one fake chunk per item into the segment dir. A string is the
 * file content; a number is a sparse file of that many bytes.
 */
function mockFfmpeg(t, items) {
  const calls = [];
  t.mock.method(ytdlp, 'execRaw', async (bin, args) => {
    calls.push({ bin, args });
    const dir = path.dirname(args[args.length - 1]);
    for (const [i, item] of items.entries()) {
      const file = path.join(dir, `azure-${String(i).padStart(3, '0')}.mp3`);
      if (typeof item === 'number') {
        await fsp.writeFile(file, '');
        await fsp.truncate(file, item);
      } else {
        await fsp.writeFile(file, item);
      }
    }
    return { stdout: '', stderr: '' };
  });
  return calls;
}

/** Mock sleep: records waits instead of waiting. */
function mockSleep(t) {
  const waits = [];
  t.mock.method(ytdlp, 'sleep', async (ms) => {
    waits.push(ms);
  });
  return waits;
}

/**
 * Mock fetch: returns the queued responses in order; an Error entry is thrown. Each call
 * records `fileText`, the chunk's bytes read while the request is in flight, because the
 * service deletes the chunk files once transcription finishes.
 */
function mockFetch(t, queue) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const fileText = init.body instanceof FormData ? await init.body.get('file').text() : null;
    calls.push({ url, init, fileText });
    const next = queue.shift();
    if (!next) throw new Error('unexpected extra fetch');
    if (next instanceof Error) throw next;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body ?? {}), {
      status: next.status ?? 200,
      headers: next.headers ?? {},
    });
  });
  return calls;
}

const ok = (body) => ({ status: 200, body });
const fail = (status, body = {}, headers = {}) => ({ status, body, headers });

test('single chunk POSTs to exactly AZURE_ASR_URL with api-key and json format', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [ok({ text: '  hello there  ' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, { lang: 'auto' });

  assert.deepStrictEqual(out, { text: 'hello there', language: null });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, URL_WITH_QUERY);
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.strictEqual(calls[0].init.headers['api-key'], API_KEY);
  const form = calls[0].init.body;
  assert.ok(form instanceof FormData);
  assert.strictEqual(form.get('response_format'), 'json');
  assert.strictEqual(form.get('model'), null, 'model is only sent when AZURE_ASR_MODEL is set');
  assert.strictEqual(form.get('language'), null, 'auto is not a 2-letter hint, so it is not sent');
  assert.strictEqual(calls[0].fileText, 'chunk-a');
  assert.strictEqual(form.get('file').name, 'azure-000.mp3');
});

test('model and a 2-letter language hint are sent when configured, and the hint is the fallback language', async (t) => {
  setCfg(t, { AZURE_ASR_MODEL: 'gpt-4o-transcribe' });
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [ok({ text: 'bonjour' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, { lang: 'fr' });

  assert.strictEqual(calls[0].init.body.get('model'), 'gpt-4o-transcribe');
  assert.strictEqual(calls[0].init.body.get('language'), 'fr');
  assert.deepStrictEqual(out, { text: 'bonjour', language: 'fr' });
});

test('response language wins over the hint when Azure reports one', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  mockFetch(t, [ok({ text: 'konnichiwa', language: 'ja' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, { lang: 'en' });
  assert.deepStrictEqual(out, { text: 'konnichiwa', language: 'ja' });
});

test('several chunks are sent and joined in chunk order', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['part-0', 'part-1', 'part-2']);
  mockSleep(t);
  const calls = mockFetch(t, [ok({ text: 'one' }), ok({ text: 'two' }), ok({ text: 'three' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, {});

  assert.strictEqual(out.text, 'one two three');
  assert.strictEqual(calls.length, 3);
  assert.deepStrictEqual(
    calls.map((c) => c.fileText),
    ['part-0', 'part-1', 'part-2'],
    'each chunk is posted in order',
  );
});

test('a 429 with Retry-After is retried and the wait honours the header in ms', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  const waits = mockSleep(t);
  const calls = mockFetch(t, [fail(429, { error: { message: 'slow down' } }, { 'retry-after': '2' }), ok({ text: 'done' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, {});

  assert.strictEqual(out.text, 'done');
  assert.strictEqual(calls.length, 2, 'retried once');
  assert.deepStrictEqual(waits, [2000]);
});

test('Retry-After above 60 s is capped', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  const waits = mockSleep(t);
  mockFetch(t, [fail(429, {}, { 'retry-after': '3600' }), ok({ text: 'done' })]);

  await azureAsr.transcribeWithAzure(wav, dir, {});
  assert.deepStrictEqual(waits, [60_000]);
});

test('a 5xx is retried, then the retry budget runs out as a retryable 503', async (t) => {
  setCfg(t, { AZURE_ASR_MAX_RETRIES: 2 });
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  const waits = mockSleep(t);
  const calls = mockFetch(t, [fail(500), fail(502), fail(503)]);

  await assert.rejects(
    azureAsr.transcribeWithAzure(wav, dir, {}),
    (err) => {
      assert.ok(err instanceof MediaError);
      assert.strictEqual(err.statusCode, 503);
      assert.strictEqual(err.retryable, true);
      assert.ok(!err.message.includes(API_KEY));
      return true;
    },
  );
  assert.strictEqual(calls.length, cfg.AZURE_ASR_MAX_RETRIES + 1);
  assert.strictEqual(waits.length, 2, 'one wait between each pair of attempts');
  assert.deepStrictEqual(waits, [1, 2], 'exponential backoff from BACKOFF_MS');
});

test('a 429 that never clears is a retryable 503 and is not read as a YouTube rate limit', async (t) => {
  setCfg(t, { AZURE_ASR_MAX_RETRIES: 1 });
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [fail(429), fail(429)]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 503);
    assert.strictEqual(err.retryable, true);
    assert.match(err.message, /throttling requests; gave up after 2 attempt\(s\)/);
    assert.strictEqual(ytdlp.isRateLimited(err.message), false, 'youtube.js must not see a 429 here');
    return true;
  });
  assert.strictEqual(calls.length, 2);
});

test('a network error or timeout is retried and then succeeds', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const calls = mockFetch(t, [timeout, new TypeError('fetch failed'), ok({ text: 'third time' })]);

  const out = await azureAsr.transcribeWithAzure(wav, dir, {});
  assert.strictEqual(out.text, 'third time');
  assert.strictEqual(calls.length, 3);
});

test('a network failure that never recovers is a retryable 503 that names no secret', async (t) => {
  setCfg(t, { AZURE_ASR_MAX_RETRIES: 1 });
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  mockFetch(t, [new TypeError('fetch failed'), new TypeError('fetch failed')]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 503);
    assert.strictEqual(err.retryable, true);
    assert.ok(!err.message.includes(API_KEY));
    assert.ok(!err.message.includes('api-version'), 'the URL query string is not echoed');
    return true;
  });
});

test('401 is not retried and reports the credentials, without the key', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  const waits = mockSleep(t);
  // Azure does not normally echo the key, but a body that does must still not leak it.
  const calls = mockFetch(t, [fail(401, { error: { message: `invalid key ${API_KEY}` } })]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.ok(err instanceof MediaError);
    assert.strictEqual(err.statusCode, 500);
    assert.strictEqual(err.retryable, false);
    assert.match(err.message, /rejected the credentials \(check AZURE_ASR_API_KEY\)/);
    assert.ok(!err.message.includes(API_KEY));
    assert.ok(!JSON.stringify(err).includes(API_KEY));
    return true;
  });
  assert.strictEqual(calls.length, 1, 'no retry');
  assert.deepStrictEqual(waits, []);
});

test('403 is not retried', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [fail(403)]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 500);
    assert.strictEqual(err.retryable, false);
    return true;
  });
  assert.strictEqual(calls.length, 1);
});

test('404 is not retried and points at the URL', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [fail(404)]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 500);
    assert.strictEqual(err.retryable, false);
    assert.match(err.message, /AZURE_ASR_URL: deployment name and api-version/);
    return true;
  });
  assert.strictEqual(calls.length, 1);
});

test('other 4xx is a non-retried 422 carrying the body message, with the key redacted', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  const calls = mockFetch(t, [fail(400, { error: { message: `Unsupported audio format (key ${API_KEY})` } })]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 422);
    assert.strictEqual(err.retryable, false);
    assert.match(err.message, /Unsupported audio format/);
    assert.ok(!err.message.includes(API_KEY));
    return true;
  });
  assert.strictEqual(calls.length, 1, 'no retry');
});

test('a non-JSON 4xx body does not crash the error path', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, ['chunk-a']);
  mockSleep(t);
  mockFetch(t, [{ status: 400, body: '<html>bad request</html>' }]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 422);
    assert.match(err.message, /HTTP 400/);
    return true;
  });
});

test('a chunk over 25 MB is rejected before any request is made', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, [25 * 1024 * 1024 + 1]);
  mockSleep(t);
  const calls = mockFetch(t, [ok({ text: 'never sent' })]);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.ok(err instanceof MediaError);
    assert.match(err.message, /over Azure's 25 MB per-file limit/);
    return true;
  });
  assert.strictEqual(calls.length, 0, 'fetch is never called');
});

test('no chunks from ffmpeg is a MediaError, not a silent empty transcript', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  mockFfmpeg(t, []);
  mockSleep(t);
  const calls = mockFetch(t, []);

  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.ok(err instanceof MediaError);
    return true;
  });
  assert.strictEqual(calls.length, 0);
});

test('a missing ffmpeg binary is reported by name', async (t) => {
  setCfg(t);
  const { dir, wav } = await tmpWork(t);
  t.mock.method(ytdlp, 'execRaw', async () => {
    throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
  });
  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.ok(err instanceof MediaError);
    assert.match(err.message, /ffmpeg not found/);
    return true;
  });
});

test('transcribeWithAzure refuses to run when the URL or key is missing', async (t) => {
  setCfg(t, { AZURE_ASR_API_KEY: '' });
  const { dir, wav } = await tmpWork(t);
  const calls = mockFetch(t, []);
  await assert.rejects(azureAsr.transcribeWithAzure(wav, dir, {}), (err) => {
    assert.strictEqual(err.statusCode, 503);
    return true;
  });
  assert.strictEqual(calls.length, 0);
});

test('isAzureConfigured needs both the URL and the key', (t) => {
  setCfg(t);
  assert.strictEqual(azureAsr.isAzureConfigured(), true);
  cfg.AZURE_ASR_API_KEY = '';
  assert.strictEqual(azureAsr.isAzureConfigured(), false);
  cfg.AZURE_ASR_API_KEY = API_KEY;
  cfg.AZURE_ASR_URL = '';
  assert.strictEqual(azureAsr.isAzureConfigured(), false);
});

test('azureModelName prefers the explicit model, then the deployment in the URL', (t) => {
  setCfg(t, { AZURE_ASR_MODEL: '' });
  assert.strictEqual(azureAsr.azureModelName(), 'gpt-transcribe');
  cfg.AZURE_ASR_URL = 'https://res.openai.azure.com/openai/v1/audio/transcriptions';
  assert.strictEqual(azureAsr.azureModelName(), 'unknown');
  cfg.AZURE_ASR_MODEL = 'whisper-x';
  assert.strictEqual(azureAsr.azureModelName(), 'whisper-x');
});
