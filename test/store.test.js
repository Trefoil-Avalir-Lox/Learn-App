import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../backend/store.js';

const course = 'statistik';
const median = {
  keyphrase: 'Median',
  explanation: 'Der Median teilt die geordneten Werte in zwei Hälften.',
  depth: 'Grundlage',
  supplementaryContext: ''
};

function lecture(store, number, findings) {
  const { id } = store.add(course, 'Vorlesung ' + number, 'lecture', 'skript.txt', Buffer.from(findings.join('\n')));
  const sources = store.sources(course).filter(source => source.id === id);
  const evidence = findings.map((finding, i) => ({
    id: id + '.' + (i + 1), keyphrase: 'Median', finding, location: 'Absatz ' + (i + 1),
    sourceId: id, lecture: sources[0].lecture, kind: sources[0].kind
  }));
  return { sources, evidence, warnings: [] };
}

function initial(store) {
  const result = lecture(store, 1, ['Der Median ist ein Lagemaß.', 'Beim Mittelwert addiert man die Werte.']);
  return {
    ...result,
    language: 'de',
    topics: [{ title: 'Statistik', concepts: [
      { ...median, evidenceIds: [result.evidence[0].id] },
      { ...median, keyphrase: 'Mittelwert', explanation: 'Summe geteilt durch Anzahl.', evidenceIds: [result.evidence[1].id] }
    ] }]
  };
}

