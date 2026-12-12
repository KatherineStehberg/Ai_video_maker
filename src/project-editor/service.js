/**
 * SERVICIO DEL EDITOR VISUAL
 *
 * Es una capa DELGADA sobre lo que ya existe: `core/project.js` guarda,
 * `core/pipeline.js` produce, `core/renderer.js` monta y `core/subtitles.js`
 * subtitula. Aqui no se reimplementa ninguna de esas cosas.
 *
 * Lo que si aporta:
 *   1. DATOS DERIVADOS que la interfaz necesita y el JSON no trae: el segundo
 *      en que empieza cada escena, el estado de su recurso visual, si tiene voz
 *      o rotulo, y las pistas de la linea de tiempo.
 *   2. UNA SOLA PUERTA para guardar, que ademas invalida lo que deja de ser
 *      valido al editar (la aprobacion del guion y el MP4 anterior).
 *   3. Operaciones largas (regenerar una escena, exportar) como trabajos en
 *      segundo plano, con el mismo patron que el estudio.
 *
 * FUNCIONA CON CUALQUIER PROYECTO. Los creados desde el Estudio traen bloque
 * `studio`; los creados desde un prompt, no. El editor abre los dos.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeProject, makeScene, validateProject, totalDuration, STATUS } from '../core/project.js';
import { runPipeline } from '../core/pipeline.js';
import { buildExportPackage } from '../core/export.js';
import { loadBrand, listBrands } from '../core/brands.js';
import { listTemplates } from '../templates/index.js';
import { ASPECTS } from '../config.js';
import { abs, rel, workDir } from '../lib/paths.js';
import { xfadeDisponibles } from '../lib/ffmpeg.js';
import { filtrarDisponibles, normalizarTransicion, CATEGORIAS as CATEGORIAS_TRANSICION, DURACION as DURACION_TRANSICION } from './transitions.js';
import { normalizarEfecto, VOLUMEN, EFECTO_MAX_SEGUNDOS } from './audio.js';
import { lineaDeTiempo } from './timeline.js';
import { busquedaDeEscena } from '../core/keywords.js';
import { assetKind, resolveSafeAsset } from '../core/asset-manager.js';
import { buildCues, verifyCaptionCoverage } from '../core/subtitles.js';
import { captionStyleOptions, normalizeCaptionStyle, captionMetrics } from '../core/captions-style.js';
import {
  normalizeOnScreenStyle, POSICIONES_DESTACADO, ANIMACIONES_DESTACADO,
  TAMANOS_DESTACADO, FONDOS_DESTACADO, PALABRAS_DESTACADO, resumenDestacados,
} from '../core/on-screen-text.js';
import { catalog as ttsCatalog, getProvider } from '../providers/tts/index.js';
import { LANGUAGES } from '../core/lang.js';
import { getStorage } from './storage.js';
import { wanConfig } from '../providers/video-generation/wan.js';
import { peaks } from './waveform.js';
import { guardarGrabacion } from './recording.js';
import { creditoDeImagen, creditoDeMusica, creditoDeSfx, imagenesDisponibles } from './media-library.js';
import { logger } from '../lib/logger.js';

const log = logger('editor');

/**
 * TRANSICIONES REALES.
 *
 * El catalogo esta en `transitions.js`, pero cual de ellas se puede ofrecer lo
 * decide EL BINARIO: se le pregunta a este FFmpeg que sabe hacer `xfade`. Lo
 * que no soporte se devuelve deshabilitado y etiquetado «Próximamente», nunca
 * sustituido por otro efecto parecido.
 *
 * Se consulta una vez por proceso: el binario no cambia en caliente.
 */
let _transiciones = null;
export async function catalogoTransiciones() {
  if (_transiciones) return _transiciones;
  let soportadas = [];
  try {
    soportadas = await xfadeDisponibles();
  } catch (e) {
    log.warn(`No se pudo preguntar a FFmpeg por las transiciones: ${e.message}`);
  }
  _transiciones = filtrarDisponibles(soportadas).map(t => ({
    id: t.id,
    label: t.label,
    categoria: t.categoria,
    descripcion: t.descripcion,
    disponible: t.disponible,
    etiqueta: t.disponible ? null : 'Próximamente',
    motivo: t.motivo,
  }));
  return _transiciones;
}

/** Duraciones admitidas por una transicion, para que la interfaz las respete. */
export const DURACION_TRANSICIONES = DURACION_TRANSICION;

/** Efectos de movimiento sobre imagen fija que el renderer implementa. */
export const MOVIMIENTOS_REALES = [
  { id: 'none', label: 'Sin movimiento' },
  { id: 'in', label: 'Acercar' },
  { id: 'out', label: 'Alejar' },
  { id: 'auto', label: 'Alternar automáticamente' },
];

const activos = new Map();

const idValido = id => typeof id === 'string' && /^vid_[a-zA-Z0-9_-]+$/.test(id);

/** Bloque de estado propio del editor, creado la primera vez que hace falta. */
function bloqueEditor(p) {
  if (!p.editor) {
    p.editor = {
      version: 1,
      revision: 1,
      // Revision que produjo el MP4 actual. Si no coincide con `revision`, lo
      // exportado es anterior a los cambios y hay que volver a exportar.
      exportedRevision: p.outputPath ? 1 : null,
      savedAt: p.updatedAt || null,
      job: null,
    };
  }
  return p.editor;
}

