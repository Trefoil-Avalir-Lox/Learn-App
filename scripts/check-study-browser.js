// Run with npm run test:browser. Uses isolated browser profiles and an in-memory course.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { Store } from '../backend/store.js';
import { createApp } from '../backend/server.js';

const model = {
  version: 'browser-fixture',
  material: async (_, bytes) => ({ type: 'input_text', text: Buffer.from(bytes).toString() }),
  async generate(_, parts, schema) {
    const data = JSON.parse(parts[0].text);
    if (schema.properties.notes) return { warnings: [], notes: [{
      keyphrase: 'Median', finding: parts[1].text, location: 'Absatz 1'
    }] };
    if (schema.properties.topics) return { topics: [{ title: 'Statistik', ids: data.map(note => note.id) }] };
    if (schema.properties.concepts) return { concepts: [{
      keyphrase: 'Median', explanation: 'Der mittlere Wert einer geordneten Liste ungerader Länge.',
      supplementaryContext: '', depth: 'Grundlage', ids: data.evidence.map(note => note.id)
    }] };
    return { cards: [{ previousCardId: '', fullCredit: false, format: 'text', options: [],
      question: 'Was ist der Median?', answer: data.concept.explanation }] };
  }
};

const store = new Store(':memory:');
const server = createApp(store, model).listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch(process.env.LEARN_BROWSER
    ? { executablePath: process.env.LEARN_BROWSER }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  const laptop = await browser.newPage();
  await laptop.goto(url);
  await laptop.getByText('Neuer Kurs', { exact: true }).click();
  await laptop.getByLabel('Kursname').fill('Statistik');
  await laptop.getByRole('button', { name: 'Kurs anlegen', exact: true }).click();
  await laptop.getByLabel('Vorlesung', { exact: true }).fill('Einführung');
  await laptop.locator('input[type=file]').setInputFiles({
    name: 'median.txt', mimeType: 'text/plain', buffer: Buffer.from('Median einer ungeraden Stichprobe')
  });
  await laptop.getByRole('button', { name: 'Datei hochladen' }).click();
  await laptop.getByRole('button', { name: 'Analyse starten' }).click();
  await laptop.getByText('Analyse abgeschlossen.', { exact: true }).waitFor();
  await laptop.locator('[data-view="overview"]').click();
  await laptop.getByText('Median', { exact: true }).first().waitFor();
  await laptop.locator('[data-view="review"]').click();
  await laptop.getByRole('button', { name: 'Lernkarten generieren' }).click();
  await laptop.getByText('Kartengenerierung abgeschlossen.', { exact: true }).waitFor();
  await laptop.getByRole('button', { name: 'Runde starten' }).click();
  await laptop.getByRole('heading', { name: 'Was ist der Median?' }).waitFor();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const page = await phone.newPage();
  await page.goto(laptop.url());
  const start = () => page.getByRole('button', { name: 'Runde starten' }).click();
  const reveal = () => page.getByRole('button', { name: 'Antwort aufdecken' }).click();
  await start();
  await reveal();
  await page.getByText('Zugehörige Erklärung öffnen').click();
  await page.getByRole('button', { name: 'In der Kursübersicht ansehen' }).click();
  await page.getByText('Median', { exact: true }).first().waitFor();
  // Follow the finding back to the original uploaded source.
  const source = page.locator('a[download]').first();
  await source.waitFor({ state: 'attached' });
  assert.equal(await (await phone.request.get(new URL(await source.getAttribute('href'), url).href)).text(),
    'Median einer ungeraden Stichprobe');
  await page.locator('[data-view="review"]').click();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await phone.setOffline(true);
  await page.reload();
  await start();
  await reveal();
  await page.getByRole('button', { name: 'Schwer', exact: true }).click();
  await page.getByText('Runde abgeschlossen.').waitFor();
  const cards = async () => (await (await fetch(url + '/courses/statistik/cards')).json());
  assert.equal((await cards())[0].progress, null);
  await phone.setOffline(false);
  await page.waitForFunction(async () => (await (await fetch('/courses/statistik/cards')).json())[0].progress?.reviews === 1);
  await phone.setOffline(true);
  await phone.setOffline(false);
  await page.reload();
  await start();
  assert.equal((await cards())[0].progress.reviews, 1);
  console.log('Laptop upload, analysis, card generation, source lookup, offline phone reload and idempotent review sync passed.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  store.db.close();
}