test('legacy findings, concept IDs, and revision history survive restart and topic edits', t => {
  const directory = mkdtempSync(join(tmpdir(), 'learn-store-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'courses.sqlite');
  let store = new Store(path);
  let legacy;
  try {
    legacy = initial(store);
    store.db.prepare('INSERT INTO runs VALUES(?,?,?,?)').run(course, 'complete', '', JSON.stringify(legacy));
  } finally {
    store.db.close();
  }
  store = new Store(path);
  let id;
  try {
    const overview = store.overview(course);
    const concept = overview.topics[0].concepts[0];
    id = concept.id;
    assert.deepEqual(overview.evidence, legacy.evidence);
    assert.equal(concept.revision, 1);
    assert.equal(concept.edited, false);
    assert.equal(store.edit(course, id, 1, { topic: 'Lagemaße', keyphrase: 'Zentralwert' }).revision, 2);
  } finally {
    store.db.close();
  }
  store = new Store(path);
  try {
    const moved = store.overview(course).topics.find(topic => topic.title === 'Lagemaße').concepts[0];
    assert.equal(moved.id, id);
    assert.equal(moved.keyphrase, 'Zentralwert');
    assert.equal(moved.edited, true);
    const [original, edit] = store.history(course, id);
    assert.equal(original.topic, 'Statistik');
    assert.equal(original.author, 'migration');
    assert.equal(edit.author, 'student');
    assert.deepEqual(original.evidenceIds, legacy.topics[0].concepts[0].evidenceIds);
    assert.equal(Buffer.from(store.bytes(legacy.sources[0].id)).toString(), legacy.evidence.map(item => item.finding).join('\n'));
    assert.throws(() => store.history('anderer-kurs', id), { status: 404 });
  } finally {
    store.db.close();
  }
});

test('support preserves student wording and makes same-run proposals reviewable and repeatable', t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  store.publish(course, initial(store));
  const [original, unrelated] = store.overview(course).topics[0].concepts;
  const edited = store.edit(course, original.id, 1, { explanation: 'Persönliche Erklärung.' });
  const result = lecture(store, 2, ['In [1, 3, 5] the median is 3.', 'The median is always the greatest value.']);
  const [example, contrary] = result.evidence;
  const target = { ...median, conceptId: original.id, topic: 'Statistik', baseRevision: edited.revision };
  const delta = { ...result, incremental: true, changes: [
    { ...target, kind: 'support', evidenceIds: [example.id] },
    { ...target, kind: 'conflict', evidenceIds: [contrary.id], originalEvidenceIds: original.evidenceIds,
      explanation: 'Der Median ist laut zweiter Vorlesung der größte Wert.', reason: 'Widerspruch zur Definition.' }
  ] };
  store.publish(course, delta);
  const overview = store.overview(course);
  const [supported, untouched] = overview.topics[0].concepts;
  assert.equal(supported.explanation, edited.explanation);
  assert.equal(supported.edited, true);
  assert.deepEqual(supported.evidenceIds, [...original.evidenceIds, example.id]);
  assert.deepEqual(untouched, unrelated);
  const [proposal] = store.proposals(course);
  assert.equal(proposal.original.revision, edited.revision);
  assert.equal(proposal.current.revision, proposal.baseRevision);
  assert.deepEqual(proposal.originalEvidenceIds, original.evidenceIds);
  assert.deepEqual(proposal.evidenceIds, [contrary.id]);
  assert.deepEqual(proposal.proposed.evidenceIds, [...original.evidenceIds, contrary.id]);
  assert.throws(() => store.resolve('anderer-kurs', proposal.id, 'accept', proposal.baseRevision), { status: 404 });
  store.publish(course, delta);
  store.publish(course, { incremental: true, sources: [], evidence: [], changes: [], warnings: [] });
  assert.deepEqual(store.overview(course), overview);
  assert.deepEqual(store.proposals(course), [proposal]);
  const third = lecture(store, 3, ['Ein weiterer Beleg.']);
  assert.throws(() => store.publish(course, {
    ...delta, sources: [...delta.sources, ...third.sources], evidence: [...delta.evidence, ...third.evidence]
  }), { status: 409 });
  assert.deepEqual(store.overview(course), overview);
  assert.throws(() => store.edit(course, original.id, 2, { explanation: 'Veraltet.' }), { status: 409 });
  const resolved = store.resolve(course, proposal.id, 'accept', proposal.baseRevision);
  assert.equal(resolved.status, 'accepted');
  assert.equal(resolved.current.explanation, proposal.proposed.explanation);
  assert.deepEqual(resolved.current.evidenceIds, [...original.evidenceIds, example.id, contrary.id]);
  assert.deepEqual(store.history(course, original.id).map(revision => revision.author), ['analysis', 'student', 'analysis', 'student']);
  assert.deepEqual(store.proposals(course), []);
});

test('edits made during analysis stay current and failed publications can retry', t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  store.publish(course, initial(store));
  const original = store.overview(course).topics[0].concepts[0];
  const result = lecture(store, 2, ['A divergent definition.', 'Ein unabhängiger Begriff.', 'An example for the previous definition.']);
  const target = { ...median, conceptId: original.id, topic: 'Statistik', baseRevision: original.revision };
  const proposal = { ...target, kind: 'uncertain', evidenceIds: [result.evidence[0].id],
    reason: 'Unklarer Begriff.', explanation: 'Eine andere Definition.' };
  const added = { ...median, topic: 'Statistik', keyphrase: 'Spannweite', kind: 'new', evidenceIds: [result.evidence[1].id] };
  const support = { ...target, kind: 'support', evidenceIds: [result.evidence[2].id], reason: 'Beispiel zur vorherigen Erklärung.' };
  const latest = store.edit(course, original.id, 1, { explanation: 'Wortlaut der Studentin.' });
  const before = store.overview(course);
  assert.throws(() => store.publish(course, { ...result, incremental: true, changes: [
    added, { ...proposal, conceptId: 'unbekannt' }
  ] }), { status: 404 });
  assert.deepEqual(store.overview(course), before);
  store.publish(course, { ...result, incremental: true, changes: [added, proposal, support] });
  const [pending, review] = store.proposals(course);
  assert.equal(pending.baseRevision, original.revision);
  assert.deepEqual(pending.current, latest);
  assert.throws(() => store.resolve(course, pending.id, 'accept', latest.revision), { status: 409 });
  assert.equal(store.resolve(course, pending.id, 'dismiss').status, 'dismissed');
  assert.equal(review.kind, 'uncertain');
  assert.equal(review.original.revision, original.revision);
  assert.equal(review.baseRevision, latest.revision);
  assert.deepEqual(review.current.evidenceIds, original.evidenceIds);
  assert.equal(review.proposed.explanation, latest.explanation);
  const reviewed = store.resolve(course, review.id, 'accept', review.baseRevision);
  assert.deepEqual(reviewed.current.evidenceIds, [...original.evidenceIds, result.evidence[2].id]);
  const entries = store.overview(course).topics[0].concepts;
  assert.equal(entries[0].explanation, latest.explanation);
  assert.equal(entries.filter(entry => entry.keyphrase === 'Spannweite').length, 1);
  assert.equal(store.state(course).status, 'complete');
});
