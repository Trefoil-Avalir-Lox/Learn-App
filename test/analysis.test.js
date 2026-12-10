import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../backend/store.js';
import { createApp } from '../backend/server.js';
import { CloudModel } from '../backend/cloud.js';
import { analyze } from '../backend/agent.js';

test('mixed-language course, incremental extraction, and failed reanalysis through HTTP', async t => {
  const store = new Store(':memory:');
  let extractions = 0;
  let comparisons = 0;
  let invalid = false;
  const model = {
    version: 'fixture',
    material: async (_, bytes) => ({ type: 'input_text', text: Buffer.from(bytes).toString() }),
    async generate(instructions, content, schema) {
      assert.match(instructions, /Deutsch/);
      if (schema.properties.notes) {
        extractions++;
        return { notes: [{ keyphrase: 'Median', finding: content[1].text, location: 'Absatz 1' }], warnings: [] };
      }
      const payload = JSON.parse(content[0].text);
      if (schema.properties.topics) return { topics: [{ title: 'Statistik', ids: payload.map(row => row.id) }] };
      if (schema.properties.changes) {
        comparisons++;
        const [target] = payload.concepts;
        return { changes: [{
          kind: 'support', conceptId: target.id, topic: target.topic, keyphrase: target.keyphrase,
          explanation: 'Bei fünf geordneten Werten ist der dritte Wert der Median.',
          depth: 'Anwendung', supplementaryContext: '', originalIds: [target.evidenceIds[0]],
          ids: invalid ? ['unknown'] : payload.evidence.map(row => row.id),
          reason: 'Die Klausuraufgabe wendet die Definition des Medians auf fünf Werte an.'
        }] };
      }
      return { concepts: [{ keyphrase: 'Median', explanation: 'Der Median teilt die geordneten Werte in zwei Hälften.',
        depth: 'Grundlage', supplementaryContext: '', ids: payload.evidence.map(row => row.id) }] };
    }
  };
  const server = createApp(store, model).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port + '/courses/statistik/';
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'X-Learn-App': '1' }, body });
  async function run(expected) {
    assert.equal((await post('analysis')).status, 202);
    for (let i = 0; i < 100; i++) {
      const { status } = await (await fetch(base + 'analysis')).json();
      if (status !== 'running') return assert.equal(status, expected);
      await delay(10);
    }
    assert.fail('Job timed out');
  }
  const path = 'sources?lecture=Grundlagen&name=skript.txt';
  const source = 'Der Median ist ein Lagemaß.';
  assert.equal((await post('analysis')).status, 400);
  assert.deepEqual(await (await post(path, source)).json(), await (await post(path, source)).json());
  await run('complete');
  model.version = 'fixture-other-provider';
  await post('sources?lecture=Pruefung&kind=exam&name=exam.txt', 'Find the median of five numbers.');
  await run('complete');
  assert.equal(extractions, 2);
  const overview = await (await fetch(base + 'overview')).json();
  assert.equal(overview.language, 'de');
  assert.equal(overview.sources.length, 2);
  assert.equal(await (await fetch(base + 'sources/' + overview.sources[0].id)).text(), source);
  assert.equal(overview.evidence[1].kind, 'exam');
  assert.deepEqual(overview.topics[0].concepts[0].evidenceIds, overview.evidence.map(row => row.id));
  assert.equal(comparisons, 1);
  await run('complete');
  assert.deepEqual(await (await fetch(base + 'overview')).json(), overview);
  assert.equal(comparisons, 1);
  assert.equal(extractions, 2);

  await post('sources?lecture=Uebung&name=uebung.txt', 'Der mittlere Wert einer Liste aus fünf sortierten Zahlen ist der Median.');
  invalid = true;
  await run('failed');
  assert.deepEqual(await (await fetch(base + 'overview')).json(), overview);
  assert.equal(comparisons, 3);
  assert.equal(extractions, 3);
  invalid = false;
  await run('complete');
  const retried = await (await fetch(base + 'overview')).json();
  assert.equal(retried.sources.length, 3);
  assert.equal(retried.evidence.length, 3);
  assert.deepEqual(retried.evidence.slice(0, 2), overview.evidence);
  assert.equal(comparisons, 4);
  assert.equal(extractions, 3);
});

