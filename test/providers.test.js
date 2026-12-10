import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createProvider } from '../backend/providers.js';
import { CloudModel } from '../backend/cloud.js';

const schema = { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' } } },
  required: ['notes'], additionalProperties: false };
const bytes = Buffer.from('fixture');
const prompt = { type: 'input_text', text: 'Quelle' };

test('default provider and independent extraction caches', () => {
  const env = { LEARN_MODEL: 'same-model' };
  assert.ok(createProvider(env) instanceof CloudModel);
  assert.equal(new Set(['openai', 'anthropic', 'google'].map(LEARN_PROVIDER =>
    createProvider({ ...env, LEARN_PROVIDER }).version)).size, 3);
  assert.throws(() => createProvider({ LEARN_PROVIDER: 'unknown' }), /LEARN_PROVIDER/);
});

for (const provider of ['anthropic', 'google']) {
  test(provider + ' translates text, slides, media and schema for the analysis harness', async () => {
    let url, options;
    const anthropic = provider === 'anthropic';
    const model = createProvider({ LEARN_PROVIDER: provider, LEARN_MODEL: 'fixture',
      ANTHROPIC_API_KEY: 'claude-key', GOOGLE_API_KEY: 'google-key' }, async (target, init) => {
      url = target;
      options = init;
      return Response.json(anthropic ? { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"notes":[]}' }] }
        : { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'ignored' }, { text: '{"notes":[]}' }] } }] });
    });
    const slides = await model.material('lecture.pptx', await readFile(new URL('./slide-order.pptx', import.meta.url)));
    assert.equal(slides.text, 'Folie 1\nMedian\n\nFolie 2\nA & B');
    await assert.rejects(model.material('old.ppt', bytes), /PPTX oder PDF/);
    const pdf = await model.material('script.pdf', bytes);
    const image = await model.material('notes.png', bytes);
    const result = await model.generate('Deutsch', [prompt, slides, pdf, image], schema);
    assert.deepEqual(result, { notes: [] });
    const body = JSON.parse(options.body);
    if (anthropic) {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(options.headers['x-api-key'], 'claude-key');
      assert.equal(body.system, 'Deutsch');
      assert.deepEqual(body.output_config.format.schema, schema);
      assert.deepEqual(body.messages[0].content.map(p => p.type), ['text','text','document','image']);
      assert.equal(pdf.source.media_type, 'application/pdf');
      await assert.rejects(model.material('recording.mp3', bytes), /Transkript/);
    } else {
      assert.match(url, /googleapis\.com\/v1beta\/models\/fixture:generateContent$/);
      assert.equal(options.headers['x-goog-api-key'], 'google-key');
      assert.equal(body.systemInstruction.parts[0].text, 'Deutsch');
      assert.deepEqual(body.generationConfig.responseJsonSchema, schema);
      assert.deepEqual(body.contents[0].parts[0], { text: 'Quelle' });
      assert.equal(pdf.inlineData.mimeType, 'application/pdf');
      assert.equal(image.inlineData.mimeType, 'image/png');
      assert.equal((await model.material('recording.m4a', bytes)).inlineData.mimeType, 'audio/m4a');
    }
    await assert.rejects(createProvider({ LEARN_PROVIDER: provider }).generate('Deutsch', [prompt], schema), /API_KEY/);
  });
}
