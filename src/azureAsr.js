/**
 * Azure OpenAI speech-to-text (a transcription deployment) — the primary ASR provider
 * when ASR_PROVIDER=azure. src/asr.js decides when to use it and when to fall back to
 * local whisper.cpp; this module only talks to Azure.
 *
 * Audio is re-encoded to 48 kbps mono MP3 and cut into AZURE_ASR_CHUNK_SEC pieces
 * (Azure refuses files over 25 MB), then the chunks are posted one after another.
 *
 * Errors are always MediaError, and neither the message nor the cause carries the API
 * key or the URL's query string (the server logs the whole error object for 5xx).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const cfg = require('./config');
const ytdlp = require('./ytdlp');
const whisper = require('./whisper');

const { MediaError } = ytdlp;

const MAX_CHUNK_BYTES = 25 * 1024 * 1024;
const MAX_BACKOFF_MS = 60_000;
const CHUNK_RE = /^azure-(\d{3,})\.mp3$/;

// ── Concurrency semaphore (same shape as src/whisper.js) ──────────────────────
let active = 0;
const waiters = [];
function acquire() {
  return new Promise((resolve) => {
    const attempt = () => {
      if (active < cfg.AZURE_ASR_CONCURRENCY) {
        active += 1;
        resolve();
      } else {
        waiters.push(attempt);
      }
    };
    attempt();
  });
}
function release() {
  active -= 1;
  const next = waiters.shift();
  if (next) next();
}

// ── Config helpers ────────────────────────────────────────────────────────────

/** Both the URL and the key must be set. Read live so tests and reloads see changes. */
function isAzureConfigured() {
  return !!(cfg.AZURE_ASR_URL && cfg.AZURE_ASR_API_KEY);
}

