#!/usr/bin/env node
/**
 * dialogue-audio.mjs — Audios de diálogos con varias voces (AI Video Maker)
 *
 * Genera, para cada diálogo de un JSON, dos MP3:
 *   <id>_slow.mp3     versión lenta (0,85x) con 1 s de pausa entre turnos
 *   <id>_natural.mp3  versión natural (1x) con 0,45 s de pausa entre turnos
 *
 * Usa el proveedor de voz local de AI Video Maker (Windows SAPI, coste 0).
 * Cada personaje recibe una voz en inglés según su género y un ajuste de
 * tono leve, para que se distingan aunque Windows tenga pocas voces.
 *
 * Uso (desde la carpeta raíz de Ai_video_maker, en Windows):
 *   node tools/dialogue-audio.mjs --data tools/dialogues-bizsoc.json --out output/bizsoc-audio
 *
 * Opciones:
 *   --only LC_BS_U1_D1   genera solo ese diálogo
 *   --list-voices        muestra las voces instaladas y termina
 *   --mock               no usa SAPI: genera tonos de prueba (sirve para probar el montaje)
 *
 * Variables opcionales:
 *   VOICE_FEMALE / VOICE_MALE  nombre exacto de la voz SAPI a usar
 *   FFMPEG_PATH                ruta a ffmpeg (si no, usa ffmpeg-static o ffmpeg del sistema)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SR = 24000;
const SLOW_TEMPO = 0.85;
const PAUSE = { slow: 1.0, natural: 0.45 };
const EDGE = 0.5; // silencio al inicio y al final

// ---------- argumentos ----------
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes(name);
const DATA = opt('--data', 'tools/dialogues-bizsoc.json');
const OUT = opt('--out', 'output/bizsoc-audio');
const ONLY = opt('--only', '');
const MOCK = flag('--mock');

// ---------- ffmpeg ----------
async function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const mod = await import('ffmpeg-static');
    if (mod.default) return mod.default;
  } catch { /* ffmpeg-static no instalado */ }
  return 'ffmpeg';
}
let FFMPEG = 'ffmpeg';

function ff(argv) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-y', ...argv], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`ffmpeg falló (${code}): ${err.slice(-600)}`))));
  });
}

async function durationOf(file) {
  const err = await ff(['-i', file, '-f', 'null', '-']);
  const m = [...err.matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)].pop();
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : 0;
}

// ---------- voz ----------
let sapi = null;
async function loadSapi() {
  const p = path.resolve(process.cwd(), 'src/providers/tts/sapi.js');
  if (!fs.existsSync(p)) throw new Error(`No encuentro ${p}. Ejecuta el script desde la carpeta raíz de Ai_video_maker.`);
  sapi = await import(pathToFileURL(p).href);
  if (!(await sapi.isAvailable())) throw new Error('SAPI no está disponible (requiere Windows con voces instaladas).');
}

async function pickVoices() {
  const voices = await sapi.listVoices();
  const en = voices.filter((v) => /^en-US/i.test(v.language));
  const pool = en.length ? en : voices.filter((v) => /^en/i.test(v.language));
  if (!pool.length) throw new Error('No hay voces en inglés instaladas. Instálalas en Configuración > Hora e idioma > Voz.');
  const byGender = (g) => pool.find((v) => String(v.gender).toLowerCase() === g);
  const female = process.env.VOICE_FEMALE || (byGender('female') || pool[0]).name;
  const male = process.env.VOICE_MALE || (byGender('male') || pool[0]).name;
  return { female, male, all: voices };
}

let tmpCounter = 0;
const tmp = (dir, ext) => path.join(dir, `t${String(++tmpCounter).padStart(4, '0')}.${ext}`);

/** Sintetiza una línea y la deja en WAV mono 24 kHz con el tono del personaje. */
async function renderLine(text, speaker, voices, work) {
  const raw = tmp(work, 'wav');
  if (MOCK) {
    const secs = Math.max(1, text.split(/\s+/).length / 2.6);
    const freq = speaker.gender === 'male' ? 180 : 260;
    await ff(['-f', 'lavfi', '-i', `sine=frequency=${Math.round(freq * speaker.pitch)}:sample_rate=${SR}:duration=${secs.toFixed(2)}`, raw]);
  } else {
    const voice = speaker.gender === 'male' ? voices.male : voices.female;
    await sapi.synthesize(text, raw, { voice, rate: 0 });
  }
  const out = tmp(work, 'wav');
  const p = speaker.pitch || 1;
  const pitch = Math.abs(p - 1) < 0.001
    ? `aresample=${SR}`
    : `aresample=${SR},asetrate=${Math.round(SR * p)},aresample=${SR},atempo=${(1 / p).toFixed(4)}`;
  await ff(['-i', raw, '-af', `${pitch},loudnorm=I=-18:TP=-2:LRA=11,aresample=${SR}`, '-ac', '1', '-ar', String(SR), '-c:a', 'pcm_s16le', out]);
  return out;
}

