import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { CONFIG } from '../src/config.js';
import { createServer } from '../src/server.js';
import { createApi } from '../src/ui/editor/api.js';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('the scene editor gets a recording suggestion, rejects invalid inputs and falls back to a Claude prompt', async t => {
  const requests = [];
  const modelSuggestion = {
    shotType: 'screen-recording',
    shot: 'Show the title field in the Jira work item.',
    callout: 'Missing confirmation email',
    narration: 'In Jira, write a title that tells Alex what to investigate.',
  };
  let chatResponse = `\`\`\`json\n${JSON.stringify(modelSuggestion)}\n\`\`\``;
  const ollama = createHttpServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end('{}');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.end(JSON.stringify({ message: { content: chatResponse } }));
  });
  const app = createServer();
  const originalUrl = CONFIG.llm.ollamaUrl;
  t.after(() => { CONFIG.llm.ollamaUrl = originalUrl; ollama.close(); app.close(); });
  CONFIG.llm.ollamaUrl = await listen(ollama);
  const api = createApi({ baseUrl: await listen(app) });
  const scene = { text: 'Create a Jira ticket for Alex about a missing confirmation email.', duration: 6 };

  await assert.rejects(api.suggestRecording({ scene: { ...scene, duration: null }, language: 'en' }), /debe durar/);
  await assert.rejects(api.suggestRecording({ scene, language: 'invalid' }), /Selecciona/);
  assert.equal(requests.length, 0);

  const draft = await api.suggestRecording({ scene, language: 'en', wpm: 100 });
  assert.equal(draft.source, 'ollama');
  assert.equal(draft.wordBudget, 10);
  assert.deepEqual(draft.suggestion, { ...modelSuggestion, wordCount: 11 });
  assert.match(requests[0].messages[1].content, /English/);
  assert.match(requests[0].messages[1].content, /Create a Jira ticket for Alex/);

  chatResponse = '{"shotType":"invented"}';
  const invalid = await api.suggestRecording({ scene, language: 'es' });
  assert.equal(invalid.source, 'prompt');
  assert.equal(invalid.suggestion, undefined);
  assert.match(invalid.prompt, /Spanish/);
  assert.match(invalid.warning, /Claude/);

  CONFIG.llm.ollamaUrl = 'https://example.invalid';
  const offline = await api.suggestRecording({ scene, language: 'en' });
  assert.equal(offline.source, 'prompt');
  assert.match(offline.warning, /no está disponible/);
  assert.equal(requests.length, 2);
});