export async function cargarProyecto(id) {
  if (!idValido(id)) throw new Error('Identificador de proyecto inválido');
  const p = await getStorage().load(id);
  if (!p) throw new Error('Proyecto no encontrado');
  bloqueEditor(p);
  // Un trabajo marcado como en curso sin proceso detras es un reinicio del
  // servidor: se declara interrumpido en vez de dejarlo girando para siempre.
  if (p.editor.job?.status === 'running' && !activos.has(id)) {
    p.editor.job = { ...p.editor.job, status: 'interrupted', error: 'El servidor se reinició durante la operación.' };
  }
  return p;
}

/** Estado del recurso visual de una escena, mirando el disco de verdad. */
function estadoRecurso(scene) {
  if (!scene.assetPath) {
    return { estado: 'falta', etiqueta: 'Sin imagen', kind: null, url: null, path: null };
  }
  const file = resolveSafeAsset(scene.assetPath);
  if (!file || !fs.existsSync(file)) {
    return { estado: 'error', etiqueta: 'El archivo ya no está', kind: null, url: null, path: scene.assetPath };
  }
  const kind = assetKind(file);
  const proveedor = scene.assetProvider || null;
  // `placeholder` es el fondo de marca generado con FFmpeg: sirve, pero no es
  // una imagen del tema. Se declara como tal para que se pueda reemplazar.
  const esFallback = proveedor === 'placeholder' || proveedor === 'local';
  return {
    estado: esFallback ? 'fallback' : 'listo',
    etiqueta: esFallback ? 'Fondo de marca (sustituible)' : 'Listo',
    kind,
    proveedor,
    // Autor, licencia y origen cuando la imagen viene de un banco.
    credito: scene.assetCredit || null,
    path: scene.assetPath,
    url: `/file?path=${encodeURIComponent(scene.assetPath)}`,
  };
}

/**
 * Todo lo que la interfaz necesita para dibujarse, calculado en el backend.
 *
 * Se calcula aqui y no en el navegador para que el editor y el render partan
 * exactamente de los mismos numeros (tiempos de escena, metrica de subtitulos,
 * cobertura). Si cada uno los calculase por su cuenta acabarian discrepando.
 */
