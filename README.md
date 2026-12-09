# CH Media Service

Internal HTTP service that owns the **binary-dependent, CPU-heavy media work** for the
Market Intelligence feature — **yt-dlp**, **ffmpeg**, and **whisper.cpp** — so that the
load-balanced `CHBackend` API ships **no media binaries** and does no transcription.

## Why

`CHBackend` runs under PM2 behind a load balancer. Baking yt-dlp/ffmpeg/Whisper into every
API instance (and running transcription on a web tier) is undesirable. This service isolates
all of that: run it as its own image on a single instance (or a GPU box), on a private
network, reachable only by `CHBackend`/`mi-worker`.

## Architecture

```mermaid
flowchart LR
    CHBackend["CHBackend / mi-worker"]

    subgraph svc ["CH Media Service"]
        API["API<br/>src/server.js"]
        Worker["Worker<br/>src/worker.js"]
    end

    Redis[("Redis / BullMQ<br/>job queue + status store")]
    Bin["yt-dlp / ffmpeg / whisper.cpp"]

    CHBackend -- "POST /youtube/search (sync)<br/>POST /youtube/transcribe (async)<br/>POST /audio/transcribe (async)<br/>GET /jobs/:id (poll)" --> API
    API -- "enqueue / read job status+result" --> Redis
    Worker -- "consume job / write result" --> Redis
    Worker -- "spawn subprocess" --> Bin
```

The API and worker are separate processes (`ch-media-service.service` /
`ch-media-worker.service`) so a heavy or crashing transcription job never blocks the HTTP
tier that's accepting new requests — the same isolation principle CHBackend already
applies to *this whole service* (see "Why" above), just one layer deeper. Redis is the
only shared state: it's both the job broker and the result/status store BullMQ reads
`GET /jobs/:id` from — there's no separate database.

### Request flow

`/youtube/search` stays synchronous — it's a fast yt-dlp metadata lookup, so the API
handles it directly and returns the result in the same request:

```mermaid
sequenceDiagram
    participant C as CHBackend
    participant A as API

    C->>A: POST /youtube/search
    A->>A: yt-dlp ytsearch
    A-->>C: 200 { data }
```

`/youtube/transcribe` and `/audio/transcribe` are async — yt-dlp/ffmpeg/whisper.cpp can
take anywhere from seconds to ~30 minutes (ASR), far too long to hold an HTTP request open:

```mermaid
sequenceDiagram
    participant C as CHBackend
    participant A as API
    participant R as Redis (BullMQ)
    participant W as Worker

    C->>A: POST /youtube/transcribe { url }
    A->>R: enqueue job
    A-->>C: 202 { jobId, status: "queued" }

    R-->>W: job picked up
    activate W
    W->>W: yt-dlp / ffmpeg / whisper.cpp
    W->>R: store result (or failure)
    deactivate W

    loop poll until done/failed
        C->>A: GET /jobs/:id
        A->>R: read job state
        A-->>C: { status, queuedMs, processingMs }
    end
```

