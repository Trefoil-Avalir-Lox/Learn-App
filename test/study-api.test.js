import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../backend/store.js';
import { createApp } from '../backend/server.js';
import { deviceAccess } from '../backend/device-access.js';

test('study workspace serves the offline shell and records a review once across reconnects', async t => {
  const store = new Store(':memory:');
  const { id } = store.add('pilot', 'Einführung', 'lecture', 'notiz.txt', Buffer.from('Median'));
  const evidenceId = id + '.1';
  store.publish('pilot', {
    sources: store.sources('pilot'), evidence: [{ id: evidenceId, sourceId: id, keyphrase: 'Median',
      finding: 'Mittlerer Wert', location: 'Absatz 1' }], warnings: [],
    topics: [{ title: 'Statistik', concepts: [{ keyphrase: 'Median', explanation: 'Mittlerer Wert der sortierten Liste.',
      supplementaryContext: '', depth: 'Grundlage', evidenceIds: [evidenceId] }] }]
  });
  const model = { generate: async () => ({ cards: [{ previousCardId: '', fullCredit: false, format: 'text',
    question: 'Was ist der Median?', answer: 'Mittlerer Wert der sortierten Liste.', options: [] }] }) };
  const server = createApp(store, model).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async path => (await fetch(base + path)).json();
  const post = (path, body) => fetch(base + path, { method: 'POST',
    headers: { 'X-Learn-App': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (const asset of ['/', '/app.js', '/style.css', '/review.js', '/sw.js']) {
    const response = await fetch(base + asset);
    assert.equal(response.status, 200, asset);
    assert.ok((await response.text()).length > 0);
  }
  assert.equal((await post('/courses', { course: 'physik' })).status, 201);
  assert.deepEqual(await get('/courses'), ['physik', 'pilot']);
  assert.equal((await post('/courses/physik/cards')).status, 409);
  assert.equal((await fetch(base + '/courses/pilot/cards', { method: 'POST' })).status, 403);
  assert.equal((await post('/courses/pilot/cards')).status, 202);
  let state;
  for (let attempt = 0; attempt < 50; attempt++) {
    state = await get('/courses/pilot/cards/status');
    if (state.status !== 'running') break;
    await wait(10);
  }
  assert.equal(state.status, 'complete', state.detail);
  const [card] = await get('/courses/pilot/cards');
  assert.equal(card.conceptId, store.overview('pilot').topics[0].concepts[0].id);
  const event = { eventId: crypto.randomUUID(), cardId: card.id, generation: card.generation,
    rating: 'hard', reviewedAt: new Date().toISOString() };
  for (const status of ['recorded', 'duplicate']) {
    const replay = await post('/courses/pilot/reviews', event);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).status, status);
  }
  assert.equal((await get('/courses/pilot/cards'))[0].progress.reviews, 1);
});

test('remote access requires an explicit HTTPS origin and credentials', () => {
  assert.equal(deviceAccess({}), undefined);
  assert.throws(() => deviceAccess({ LEARN_DEVICE_ORIGIN: 'http://study.example' }), /HTTPS/);
  assert.throws(() => deviceAccess({ LEARN_DEVICE_ORIGIN: 'https://study.example/path' }), /Pfad/);
  assert.throws(() => deviceAccess({ LEARN_DEVICE_ORIGIN: 'https://study.example' }), /Passwort/);
});