export function derivar(p) {
  const dims = ASPECTS[p.aspectRatio] || ASPECTS['9:16'];
  const metrica = captionMetrics(dims.width, dims.height, p.captions?.style || {});
  const subsActivos = p.captions?.enabled !== false;
  const grabacion = p.voice?.recording;

  // Una escena excluida NO ocupa tiempo: el render, los subtitulos y la pista
  // de voz la saltan, y la linea de tiempo tiene que decir lo mismo. Antes su
  // duracion se sumaba igual, y a partir de ella la vista previa y el audio
  // quedaban desplazados respecto al MP4.
  // Para sugerir que buscar hace falta ver el guion entero: lo que se repite en
  // todas las escenas no describe a ninguna.
  const textos = (p.scenes || []).map(s => s.text || '');
  let t = 0;
  const escenas = (p.scenes || []).map((s, i) => {
    const start = t;
    const dur = Number(s.duration) || 0;
    if (!s.excluida) t += dur;
    const recurso = estadoRecurso(s);
    const vozArchivo = !grabacion && s.narrationPath && fs.existsSync(abs(s.narrationPath)) ? s.narrationPath : null;
    const cues = subsActivos ? buildCues({ ...p, scenes: [s] }, { width: dims.width, height: dims.height }) : [];
    return {
      index: i,
      id: s.id,
      numero: i + 1,
      start: Number(start.toFixed(3)),
      end: Number((start + (s.excluida ? 0 : dur)).toFixed(3)),
      duration: Number(dur.toFixed(3)),
      text: s.text || '',
      caption: s.caption,
      visualPrompt: s.visualPrompt || '',
      visualWarning: s.visualWarning || null,
      // Que buscaria el editor para ESTA escena. Se ofrece, no se aplica: el
      // campo sigue siendo de la usuaria.
      visualPromptSugerido: busquedaDeEscena(s.text || '', {
        contexto: textos.filter((_, j) => j !== i),
        tema: p.title || '',
      }),
      // Contrato completo { type, duration, enabled }: la interfaz necesita la
      // duracion, no solo el nombre del efecto.
      transition: normalizarTransicion(s.transition),
      kenBurns: s.kenBurns || 'none',
      excluida: Boolean(s.excluida),
      recurso,
      // Indicadores de la tarjeta de escena.
      tieneNarracion: Boolean(vozArchivo),
      // Voz de ESTA escena, para que la vista previa la reproduzca. Se usa el
      // WAV por escena y no la pista montada (narration.wav) porque esta solo
      // se rehace al exportar: tras excluir o reordenar, quedaria desfasada.
      narracion: vozArchivo ? { url: `/file?path=${encodeURIComponent(vozArchivo)}`, path: vozArchivo } : null,
      tieneSubtitulos: cues.length > 0,
      cues: cues.length,
      captionCues: subsActivos ? cues : null,
      tieneTextoDestacado: Boolean(s.showOnScreenText && String(s.onScreenTitle || '').trim()),
      faltaRecurso: recurso.estado === 'falta' || recurso.estado === 'error',
      // Texto destacado, completo, para el panel Texto.
      showOnScreenText: Boolean(s.showOnScreenText),
      onScreenTitle: s.onScreenTitle || '',
      onScreenPosition: s.onScreenPosition || 'upper-third',
      onScreenStyle: normalizeOnScreenStyle(s.onScreenStyle),
      onScreenAnimation: s.onScreenAnimation || 'fade',
      onScreenTextManual: Boolean(s.onScreenTextManual),
    };
  });

  const cobertura = subsActivos ? verifyCaptionCoverage(p, { width: dims.width, height: dims.height }) : null;
  const destacados = resumenDestacados(p.scenes || []);
  const validacion = validateProject(p);

  // Pistas de la linea de tiempo. Solo se declara la que tiene contenido real.
  const narracionTrack = escenas.filter(e => e.tieneNarracion);
  // La pista de musica se muestra si hay una elegida, aunque este silenciada:
  // asi se ve que existe y en que estado esta. Que suene lo decide `activa`.
  const musica = Boolean(p.music?.path && fs.existsSync(abs(p.music.path)));

  const salida = p.outputs?.[p.aspectRatio] || p.outputPath || null;
  const salidaExiste = Boolean(salida && fs.existsSync(abs(salida)));
  const ed = bloqueEditor(p);

  return {
    duracion: Number(totalDuration(p).toFixed(3)),
    dimensiones: dims,
    escenas,
    subtitulos: {
      activos: subsActivos,
      burnIn: p.captions?.burnIn !== false,
      metrica: {
        fontSize: metrica.fontSize,
        marginV: metrica.marginV,
        marginH: metrica.marginH,
        maxCharsPerLine: metrica.maxCharsPerLine,
        maxLines: metrica.maxLines,
        outlineWidth: metrica.outlineWidth,
        safeBottom: metrica.safeBottom,
        safeTop: metrica.safeTop,
        blockHeight: metrica.blockHeight,
      },
      cobertura: cobertura ? {
        ok: cobertura.ok,
        porcentaje: Number((cobertura.cobertura * 100).toFixed(1)),
        problemas: cobertura.problemas,
        cuesRapidos: cobertura.cuesRapidos.length,
      } : null,
      archivo: p.captions?.file || null,
    },
    textoDestacado: destacados,
    audio: resumenAudio(p, escenas, musica),
    // Bloques de transicion y pistas de musica y efectos, ya situados en el
    // tiempo. La interfaz los pinta; no los recalcula.
    linea: lineaDeTiempo(p, {
      // Basta con una escena con voz para saber que habra narracion; la pista
      // montada solo existe al exportar.
      narracion: grabacion || (narracionTrack.length ? { path: narracionTrack[0].narracion.path } : null),
      existe: f => fs.existsSync(abs(f)),
    }),
    pistas: {
      textoDestacado: escenas.filter(e => e.tieneTextoDestacado).length,
      subtitulos: escenas.reduce((a, e) => a + e.cues, 0),
      narracion: grabacion ? 1 : narracionTrack.length,
      visual: escenas.filter(e => !e.faltaRecurso).length,
      musica: musica ? 1 : 0,
    },
    salida: salidaExiste ? {
      path: salida,
      url: `/file?path=${encodeURIComponent(salida)}`,
      // El MP4 es de esta revision o de una anterior. Es lo que separa
      // «vista previa aproximada» de «render definitivo».
      alDia: ed.exportedRevision === ed.revision,
      bytes: fs.statSync(abs(salida)).size,
    } : null,
    validacion: { ok: validacion.ok, errores: validacion.errors, avisos: validacion.warnings },
    revision: ed.revision,
    exportedRevision: ed.exportedRevision,
    job: ed.job,
  };
}

/**
 * Que va a sonar, y si no suena nada, por que.
 *
 * Es lo que la interfaz ensena junto al reproductor. Distingue cuatro casos
 * que desde fuera se oyen igual (silencio) pero tienen arreglo distinto: no se
 * ha generado voz, la voz esta silenciada, el volumen esta a 0, o hay voz.
 */
export function resumenAudio(p, escenas, hayMusica) {
  const activas = escenas.filter(e => !e.excluida);
  const conVoz = activas.filter(e => e.narracion).length;
  const grabacion = p.voice?.recording;
  const hayVoz = Boolean(grabacion || conVoz);
  const vozActiva = p.voice?.enabled !== false;
  const ganancia = Number(p.voice?.gain ?? 1);
  const musica = hayMusica
    ? { url: `/file?path=${encodeURIComponent(p.music.path)}`, volumen: Number(p.music.volume ?? 0.12), activa: Boolean(p.music.enabled),
      titulo: p.music.credit?.titulo || path.basename(p.music.path), credito: p.music.credit || null }
    : null;

  let aviso = null;
  if (!hayVoz && !musica) aviso = 'Este proyecto no tiene audio: ni narración ni música.';
  else if (hayVoz && !vozActiva) aviso = 'La narración está silenciada: el video se exportará sin voz.';
  else if (hayVoz && ganancia <= 0) aviso = 'El volumen de la narración está al 0 %: se exportará en silencio.';
  else if (conVoz < activas.length && conVoz > 0) aviso = `Hay ${activas.length - conVoz} escenas sin voz generada: en ellas no sonará nada.`;

  return {
    narracion: { escenasConVoz: conVoz, escenas: activas.length, activa: vozActiva, ganancia, grabada: Boolean(grabacion) },
    musica,
    // En el MP4 habra pista de audio si suena algo: voz activa con archivo,
    // o musica activa. Es la misma regla que aplica el renderer.
    exportaraAudio: Boolean((vozActiva && hayVoz) || musica?.activa),
    aviso,
  };
}