`/audio/transcribe` follows the same shape, except the multipart upload (and its
validation — file size/extension/ASR-configured checks) happens synchronously on the
initial `POST`, before the job is enqueued; only the ffmpeg-convert + whisper-transcribe
step happens in the worker. See [Endpoints](#endpoints-token-gated) below for the exact
field shapes of each response.

## Endpoints (token-gated)

All requests require `Authorization: Bearer $MEDIA_SERVICE_TOKEN` (unless the token is unset).

The two transcription endpoints are **asynchronous**: they enqueue a job on a
Redis-backed BullMQ queue and respond immediately with `202 { jobId, status: "queued" }`.
The actual yt-dlp/ffmpeg/whisper.cpp work runs in a separate worker process
(`src/worker.js`, run as `ch-media-worker.service`), not in the process that accepted the
HTTP request — poll `GET /jobs/:id` until it reports `done` or `failed`. `/youtube/search`
stays synchronous — it's a fast metadata lookup, not worth a queue round-trip.

- `GET  /health` → `{ status, asrEnabled, asrProvider }` (`asrProvider` is `local` or `azure`)
- `POST /youtube/search` `{ keyword, max? }` → `{ data: [{ url, title }] }` (yt-dlp
  `ytsearch`) — synchronous, not queued.
- `POST /youtube/transcribe` `{ url }` → `202 { jobId, status: "queued" }`
  Job result: `{ url, title, text, language, source, meta }`
  - **Deduplicated by video.** The job id is `yt-<videoId>`, so `watch?v=`, `youtu.be/`,
    `/shorts/`, `/embed/` and `/live/` URLs for one video all map to the same job. Submitting
    a video that is already queued/processing **joins** that job; one that already finished
    is a **cache hit** and nothing is re-downloaded or re-transcribed. In both cases the
    response is still `202`, with the job's current status and `deduped: true`:
    `{ jobId, status: "done", deduped: true }`. A **failed** job is not cached —
    resubmitting removes it and runs the video again. A URL with no single video id (a
    playlist, a channel) is enqueued fresh every time. Note `result.url` is the URL of
    whichever request created the job.
  - **Finished transcripts are cached for 1 year** (`TRANSCRIPT_CACHE_TTL_SEC`, default
    `31536000`; `0` disables the cache). They live in their own Redis key per video
    (`ch-media:yt-cache:<videoId>`, written by the worker) rather than in the job record, so
    `JOB_RETENTION_MS` stays at 24h — BullMQ trims its whole completed set by whichever job
    just finished, so a year-long retention there would keep every job's result (uploaded-audio
    transcripts included) for a year. `GET /jobs/yt-<videoId>` keeps working after the job
    record is evicted: it falls back to the cache, with `queuedMs`/`processingMs` `null`.
    Size the Redis volume for it — up to `YTDLP_MAX_TRANSCRIPT_CHARS` (100k) per video — and
    note the bundled compose file sets no `maxmemory`, so entries are never evicted early.
  - **`force: true`** (optional body field, literal boolean only) discards the cached result
    and re-runs the video — e.g. after updating yt-dlp. A job that is still
    queued/processing is joined as usual rather than run twice.
  - `source` = `"captions"`, `"asr"`, or `"description"`.
  - **`source: "description"`** is a normal **done** job, not a 422. It is returned when there is
    no transcript because the video has no narration: ASR ran cleanly and found no speech, or
    the audio is over the ASR duration cap, **and** the metadata has a non-empty description.
    The text is `Title: …`, `Description: …`, then `Transcript: none (…)`. `language` is `null`
    unless the metadata sets one. `meta.hasTranscript` is `false`, `meta.transcriptSource` is
    `"description"`, and `meta.noTranscriptReason` holds the reasons no transcript was found
    (the same text the 422 would have carried). An ASR error, a rate limit, a metadata failure,
    disabled ASR or an empty description still fails with the 422/429 below, so those stay
    retryable and are never cached as a description.
  - Prefers yt-dlp captions. The metadata step decides which caption language to ask for
    (see [Requirements](#requirements-host--image)), so the caption fetch is **one** request
    for one language — and is skipped entirely when the metadata shows no usable track.
  - Falls back to downloading the audio (16 kHz mono WAV via yt-dlp's ffmpeg postprocessor)
    and transcribing with the ASR provider (Azure, or whisper.cpp; see [ASR](#asr-speech-to-text)) when there's still no transcript **and**
    `ASR_ENABLED=true` **and** captions are genuinely unavailable — none exist, or yt-dlp
    failed for a reason a retry wouldn't fix (bot-detection, geo-block). A **rate limit is
    not** such a reason: see the 429 note below.
  - The job fails (`GET /jobs/:id` → `status: "failed"`) with `error.statusCode: 422` when
    every attempted step failed to produce a transcript, or **`429` with
    `error.retryable: true`** when YouTube throttled us and the job should simply be
    re-queued later. Either way the message lists which of metadata/captions/ASR were
    attempted or skipped, and why.
- `POST /audio/transcribe` — multipart upload, file field `audio` → `202 { jobId, status: "queued" }`
  Job result: `{ text, language }`
  - General-purpose transcription for a directly-uploaded audio file (no YouTube involved).
  - Max size `UPLOAD_MAX_BYTES` (default 50MB) → **413** if exceeded (checked synchronously
    on upload, before anything is queued).
  - Allowed extensions `UPLOAD_ALLOWED_EXTENSIONS` (default `.mp3,.wav,.m4a,.ogg,.webm,.flac`) → **415** if not allowed (also checked synchronously).
  - Converts to 16 kHz mono WAV via ffmpeg, then transcribes with the ASR provider — no captions fallback, so ASR must be configured (`ASR_ENABLED=true` + the provider's variables, see [ASR](#asr-speech-to-text)) or the initial request returns **503** before anything is queued. The 503 message names what is missing.
  - Also subject to `ASR_MAX_DURATION_SEC` → **422**. This route never knows a duration up
    front, so it's measured from the converted WAV (16 kHz mono s16 = 32000 bytes/s, no
    ffprobe needed). Note `UPLOAD_MAX_BYTES` alone doesn't bound this: 50MB of 128kbps MP3 is
    ~52 minutes of audio, well past what CPU-only whisper finishes inside `ASR_TIMEOUT_MS`.
  - Empty/silent audio is a normal **done** job with `text: ""` (there's no "source" concept to fail here).
- `GET /jobs/:id` → `{ id, status, queuedMs, processingMs, result?, error? }`
  - `status` is one of `queued` | `processing` | `done` | `failed`.
  - `queuedMs` — time spent waiting before a worker picked the job up. Once processing
    has started this is fixed; while still `queued` it keeps growing (measured against
    "now") — a `queued` job with a large, still-climbing `queuedMs` means no worker is
    consuming the queue.
  - `processingMs` — time spent actively processing. `null` until a worker has picked the
    job up; while `processing` it keeps growing (measured against "now") until it
    finishes, then it's fixed.
  - `result` is present when `status: "done"` (shape depends on which endpoint enqueued it,
    as documented above).
  - `error` is present when `status: "failed"`: `{ message, statusCode, retryable }`, where
    `statusCode` mirrors what the old synchronous API would have returned (e.g. `422` for
    no usable transcript after exhausting captions + ASR, `429` when YouTube rate-limited
    us, `500` otherwise), and `retryable` is `true` only for failures a later attempt could
    plausibly survive (today: rate limits).
  - ⚠️ **This route itself still returns HTTP 200** for a failed job — the `429` lives in
    `error.statusCode`, not in the HTTP status. Only the synchronous `POST /youtube/search`
    returns a real HTTP `429` (with `Retry-After`). Callers must read the body field.
  - Returns **404** if the job id doesn't exist (never existed, or evicted after
    `JOB_RETENTION_MS`).

A ready-to-import Postman collection + local environment live in [`postman/`](postman/).

## ASR (speech-to-text)

Audio with no captions is transcribed by one of two providers, chosen by `ASR_PROVIDER`:

| `ASR_PROVIDER` | What runs | Notes |
| --- | --- | --- |
| `local` (default) | whisper.cpp on this host (`WHISPER_CPP_PATH`, `WHISPER_MODEL_PATH`) | CPU only; slow on the media host, so only small models fit the timeout |
| `azure` | An Azure OpenAI transcription deployment, called over HTTPS | Audio is re-encoded to 48 kbps mono MP3 and sent in chunks of `AZURE_ASR_CHUNK_SEC` |

**Fallback.** With `ASR_PROVIDER=azure` and `ASR_FALLBACK_LOCAL=true` (default), any Azure failure
(credentials, endpoint, retries exhausted, timeout) falls back to local whisper, but only if the
audio fits the local cap `ASR_MAX_DURATION_SEC`. A fallback result is reported as `provider: "local"`
in the logs. If the fallback is skipped or also fails, the error reads
`azure: <reason>; local fallback: <reason>` and keeps the Azure error's status and `retryable` flag.
With `ASR_FALLBACK_LOCAL=false`, the Azure error is returned unchanged.

**Azure errors.** 401/403 → status 500 "rejected the credentials"; 404 → status 500 "endpoint/deployment
not found" (check the deployment name and `api-version`); other 4xx → 422 with Azure's message; 429,
5xx, network errors and timeouts are retried up to `AZURE_ASR_MAX_RETRIES` times (honouring
`Retry-After` up to 60 s, else exponential backoff from `YTDLP_BACKOFF_MS`), then 503 with
`retryable: true`. Error messages never contain the API key or the URL's query string.

**Environment variables**

| Variable | Default | Meaning |
| --- | --- | --- |
| `ASR_PROVIDER` | `local` | `local` or `azure` |
| `ASR_FALLBACK_LOCAL` | `true` | With `azure`: fall back to local whisper when Azure fails and the audio fits the local cap |
| `AZURE_ASR_URL` | (empty) | Full transcription POST URL, used as-is. Example: `https://<resource>.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview`. A Foundry v1 URL (`…/openai/v1/audio/transcriptions`) also works if `AZURE_ASR_MODEL` is set |
| `AZURE_ASR_API_KEY` | (empty) | Sent as the `api-key` header. Never logged |
| `AZURE_ASR_MODEL` | (empty) | Optional `model` form field, sent only when set. Logs show this value, or the deployment name from the URL when unset |
| `AZURE_ASR_TIMEOUT_MS` | `300000` | Per HTTP request (one per chunk) |
| `AZURE_ASR_CONCURRENCY` | `2` | Transcriptions running against Azure at once, per process |
| `AZURE_ASR_MAX_DURATION_SEC` | `7200` | Refuse Azure ASR for longer audio (422). `0` = no cap |
| `AZURE_ASR_CHUNK_SEC` | `600` | Chunk length. Each chunk must stay under Azure's 25 MB limit (600 s at 48 kbps is about 3.6 MB) |
| `AZURE_ASR_MAX_RETRIES` | `3` | Retries per chunk on 429, 5xx, network errors and timeouts |
| `ASR_MAX_DURATION_SEC` | `1200` | Local whisper cap (also the fallback cap). `0` = no cap |
| `ASR_TIMEOUT_MS` | `1800000` | Local whisper timeout |
| `WHISPER_MODEL_PATH` | (empty) | Local model file. Required for `local`, and for the fallback |

`ASR_PROVIDER` unset gives the previous behaviour exactly (local whisper only).

**Measured local speeds.** Realtime factor = seconds of audio processed per wall-clock second, measured
on the GCP e2-standard-2 media host (1 physical core, shared with other containers) with `-t 2` and
greedy decoding. The success path logs the same figure as `Nx realtime`.

| Model | Realtime factor | 9-minute video (539 s) |
| --- | --- | --- |
| `large-v3-turbo` | ~0.1x | roughly 70–90 min, which exceeds the 30-minute timeout |
| `small` (image default) | ~1x | ~9 min |
| `base` | ~4x | ~2 min |

**Rule for `ASR_MAX_DURATION_SEC`.** Local audio of `D` seconds takes `D / X` wall seconds at realtime
factor `X`, so `ASR_MAX_DURATION_SEC / X` must fit inside `ASR_TIMEOUT_MS`. At `small` (X ≈ 1) and a
30-minute timeout, 1200 leaves margin. Re-measure with the logged `Nx realtime` before raising either
value. For `large-v3-turbo` the cap would be about 180 s, which is why it is not the default.

**Example `.env` block** (paste into `.env.example` and `.env` on each host):

```bash
# ── ASR: Azure OpenAI transcription, local whisper.cpp fallback ───────────────
ASR_ENABLED=true
ASR_PROVIDER=local                  # set to "azure" in production (default: local)
ASR_FALLBACK_LOCAL=true
AZURE_ASR_URL=                      # https://<resource>.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-03-01-preview
AZURE_ASR_API_KEY=                  # secret — never commit
AZURE_ASR_MODEL=                    # optional; not needed with the deployment URL above
AZURE_ASR_TIMEOUT_MS=300000
AZURE_ASR_CONCURRENCY=2
AZURE_ASR_MAX_DURATION_SEC=7200     # 0 = no cap
AZURE_ASR_CHUNK_SEC=600
AZURE_ASR_MAX_RETRIES=3
ASR_MAX_DURATION_SEC=1200           # local fallback cap (small model on e2-standard-2)
ASR_TIMEOUT_MS=1800000
WHISPER_MODEL=small                 # Docker build/compose only: which bundled ggml model
```

**Rollout**

1. Push to `main`; CI builds the image.
2. On the server, in `.env`: set `ASR_PROVIDER=azure`, `AZURE_ASR_URL=<deployment URL>`,
   `AZURE_ASR_API_KEY=<key>` (`AZURE_ASR_MODEL` is not needed with the deployment URL),
   `WHISPER_MODEL=small` (or remove the line), and `ASR_MAX_DURATION_SEC=1200` (it was 3200).
3. Run `docker compose pull && docker compose up -d`.
4. Check that `GET /health` reports `"asrProvider": "azure"`, and that the worker log shows
   `ASR: azure(gpt-transcribe) → local fallback`.
5. Smoke test: re-run `POST /youtube/transcribe {"url":"https://www.youtube.com/watch?v=3ADl_hBAYCU","force":true}`,
   poll `GET /jobs/yt-3ADl_hBAYCU`, and look for the `[media] azure asr: … realtime` line in the worker log.

## Requirements (host / image)

- Node ≥ 22 (also yt-dlp's JS runtime — yt-dlp rejects Node 20 as "unsupported")
- Redis ≥ 6 reachable at `REDIS_URL` — the job queue's broker + result store
- `yt-dlp` on `PATH` (or `YTDLP_PATH`)
- `ffmpeg` on `PATH` (or `FFMPEG_PATH`) — needed for audio extraction + resample
- For ASR: set `ASR_ENABLED=true`, then either Azure OpenAI transcription (`ASR_PROVIDER=azure` +
  `AZURE_ASR_URL` + `AZURE_ASR_API_KEY`; ffmpeg is used to chunk the audio) or local whisper.cpp
  (`WHISPER_CPP_PATH` + a model file at `WHISPER_MODEL_PATH`, also the fallback when Azure fails).
  See [ASR](#asr-speech-to-text).
- If yt-dlp starts failing every request with `Sign in to confirm you're not a bot`, YouTube is
  bot-detecting this host's IP — the ASR fallback can't help since it downloads audio via
  yt-dlp too, so the same block applies. Fix it at the source: set `YTDLP_COOKIES` (path to a
  cookies.txt) or `YTDLP_COOKIES_FROM_BROWSER` (browser name yt-dlp can read cookies from on
  this host) so yt-dlp authenticates like a signed-in browser.
- `Requested format is not available` means YouTube handed yt-dlp a degraded or empty format list
  for this client — not that the video is missing captions. Metadata and caption fetching don't
  need a playable format at all, so both pass `--ignore-no-formats-error` and survive it; only the
  ASR audio download genuinely needs one, and it retries across `YTDLP_PLAYER_CLIENT_FALLBACKS`
  (default `tv,web_safari,ios`) before giving up, since which of YouTube's clients get real
  (non-SABR) formats shifts over time. If it still fails everywhere, the host itself is the
  problem: **update yt-dlp first** (`yt-dlp -U`, or re-run `scripts/install-deps.sh`) — a stale
  binary is the single most common cause — then check the JS-runtime and cookie notes below.
  `This video is not available` and `The page needs to be reloaded` get the same client retries.
  In Docker, `yt-dlp -U` inside a container is lost on restart; the image is rebuilt every Monday
  by `docker-publish.yml`, which always downloads a fresh yt-dlp, so `docker compose pull` it.
- yt-dlp needs a JavaScript runtime to solve YouTube's player challenge; without one it warns
  `some formats may be missing` and falls back to a degraded client. Node is already required by
  this service, so `YTDLP_JS_RUNTIMES` defaults to `node` and is passed automatically **when the
  installed yt-dlp is new enough to understand the flag** (it's probed once via `yt-dlp --help`,
  so an older binary silently keeps the old behaviour instead of erroring on every call). If node
  isn't on the service's `PATH` (common under systemd), set `YTDLP_JS_RUNTIMES=node:/usr/bin/node`.
  **yt-dlp also refuses a runtime it considers too old, without failing**: since 2026.10 it logs
  `JS runtimes: node-20.x (unsupported)` and carries on with none, and YouTube then answers its
  fallback clients with `This video is not available` / `The page needs to be reloaded`, even for
  videos that play fine in an incognito browser. That is why the image uses Node 24 (22+ works). On startup
  the api and worker run `yt-dlp -v` once and log `yt-dlp JS runtime: node-24…` when it's fine,
  or an error starting `yt-dlp has NO usable JS runtime` when it isn't. Check for that line
  before debugging individual videos.
  Only if your yt-dlp build ships without the bundled EJS scripts do you also need
  `YTDLP_REMOTE_COMPONENTS=ejs:github` — that makes yt-dlp fetch and execute JavaScript from
  GitHub, so it stays opt-in and empty by default.
- **Captions are requested one language at a time**, chosen from the metadata JSON's
  `subtitles` / `automatic_captions` maps that the metadata step already fetches. Do not be
  tempted to treat a key in `automatic_captions` as "this language exists": YouTube advertises
  machine *translation* into ~150 languages, so an ordinary English video reports 157 auto
  languages against 30 real manual ones. Only entries whose URL lacks `tlang=` are genuine
  transcripts, and `subtitles.live_chat` is a chat-replay pseudo-track, not captions — both are
  filtered out. Preference order is manual → original ASR → machine translation, each walked in
  `YTDLP_SUB_LANGS` order. This is what took the caption stage from up to ten timedtext requests
  per job down to one, which is the main defense against the 429s below.
  Set `YTDLP_TRUST_CAPTION_METADATA=false` to go back to requesting every language — worth doing
  if a player client starts returning info JSON with empty caption maps for videos that
  demonstrably have captions, since trusting that would silently turn every job into an ASR job.
- When the metadata step fails, the caption language list is unknown, so the old behaviour
  applies: every `YTDLP_SUB_LANGS` language in one run, both manual and auto. YouTube frequently
  answers the 2nd or 3rd with a 429, which exits yt-dlp non-zero even though earlier languages
  already downloaded — so caption files are read back **regardless of exit status**, and before
  any failure is classified. One usable language is all a transcript needs. A
  `salvaged <lang> captions ... despite:` log line means exactly that happened, and is not an error.
- **A 429 never falls through to ASR.** A rate limit says nothing about whether a video has
  captions, so treating one as "captions missing" used to download the audio and grind whisper.cpp
  for the full `ASR_TIMEOUT_MS` on a video whose captions were fine — one throttled request
  costing ~30 minutes of CPU and returning nothing. Such a job now fails in seconds with
  `error.statusCode: 429` and `error.retryable: true`; re-queue it later. `ASR_ON_RATE_LIMIT=true`
  restores the old fall-through.
- On a 429 the service opens a **process-wide cooldown** (`YTDLP_COOLDOWN_MS`, doubling per fresh
  429 up to `YTDLP_COOLDOWN_MAX_MS`, cleared by any success) on top of the per-call
  `YTDLP_MIN_GAP_MS` pacing. It is shared by every in-flight job in that process, so one job's
  429 slows all `WORKER_CONCURRENCY` of them instead of just itself. Retries *within* one call
  don't wait on it — they'd otherwise stretch a single job across minutes before it could report
  the retryable 429 its caller is waiting for. Note the cooldown is per-process: the API
  (`/youtube/search`) and the worker keep separate state.
- **Local ASR is capped by `ASR_MAX_DURATION_SEC`** (default 1200s; Azure has its own
  `AZURE_ASR_MAX_DURATION_SEC`, see [ASR](#asr-speech-to-text)), checked against the metadata's
  duration *before* the audio is downloaded, and again from the WAV's size for the upload route.
  Audio that can't finish inside `ASR_TIMEOUT_MS` costs the entire timeout and returns nothing, so
  the download is wasted too. whisper.cpp also now runs greedy (`ASR_BEAM_SIZE`/`ASR_BEST_OF`
  default to 1 instead of upstream's 5-beam search) with an explicit `ASR_THREADS`, and is given
  the language we already know from the captions or metadata rather than `-l auto` — which decides
  from only the first 30-second window and tagged an English video as Arabic in production. Each
  successful run logs `Nx realtime`; use that to retune `ASR_MAX_DURATION_SEC` from measurement.
- ⚠️ `YTDLP_JS_RUNTIMES` and `YTDLP_PLAYER_CLIENT_FALLBACKS` are read with `??`, so an **empty
  string in `.env` means _disabled_, not _default_** — blanking them costs you the JS runtime
  (→ degraded client → `Requested format is not available`) and the audio download's client
  retries. `.env.example` keeps them commented out for this reason; don't "fill them in" as `""`.

## Run

```bash
cp .env.example .env   # set MEDIA_SERVICE_TOKEN, REDIS_URL (+ whisper paths for ASR)
npm install
npm start              # API — accepts requests, enqueues jobs
npm run worker         # Worker — runs yt-dlp/ffmpeg/whisper.cpp, in a second terminal
```

Both need to be running for jobs to actually complete — the API alone will accept
requests and let you poll `GET /jobs/:id`, but jobs will sit at `status: "queued"` forever
without a worker consuming them.

Point `CHBackend` at it with `MEDIA_SERVICE_URL` + `MEDIA_SERVICE_TOKEN`.

## Deployment (Debian server, behind Caddy + Cloudflare)

This walks through a bare-metal/VM install on Debian: system binaries, the app as a
systemd service, Caddy as the local reverse proxy/TLS terminator, and Cloudflare in
front of it on a custom domain.

> Prefer not to install yt-dlp/ffmpeg/whisper.cpp directly on the host? See
> [Deployment (Docker on Debian, behind Caddy)](#deployment-docker-on-debian-behind-caddy)
> below for a containerized version of the same setup.

### 1. System packages, Node 24 + the media binaries

`scripts/install-deps.sh` installs Node.js (NodeSource), `yt-dlp` (standalone binary),
`ffmpeg`, and — with `--with-asr` — builds `whisper.cpp` and downloads a ggml model.
It's idempotent, so re-running it just skips/upgrades what's already there.

```bash
# copy the repo to the server first (see step 3), then from its root:
chmod +x scripts/install-deps.sh
sudo ./scripts/install-deps.sh                              # Node + yt-dlp + ffmpeg only
sudo ./scripts/install-deps.sh --with-asr                   # + whisper.cpp + base.en model
sudo ./scripts/install-deps.sh --with-asr --model small.en  # pick a different model
```

At the end it prints the resolved paths to drop into `.env`
(`YTDLP_PATH`, `FFMPEG_PATH`, `WHISPER_CPP_PATH`, `WHISPER_MODEL_PATH`).

Run `./scripts/install-deps.sh --help` for all flags, or do it by hand:

<details>
<summary>Manual install (what the script does)</summary>

```bash
sudo apt update
sudo apt install -y curl git build-essential ca-certificates python3

# Node 24.x via NodeSource
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v24.x

# yt-dlp (Debian's apt package is usually too old — use the standalone binary)
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp
yt-dlp --version

# ffmpeg (Debian 12/bookworm's package is recent enough)
sudo apt install -y ffmpeg

# whisper.cpp — only needed if ASR_ENABLED=true
sudo apt install -y cmake
git clone https://github.com/ggml-org/whisper.cpp.git /opt/whisper.cpp
cd /opt/whisper.cpp
cmake -B build && cmake --build build -j --config Release
# binary lands at /opt/whisper.cpp/build/bin/whisper-cli

bash ./models/download-ggml-model.sh base.en
# model lands at /opt/whisper.cpp/models/ggml-base.en.bin
```

</details>

### 2. Install Redis (job queue broker)

Debian bookworm's `redis-server` apt package is current enough — no special-casing needed
like `yt-dlp`/`ffmpeg` above:

```bash
sudo apt install -y redis-server
```

Bind it to loopback only and require a password (edit `/etc/redis/redis.conf`):

```
bind 127.0.0.1 -::1
requirepass <run: openssl rand -hex 32>
```

```bash
sudo systemctl restart redis-server
sudo systemctl enable redis-server
redis-cli -a <the password above> ping   # expect PONG
```

This matches the existing loopback-only trust model — Redis is reachable only from
`ch-media-service`/`ch-media-worker` on the same host, never exposed publicly.

### 3. Deploy the app

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin chmedia
sudo mkdir -p /opt/ch-media-service
sudo chown chmedia:chmedia /opt/ch-media-service

# copy/clone the repo into /opt/ch-media-service, then:
cd /opt/ch-media-service
sudo -u chmedia npm ci --omit=dev
sudo -u chmedia cp .env.example .env
```

Edit `/opt/ch-media-service/.env`:

```bash
PORT=4020
HOST=127.0.0.1                  # loopback only — Caddy is the public entrypoint
MEDIA_SERVICE_TOKEN=$(openssl rand -hex 32)   # generate once, keep it secret

REDIS_URL=redis://:<redis password from step 2>@127.0.0.1:6379

YTDLP_PATH=/usr/local/bin/yt-dlp
FFMPEG_PATH=/usr/bin/ffmpeg
WHISPER_CPP_PATH=/opt/whisper.cpp/build/bin/whisper-cli
WHISPER_MODEL_PATH=/opt/whisper.cpp/models/ggml-base.en.bin
ASR_ENABLED=true
```

### 4. Run it as systemd services

Two units — the API (`ch-media-service`) and the worker (`ch-media-worker`) — run as
separate processes, so a heavy/crashing transcription job in the worker can't take down
the HTTP API that's accepting new requests.

`/etc/systemd/system/ch-media-service.service`:

```ini
[Unit]
Description=CH Media Service (API)
After=network.target redis-server.service

[Service]
Type=simple
User=chmedia
WorkingDirectory=/opt/ch-media-service
EnvironmentFile=/opt/ch-media-service/.env
ExecStart=/usr/bin/node src/server.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/ch-media-worker.service`:

```ini
[Unit]
Description=CH Media Service (worker)
After=network.target redis-server.service

[Service]
Type=simple
User=chmedia
WorkingDirectory=/opt/ch-media-service
EnvironmentFile=/opt/ch-media-service/.env
ExecStart=/usr/bin/node src/worker.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ch-media-service ch-media-worker
sudo systemctl status ch-media-service ch-media-worker
journalctl -u ch-media-service -u ch-media-worker -f
```

### 5. Reverse proxy with Caddy

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```
media.yourdomain.com {
    reverse_proxy 127.0.0.1:4020
}
```

```bash
sudo systemctl reload caddy
```

Caddy auto-provisions/renews the TLS cert for the domain the first time it serves it.

### 6. Cloudflare (custom domain)

- **DNS**: add an `A` record `media` → the server's public IP, proxy status **Proxied**
  (orange cloud).
- **SSL/TLS mode**: set to **Full (strict)** — Cloudflare then validates Caddy's cert
  instead of trusting any self-signed/plaintext origin.
- **Firewall**: only `80`/`443` need to be open publicly (`sudo ufw allow 80,443/tcp`);
  the app itself stays on `127.0.0.1:4020`, unreachable except through Caddy.
- This service was designed to be reachable only from `CHBackend`/`mi-worker` on a
  private network (see "Why" above). Putting it on a public hostname changes that
  trust model — the `MEDIA_SERVICE_TOKEN` bearer check still gates every request, but
  consider also adding a Cloudflare Access application (Zero Trust) or an IP Access
  Rule that allow-lists `CHBackend`'s outbound IP, so the endpoint isn't reachable by
  anyone who just guesses the domain.

### 7. Point CHBackend at it

```bash
MEDIA_SERVICE_URL=https://media.yourdomain.com
MEDIA_SERVICE_TOKEN=<same token as above>
```

## Deployment (Docker on Debian, behind Caddy)

A containerized alternative to the bare-metal walkthrough above — `Dockerfile` +
`docker-compose.yml` build an image with Node, yt-dlp, ffmpeg and whisper.cpp already
installed, and run `api` + `worker` + `redis` as three containers. Redis stays on an
internal Docker network only (no host port published); the API container publishes a
single **host port you choose**, so it can't collide with the other services already
running on this box — that's the only port Caddy needs to know about.

### 1. Install Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$(whoami)"   # log out/in (or `newgrp docker`) for this to take effect
docker compose version                # confirm the Compose plugin is present (v2)
```

### 2. Deploy the app

```bash
sudo mkdir -p /opt/ch-media-service
sudo chown "$(whoami)" /opt/ch-media-service
# copy/clone the repo into /opt/ch-media-service, then:
cd /opt/ch-media-service
cp .env.example .env
```

Edit `/opt/ch-media-service/.env` — same variables as the bare-metal setup, except
`REDIS_URL`, `HOST`, `YTDLP_PATH`, `FFMPEG_PATH`, `WHISPER_CPP_PATH` and
`WHISPER_MODEL_PATH` don't need to be set: the image already has those binaries on
`PATH` and `docker-compose.yml` points `REDIS_URL` at the bundled `redis` container.
You only need:

```bash
MEDIA_SERVICE_TOKEN=$(openssl rand -hex 32)   # generate once, keep it secret
ASR_ENABLED=true                              # matches the image's bundled whisper.cpp model

# This host runs several other web services — pick whichever port is free.
# HOST_PORT is what Caddy's reverse_proxy points at; PORT (default 4020) is
# only the app's *internal* port and rarely needs to change.
HOST_PORT=4021
```

### 3. Get the image running

`docker-compose.yml`'s `image:` points at `ghcr.io/rosdyana/ch-media` — an image
`.github/workflows/docker-publish.yml` already builds on every push to `main` (or on
demand via **Actions → Build and publish Docker image → Run workflow**). Pulling it is
the recommended path on this host specifically because it also runs other web
services: whisper.cpp's from-source compile takes real CPU and RAM, and pulling a
prebuilt image means this Debian box never pays that cost.

```bash
docker compose pull
docker compose up -d
docker compose ps             # api, worker, redis should all be "healthy"/"running"
curl http://127.0.0.1:4021/health
```

The package defaults to **private** on its first push, regardless of the repo being
public — GitHub does not link the two automatically. Until you flip that, `docker
compose pull` will fail with a 401/403. One-time fix, pick one:

- Make the package public: on GitHub, the repo's sidebar → **Packages** → `ch-media` →
  **Package settings** → **Change visibility** → **Public**. Simplest; no credentials
  needed on the server afterwards.
- Or keep it private and authenticate this host once:
  `echo "$GHCR_PAT" | docker login ghcr.io -u rosdyana --password-stdin`, using a
  classic PAT with the `read:packages` scope.

To roll back, pin a specific build instead of always tracking `latest` — every
workflow run also tags the image with its short commit sha (visible in the run's
summary, or `git rev-parse --short HEAD` for a commit that's been pushed):

```bash
# .env
IMAGE_TAG=abc1234
```

```bash
docker compose pull && docker compose up -d
```

Prefer building on this host instead (e.g. no GitHub Actions access, or iterating
locally)? `build: .` is still there in `docker-compose.yml` for exactly that:

```bash
docker compose build          # builds whisper.cpp + downloads the ggml model (small by default, the local fallback)
docker compose up -d
```

`restart: unless-stopped` in `docker-compose.yml` means all three containers come back
on their own after a host reboot or crash, as long as the Docker daemon is enabled
(`sudo systemctl enable docker`, on by default after the install script above) — no
separate systemd unit needed for the app itself.

Useful day-to-day commands:

```bash
docker compose logs -f api worker   # tail both processes' logs
docker compose pull && docker compose up -d         # deploy new code that's already been pushed to main
docker compose down                 # stop everything (add -v to also drop the redis-data volume)
```

whisper.cpp (unpinned upstream `master`) and yt-dlp (`.../latest/download/...`) are
both fetched inside cached Docker layers, in the image *and* in the GitHub Actions
build alike — a plain rebuild reuses those layers rather than re-fetching either.
Trigger **Run workflow** with **Bypass the build cache** checked when you actually
want the current whisper.cpp/yt-dlp baked in.

To use a different Whisper model than the `small` default (the local fallback; see [ASR](#asr-speech-to-text)),
it needs a different build arg — the GHCR image the workflow pushes always uses the
Dockerfile's default, so this only applies if you're building (Option B above), or if
you edit `docker-publish.yml`'s build step to add `build-args: WHISPER_MODEL=base.en`
(see `scripts/install-deps.sh --model` for valid names, e.g. `base.en`, `small.en`).
Either way, also set the same name in `.env` — `WHISPER_MODEL_PATH` inside the
container is derived from `.env`'s `WHISPER_MODEL`, so the two must match:

```bash
docker compose build --build-arg WHISPER_MODEL=base.en
```

```bash
# .env
WHISPER_MODEL=base.en
```

A smaller model also raises how much audio ASR can get through before
`ASR_TIMEOUT_MS`, so raise `ASR_MAX_DURATION_SEC` alongside it — check the `Nx realtime`
figure whisper logs on each success rather than guessing. And if you ever add a `cpus:`
limit to the compose services, pin `ASR_THREADS` explicitly: it defaults to
`os.availableParallelism()`, which reads the CPU affinity mask and cannot see Docker's
`--cpus` quota, so whisper would otherwise spawn one thread per host core.

If you need yt-dlp cookies (see the bot-detection note under
[Requirements](#requirements-host--image)), mount a `cookies.txt` into the containers
and point `YTDLP_COOKIES` at it — add to both the `api` and `worker` service blocks in
`docker-compose.yml`:

```yaml
    volumes:
      - ./cookies.txt:/app/cookies.txt
```

```bash
# .env
YTDLP_COOKIES=/app/cookies.txt
```

Three things make this fail if skipped:

- Create `cookies.txt` next to `docker-compose.yml` **before** `docker compose up`. If it's
  missing, Docker creates an empty *directory* with that name and yt-dlp fails on it.
- Don't add `:ro`. yt-dlp rewrites the cookie file when it exits, so on a read-only mount every
  call fails with `OSError: [Errno 30] Read-only file system` even when the download succeeded.
- The containers run as `chmedia`, which must be able to write the file. On Linux, `chown` it to
  that user's uid (`docker compose exec api id chmedia` prints it).

### 4. Reverse proxy with Caddy

Same as the bare-metal setup (see [step 5](#5-reverse-proxy-with-caddy) above for
installing Caddy itself) — just point `reverse_proxy` at whatever `HOST_PORT` you chose
in `.env`:

```
media.yourdomain.com {
    reverse_proxy 127.0.0.1:4021
}
```

```bash
sudo systemctl reload caddy
```

### 5. Cloudflare + point CHBackend at it

Same as [step 6](#6-cloudflare-custom-domain) and [step 7](#7-point-chbackend-at-it)
above — nothing Docker-specific here.
