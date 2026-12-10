import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../backend/store.js';
import { createApp } from '../backend/server.js';

const definition = 'Bei fünf geordneten Messwerten ist der dritte Wert der Median.';
const correction = 'Bei ungerader Anzahl ist der Median der mittlere Wert der sortierten Liste.';
const example = 'For the values 2, 4 and 90 the median is 4.';
const contradiction = 'The median is always the largest observation.';
const extracted = (finding, location) => ({ keyphrase: 'Median', finding, location });

test('a student correction survives a second lecture and its conflicting claim can be reviewed', async t => {
  const store = new Store(':memory:');
  const model = {
    version: 'two-lectures',
    material: async (_, bytes) => ({ type: 'input_text', text: Buffer.from(bytes).toString() }),
    async generate(_, content, schema) {
      const input = JSON.parse(content[0].text);
      if (schema.properties.notes) {
        const notes = content[1].text === definition ? [extracted(definition, 'Folie 1')]
          : [extracted(example, 'Folie 2'), extracted(contradiction, 'Folie 3')];
        return { notes, warnings: [] };
      }
      if (schema.properties.topics) return { topics: [{ title: 'Statistik', ids: input.map(e => e.id) }] };
      if (schema.properties.concepts) return { concepts: [{
        keyphrase: 'Median', explanation: definition, depth: 'Grundlage', supplementaryContext: '',
        ids: input.evidence.map(e => e.id)
      }] };
      const median = input.concepts[0];
      assert.equal(median.explanation, correction);
      return { changes: input.evidence.map(e => ({
        kind: e.finding === example ? 'support' : 'conflict', conceptId: median.id, topic: median.topic,
        keyphrase: median.keyphrase, explanation: e.finding === example ? correction : 'Die Quellen widersprechen sich beim Median.',
        depth: 'Grundlage', supplementaryContext: '', ids: [e.id], originalIds: [median.evidenceIds[0]],
        reason: e.finding === example ? 'Der mittlere Wert im Beispiel stützt die Definition.' : 'Der größte Wert ist nicht immer der mittlere Wert.'
      })) };
    }
  };
  const server = createApp(store, model).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port + '/courses/statistik/';
  async function request(route, method = 'GET', body) {
    const headers = { 'X-Learn-App': '1' };
    if (body && typeof body === 'object') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return fetch(base + route, { method, headers, body });
  }
  async function addLecture(lecture, material) {
    assert.ok((await request('sources?name=skript.txt&lecture=' + lecture, 'POST', material)).ok);
    assert.equal((await request('analysis', 'POST')).status, 202);
    for (let i = 0; i < 100; i++) {
      const state = await (await request('analysis')).json();
      if (state.status !== 'running') return assert.equal(state.status, 'complete', state.detail);
      await delay(10);
    }
    assert.fail('Analysis timed out');
  }
  await addLecture('A', definition);
  const first = await (await request('overview')).json();
  const concept = first.topics[0].concepts[0];
  const path = 'concepts/' + concept.id;
  assert.ok((await request(path, 'PATCH', { baseRevision: concept.revision, patch: { explanation: correction } })).ok);
  await addLecture('B', example + '\n' + contradiction);

  const updated = await (await request('overview')).json();
  const current = updated.topics[0].concepts[0];
  assert.equal(current.id, concept.id);
  assert.equal(current.explanation, correction);
  const finding = text => updated.evidence.find(e => e.finding === text).id;
  assert.ok(current.evidenceIds.includes(finding(example)));
  assert.ok(!current.evidenceIds.includes(finding(contradiction)));
  const proposals = await (await request('proposals')).json();
  const conflict = proposals.find(p => p.kind === 'conflict');
  assert.ok(conflict.evidenceIds.includes(finding(contradiction)));
  assert.ok(conflict.originalEvidenceIds.includes(finding(definition)));
  assert.equal((await request(path, 'PATCH', { baseRevision: concept.revision, patch: { explanation: 'Veraltet' } })).status, 409);
  assert.ok((await request('proposals/' + conflict.id, 'POST', { decision: 'dismiss', baseRevision: current.revision })).ok);
  const history = await (await request(path + '/history')).json();
  assert.equal(history[0].explanation, definition);
  assert.equal(history.at(-1).explanation, correction);
});