/** Vista completa que consume el editor. */
export async function vistaEditor(id) {
  const p = await cargarProyecto(id);
  return { proyecto: publico(p), derivado: derivar(p) };
}

/** El proyecto sin rutas absolutas ni nada que no deba viajar al navegador. */
export function publico(p) {
  return {
    id: p.id,
    title: p.title,
    language: p.language,
    brand: p.brand,
    template: p.template,
    language: p.language,
    visualMode: p.visualMode || 'prefer-video',
    aspectRatio: p.aspectRatio,
    exportFormats: p.exportFormats,
    status: p.status,
    captions: p.captions,
    voice: { settings: p.voice?.settings || {}, model: p.voice?.model || '', provider: p.voice?.provider, name: p.voice?.name, enabled: p.voice?.enabled !== false, gain: p.voice?.gain ?? 1, rate: p.voice?.rate ?? 0, en: p.voice?.en || '', es: p.voice?.es || '',
      recording: p.voice?.recording ? { name: p.voice.recording.name, duration: p.voice.recording.duration, url: `/file?path=${encodeURIComponent(p.voice.recording.path)}` } : null },
    music: {
      enabled: Boolean(p.music?.enabled), path: p.music?.path || null,
      volume: p.music?.volume ?? 0.12, loop: p.music?.loop !== false, credit: p.music?.credit || null,
    },
    // Efectos elegidos por la usuaria, con su credito. Nunca hay ninguno que
    // no haya puesto ella.
    sfx: Array.isArray(p.sfx) ? p.sfx : [],
    originalAudio: p.originalAudio || { path: null, enabled: false, volume: 0.8, start: 0 },
    assets: { logo: p.assets?.logo || null },
    cta: p.cta || '',
    outputs: p.outputs || {},
    editor: p.editor,
    // `studio` solo se anuncia como bandera: el editor no lo usa, pero saber si
    // existe explica por que un proyecto pide aprobacion de guion y otro no.
    tieneEstudio: Boolean(p.studio),
    updatedAt: p.updatedAt,
    createdAt: p.createdAt,
  };
}

/** Proyectos que el editor puede abrir, con lo justo para la lista. */
export async function listar() {
  const items = await getStorage().list();
  return items.map(p => ({
    ...p,
    url: `/project-editor.html?id=${encodeURIComponent(p.id)}`,
  }));
}

/** Opciones reales que la interfaz puede ofrecer. Nada inventado. */
export async function capacidades() {
  const tts = await ttsCatalog();
  return {
    wan: wanConfig(),
    aspects: ASPECTS,
    brands: listBrands(),
    templates: listTemplates(),
    languages: LANGUAGES,
    voices: tts.voices,
    voiceErrors: tts.errors,
    voiceModels: tts.models,
    voiceProviders: tts.providers,
    elevenLabsConfigured: Boolean(tts.providers.elevenlabs?.available),
    elevenLabsModel: tts.elevenLabsModel,
    elevenLabsVoiceSettings: tts.elevenLabsVoiceSettings,
    captionStyle: captionStyleOptions(),
    onScreen: {
      positions: POSICIONES_DESTACADO,
      animations: ANIMACIONES_DESTACADO,
      sizes: TAMANOS_DESTACADO,
      backgrounds: FONDOS_DESTACADO,
      maxWords: PALABRAS_DESTACADO.max,
    },
    transiciones: await catalogoTransiciones(),
    categoriasTransicion: CATEGORIAS_TRANSICION,
    duracionTransicion: DURACION_TRANSICION,
    volumen: VOLUMEN,
    movimientos: MOVIMIENTOS_REALES,
    almacenamiento: getStorage().describe?.() ?? { id: getStorage().id },
    // Solo un booleano: si hay banco de imagenes. Nunca la clave ni su largo.
    biblioteca: { videos: imagenesDisponibles(), imagenes: imagenesDisponibles(), proveedorImagenes: 'Pexels', musica: 'local', efectos: 'local' },
    // Lo que TODAVIA no existe, declarado para que la interfaz lo deshabilite
    // en vez de fingirlo.
    pendiente: {
      publicar: 'No hay ninguna integración de publicación conectada.',
      arrastrarClips: 'Mover un clip en la línea de tiempo todavía no se puede guardar.',
      dividirEscena: 'Dividir una escena todavía no se puede guardar.',
      efectos: 'No hay pista de efectos de sonido.',
    },
  };
}

/**
 * Numero acotado. Un valor vacio (`''`, `null`, espacios) NO es 0: es «no
 * me han dado nada» y se queda el valor por defecto. `Number('')` vale 0, y
 * sin esta comprobacion un control de volumen vacio silenciaba la voz.
 */