async function silence(secs, work) {
  const f = tmp(work, 'wav');
  await ff(['-f', 'lavfi', '-i', `anullsrc=r=${SR}:cl=mono`, '-t', secs.toFixed(2), '-c:a', 'pcm_s16le', f]);
  return f;
}

/** Línea dicha por varias personas a la vez («All: ...»). */
async function renderChorus(text, names, speakers, voices, work) {
  const parts = [];
  for (const n of names) parts.push(await renderLine(text, speakers[n], voices, work));
  const out = tmp(work, 'wav');
  const inputs = parts.flatMap((f) => ['-i', f]);
  const delays = parts.map((_, i) => `[${i}:a]adelay=${i * 60}|${i * 60}[a${i}]`).join(';');
  const mix = parts.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${parts.length}:normalize=0,volume=${(1 / Math.sqrt(parts.length)).toFixed(3)}`;
  await ff([...inputs, '-filter_complex', `${delays};${mix}`, '-ac', '1', '-ar', String(SR), '-c:a', 'pcm_s16le', out]);
  return out;
}

async function buildVersion(lineFiles, kind, outFile, work) {
  const tempo = kind === 'slow' ? SLOW_TEMPO : 1;
  const seq = [];
  const edge = await silence(EDGE, work);
  const gap = await silence(PAUSE[kind], work);
  seq.push(edge);
  for (let i = 0; i < lineFiles.length; i++) {
    let f = lineFiles[i];
    if (tempo !== 1) {
      const s = tmp(work, 'wav');
      await ff(['-i', f, '-af', `atempo=${tempo}`, '-c:a', 'pcm_s16le', s]);
      f = s;
    }
    seq.push(f);
    if (i < lineFiles.length - 1) seq.push(gap);
  }
  seq.push(edge);
  const list = tmp(work, 'txt');
  fs.writeFileSync(list, seq.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  await ff(['-f', 'concat', '-safe', '0', '-i', list, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', outFile]);
}

// ---------- principal ----------
async function main() {
  FFMPEG = await resolveFfmpeg();
  let voices = { female: 'mock-female', male: 'mock-male' };
  if (!MOCK) {
    await loadSapi();
    if (flag('--list-voices')) {
      const all = await sapi.listVoices();
      console.log(all.map((v) => `${v.name} | ${v.language} | ${v.gender}`).join('\n') || 'No hay voces instaladas.');
      return;
    }
    voices = await pickVoices();
  }
  console.log(`Voz femenina: ${voices.female}\nVoz masculina: ${voices.male}${MOCK ? '  (modo --mock: tonos de prueba)' : ''}`);

  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const list = data.dialogues.filter((d) => !ONLY || d.id === ONLY);
  if (!list.length) throw new Error(`No hay diálogos que coincidan con --only ${ONLY}`);
  fs.mkdirSync(OUT, { recursive: true });

  const manifest = [];
  for (const d of list) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `avm_dlg_${d.id}_`));
    try {
      const lineFiles = [];
      for (const [who, text] of d.lines) {
        if (who.startsWith('ALL:')) {
          const names = who.slice(4).split(',').map((s) => s.trim());
          lineFiles.push(await renderChorus(text, names, data.speakers, voices, work));
        } else {
          const sp = data.speakers[who];
          if (!sp) throw new Error(`Personaje sin definir en "speakers": ${who}`);
          lineFiles.push(await renderLine(text, sp, voices, work));
        }
      }
      for (const kind of ['slow', 'natural']) {
        const outFile = path.join(OUT, `${d.id}_${kind}.mp3`);
        await buildVersion(lineFiles, kind, outFile, work);
        const secs = await durationOf(outFile);
        const kb = Math.round(fs.statSync(outFile).size / 1024);
        manifest.push({ id: d.id, title: d.title, version: kind, file: path.basename(outFile), seconds: +secs.toFixed(1), kb });
        console.log(`OK  ${path.basename(outFile)}  ${secs.toFixed(1)} s  ${kb} KB`);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ generated: new Date().toISOString(), mock: MOCK, voices: { female: voices.female, male: voices.male }, files: manifest }, null, 2));
  console.log(`\nListo: ${manifest.length} archivos en ${OUT} (detalle en manifest.json).`);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
