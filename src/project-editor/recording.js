import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir, rel, workDir } from '../lib/paths.js';
import { ffmpegRun, probeDuration } from '../lib/ffmpeg.js';
import { recordedNarrationDurationError } from '../core/project.js';

const formats = new Map([['.m4a', 'mov'], ['.aac', 'aac'], ['.mp3', 'mp3'], ['.wav', 'wav'], ['.ogg', 'ogg'], ['.flac', 'flac'], ['.webm', 'matroska']]);

export async function guardarGrabacion(id, input, filename, videoDuration) {
  const name = path.win32.basename(path.posix.basename(filename || '')).slice(-160);
  const format = formats.get(path.extname(name).toLowerCase());
  if (!format) throw new Error('Formato de narración no admitido. Usa M4A, MP3, WAV, AAC, OGG, FLAC o WebM.');

  const folder = ensureDir(path.join(workDir(id), 'recordings'));
  const token = randomUUID();
  const source = path.join(folder, token + '.upload');
  const wave = path.join(folder, token + '.wav');
  let bytes = 0;
  let valid = false;

  try {
    const limit = new Transform({
      transform(chunk, encoding, done) {
        bytes += chunk.length;
        done(bytes > 100 * 1024 ** 2 ? new Error('La narración supera 100 MiB.') : null, chunk);
      },
    });
    await pipeline(input, limit, fs.createWriteStream(source, { flags: 'wx' }));
    if (!bytes) throw new Error('El archivo de narración está vacío.');
    try {
      await ffmpegRun([
        '-protocol_whitelist', 'file', '-f', format, '-i', source, '-map', '0:a:0',
        '-t', '7201', '-c:a', 'pcm_s16le', '-ar', '16000', '-ac', '1', wave,
      ], { timeoutMs: 120000 });
    } catch (error) {
      if (/^FFmpeg fallo/.test(error.message)) throw new Error('No se pudo leer una pista de audio en la grabación.');
      throw error;
    }
    const duration = await probeDuration(wave);
    if (!duration || duration > 7200) throw new Error('La narración debe durar más de 0 segundos y como máximo 2 horas.');
    const durationError = recordedNarrationDurationError(duration, videoDuration);
    if (durationError) throw new Error(durationError);
    valid = true;
    return { path: rel(wave), name, duration };
  } finally {
    fs.rmSync(source, { force: true });
    if (!valid) fs.rmSync(wave, { force: true });
  }
}