const num = (v, min, max, porDefecto) => {
  if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return porDefecto;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : porDefecto;
};

/**
 * Guarda los cambios del editor.
 *
 * Es la UNICA puerta de escritura, y por eso aqui se invalida lo que una
 * edicion deja obsoleto:
 *   - la aprobacion del guion del estudio, si la habia;
 *   - el MP4 exportado, que pasa a ser de una revision anterior.
 * Nada de eso se borra: se marca, y la interfaz lo dice.
 */
export async function guardar(id, patch = {}) {
  const p = await cargarProyecto(id);
  if (activos.has(id)) throw new Error('Hay una operación en curso sobre este proyecto; espera a que termine.');
  const narrationSettings = () => JSON.stringify({
    language: p.language,
    provider: p.voice?.provider,
    name: p.voice?.name,
    model: p.voice?.model,
    settings: p.voice?.settings,
    rate: p.voice?.rate,
    en: p.voice?.en,
    es: p.voice?.es,
  });
  const previousNarrationSettings = narrationSettings();

  const ed = bloqueEditor(p);
  if (patch.revision !== undefined && Number(patch.revision) !== ed.revision) {
    throw new Error('El proyecto cambió en otra pestaña. Recarga antes de guardar.');
  }

  if (patch.title !== undefined) {
    const t = String(patch.title).trim().slice(0, 120);
    if (!t) throw new Error('El proyecto necesita un nombre.');
    p.title = t;
  }
  if (patch.aspectRatio !== undefined) {
    if (!ASPECTS[patch.aspectRatio]) throw new Error(`Formato no admitido: ${patch.aspectRatio}`);
    p.aspectRatio = patch.aspectRatio;
    p.exportFormats = [patch.aspectRatio];
  }
  if (patch.brand !== undefined) {
    if (!listBrands().some(b => b.id === patch.brand)) throw new Error('Marca no encontrada.');
    p.brand = patch.brand;
  }
  if (patch.cta !== undefined) p.cta = String(patch.cta).slice(0, 200);

  // ---- SUBTITULOS ----
  if (patch.captions) {
    const c = patch.captions;
    p.captions = {
      ...p.captions,
      ...(c.enabled !== undefined ? { enabled: Boolean(c.enabled), burnIn: Boolean(c.enabled) && c.burnIn !== false } : {}),
      ...(c.style !== undefined ? { style: normalizeCaptionStyle(c.style, p.captions?.style) } : {}),
      ...(c.maxCharsPerLine !== undefined
        ? { maxCharsPerLine: c.maxCharsPerLine === null ? null : num(c.maxCharsPerLine, 10, 80, null) }
        : {}),
    };
  }

  if (patch.language !== undefined) {
    if (!LANGUAGES.includes(patch.language)) throw new Error('Idioma de narración inválido.');
    p.language = patch.language;
  }
  if (patch.visualMode !== undefined) {
    if (!['images', 'prefer-video', 'video-only', 'wan'].includes(patch.visualMode)) throw new Error('Modo visual inválido.');
    p.visualMode = patch.visualMode;
  }
  // ---- AUDIO ----
  if (patch.voice) {
    if (patch.voice.provider !== undefined && patch.voice.provider !== 'auto' && !getProvider(patch.voice.provider)) throw new Error('Proveedor de voz inválido.');
    p.voice = {
      ...p.voice,
      ...(patch.voice.model !== undefined ? { model: String(patch.voice.model).slice(0, 120) } : {}),
      ...(patch.voice.provider !== undefined ? { provider: patch.voice.provider } : {}),
      ...(patch.voice.name !== undefined ? { name: String(patch.voice.name).slice(0, 160) } : {}),
      ...(patch.voice.en !== undefined ? { en: String(patch.voice.en).slice(0, 160) } : {}),
      ...(patch.voice.es !== undefined ? { es: String(patch.voice.es).slice(0, 160) } : {}),
      ...(patch.voice.rate !== undefined ? { rate: num(patch.voice.rate, -10, 10, 0) } : {}),
      ...(patch.voice.settings !== undefined ? {
        settings: {
          ...p.voice.settings,
          ...(patch.voice.settings.stability !== undefined ? { stability: num(patch.voice.settings.stability, 0, 1, 0.42) } : {}),
          ...(patch.voice.settings.similarityBoost !== undefined ? { similarityBoost: num(patch.voice.settings.similarityBoost, 0, 1, 0.75) } : {}),
          ...(patch.voice.settings.style !== undefined ? { style: num(patch.voice.settings.style, 0, 1, 0.25) } : {}),
          ...(patch.voice.settings.speed !== undefined ? { speed: num(patch.voice.settings.speed, 0.7, 1.2, 0.92) } : {}),
          ...(patch.voice.settings.useSpeakerBoost !== undefined ? { useSpeakerBoost: Boolean(patch.voice.settings.useSpeakerBoost) } : {}),
        },
      } : {}),
      ...(patch.voice.enabled !== undefined ? { enabled: Boolean(patch.voice.enabled) } : {}),
      ...(patch.voice.recording === null ? { recording: null } : {}),
      // Ganancia de MEZCLA, no de sintesis: se aplica al montar el audio, asi
      // que cambia el volumen sin tener que regenerar la voz.
      ...(patch.voice.gain !== undefined ? { gain: num(patch.voice.gain, 0, 2, 1) } : {}),
    };
  }
  if (patch.music) {
    const m = patch.music;
    // Solo musica con licencia declarada (biblioteca) o archivo propio con la
    // declaracion de autorizacion. `creditoDeMusica` lanza en cualquier otro
    // caso, incluida una ruta fuera de las carpetas permitidas.
    const credito = m.path ? creditoDeMusica(m.path) : null;
    p.music = {
      ...p.music,
      ...(m.path !== undefined ? { path: m.path || null, enabled: Boolean(m.path) && m.enabled !== false, credit: credito } : {}),
      ...(m.enabled !== undefined && m.path === undefined ? { enabled: Boolean(m.enabled) && Boolean(p.music?.path) } : {}),
      ...(m.volume !== undefined ? { volume: num(m.volume, VOLUMEN.min, VOLUMEN.max, 0.12) } : {}),
      // Con el bucle apagado la musica suena una vez y luego hay silencio.
      ...(m.loop !== undefined ? { loop: Boolean(m.loop) } : {}),
    };
  }

  // ---- EFECTOS DE SONIDO ----
  // La lista llega ENTERA: es la forma mas simple de admitir anadir, quitar,
  // reordenar y silenciar sin inventar un protocolo de operaciones.
  if (patch.sfx !== undefined) {
    if (!Array.isArray(patch.sfx)) throw new Error('`sfx` debe ser una lista.');
    if (patch.sfx.length > 60) throw new Error('Demasiados efectos de sonido (máximo 60).');
    const escenas = new Set(p.scenes.map(x => x.id));
    p.sfx = patch.sfx.map((e) => {
      // Mismo criterio que la musica: el credito se lee de la ficha en disco,
      // nunca del navegador, y un efecto sin licencia declarada no se acepta.
      const credito = creditoDeSfx(e.path);
      if (e.sceneId && !escenas.has(e.sceneId)) throw new Error(`La escena ${e.sceneId} no existe en este proyecto.`);
      if (e.duration !== undefined && e.duration !== null) {
        const d = Number(e.duration);
        if (!Number.isFinite(d) || d <= 0 || d > EFECTO_MAX_SEGUNDOS) {
          throw new Error(`Duración de efecto no válida: debe estar entre 0 y ${EFECTO_MAX_SEGUNDOS} s.`);
        }
      }
      return normalizarEfecto({ ...e, credit: credito, titulo: credito.titulo });
    });
  }

  // ---- AUDIO ORIGINAL del video subido ----
  if (patch.originalAudio) {
    const o = patch.originalAudio;
    p.originalAudio = {
      ...p.originalAudio,
      ...(o.enabled !== undefined ? { enabled: Boolean(o.enabled) && Boolean(p.originalAudio?.path) } : {}),
      ...(o.volume !== undefined ? { volume: num(o.volume, VOLUMEN.min, VOLUMEN.max, 0.8) } : {}),
    };
  }

  // ---- ESCENAS ----
  if (patch.scenes) {
    if (!Array.isArray(patch.scenes)) throw new Error('`scenes` debe ser una lista.');
    const previas = new Map(p.scenes.map(s => [s.id, s]));
    for (const cambio of patch.scenes) {
      const vieja = previas.get(cambio.id);
      if (!vieja) throw new Error(`La escena ${cambio.id} no existe en este proyecto.`);

      if (cambio.text !== undefined) {
        const texto = String(cambio.text).trim();
        if (!texto) throw new Error(`La escena ${vieja.id} se quedaría sin narración.`);
        const nextText = texto.slice(0, 4000);
        if (nextText !== vieja.text) {
          vieja.text = nextText;
          vieja.narrationPath = null;
          vieja.narrationKey = null;
          vieja.narrationText = null;
          vieja.narrationVoices = [];
          vieja.narrationLangs = [];
          vieja.captionTimings = null;
          vieja.captionTimingText = null;
        }
      }
      if (cambio.caption !== undefined) vieja.caption = cambio.caption === null ? null : String(cambio.caption).slice(0, 4000);
      if (cambio.visualPrompt !== undefined) vieja.visualPrompt = String(cambio.visualPrompt).slice(0, 300);
      if (cambio.duration !== undefined) vieja.duration = num(cambio.duration, 0.5, 300, vieja.duration);
      if (cambio.excluida !== undefined) vieja.excluida = Boolean(cambio.excluida);
      if (cambio.transition !== undefined) {
        const catalogo = await catalogoTransiciones();
        // Se comprueba el tipo PEDIDO, no el normalizado: `normalizarTransicion`
        // convierte lo desconocido en 'none', asi que un nombre inventado se
        // guardaria como «sin transición» en vez de dar error.
        const pedido = typeof cambio.transition === 'string' ? cambio.transition : cambio.transition?.type;
        if (pedido !== undefined && pedido !== null && !catalogo.some(x => x.id === pedido)) {
          throw new Error('Transición no soportada.');
        }
        const t = normalizarTransicion(cambio.transition);
        const ficha = catalogo.find(x => x.id === t.type);
        if (!ficha || !ficha.disponible) throw new Error('Transición no soportada.');
        // La duracion se valida ANTES de normalizar: `normalizarTransicion`
        // acota en silencio, y aqui hay que avisar de que el valor no servia.
        const pedida = cambio.transition?.duration;
        if (t.type !== 'none' && pedida !== undefined && pedida !== null) {
          const d = Number(pedida);
          if (!Number.isFinite(d) || d < DURACION_TRANSICION.min || d > DURACION_TRANSICION.max) {
            throw new Error(`Duración de transición no válida: debe estar entre ${DURACION_TRANSICION.min} y ${DURACION_TRANSICION.max} s.`);
          }
        }
        // La primera escena no entra desde ninguna otra.
        if (t.type !== 'none' && p.scenes[0]?.id === vieja.id) {
          throw new Error('La primera escena no puede llevar transición de entrada.');
        }
        vieja.transition = t;
      }
      if (cambio.kenBurns !== undefined) {
        if (!MOVIMIENTOS_REALES.some(x => x.id === cambio.kenBurns)) throw new Error('Movimiento no soportado.');
        vieja.kenBurns = cambio.kenBurns;
      }
      if (cambio.assetPath !== undefined) {
        if (cambio.assetPath) {
          const file = resolveSafeAsset(cambio.assetPath);
          if (!file || !fs.existsSync(file)) throw new Error('El recurso indicado no existe.');
          vieja.assetPath = cambio.assetPath;
          vieja.assetKind = assetKind(file);
          vieja.visualWarning = null;
          // El credito se lee de la ficha que hay junto al archivo en disco:
          // si viniera del navegador, cualquiera podria atribuir una foto a
          // quien quisiera.
          const credito = creditoDeImagen(cambio.assetPath);
          vieja.assetCredit = credito;
          vieja.assetProvider = credito?.proveedor || 'manual';
        } else {
          vieja.assetPath = null;
          vieja.assetProvider = null;
          vieja.assetCredit = null;
        }
      }
      // Texto destacado: los cinco campos.
      if (cambio.onScreenTitle !== undefined) {
        const nuevo = String(cambio.onScreenTitle).slice(0, 100);
        if (nuevo !== vieja.onScreenTitle) vieja.onScreenTextManual = true;
        vieja.onScreenTitle = nuevo;
      }
      if (cambio.showOnScreenText !== undefined) vieja.showOnScreenText = Boolean(cambio.showOnScreenText);
      if (cambio.onScreenPosition !== undefined) {
        if (!POSICIONES_DESTACADO.includes(cambio.onScreenPosition)) throw new Error('Posición de rótulo no soportada.');
        vieja.onScreenPosition = cambio.onScreenPosition;
      }
      if (cambio.onScreenAnimation !== undefined) {
        if (!ANIMACIONES_DESTACADO.includes(cambio.onScreenAnimation)) throw new Error('Animación de rótulo no soportada.');
        vieja.onScreenAnimation = cambio.onScreenAnimation;
      }
      if (cambio.onScreenStyle !== undefined) vieja.onScreenStyle = normalizeOnScreenStyle(cambio.onScreenStyle, vieja.onScreenStyle);
    }
    // `makeScene` vuelve a normalizar (rotulo acortado, valores validos).
    p.scenes = p.scenes.map(s => makeScene(s));
  }

  if (narrationSettings() !== previousNarrationSettings) {
    for (const scene of p.scenes) {
      scene.narrationPath = null;
      scene.narrationKey = null;
      scene.narrationText = null;
      scene.narrationVoices = [];
      scene.narrationLangs = [];
      scene.captionTimings = null;
      scene.captionTimingText = null;
    }
  }

  // Editar invalida la aprobacion previa y deja el MP4 anterior como viejo.
  if (p.studio && p.studio.approvedScriptHash) p.studio.approvedScriptHash = null;
  ed.revision += 1;
  ed.savedAt = new Date().toISOString();
  if (p.status === STATUS.COMPLETED) p.status = STATUS.DRAFT;

  await getStorage().save(p);
  return { proyecto: publico(p), derivado: derivar(p) };
}

