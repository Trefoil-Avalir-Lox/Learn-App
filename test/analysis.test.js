import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../backend/store.js';
import { createApp } from '../backend/server.js';
import { CloudModel } from '../backend/cloud.js';

test('mixed-language course, incremental extraction, and failed reanalysis through HTTP', async t => {
  const store = new Store(':memory:');
  let extractions = 0;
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
      return { concepts: [{ keyphrase: 'Median', explanation: 'Der Median teilt die geordneten Werte in zwei Hälften.',
        depth: 'Grundlage', supplementaryContext: '', ids: invalid ? ['unknown'] : payload.evidence.map(row => row.id) }] };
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
  await post('sources?lecture=Pruefung&kind=exam&name=exam.txt', 'Find the median of five numbers.');
  await run('complete');
  assert.equal(extractions, 2);
  const overview = await (await fetch(base + 'overview')).json();
  assert.equal(overview.language, 'de');
  assert.equal(overview.sources.length, 2);
  assert.equal(await (await fetch(base + 'sources/' + overview.sources[0].id)).text(), source);
  assert.equal(overview.evidence[1].kind, 'exam');
  assert.deepEqual(overview.topics[0].concepts[0].evidenceIds, overview.evidence.map(row => row.id));
  invalid = true;
  await run('failed');
  assert.deepEqual(await (await fetch(base + 'overview')).json(), overview);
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
