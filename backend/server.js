import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyze } from './agent.js';
import { mediaType } from './cloud.js';
import { createProvider } from './providers.js';
import { Store } from './store.js';

const limit = 24_000_000;
const kinds = ['lecture', 'notes', 'website', 'recording', 'exam'];
const jsonLimit = 64_000;
const editableFields = new Set(['topic', 'keyphrase', 'explanation', 'depth', 'supplementaryContext']);
const depths = ['Grundlage', 'Vertiefung', 'Anwendung'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isPatch(patch) {
  if (!isObject(patch)) return false;
  const entries = Object.entries(patch);
  return entries.length > 0 && entries.every(([field, value]) => {
    if (!editableFields.has(field) || typeof value !== 'string') return false;
    if (field === 'depth') return depths.includes(value);
    return field === 'supplementaryContext' || value.trim().length > 0;
  });
}

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

async function readJson(req) {
  if (Number(req.headers['content-length']) > jsonLimit) throw badRequest('Maximal 64 kB pro JSON-Anfrage.', 413);
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > jsonLimit) {
      req.resume();
      throw badRequest('Maximal 64 kB pro JSON-Anfrage.', 413);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('Ungültiger JSON-Inhalt.');
  }
}

export function createApp(store, model) {
  return http.createServer(async (req, res) => {
    function reply(status, value) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    }
    try {
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || ''))
        return reply(403, { error: 'Lokaler Host erforderlich.' });
      const url = new URL(req.url, 'http://localhost');
      const download = /^\/courses\/([a-z0-9_-]{1,80})\/sources\/(\d+)$/.exec(url.pathname);
      if (download && req.method === 'GET') {
        const source = store.sources(download[1]).find(item => item.id === Number(download[2]));
        if (!source) return reply(404, { error: 'Quelle fehlt.' });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(source.name),
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
        });
        return res.end(store.bytes(source.id));
      }
      const knowledge = /^\/courses\/([a-z0-9_-]{1,80})\/(concepts|proposals)(?:\/([a-z0-9_-]{1,80}))?(\/history)?$/.exec(url.pathname);
      if (knowledge) {
        const [, course, resource, id, history] = knowledge;
        if ((resource === 'concepts' && !id) || (resource === 'proposals' && history))
          return reply(404, { error: 'Unbekannter Endpunkt.' });
        const method = history || !id ? 'GET' : resource === 'concepts' ? 'PATCH' : 'POST';
        if (req.method !== method) return reply(405, { error: 'Methode nicht erlaubt.' });
        try {
          if (method === 'GET') return reply(200, history ? store.history(course, id) : store.proposals(course));
          if (req.headers['x-learn-app'] !== '1') return reply(403, { error: 'X-Learn-App erforderlich.' });
          const body = await readJson(req);
          if (!isObject(body) || !isRevision(body.baseRevision) || Object.keys(body).length !== 2)
            return reply(400, { error: 'Ungültige Anfrage oder Basisrevision.' });
          if (resource === 'concepts') {
            if (!isPatch(body.patch)) return reply(400, { error: 'Ungültige Konzeptänderung.' });
            return reply(200, store.edit(course, id, body.baseRevision, body.patch));
          }
          if (!['accept', 'dismiss'].includes(body.decision))
            return reply(400, { error: 'Ungültige Entscheidung.' });
          return reply(200, store.resolve(course, id, body.decision, body.baseRevision));
        } catch (error) {
          if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500)
            return reply(error.status, { error: error.message });
          throw error;
        }
      }
      const match = /^\/courses\/([a-z0-9_-]{1,80})\/(sources|analysis|overview)$/.exec(url.pathname);
      if (!match) return reply(404, { error: 'Unbekannter Endpunkt.' });
      const [, course, route] = match;
      if (req.method === 'GET') {
        if (route === 'sources') return reply(200, store.sources(course));
        if (route === 'analysis') return reply(200, store.state(course));
        const overview = store.overview(course);
        return reply(overview ? 200 : 404, overview || { error: 'Noch keine Übersicht.' });
      }
      if (req.method !== 'POST' || route === 'overview') return reply(405, { error: 'Methode nicht erlaubt.' });
      // Require a custom header so unrelated websites cannot trigger uploads or paid jobs via a form.
      if (req.headers['x-learn-app'] !== '1') return reply(403, { error: 'X-Learn-App erforderlich.' });
      if (route === 'sources') {
        const name = url.searchParams.get('name') || '';
        const kind = url.searchParams.get('kind') || 'lecture';
        const lecture = url.searchParams.get('lecture')?.trim();
        if (!lecture || lecture.length > 200 || !kinds.includes(kind) || basename(name) !== name || name.length > 255 || !mediaType(name))
          return reply(400, { error: 'Vorlesung, Dateiname oder Quellentyp ungültig.' });
        if (Number(req.headers['content-length']) > limit) return reply(413, { error: 'Maximal 24 MB pro Datei.' });
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) return reply(413, { error: 'Maximal 24 MB pro Datei.' });
          chunks.push(chunk);
        }
        if (!size) return reply(400, { error: 'Datei ist leer.' });
        return reply(200, store.add(course, lecture, kind, name, Buffer.concat(chunks)));
      }
      if (store.state(course).status === 'running') return reply(409, { error: 'Analyse läuft bereits.' });
      if (!store.sources(course).length) return reply(400, { error: 'Kursmaterial fehlt.' });
      store.progress(course, 'running', 'Analyse gestartet.');
      void analyze(store, course, model, detail => store.progress(course, 'running', detail))
        .then(result => store.publish(course, result))
        .catch(error => store.progress(course, 'failed', error.message));
      return reply(202, { status: 'accepted' });
    } catch {
      return reply(500, { error: 'Anfrage konnte nicht verarbeitet werden.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.env.LEARN_DATA_DIR || '.learn-app';
  mkdirSync(dir, { recursive: true });
  const port = Number(process.env.PORT || 3000);
  const model = createProvider();
  createApp(new Store(join(dir, 'courses.sqlite')), model).listen(port, '127.0.0.1', () => {
    console.log('Learn-App API auf http://127.0.0.1:' + port);
  });
}