// ------------------------------------------------------------- TRABAJOS

export async function importarNarracion(id, input, { name, revision }) {
  const p = await cargarProyecto(id);
  if (activos.has(id)) throw new Error('Hay una operación en curso sobre este proyecto.');
  if (Number(revision) !== p.editor.revision) throw new Error('El proyecto cambió en otra pestaña. Recarga antes de importar.');
  activos.set(id, true);
  try {
    const grabacion = await guardarGrabacion(id, input, name, totalDuration(p));
    p.voice = { ...p.voice, enabled: true, recording: grabacion };
    p.editor.revision++;
    p.editor.savedAt = new Date().toISOString();
    if (p.status === STATUS.COMPLETED) p.status = STATUS.DRAFT;
    await getStorage().save(p);
    return { proyecto: publico(p), derivado: derivar(p) };
  } finally {
    activos.delete(id);
  }
}

async function enSegundoPlano(p, accion, tarea) {
  const ed = bloqueEditor(p);
  ed.job = { id: randomUUID(), accion, status: 'running', progress: 0, message: 'Empezando', startedAt: new Date().toISOString() };
  activos.set(p.id, true);
  await getStorage().save(p);

  const progreso = e => {
    ed.job.progress = Math.round(e.pct || 0);
    ed.job.message = e.message || e.step || '';
    getStorage().save(p);
  };

  void (async () => {
    try {
      await tarea(progreso);
      ed.job.status = 'complete';
      ed.job.progress = 100;
      ed.job.message = 'Listo';
    } catch (e) {
      log.error(`${accion} fallo:`, e.message);
      ed.job.status = 'failed';
      ed.job.error = e.message;
    } finally {
      ed.job.finishedAt = new Date().toISOString();
      activos.delete(p.id);
      await getStorage().save(p);
    }
  })();

  return { proyecto: publico(p), derivado: derivar(p) };
}

