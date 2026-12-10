import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../backend/server.js';

async function start(t, store) {
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port + '/courses/';
}

const jsonHeaders = { 'X-Learn-App': '1', 'Content-Type': 'application/json' };

function send(url, method, body, headers = jsonHeaders) {
  return fetch(url, { method, headers, body: JSON.stringify(body) });
}

test('knowledge routes pass the course, revisions, and decisions to the store', async t => {
  const patch = { topic: 'Statistik', keyphrase: 'Zentralwert', explanation: 'Der mittlere Wert.',
    depth: 'Grundlage', supplementaryContext: '' };
  const concept = { id: 'concept-1', revision: 1 };
  const proposal = { id: 'proposal-1', status: 'pending', conceptId: concept.id };
  const base = await start(t, {
    history(course, id) {
      if (course !== 'statistics') throw Object.assign(new Error('Konzept fehlt.'), { status: 404 });
      assert.equal(id, concept.id);
      return [concept];
    },
    proposals(course) {
      return course === 'statistics' ? [proposal] : [];
    },
    edit(course, id, revision, update) {
      assert.deepEqual([course, id, update], ['statistics', concept.id, patch]);
      if (revision !== 2) throw Object.assign(new Error('Veraltete Revision.'), { status: 409 });
      return { ...concept, ...update, revision: 3 };
    },
    resolve(course, id, decision, revision) {
      assert.deepEqual([course, id, revision], ['statistics', proposal.id, 3]);
      return { ...proposal, status: decision === 'accept' ? 'accepted' : 'dismissed' };
    }
  });
  const concepts = base + 'statistics/concepts/' + concept.id;
  const proposals = base + 'statistics/proposals';
  assert.deepEqual(await (await fetch(concepts + '/history')).json(), [concept]);
  assert.equal((await fetch(base + 'other/concepts/' + concept.id + '/history')).status, 404);
  assert.deepEqual(await (await fetch(proposals)).json(), [proposal]);
  assert.deepEqual(await (await fetch(base + 'other/proposals')).json(), []);
  assert.equal((await send(concepts, 'PATCH', { baseRevision: 1, patch })).status, 409);

  const changed = await send(concepts, 'PATCH', { baseRevision: 2, patch });
  assert.equal(changed.status, 200);
  assert.deepEqual(await changed.json(), { ...concept, ...patch, revision: 3 });
  for (const [decision, status] of [['accept', 'accepted'], ['dismiss', 'dismissed']]) {
    const resolved = await send(proposals + '/' + proposal.id, 'POST', { decision, baseRevision: 3 });
    assert.equal(resolved.status, 200);
    assert.deepEqual(await resolved.json(), { ...proposal, status });
  }
});

test('knowledge routes reject invalid requests before calling the store', async t => {
  const base = await start(t, {});
  const concept = base + 'statistics/concepts/concept-1';
  const proposal = base + 'statistics/proposals/proposal-1';
  const patch = { explanation: 'Der Median.' };
  const edit = { baseRevision: 1, patch };
  const decision = { baseRevision: 1, decision: 'accept' };
  assert.equal((await send(concept, 'PATCH', edit, {})).status, 403);
  assert.equal((await send(proposal, 'POST', decision, {})).status, 403);
  assert.equal((await send(concept + '/history', 'POST', edit)).status, 405);
  assert.equal((await fetch(proposal)).status, 405);
  assert.equal((await fetch(proposal + '/history')).status, 404);

  const invalidEdits = [
    null, [], {}, { ...edit, extra: true }, { ...edit, baseRevision: '1' }, { ...edit, baseRevision: 0 },
    { ...edit, baseRevision: 1.5 }, { ...edit, baseRevision: 2 ** 53 }, { ...edit, patch: {} },
    { ...edit, patch: [] }, { ...edit, patch: { evidenceIds: [] } }, { ...edit, patch: { topic: ' ' } },
    { ...edit, patch: { keyphrase: 3 } }, { ...edit, patch: { depth: 'einfach' } },
    { ...edit, patch: { supplementaryContext: null } }
  ];
  for (const body of invalidEdits)
    assert.equal((await send(concept, 'PATCH', body)).status, 400, JSON.stringify(body));
  assert.equal((await send(proposal, 'POST', { ...decision, decision: 'review' })).status, 400);
  assert.equal((await send(proposal, 'POST', { decision: 'accept' })).status, 400);
  assert.equal((await fetch(concept, { method: 'PATCH', headers: jsonHeaders, body: '{' })).status, 400);

  const longText = 'a'.repeat(65_000);
  const oversized = { ...edit, patch: { explanation: longText } };
  assert.equal((await send(concept, 'PATCH', oversized)).status, 413);
  const chunks = (async function* () {
    const body = JSON.stringify(oversized);
    yield body.slice(0, 40_000);
    yield body.slice(40_000);
  })();
  const chunked = await fetch(concept, {
    method: 'PATCH', headers: jsonHeaders, body: chunks, duplex: 'half'
  });
  assert.equal(chunked.status, 413);
});
