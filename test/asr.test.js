/**
 * src/asr.js picks between azureAsr and whisper. Both are mocked through their module
 * objects (asr.js calls them at call time), so no binary or network is touched.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const cfg = require('../src/config');
const whisper = require('../src/whisper');
const azureAsr = require('../src/azureAsr');
const asr = require('../src/asr');
const { MediaError } = require('../src/ytdlp');

const CFG_KEYS = [
  'ASR_PROVIDER',
  'ASR_FALLBACK_LOCAL',
  'WHISPER_MODEL_PATH',
  'ASR_MAX_DURATION_SEC',
  'AZURE_ASR_URL',
  'AZURE_ASR_API_KEY',
  'AZURE_ASR_MODEL',
  'AZURE_ASR_MAX_DURATION_SEC',
];
const AZURE_URL =
  'https://res.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview';
const MODEL_PATH = '/opt/whisper-models/ggml-small.bin';

function setCfg(t, overrides = {}) {
  const prev = Object.fromEntries(CFG_KEYS.map((k) => [k, cfg[k]]));
  Object.assign(
    cfg,
    {
      ASR_PROVIDER: 'azure',
      ASR_FALLBACK_LOCAL: true,
      WHISPER_MODEL_PATH: MODEL_PATH,
      ASR_MAX_DURATION_SEC: 1200,
      AZURE_ASR_URL: AZURE_URL,
      AZURE_ASR_API_KEY: 'sk-test-key',
      AZURE_ASR_MODEL: '',
      AZURE_ASR_MAX_DURATION_SEC: 7200,
    },
    overrides,
  );
  t.after(() => Object.assign(cfg, prev));
}

/** Counting mock for whisper.transcribeAudio; `impl` decides the result. */
function mockWhisper(t, impl = async () => ({ text: 'local text', language: 'en' })) {
  const calls = [];
  t.mock.method(whisper, 'transcribeAudio', async (...args) => {
    calls.push(args);
    return impl(...args);
  });
  return calls;
}

/** Counting mock for azureAsr.transcribeWithAzure; `impl` decides the result. */
function mockAzure(t, impl = async () => ({ text: 'cloud text', language: 'en' })) {
  const calls = [];
  t.mock.method(azureAsr, 'transcribeWithAzure', async (...args) => {
    calls.push(args);
    return impl(...args);
  });
  return calls;
}

const azureDown = () =>
  Promise.reject(new MediaError('Azure ASR is unavailable (HTTP 503) after 4 attempt(s)', { statusCode: 503, retryable: true }));

test('local provider delegates to whisper with the caller options untouched', async (t) => {
  setCfg(t, { ASR_PROVIDER: 'local' });
  const whisperCalls = mockWhisper(t);
  const azureCalls = mockAzure(t);

  const out = await asr.transcribe('/tmp/a.wav', '/tmp/work', { lang: 'en', durationSec: 60 });

  assert.deepStrictEqual(out, { text: 'local text', language: 'en', provider: 'local' });
  assert.strictEqual(whisperCalls.length, 1);
  assert.deepStrictEqual(whisperCalls[0].slice(1), ['/tmp/work', { lang: 'en', durationSec: 60 }]);
  assert.strictEqual(azureCalls.length, 0, 'azure is never touched in local mode');
});

test('an unknown ASR_PROVIDER value behaves as local', async (t) => {
  setCfg(t, { ASR_PROVIDER: 'bogus' });
  const whisperCalls = mockWhisper(t);
  const out = await asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 60 });
  assert.strictEqual(out.provider, 'local');
  assert.strictEqual(whisperCalls.length, 1);
});

test('azure success returns the azure result and never calls whisper', async (t) => {
  setCfg(t);
  const whisperCalls = mockWhisper(t);
  const azureCalls = mockAzure(t);

  const out = await asr.transcribe('/tmp/a.wav', '/tmp/work', { lang: 'en', durationSec: 600 });

  assert.deepStrictEqual(out, { text: 'cloud text', language: 'en', provider: 'azure' });
  assert.strictEqual(whisperCalls.length, 0);
  assert.strictEqual(azureCalls.length, 1);
  assert.deepStrictEqual(azureCalls[0].slice(1), ['/tmp/work', { lang: 'en', durationSec: 600 }]);
});