/**
 * Regenera UNA escena: su imagen, su voz o las dos.
 *
 * El ahorro no es magia: al soltar `assetPath`/`narrationPath` de esa escena,
 * el buscador de imagenes y el TTS la ven pendiente y las demas siguen
 * cacheadas. Volver a montar el video es lo unico que cuesta lo mismo.
 */
export async function regenerarEscena(id, index, { visual = true, voz = true, montar = false } = {}) {
  const p = await cargarProyecto(id);
  if (activos.has(id)) throw new Error('Hay una operación en curso sobre este proyecto.');
  if (voz && p.voice?.recording) throw new Error('Este proyecto usa una narración grabada. Reemplázala en Audio para cambiar la voz.');
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= p.scenes.length) {
    throw new Error(`La escena ${index} no existe: el proyecto tiene ${p.scenes.length}.`);
  }
  const escena = p.scenes[i];
  const previousVisual = { assetPath: escena.assetPath, assetProvider: escena.assetProvider, assetKind: escena.assetKind,
    assetCredit: escena.assetCredit, wanReferencePath: escena.wanReferencePath, wanRevision: escena.wanRevision };
  if (visual) {
    // Reuse the chosen image as the starting frame when animating a scene.
    if (p.visualMode === 'wan' && assetKind(escena.assetPath) === 'image') {
      const reference = resolveSafeAsset(escena.assetPath);
      if (!reference) throw new Error('Imagen de referencia inválida.');
      escena.wanReferencePath = rel(reference);
    }
    if (p.visualMode === 'wan') escena.wanRevision = (escena.wanRevision || 0) + 1;
    escena.assetPath = null; escena.assetProvider = null;
  }
  if (voz) { escena.narrationPath = null; escena.narrationKey = null; }

  const pasos = [];
  if (visual) pasos.push('assets');
  if (voz) pasos.push('narration');
  if (montar) pasos.push('subtitles', 'render');
  if (!pasos.length) throw new Error('No se pidió regenerar nada.');

  return enSegundoPlano(p, `regenerar-escena-${i + 1}`, async (progreso) => {
    try { await runPipeline(p, { steps: pasos, onProgress: progreso, assetsSceneIds: p.visualMode === 'wan' ? [escena.id] : null }); }
    catch (error) {
      if (visual && p.visualMode === 'wan' && !escena.assetPath) Object.assign(escena, previousVisual);
      throw error;
    }
    const ed = bloqueEditor(p);
    ed.revision += 1;
    if (montar) ed.exportedRevision = ed.revision;
  });
}

