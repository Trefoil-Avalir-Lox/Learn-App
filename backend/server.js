import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyze } from './agent.js';
import { mediaType } from './cloud.js';
import { createProvider } from './providers.js';
import { Store } from './store.js';
import { CardService } from './cards.js';
import { deviceAccess } from './device-access.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']], ['/review.js', ['review.js', 'text/javascript']],
  ['/sw.js', ['sw.js', 'text/javascript']]
]);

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

export function createApp(store, model, access) {
  let cardService;
  const handler = async (req, res) => {
    function reply(status, value) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    }
    try {
      if (access) {
        if (req.headers.host?.toLowerCase() !== access.origin.host) return reply(403, { error: 'Unbekannter Host.' });
        if (!access.authorized(req.headers.authorization)) {
          res.setHeader('WWW-Authenticate', 'Basic realm="Learn-App", charset="UTF-8"');
          return reply(401, { error: 'Anmeldung erforderlich.' });
        }
      } else if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || ''))
        return reply(403, { error: 'Lokaler Host erforderlich.' });
      const url = new URL(req.url, 'http://localhost');
      const asset = assets.get(url.pathname);
      if (asset && req.method === 'GET') {
        const bytes = await readFile(new URL('../public/' + asset[0], import.meta.url));
        res.writeHead(200, {
          'Content-Type': asset[1] + '; charset=utf-8', 'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        });
        return res.end(bytes);
      }
      if (url.pathname === '/courses') {
        if (req.method === 'GET') return reply(200, store.courses());
        if (req.method !== 'POST') return reply(405, { error: 'Methode nicht erlaubt.' });
        if (req.headers['x-learn-app'] !== '1') return reply(403, { error: 'X-Learn-App erforderlich.' });
        const body = await readJson(req);
        if (typeof body?.course !== 'string' || !/^[a-z0-9_-]{1,80}$/.test(body.course))
          return reply(400, { error: 'Kurskennung ungültig.' });
        store.addCourse(body.course);
        return reply(201, { course: body.course });
      }
      const review = /^\/courses\/([a-z0-9_-]{1,80})\/(cards(?:\/status)?|reviews)$/.exec(url.pathname);
      if (review) {
        const [, course, route] = review;
        if (route === 'cards/status' && req.method === 'GET') return reply(200, store.cardState(course));
        cardService ??= new CardService(store, model);
        if (route === 'cards' && req.method === 'GET') return reply(200, cardService.list(course));
        if (req.method !== 'POST' || route === 'cards/status') return reply(405, { error: 'Methode nicht erlaubt.' });
        if (req.headers['x-learn-app'] !== '1') return reply(403, { error: 'X-Learn-App erforderlich.' });
        if (route === 'reviews') return reply(200, cardService.rate(course, await readJson(req)));
        if (store.cardState(course).status === 'running') return reply(409, { error: 'Karten werden bereits erstellt.' });
        if (!store.overview(course)) return reply(409, { error: 'Zuerst den Kurs analysieren.' });
        store.cardProgress(course, 'running');
        void cardService.generate(course).then(() => store.cardProgress(course, 'complete'))
          .catch(error => store.cardProgress(course, 'failed', error.message));
        return reply(202, { status: 'accepted' });
      }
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
    } catch (error) {
      if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500)
        return reply(error.status, { error: error.message });
      return reply(500, { error: 'Anfrage konnte nicht verarbeitet werden.' });
    }
  };
  return access ? https.createServer(access.tls, handler) : http.createServer(handler);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.env.LEARN_DATA_DIR || '.learn-app';
  mkdirSync(dir, { recursive: true });
  const access = deviceAccess(process.env);
  const port = access ? Number(access.origin.port || 443) : Number(process.env.PORT || 3000);
  const model = createProvider();
  createApp(new Store(join(dir, 'courses.sqlite')), model, access).listen(port, access?.bind || '127.0.0.1', () => {
    console.log('Learn-App auf ' + (access?.origin.origin || 'http://127.0.0.1:' + port));
  });
}
