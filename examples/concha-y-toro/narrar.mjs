#!/usr/bin/env node
/**
 * Narra un relato palabra por palabra y lo guarda como un solo MP3.
 *
 * Usa el mismo motor de voz local que el resto de la aplicación
 * (SAPI en Windows o Piper si está configurado en .env), elige la mejor voz en
 * español instalada y no resume ni reescribe nada: cada párrafo del archivo se
 * lee tal cual y entre párrafos queda una pausa breve.
 *
 * Coste cero: no llama a ninguna API externa.
 *
 * Uso, desde la raíz del repositorio:
 *   node examples/concha-y-toro/narrar.mjs
 *   node examples/concha-y-toro/narrar.mjs --texto otro-relato.txt --salida output/relatos/otro
 *   node examples/concha-y-toro/narrar.mjs --pausa 0.9 --velocidad -1
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProvider } from '../../src/providers/tts/index.js';
import { vozDisponible } from '../../src/generation/voice.js';
import { ffmpegRun, probeDuration } from '../../src/lib/ffmpeg.js';
import { PATHS } from '../../src/lib/paths.js';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const valor = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const TEXTO = path.resolve(valor('--texto', path.join(AQUI, 'relato.txt')));
const SALIDA = path.resolve(PATHS.root, valor('--salida', 'output/relatos/concha-y-toro'));
const PAUSA = Math.max(0, Math.min(3, Number(valor('--pausa', 0.7))));
const VELOCIDAD = Number(valor('--velocidad', 0)); // -10..10, 0 = normal

async function main() {
  const texto = fs.readFileSync(TEXTO, 'utf8').replace(/\r\n/g, '\n').trim();
  const parrafos = texto.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const palabras = texto.split(/\s+/).filter(Boolean).length;
  console.log(`Relato: ${path.basename(TEXTO)} · ${parrafos.length} párrafos · ${palabras} palabras`);

  const motor = await resolveProvider('auto');
  if (motor.id === 'none') {
    console.error('\nNo hay motor de voz en este equipo. En Windows se usa la voz del sistema (SAPI);');
    console.error('en otro sistema, instala Piper y define PIPER_PATH y PIPER_MODEL en .env.');
    process.exit(1);
  }
  const voz = await vozDisponible();
  console.log(`Motor: ${motor.id} · voz: ${voz.nombre || '(predeterminada)'}${voz.aviso ? `\n  ! ${voz.aviso}` : ''}`);

  const trabajo = path.join(SALIDA, 'partes');
  fs.mkdirSync(trabajo, { recursive: true });

  const silencio = path.join(trabajo, 'pausa.wav');
  await ffmpegRun(['-f', 'lavfi', '-i', 'anullsrc=r=22050:cl=mono', '-t', String(PAUSA), '-c:a', 'pcm_s16le', silencio]);

  const lista = [];
  for (let i = 0; i < parrafos.length; i++) {
    const crudo = path.join(trabajo, `p${String(i + 1).padStart(3, '0')}-voz.wav`);
    const parte = path.join(trabajo, `p${String(i + 1).padStart(3, '0')}.wav`);
    process.stdout.write(`\r  Narrando párrafo ${i + 1} de ${parrafos.length}…`);
    await motor.synthesize(parrafos[i], crudo, { voice: voz.provider === motor.id ? voz.nombre : '', rate: VELOCIDAD });
    // Todo al mismo formato para poder unir sin saltos.
    await ffmpegRun(['-i', crudo, '-ar', '22050', '-ac', '1', '-c:a', 'pcm_s16le', parte]);
    lista.push(parte);
    if (i < parrafos.length - 1) lista.push(silencio);
  }
  process.stdout.write('\n');

  const indice = path.join(trabajo, 'lista.txt');
  fs.writeFileSync(indice, lista.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');

  const mp3 = path.join(SALIDA, 'relato.mp3');
  await ffmpegRun(['-f', 'concat', '-safe', '0', '-i', indice, '-c:a', 'libmp3lame', '-q:a', '2', mp3]);

  const segundos = await probeDuration(mp3);
  const min = Math.floor(segundos / 60);
  const seg = Math.round(segundos % 60);
  console.log(`\nListo: ${path.relative(PATHS.root, mp3)}`);
  console.log(`Duración medida: ${min} min ${seg} s · ${(fs.statSync(mp3).size / 1e6).toFixed(1)} MB`);
}

main().catch((e) => { console.error(`\nError: ${e.message}`); process.exit(1); });