/** Exporta el MP4 del formato actual, con todo lo que hay guardado. */
export async function exportar(id) {
  const p = await cargarProyecto(id);
  if (activos.has(id)) throw new Error('Hay una operación en curso sobre este proyecto.');
  const validacion = validateProject(p);
  if (!validacion.ok) throw new Error(`No se puede exportar: ${validacion.errors.join('; ')}`);

  return enSegundoPlano(p, 'exportar', async (progreso) => {
    await runPipeline(p, {
      steps: ['assets', 'narration', 'subtitles', 'render', 'metadata'],
      reuseNarration: true,
      onProgress: progreso,
    });
    const ed = bloqueEditor(p);
    // El MP4 recien hecho corresponde a la revision guardada: deja de estar
    // «pendiente de exportar».
    ed.exportedRevision = ed.revision;
    try { p.studio && (p.studio.export = buildExportPackage(p)); } catch { /* el paquete es opcional */ }
  });
}

export async function estadoTrabajo(id) {
  const p = await cargarProyecto(id);
  return { job: bloqueEditor(p).job, derivado: derivar(p) };
}

/**
 * Picos reales de una pista de audio, para dibujar la forma de onda.
 * Devuelve null si el archivo no existe: la interfaz muestra entonces un
 * bloque liso en vez de inventarse una onda.
 */
export async function ondaDe(id, pista, muestras) {
  const p = await cargarProyecto(id);
  let file = null;
  if (pista === 'narracion') {
    const track = p.voice?.recording?.path ? abs(p.voice.recording.path) : path.join(workDir(p.id), 'narration.wav');
    file = fs.existsSync(track) ? track : null;
  } else if (pista === 'musica') {
    file = p.music?.path && fs.existsSync(abs(p.music.path)) ? abs(p.music.path) : null;
  } else {
    throw new Error('Pista desconocida. Usa `narracion` o `musica`.');
  }
  if (!file) return { pista, disponible: false, motivo: 'No hay archivo de audio para esta pista.', picos: [] };
  return peaks(file, { muestras });
}

export { activos as _activos };
