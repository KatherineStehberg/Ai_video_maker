import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { makeProject, loadProject, saveProject } from '../src/core/project.js';
import { ffmpegRun } from '../src/lib/ffmpeg.js';
import { abs, rel, workDir } from '../src/lib/paths.js';

test('Exportar MP4 preserves existing scene recordings and accepts an M4A voice-over', { timeout: 180000 }, async t => {
  const p = makeProject({
    title: 'Recorded voice export test', brand: 'personal', cta: null, aspectRatio: '16:9',
    language: 'en', studio: {}, voice: { enabled: true, provider: 'none' },
    scenes: [{ text: 'Open the demo space.', duration: 1.5 }, { text: 'Create a work item.', duration: 1.5 }],
  });
  const dir = workDir(p.id);
  const png = path.join(dir, 'fixture.png');
  const wave = path.join(dir, 'scene-voice.wav');
  const m4a = path.join(dir, 'my-voice.m4a');
  const tooLong = path.join(dir, 'long-voice.m4a');
  await ffmpegRun(['-f', 'lavfi', '-i', 'color=c=navy:s=320x180', '-frames:v', '1', '-threads', '1', png]);
  await ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', wave]);
  await ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=980:duration=2.5', '-c:a', 'aac', m4a]);
  await ffmpegRun(['-f', 'lavfi', '-i', 'sine=frequency=980:duration=3.5', '-c:a', 'aac', tooLong]);
  for (const scene of p.scenes) {
    scene.assetPath = rel(png);
    scene.narrationPath = rel(wave);
  }
  saveProject(p);

  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const root = `http://127.0.0.1:${server.address().port}/api/project-editor/projects/${p.id}`;
  const headers = { 'x-editor-request': '1' };
  const request = async (route = '', options) => {
    const response = await fetch(root + route, { headers, ...options });
    return { status: response.status, body: await response.json() };
  };
  const exportMp4 = async () => {
    const started = await request('/export', { method: 'POST' });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    for (let i = 0; i < 240; i++) {
      const { body } = await request('/job');
      if (body.job?.status === 'failed') assert.fail(body.job.error);
      if (body.job?.status === 'complete') return loadProject(p.id);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('Export did not complete.');
  };
  const crossingCount = async (file) => {
    const pcm = path.join(dir, 'check.pcm');
    await ffmpegRun(['-i', abs(file), '-t', '0.75', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', pcm]);
    const samples = await fs.readFile(pcm);
    let crossings = 0;
    for (let offset = 2; offset < samples.length; offset += 2) {
      if (samples.readInt16LE(offset - 2) <= 0 && samples.readInt16LE(offset) > 0) crossings++;
    }
    return crossings;
  };

  const saved = await exportMp4();
  assert.deepEqual(saved.scenes.map(s => s.narrationPath), p.scenes.map(s => s.narrationPath));
  assert.deepEqual(saved.scenes.map(s => s.duration), [1.5, 1.5]);
  const existingVoice = await crossingCount(saved.outputPath);
  assert.ok(existingVoice > 300 && existingVoice < 370, String(existingVoice));
  assert.match(await fs.readFile(abs(saved.captions.file), 'utf8'), /Create a work item\./);

  const revision = saved.editor.revision;
  const bytes = await fs.readFile(m4a);
  const put = (rev, body = bytes) => request(`/narration?name=my-voice.m4a&revision=${rev}`, { method: 'PUT', body });
  assert.equal((await put(revision - 1)).status, 400);
  const uploaded = await put(revision);
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.proyecto.voice.recording.name, 'my-voice.m4a');
  const uploadedPath = loadProject(p.id).voice.recording.path;
  const waveHeader = await fs.readFile(abs(uploadedPath));
  assert.equal(waveHeader.readUInt32LE(24), 48_000);
  assert.equal(uploaded.body.derivado.salida.alDia, false);
  const failure = await put(uploaded.body.derivado.revision, 'not an audio file');
  assert.equal(failure.status, 400);
  assert.equal((await request()).body.proyecto.voice.recording.url, uploaded.body.proyecto.voice.recording.url);
  const recordings = path.join(dir, 'recordings');
  const before = await fs.readdir(recordings);
  const oversized = await put(uploaded.body.derivado.revision, await fs.readFile(tooLong));
  assert.equal(oversized.status, 400, JSON.stringify(oversized.body));
  assert.match(oversized.body.error, /narración grabada es más larga que el video/);
  const after = await request();
  assert.equal(after.body.derivado.revision, uploaded.body.derivado.revision);
  assert.equal(after.body.proyecto.voice.recording.url, uploaded.body.proyecto.voice.recording.url);
  assert.deepEqual(await fs.readdir(recordings), before);


  const final = await exportMp4();
  assert.deepEqual(final.scenes.map(s => s.duration), [1.5, 1.5]);
  const importedVoice = await crossingCount(final.outputPath);
  assert.ok(importedVoice > 680 && importedVoice < 780, String(importedVoice));
  assert.equal((await request('/regenerate', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ index: 0, visual: false, voz: true }),
  })).status, 400);
});