/** Name for logs: the explicit model, else the deployment in the URL, else 'unknown'. */
function azureModelName() {
  if (cfg.AZURE_ASR_MODEL) return cfg.AZURE_ASR_MODEL;
  const match = /\/deployments\/([^/?#]+)/.exec(cfg.AZURE_ASR_URL || '');
  return match ? match[1] : 'unknown';
}

/** Strip the API key and the URL's query string from any text that might leave this module. */
function redact(text) {
  let out = String(text ?? '');
  const key = cfg.AZURE_ASR_API_KEY;
  if (key) out = out.split(key).join('[redacted]');
  const url = cfg.AZURE_ASR_URL || '';
  const q = url.indexOf('?');
  if (q >= 0) out = out.split(url.slice(q)).join('');
  return out;
}

/** Exponential backoff from BACKOFF_MS, capped. `attempt` is 0-based. */
function backoffMs(attempt) {
  return Math.min(MAX_BACKOFF_MS, cfg.BACKOFF_MS * 2 ** attempt);
}

/** Retry-After as delta-seconds, capped at 60 s. HTTP-date or junk → null (use backoff). */
function retryAfterMs(res) {
  const raw = (res.headers.get('retry-after') || '').trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  return Math.min(MAX_BACKOFF_MS, Math.round(Number(raw) * 1000));
}

/** Short, key-free description of a fetch failure (name and code only). */
function describeFetchError(err) {
  const name = err?.name || 'Error';
  const code = err?.cause?.code;
  return code ? `${name} ${code}` : name;
}

/** Azure's error.message from a non-2xx body, redacted and length-capped. */
function apiErrorMessage(text, status) {
  let msg = '';
  try {
    msg = JSON.parse(text)?.error?.message || '';
  } catch {
    msg = '';
  }
  if (typeof msg !== 'string' || !msg.trim()) msg = `HTTP ${status}`;
  return redact(msg).slice(0, 300);
}

// ── Encoding ──────────────────────────────────────────────────────────────────

/**
 * Re-encode the WAV to 48 kbps mono MP3 chunks in tmpDir and return their paths in
 * chunk order. Every chunk is size-checked here, so an oversized one is rejected
 * before any request is made.
 */
async function encodeChunks(wavPath, tmpDir) {
  try {
    await ytdlp.execRaw(
      cfg.FFMPEG_PATH,
      [
        '-y',
        '-i',
        wavPath,
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '48k',
        '-f',
        'segment',
        '-segment_time',
        String(cfg.AZURE_ASR_CHUNK_SEC),
        '-reset_timestamps',
        '1',
        path.join(tmpDir, 'azure-%03d.mp3'),
      ],
      cfg.UPLOAD_FFMPEG_TIMEOUT_MS,
    );
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new MediaError(`ffmpeg not found (looked for "${cfg.FFMPEG_PATH}"). Install it or set FFMPEG_PATH.`);
    }
    throw new MediaError(`ffmpeg encoding for Azure ASR failed: ${ytdlp.tailStderr(err.stderr || err.message)}`, {
      cause: err,
    });
  }

  const names = (await fsp.readdir(tmpDir))
    .filter((n) => CHUNK_RE.test(n))
    .sort((a, b) => Number(CHUNK_RE.exec(a)[1]) - Number(CHUNK_RE.exec(b)[1]));
  if (names.length === 0) {
    throw new MediaError('ffmpeg produced no audio chunks for Azure ASR (is the audio empty?)', { statusCode: 422 });
  }
  const files = names.map((n) => path.join(tmpDir, n));
  for (const file of files) {
    const { size } = await fsp.stat(file);
    if (size > MAX_CHUNK_BYTES) {
      throw new MediaError(
        `audio chunk ${path.basename(file)} is ${(size / (1024 * 1024)).toFixed(1)} MB, over Azure's 25 MB per-file limit — ` +
          'lower AZURE_ASR_CHUNK_SEC',
        { statusCode: 422 },
      );
    }
  }
  return files;
}

// ── Requests ──────────────────────────────────────────────────────────────────

async function buildForm(file, lang) {
  const form = new FormData();
  form.append('file', await fs.openAsBlob(file, { type: 'audio/mpeg' }), path.basename(file));
  form.append('response_format', 'json');
  if (cfg.AZURE_ASR_MODEL) form.append('model', cfg.AZURE_ASR_MODEL);
  if (lang && /^[a-z]{2}$/.test(lang)) form.append('language', lang);
  return form;
}

/**
 * POST one chunk, retrying 429, 5xx and network/timeout failures. Resolves with the
 * parsed JSON body; every failure is a MediaError with a key-free message.
 */
async function postChunk(file, lang) {
  const maxRetries = Math.max(0, cfg.AZURE_ASR_MAX_RETRIES);
  for (let attempt = 0; ; attempt += 1) {
    let form;
    try {
      form = await buildForm(file, lang);
    } catch (err) {
      throw new MediaError(`could not read audio chunk for Azure ASR: ${err.code || err.message}`, { statusCode: 500 });
    }

    let res;
    let text;
    try {
      res = await fetch(cfg.AZURE_ASR_URL, {
        method: 'POST',
        headers: { 'api-key': cfg.AZURE_ASR_API_KEY },
        body: form,
        // Fresh timeout per attempt, so a retry is not already expired.
        signal: AbortSignal.timeout(cfg.AZURE_ASR_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      if (attempt < maxRetries) {
        console.warn(`[media] azure asr network error (${describeFetchError(err)}); retry ${attempt + 1}/${maxRetries}`);
        await ytdlp.sleep(backoffMs(attempt));
        continue;
      }
      throw new MediaError(
        `Azure ASR request failed after ${attempt + 1} attempt(s) (${describeFetchError(err)})`,
        { statusCode: 503, retryable: true },
      );
    }

    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new MediaError('Azure ASR returned a response that is not JSON', { statusCode: 502 });
      }
    }

    const { status } = res;
    if (status === 401 || status === 403) {
      throw new MediaError('Azure ASR rejected the credentials (check AZURE_ASR_API_KEY)', { statusCode: 500 });
    }
    if (status === 404) {
      throw new MediaError(
        'Azure ASR endpoint/deployment not found (check AZURE_ASR_URL: deployment name and api-version)',
        { statusCode: 500 },
      );
    }
    if (status === 429 || status >= 500) {
      if (attempt < maxRetries) {
        const wait = retryAfterMs(res) ?? backoffMs(attempt);
        console.warn(`[media] azure asr HTTP ${status}; retrying in ${wait}ms (retry ${attempt + 1}/${maxRetries})`);
        await ytdlp.sleep(wait);
        continue;
      }
      // The wording must not contain a bare "429" or "Too Many Requests": src/youtube.js reads
      // those as a YouTube rate limit (ytdlp.isRateLimited) and would report a 429 for Azure.
      const what = status === 429 ? 'Azure ASR is throttling requests' : `Azure ASR is unavailable (HTTP ${status})`;
      throw new MediaError(`${what}; gave up after ${attempt + 1} attempt(s)`, { statusCode: 503, retryable: true });
    }
    throw new MediaError(`Azure ASR rejected the request: ${apiErrorMessage(text, status)}`, { statusCode: 422 });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Transcribe a WAV file with the Azure transcription deployment.
 * @param {string} wavPath
 * @param {string} tmpDir  writable dir for the chunk files (removed again on return)
 * @param {{ lang?: string, durationSec?: number }} [opts]
 *   `lang` is an ISO-639-1 hint; anything else (e.g. 'auto') is not sent.
 * @returns {Promise<{ text: string, language: string|null }>}
 */
async function transcribeWithAzure(wavPath, tmpDir, { lang, durationSec } = {}) {
  if (!isAzureConfigured()) {
    throw new MediaError('Azure ASR is not configured (AZURE_ASR_URL and AZURE_ASR_API_KEY are required).', {
      statusCode: 503,
    });
  }

  await acquire();
  const startedAt = Date.now();
  let files = [];
  try {
    files = await encodeChunks(wavPath, tmpDir);
    const texts = [];
    let detected = null;
    // Strictly sequential: chunk order is the transcript order.
    for (const file of files) {
      const body = await postChunk(file, lang);
      texts.push(typeof body?.text === 'string' ? body.text.trim() : '');
      detected = detected || body?.language || null;
    }
    const hint = lang && /^[a-z]{2}$/.test(lang) ? lang : null;

    const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.001);
    let audioSec = durationSec;
    if (!Number.isFinite(audioSec) || audioSec <= 0) {
      audioSec = await fsp
        .stat(wavPath)
        .then((s) => whisper.wavDurationSec(s.size))
        .catch(() => NaN);
    }
    if (Number.isFinite(audioSec) && audioSec > 0) {
      console.log(
        `[media] azure asr: ${Math.round(audioSec)}s audio in ${Math.round(elapsed)}s ` +
          `(${(audioSec / elapsed).toFixed(1)}x realtime, ${files.length} chunks, model ${azureModelName()})`,
      );
    }

    return { text: texts.filter(Boolean).join(' ').trim(), language: detected || hint };
  } finally {
    release();
    await Promise.all(files.map((f) => fsp.rm(f, { force: true }).catch(() => {})));
  }
}

module.exports = { transcribeWithAzure, isAzureConfigured, azureModelName, redact };
