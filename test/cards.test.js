import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardService } from '../backend/cards.js';
import { Store } from '../backend/store.js';

const course = 'statistik';
const definition = {
  keyphrase: 'Median', explanation: 'Der Median teilt die geordneten Werte in zwei Hälften.',
  depth: 'Grundlage', supplementaryContext: ''
};
const textCard = (question, answer, previousCardId = '', fullCredit = false) => ({
  question, answer, previousCardId, fullCredit, format: 'text', options: []
});
const median = textCard('Was ist der Median?', definition.explanation);
const mean = textCard('Wie berechnest du das arithmetische Mittel?', 'Teile die Summe durch die Anzahl der Werte.');
const steps = {
  question: 'In welcher Reihenfolge berechnest du das arithmetische Mittel?',
  answer: '', previousCardId: '', fullCredit: false, format: 'ordering',
  options: ['Werte auflisten', 'Werte addieren', 'Summe durch Anzahl teilen']
};
const example = 'For the values 1, 3 and 5, the median is 3.';
const rating = (card, eventId, value, date = '2026-03-01') => ({
  eventId, cardId: card.id, generation: card.generation, rating: value, reviewedAt: date + 'T09:00:00.000Z'
});

function lecture(store, number, finding) {
  const { id } = store.add(course, 'Vorlesung ' + number, 'lecture', 'skript.txt', Buffer.from(finding));
  const sources = store.sources(course).filter(source => source.id === id);
  return {
    sources, warnings: [],
    evidence: [{ id: id + '.1', sourceId: id, lecture: sources[0].lecture, kind: sources[0].kind,
      keyphrase: 'Lagemaße', finding, location: 'Folie 2' }]
  };
}

function publish(store) {
  const first = lecture(store, 1, 'Der Median und das arithmetische Mittel sind Lagemaße.');
  const evidenceIds = [first.evidence[0].id];
  store.publish(course, { ...first, topics: [{ title: 'Lagemaße', concepts: [
    { ...definition, evidenceIds },
    { ...definition, keyphrase: 'Arithmetisches Mittel', explanation: mean.answer, evidenceIds }
  ] }] });
}

function fixtureModel() {
  const calls = [];
  return {
    calls,
    async generate(instruction, [part]) {
      assert.match(instruction, /Deutsch/);
      const { concept, previousCards } = JSON.parse(part.text);
      calls.push({ concept, previousCards });
      if (concept.keyphrase !== 'Median') return { cards: [steps] };
      if (!previousCards.length) return { cards: [median] };
      return {
        cards: [textCard(median.question, concept.explanation, previousCards[0].id,
          previousCards[0].answer === concept.explanation)]
      };
    }
  };
}

test('links cards to accepted revisions, preserves progress when adding a supporting example, and resets changed answers', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  publish(store);
  const model = fixtureModel();
  const service = new CardService(store, model);
  const [original, order] = await service.generate(course);
  assert.equal(order.format, 'ordering');
  assert.deepEqual(order.options, steps.options);
  assert.equal(order.answer, steps.options.join(' → '));
  assert.equal(original.sourceRevision, 1);
  const [first] = store.history(course, original.conceptId);
  assert.equal(first.keyphrase, 'Median');
  const rated = rating(original, 'definition', 'got');
  service.rate(course, rated);
  service.rate(course, rating(order, 'verfahren', 'hard'));

  const second = lecture(store, 2, example);
  store.publish(course, { ...second, incremental: true, changes: [
    { ...definition, kind: 'support', conceptId: original.conceptId, baseRevision: 1, evidenceIds: [second.evidence[0].id] }
  ] });
  const [supported, untouched] = await service.generate(course);
  assert.equal(supported.id, original.id);
  assert.equal(supported.generation, original.generation);
  assert.equal(supported.sourceRevision, 2);
  assert.equal(supported.progress.dueAt, '2026-03-04T09:00:00.000Z');
  assert.equal(untouched.progress.rating, 'hard');
  assert.equal(untouched.sourceRevision, 1);
  assert.equal(model.calls[2].concept.evidence[1].finding, example);
  assert.equal(model.calls[2].previousCards[0].id, supported.id);
  assert.deepEqual(await service.generate(course), [supported, untouched]);
  assert.equal(model.calls.length, 3);

  store.edit(course, original.conceptId, 2, { topic: 'Deskriptive Statistik' });
  const [moved] = await service.generate(course);
  assert.equal(model.calls.length, 3);
  assert.equal(moved.sourceRevision, 3);
  assert.equal(moved.topic, 'Deskriptive Statistik');
  assert.deepEqual(moved.progress, supported.progress);
  assert.deepEqual(service.rate(course, rating(original, 'alt-gleichwertig', 'hard', '2026-03-02')),
    { status: 'recorded' });

  store.edit(course, original.conceptId, 3, { explanation: 'Bei gerader Anzahl ist der Median das Mittel der beiden mittleren Werte.' });
  const [changed, stillUntouched] = await service.generate(course);
  assert.equal(changed.id, original.id);
  assert.equal(changed.sourceRevision, 4);
  assert.equal(changed.generation, 2);
  assert.equal(changed.progress, null);
  assert.deepEqual(stillUntouched, untouched);
  assert.deepEqual(service.rate(course, rating(original, 'alt-widerspruch', 'again')), { status: 'obsolete' });
  assert.deepEqual(service.rate(course, rating(original, 'alt-widerspruch', 'again')), { status: 'duplicate' });
  assert.equal(service.list(course)[0].progress, null);
  service.rate(course, rating(changed, 'neue-antwort', 'hard'));
  assert.equal(service.list(course)[0].progress.reviews, 1);
  assert.deepEqual(service.rate(course, rated), { status: 'duplicate' });
});

