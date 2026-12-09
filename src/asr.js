/**
 * ASR provider selection. Callers (src/youtube.js, src/audio.js) talk only to this
 * module; it picks Azure OpenAI transcription (ASR_PROVIDER=azure) or local whisper.cpp
 * (ASR_PROVIDER=local, the default), and falls back from Azure to local whisper when
 * ASR_FALLBACK_LOCAL is on and the audio fits the local cap.
 *
 * Every provider call goes through its module object (whisper.*, azureAsr.*) so tests
 * can mock them with t.mock.method.
 */

const fsp = require('fs/promises');
const path = require('path');
const cfg = require('./config');
const whisper = require('./whisper');
const azureAsr = require('./azureAsr');
const { MediaError } = require('./ytdlp');

const providerName = () => (cfg.ASR_PROVIDER === 'azure' ? 'azure' : 'local');

/**
 * Same contract as whisper.asrFeasibility. Azure uses AZURE_ASR_MAX_DURATION_SEC (0 = no cap).
 * @returns {{ ok: boolean, maxSec: number, reason: string|null }}
 */
function asrFeasibility(durationSec) {
  if (providerName() !== 'azure') return whisper.asrFeasibility(durationSec);
  const maxSec = cfg.AZURE_ASR_MAX_DURATION_SEC;
  if (!maxSec || !Number.isFinite(durationSec) || durationSec <= 0) return { ok: true, maxSec, reason: null };
  if (durationSec <= maxSec) return { ok: true, maxSec, reason: null };
  return {
    ok: false,
    maxSec,
    reason:
      `audio is ${Math.round(durationSec)}s, over the ${maxSec}s AZURE_ASR_MAX_DURATION_SEC cap — ` +
      'raise it (0 removes the cap) or lower AZURE_ASR_CHUNK_SEC only if the chunks are the problem.',
  };
}

/** Azure env vars that are unset. */
function missingAzureVars() {
  const missing = [];
  if (!cfg.AZURE_ASR_URL) missing.push('AZURE_ASR_URL');
  if (!cfg.AZURE_ASR_API_KEY) missing.push('AZURE_ASR_API_KEY');
  return missing;
}

/** What is missing for the configured provider, or '' when ASR can run. */
function missingAsrConfig() {
  if (providerName() === 'azure') {
    if (azureAsr.isAzureConfigured()) return '';
    if (cfg.ASR_FALLBACK_LOCAL && cfg.WHISPER_MODEL_PATH) return '';
    const hint = cfg.ASR_FALLBACK_LOCAL ? ' (and WHISPER_MODEL_PATH for the local fallback)' : '';
    return `ASR_PROVIDER=azure is missing ${missingAzureVars().join(', ')}${hint}`;
  }
  return cfg.WHISPER_MODEL_PATH ? '' : 'WHISPER_MODEL_PATH is not set';
}

/** True when the configured provider (or its local fallback) can run. */
function isAsrConfigured() {
  return missingAsrConfig() === '';
}

/** Short label for boot logs, e.g. 'azure(gpt-transcribe) → local fallback'. */
function describeAsr() {
  if (providerName() === 'azure') {
    const azure = azureAsr.isAzureConfigured()
      ? `azure(${azureAsr.azureModelName()})`
      : `azure(NOT CONFIGURED: ${missingAsrConfig()})`;
    if (!cfg.ASR_FALLBACK_LOCAL) return azure;
    return cfg.WHISPER_MODEL_PATH
      ? `${azure} → local fallback (${path.basename(cfg.WHISPER_MODEL_PATH)})`
      : `${azure} → local fallback (no WHISPER_MODEL_PATH)`;
  }
  return `local(${cfg.WHISPER_MODEL_PATH ? path.basename(cfg.WHISPER_MODEL_PATH) : 'no WHISPER_MODEL_PATH'})`;
}

/**
 * Combine an Azure failure with the local fallback's outcome, keeping the Azure
 * error's status and retryable flag (those decide what the caller does next).
 */
function combinedError(azureErr, localReason) {
  return new MediaError(`azure: ${azureErr.message}; local fallback: ${localReason}`, {
    statusCode: azureErr.statusCode || 500,
    retryable: !!azureErr.retryable,
    cause: azureErr,
  });
}

/**
 * Transcribe a 16 kHz mono WAV with the configured provider.
 * @param {string} wavPath
 * @param {string} tmpDir
 * @param {{ lang?: string, durationSec?: number }} [opts]
 * @returns {Promise<{ text: string, language: string|null, provider: 'azure'|'local' }>}
 */
async function transcribe(wavPath, tmpDir, opts = {}) {
  if (providerName() !== 'azure') {
    const result = await whisper.transcribeAudio(wavPath, tmpDir, opts);
    return { ...result, provider: 'local' };
  }
  try {
    return await transcribeWithAzureOrFallback(wavPath, tmpDir, opts);
  } catch (err) {
    // These are not YouTube rate limits. Setting the flag stops src/youtube.js from falling back
    // to a message regex that would read an Azure 429 (or a 429 echoed in an error body) as one.
    if (err && typeof err === 'object') err.rateLimited = false;
    throw err;
  }
}

async function transcribeWithAzureOrFallback(wavPath, tmpDir, opts) {
  let seconds = opts.durationSec;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    seconds = await fsp
      .stat(wavPath)
      .then((s) => whisper.wavDurationSec(s.size))
      .catch(() => NaN);
  }
  const feasible = asrFeasibility(seconds);
  if (!feasible.ok) throw new MediaError(`Refusing to run Azure ASR: ${feasible.reason}`, { statusCode: 422 });

  let azureErr;
  if (!azureAsr.isAzureConfigured()) {
    azureErr = new MediaError(
      `Azure ASR not configured: missing ${missingAzureVars().join('/')} (set both, or ASR_PROVIDER=local)`,
      { statusCode: 503 },
    );
  } else {
    try {
      const result = await azureAsr.transcribeWithAzure(wavPath, tmpDir, { lang: opts.lang, durationSec: seconds });
      return { ...result, provider: 'azure' };
    } catch (err) {
      azureErr = err instanceof MediaError ? err : new MediaError(err?.message || String(err), { cause: err });
    }
  }

  if (!cfg.ASR_FALLBACK_LOCAL) throw azureErr;

  const local = whisper.asrFeasibility(seconds);
  if (!local.ok) throw combinedError(azureErr, `skipped: ${local.reason}`);

  console.warn(`[media] azure asr failed (${azureErr.message}); falling back to local whisper`);
  try {
    const result = await whisper.transcribeAudio(wavPath, tmpDir, { lang: opts.lang, durationSec: seconds });
    return { ...result, provider: 'local' };
  } catch (localErr) {
    throw combinedError(azureErr, localErr.message);
  }
}

module.exports = { asrFeasibility, transcribe, isAsrConfigured, missingAsrConfig, describeAsr };