test('an unknown duration is read from the WAV size before calling azure', async (t) => {
  setCfg(t);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asr-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const wav = path.join(dir, 'in.wav');
  await fsp.writeFile(wav, Buffer.alloc(32_000 * 10 + 44)); // 10 s of 16 kHz mono s16
  mockWhisper(t);
  const azureCalls = mockAzure(t);

  await asr.transcribe(wav, dir, {});
  assert.strictEqual(azureCalls[0][2].durationSec, 10);
});

test('azure failure with local feasible falls back and reports provider local', async (t) => {
  setCfg(t);
  const whisperCalls = mockWhisper(t, async () => ({ text: 'fallback text', language: 'de' }));
  mockAzure(t, azureDown);

  const out = await asr.transcribe('/tmp/a.wav', '/tmp/work', { lang: 'de', durationSec: 600 });

  assert.deepStrictEqual(out, { text: 'fallback text', language: 'de', provider: 'local' });
  assert.strictEqual(whisperCalls.length, 1);
  assert.deepStrictEqual(whisperCalls[0].slice(1), ['/tmp/work', { lang: 'de', durationSec: 600 }]);
});

test('azure failure with local infeasible throws both reasons and keeps the azure status', async (t) => {
  setCfg(t);
  const whisperCalls = mockWhisper(t);
  mockAzure(t, azureDown);

  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 1500 }), (err) => {
    assert.ok(err instanceof MediaError);
    assert.match(err.message, /^azure: Azure ASR is unavailable \(HTTP 503\).*; local fallback: skipped: audio is 1500s/);
    assert.match(err.message, /ASR_MAX_DURATION_SEC/);
    assert.strictEqual(err.statusCode, 503);
    assert.strictEqual(err.retryable, true);
    return true;
  });
  assert.strictEqual(whisperCalls.length, 0, 'local is not run when it cannot finish');
});

test('azure failure where the local fallback also fails throws both reasons', async (t) => {
  setCfg(t);
  mockWhisper(t, async () => {
    throw new MediaError('whisper failed: model load error', { statusCode: 500 });
  });
  mockAzure(t, azureDown);

  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 }), (err) => {
    assert.match(err.message, /^azure: .*; local fallback: whisper failed: model load error$/);
    assert.strictEqual(err.statusCode, 503);
    assert.strictEqual(err.retryable, true);
    return true;
  });
});

test('ASR failures are never flagged as a YouTube rate limit, even when the message contains 429', async (t) => {
  setCfg(t, { ASR_FALLBACK_LOCAL: false });
  mockAzure(t, () =>
    Promise.reject(new MediaError('Azure ASR rejected the request: quota HTTP 429 Too Many Requests', { statusCode: 422 })),
  );
  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 }), (err) => {
    assert.strictEqual(err.rateLimited, false);
    return true;
  });

  setCfg(t, { ASR_FALLBACK_LOCAL: true });
  mockWhisper(t, async () => {
    throw new MediaError('whisper failed: 429', { statusCode: 500 });
  });
  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 }), (err) => {
    assert.strictEqual(err.rateLimited, false);
    return true;
  });
});

test('fallback disabled rethrows the azure error itself', async (t) => {
  setCfg(t, { ASR_FALLBACK_LOCAL: false });
  const whisperCalls = mockWhisper(t);
  const azureErr = new MediaError('Azure ASR rejected the credentials (check AZURE_ASR_API_KEY)', { statusCode: 500 });
  mockAzure(t, () => Promise.reject(azureErr));

  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 }), (err) => {
    assert.strictEqual(err, azureErr);
    assert.strictEqual(err.statusCode, 500);
    assert.strictEqual(err.retryable, false);
    return true;
  });
  assert.strictEqual(whisperCalls.length, 0);
});

test('azure not configured falls back to local when the fallback is on', async (t) => {
  setCfg(t, { AZURE_ASR_URL: '' });
  const whisperCalls = mockWhisper(t);
  const azureCalls = mockAzure(t);

  const out = await asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 });

  assert.strictEqual(out.provider, 'local');
  assert.strictEqual(whisperCalls.length, 1);
  assert.strictEqual(azureCalls.length, 0, 'an unconfigured provider is never called');
});

