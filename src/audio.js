/**
 * Direct audio upload transcription: convert to 16 kHz mono WAV, then transcribe with
 * the configured ASR provider (src/asr.js). No captions chain (unlike youtube.js) — ASR is the only path.
 */

const path = require('path');
const { convertToWav16kMono } = require('./ffmpeg');
const asr = require('./asr');

async function transcribeUploadedAudio(inputPath, tmpDir) {
  const wavPath = path.join(tmpDir, 'converted.wav');
  await convertToWav16kMono(inputPath, wavPath);
  const { text, language } = await asr.transcribe(wavPath, tmpDir);
  return { text, language };
}

module.exports = { transcribeUploadedAudio };