test('incremental analysis verifies original evidence and allows several relations per finding', async () => {
  const sources = [
    { id: 1, lecture: 'Grundlagen', kind: 'lecture', name: 'grundlagen.txt' },
    { id: 2, lecture: 'Vertiefung', kind: 'lecture', name: 'vertiefung.txt' },
    { id: 3, lecture: 'Vertiefung', kind: 'lecture', name: 'unlesbar.txt' }
  ];
  const original = { id: '1.1', keyphrase: 'Median', finding: 'Der Median teilt die geordnete Liste.' };
  const otherOriginal = { id: '1.2', keyphrase: 'Mittelwert', finding: 'Der Mittelwert verwendet alle Werte.' };
  let publishedSourceCount = 1;
  const store = {
    sources: () => sources, cached: () => undefined, cache() {}, bytes: id => id,
    overview: () => ({
      sources: sources.slice(0, publishedSourceCount), evidence: [original, otherOriginal],
      topics: [{ title: 'Statistik', concepts: [{
        id: 'median-id', revision: 3, edited: true, keyphrase: 'Median',
        explanation: 'Der Median ist der mittlere Wert einer geordneten Liste.',
        depth: 'Grundlage', supplementaryContext: '', evidenceIds: [original.id]
      }] }]
    })
  };
  let comparisons = 0;
  const materials = [];
  const model = {
    version: 'fixture',
    async material(name, id) {
      materials.push(id);
      return { type: 'input_text', text: name };
    },
    async generate(instructions, content, schema) {
      if (schema.properties.notes) {
        return content[1].text === 'unlesbar.txt' ? { notes: [], warnings: ['Schrift nicht lesbar.'] } : {
          notes: [{ keyphrase: 'Median', finding: 'Bei 1, 2, 8 ist der Median 2. Der Median ändert sich durch mehr Extremwerte immer.',
            location: 'Absatz 1' }], warnings: []
        };
      }
      const { concepts, evidence, originalEvidence } = JSON.parse(content[0].text);
      assert.equal(concepts[0].edited, true);
      assert.deepEqual(originalEvidence, [original, otherOriginal]);
      assert.deepEqual(evidence.map(row => row.id), ['2.1']);
      comparisons++;
      if (comparisons === 2) assert.match(content[1].text, /Ursprungsbefund/);
      const row = {
        topic: 'Statistik', keyphrase: 'Median', depth: 'Grundlage', supplementaryContext: '',
        conceptId: concepts[0].id, ids: ['2.1'], originalIds: [comparisons === 1 ? otherOriginal.id : original.id]
      };
      return { changes: [
        { ...row, kind: 'support', explanation: 'Der Median von 1, 2 und 8 ist 2.',
          reason: 'Der Wert 2 liegt in der geordneten Liste in der Mitte.' },
        { ...row, kind: 'conflict', explanation: 'Zusätzliche Extremwerte können den Median verändern.',
          reason: 'Die Quelle behauptet eine Änderung in jedem Fall, obwohl die Mitte gleich bleiben kann.' }
      ] };
    }
  };
  const delta = await analyze(store, 'statistik', model, () => {});
  assert.equal(comparisons, 2);
  assert.deepEqual(materials, [2, 3]);
  assert.deepEqual(delta.sources, sources.slice(1));
  assert.deepEqual(delta.evidence.map(row => row.id), ['2.1']);
  assert.deepEqual(delta.warnings, [
    { sourceId: 3, message: 'Keine lesbaren Fachinhalte.' }, { sourceId: 3, message: 'Schrift nicht lesbar.' }
  ]);
  assert.deepEqual(delta.changes.map(({ kind, conceptId, baseRevision, evidenceIds, originalEvidenceIds }) =>
    ({ kind, conceptId, baseRevision, evidenceIds, originalEvidenceIds })), ['support', 'conflict'].map(kind => ({
      kind, conceptId: 'median-id', baseRevision: 3, evidenceIds: ['2.1'], originalEvidenceIds: ['1.1']
    })));

  publishedSourceCount = 2;
  assert.deepEqual(await analyze(store, 'statistik', model, () => {}), {
    incremental: true, sources: sources.slice(2), changes: [], evidence: [], warnings: delta.warnings
  });
  assert.equal(comparisons, 2);
  assert.deepEqual(materials, [2, 3, 3]);
});

test('incremental analysis groups a new concept supported by more than 24 findings', async () => {
  const source = { id: 2, lecture: 'Vertiefung', kind: 'lecture', name: 'vertiefung.txt' };
  const notes = Array.from({ length: 25 }, (_, index) => ({
    keyphrase: 'Kumulierte Häufigkeit', finding: 'Beispiel ' + (index + 1), location: 'Absatz ' + (index + 1)
  }));
  const store = {
    sources: () => [source], cached: () => ({ notes, warnings: [] }),
    overview: () => ({ sources: [{ id: 1 }], evidence: [], topics: [] })
  };
  let comparisons = 0;
  const model = {
    version: 'fixture',
    async generate(instructions, content) {
      const { evidence } = JSON.parse(content[0].text);
      assert.equal(evidence.length, notes.length);
      const ids = evidence.map(row => row.id);
      const change = {
        kind: 'new', conceptId: '', topic: 'Statistik', keyphrase: 'Kumulierte Häufigkeit', explanation: 'Summe bis zur Klasse.',
        depth: 'Grundlage', supplementaryContext: '', originalIds: [], reason: 'Die Befunde illustrieren die laufende Summe.'
      };
      if (++comparisons === 1) return { changes: [{ ...change, ids: ids.slice(0, 24) }, { ...change, ids: ids.slice(24) }] };
      assert.match(content[1].text, /wiederholte Vorschläge/);
      return { changes: [{ ...change, ids }] };
    }
  };
  const delta = await analyze(store, 'statistik', model, () => {});
  assert.equal(comparisons, 2);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].baseRevision, 0);
  assert.deepEqual(delta.changes[0].evidenceIds, notes.map((_, index) => '2.' + (index + 1)));
});

test('cloud adapter sends file, image, transcription and structured response requests', async () => {
  const requests = [];
  const model = new CloudModel({ key: 'test', request: async (url, options) => {
    requests.push({ url, options });
    const result = url.endsWith('transcriptions') ? { text: 'Beispiel' }
      : { status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"notes":[]}' }] }] };
    return Response.json(result);
  } });
  const bytes = Buffer.from('synthetic fixture');
  for (const name of ['course.pdf', 'slides.pptx']) {
    const part = await model.material(name, bytes);
    assert.equal(part.type, 'input_file');
    assert.equal(part.filename, name);
    assert.ok(part.file_data.endsWith(bytes.toString('base64')));
  }
  assert.equal((await model.material('notes.png', bytes)).type, 'input_image');
  assert.equal((await model.material('lecture.mp3', bytes)).text, 'Beispiel');
  assert.equal(requests[0].options.body.get('file').name, 'lecture.mp3');
  assert.deepEqual(await model.generate('Deutsch', [], { type: 'object' }), { notes: [] });
  assert.equal(JSON.parse(requests[1].options.body).text.format.strict, true);
});