test('azure not configured with the fallback off is a 503 naming the missing variables', async (t) => {
  setCfg(t, { AZURE_ASR_URL: '', AZURE_ASR_API_KEY: '', ASR_FALLBACK_LOCAL: false });
  const whisperCalls = mockWhisper(t);

  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 600 }), (err) => {
    assert.ok(err instanceof MediaError);
    assert.strictEqual(err.statusCode, 503);
    assert.match(err.message, /AZURE_ASR_URL\/AZURE_ASR_API_KEY/);
    return true;
  });
  assert.strictEqual(whisperCalls.length, 0);
});

test('azure audio over AZURE_ASR_MAX_DURATION_SEC is refused before any provider runs', async (t) => {
  setCfg(t, { AZURE_ASR_MAX_DURATION_SEC: 7200 });
  const whisperCalls = mockWhisper(t);
  const azureCalls = mockAzure(t);

  await assert.rejects(asr.transcribe('/tmp/a.wav', '/tmp/work', { durationSec: 7201 }), (err) => {
    assert.strictEqual(err.statusCode, 422);
    assert.match(err.message, /AZURE_ASR_MAX_DURATION_SEC/);
    return true;
  });
  assert.strictEqual(azureCalls.length, 0);
  assert.strictEqual(whisperCalls.length, 0);
});

test('asrFeasibility uses the cap of the selected provider', (t) => {
  setCfg(t, { ASR_MAX_DURATION_SEC: 1200, AZURE_ASR_MAX_DURATION_SEC: 7200 });

  cfg.ASR_PROVIDER = 'local';
  assert.strictEqual(asr.asrFeasibility(1500).ok, false, 'local cap 1200 refuses 1500 s');
  assert.strictEqual(asr.asrFeasibility(1200).ok, true);
  assert.match(asr.asrFeasibility(1500).reason, /ASR_MAX_DURATION_SEC/);

  cfg.ASR_PROVIDER = 'azure';
  assert.strictEqual(asr.asrFeasibility(1500).ok, true, 'azure cap 7200 accepts 1500 s');
  assert.strictEqual(asr.asrFeasibility(7200).ok, true);
  const over = asr.asrFeasibility(7201);
  assert.strictEqual(over.ok, false);
  assert.match(over.reason, /AZURE_ASR_MAX_DURATION_SEC/);

  cfg.AZURE_ASR_MAX_DURATION_SEC = 0;
  assert.strictEqual(asr.asrFeasibility(99_999).ok, true, 'a zero azure cap means no cap');
  assert.strictEqual(asr.asrFeasibility(NaN).ok, true, 'an unknown duration cannot be judged');
});

test('isAsrConfigured truth table', (t) => {
  setCfg(t);
  const cases = [
    // [provider, azureUrl, azureKey, fallback, modelPath, expected]
    ['local', AZURE_URL, 'k', true, MODEL_PATH, true],
    ['local', AZURE_URL, 'k', true, '', false],
    ['azure', AZURE_URL, 'k', false, '', true],
    ['azure', AZURE_URL, 'k', true, '', true],
    ['azure', '', '', true, MODEL_PATH, true],
    ['azure', '', '', false, MODEL_PATH, false],
    ['azure', '', '', true, '', false],
    ['azure', AZURE_URL, '', true, '', false],
    ['azure', AZURE_URL, '', false, MODEL_PATH, false],
  ];
  for (const [provider, url, key, fallback, modelPath, expected] of cases) {
    Object.assign(cfg, {
      ASR_PROVIDER: provider,
      AZURE_ASR_URL: url,
      AZURE_ASR_API_KEY: key,
      ASR_FALLBACK_LOCAL: fallback,
      WHISPER_MODEL_PATH: modelPath,
    });
    assert.strictEqual(
      asr.isAsrConfigured(),
      expected,
      `provider=${provider} url=${!!url} key=${!!key} fallback=${fallback} model=${!!modelPath}`,
    );
  }
});

test('describeAsr names the provider, the model and the fallback', (t) => {
  setCfg(t);
  assert.strictEqual(asr.describeAsr(), 'azure(gpt-transcribe) → local fallback (ggml-small.bin)');

  cfg.ASR_FALLBACK_LOCAL = false;
  assert.strictEqual(asr.describeAsr(), 'azure(gpt-transcribe)');

  cfg.ASR_PROVIDER = 'local';
  assert.strictEqual(asr.describeAsr(), 'local(ggml-small.bin)');
});