test('two reconnects and late ratings from another device share the durable event log', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'learn-cards-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'courses.sqlite');
  const initialStore = new Store(file);
  let first;
  try {
    publish(initialStore);
    [first] = await new CardService(initialStore, fixtureModel()).generate(course);
  } finally {
    initialStore.db.close();
  }
  const review = rating(first, 'telefon', 'got', '2026-03-02');
  for (const status of ['recorded', 'duplicate', 'duplicate']) {
    const store = new Store(file);
    try {
      const service = new CardService(store, fixtureModel());
      assert.deepEqual(service.rate(course, review), { status });
      assert.equal(service.list(course)[0].progress.reviews, 1);
      assert.equal(service.list(course)[0].progress.intervalDays, 3);
    } finally {
      store.db.close();
    }
  }
  const firstStore = new Store(file);
  const secondStore = new Store(file);
  try {
    const firstDevice = new CardService(firstStore);
    const secondDevice = new CardService(secondStore);
    assert.deepEqual(secondDevice.rate(course, rating(first, 'laptop', 'got', '2026-03-01')), { status: 'recorded' });
    assert.deepEqual(firstDevice.list(course)[0].progress, {
      rating: 'got', intervalDays: 6, reviews: 2, reviewedAt: '2026-03-02T09:00:00.000Z', dueAt: '2026-03-08T09:00:00.000Z'
    });
    assert.throws(() => firstDevice.rate(course, { ...review, rating: 'again' }), { status: 409 });
    assert.throws(() => firstDevice.rate('fremd', review), { status: 404 });
    assert.throws(() => firstDevice.rate(course, { ...review, reviewedAt: '2026-02-30T09:00:00Z' }), { status: 400 });
    secondDevice.rate(course, rating(first, 'spaeter', 'again', '2026-03-03'));
    assert.deepEqual(firstDevice.list(course)[0].progress, {
      rating: 'again', intervalDays: 0, reviews: 3, reviewedAt: '2026-03-03T09:00:00.000Z', dueAt: '2026-03-03T09:00:00.000Z'
    });
  } finally {
    secondStore.db.close();
    firstStore.db.close();
  }
});

test('generation coalesces concurrent requests and never commits cards for a changed overview', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  publish(store);
  const original = store.overview(course).topics[0].concepts[0];
  const model = fixtureModel();
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const service = new CardService(store, {
    async generate(...args) {
      await blocked;
      return model.generate(...args);
    }
  });
  const first = service.generate(course);
  const second = service.generate(course);
  store.edit(course, original.id, 1, { explanation: 'Aktualisierte Erklärung.' });
  unblock();
  await Promise.all([assert.rejects(first, { status: 409 }), assert.rejects(second, { status: 409 })]);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(service.list(course), []);
  const generated = await service.generate(course);
  assert.equal(generated[0].sourceRevision, 2);
  assert.equal(generated.length, 2);
});

test('regeneration retains pending reviews for matching cards and acknowledges retired cards as obsolete', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  publish(store);
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const obsolete = textCard('Welche Lage beschreibt der Median?', 'Die Mitte der Werte.');
  const service = new CardService(store, {
    async generate(_instruction, [part]) {
      const { concept, previousCards } = JSON.parse(part.text);
      if (concept.keyphrase !== 'Median') return { cards: [steps] };
      if (!previousCards.length) return { cards: [median, obsolete] };
      await pending;
      return { cards: [{ ...median, previousCardId: previousCards[0].id, fullCredit: true }] };
    }
  });
  const [retained, retired] = await service.generate(course);
  store.edit(course, retained.conceptId, retained.sourceRevision, { supplementaryContext: 'Siehe auch: Quartile.' });
  const update = service.generate(course);
  service.rate(course, rating(retained, 'waehrend-erstellung', 'hard'));
  resume();
  const updates = await update;
  assert.equal(updates[0].id, retained.id);
  assert.equal(updates[0].progress.rating, 'hard');
  assert.equal(updates.some(card => card.id === retired.id), false);
  const late = rating(retired, 'entfallene-karte', 'again');
  assert.deepEqual(service.rate(course, late), { status: 'obsolete' });
  assert.deepEqual(service.rate(course, late), { status: 'duplicate' });
});
