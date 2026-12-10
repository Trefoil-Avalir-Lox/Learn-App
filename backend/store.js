import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const fields = ['topic', 'keyphrase', 'explanation', 'depth', 'supplementaryContext'];
const depths = ['Grundlage', 'Vertiefung', 'Anwendung'];
const unique = values => [...new Set(values)];
const content = entry => Object.fromEntries(fields.map(field => [field, entry[field]]));

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function checkRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw problem(400, 'Ungültige Revision.');
}

function checkContent(entry) {
  for (const field of fields) {
    if (typeof entry[field] !== 'string' || (field !== 'supplementaryContext' && !entry[field].trim()))
      throw problem(400, 'Ungültiger Konzeptinhalt.');
  }
  if (!depths.includes(entry.depth)) throw problem(400, 'Ungültige Lerntiefe.');
}

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS courses (slug TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS card_jobs (course TEXT PRIMARY KEY, status TEXT, detail TEXT);
      UPDATE card_jobs SET status='failed', detail='Server wurde neu gestartet.' WHERE status='running';
      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY, course TEXT, lecture TEXT, kind TEXT, name TEXT, hash TEXT, bytes BLOB,
        UNIQUE(course, lecture, kind, name, hash)
      );
      CREATE TABLE IF NOT EXISTS extracts (
        source INTEGER, version TEXT, payload TEXT, PRIMARY KEY(source, version)
      );
      CREATE TABLE IF NOT EXISTS runs (
        course TEXT PRIMARY KEY, status TEXT, detail TEXT, overview TEXT
      );
      CREATE TABLE IF NOT EXISTS knowledge_courses (
        course TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS knowledge_sources (
        course TEXT NOT NULL REFERENCES knowledge_courses(course),
        source INTEGER NOT NULL REFERENCES sources(id),
        PRIMARY KEY(course, source)
      );
      CREATE TABLE IF NOT EXISTS knowledge_evidence (
        course TEXT NOT NULL, id TEXT NOT NULL, source INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(course, id), FOREIGN KEY(course, source) REFERENCES knowledge_sources(course, source)
      );
      CREATE TABLE IF NOT EXISTS knowledge_warnings (
        course TEXT NOT NULL REFERENCES knowledge_courses(course), payload TEXT NOT NULL,
        PRIMARY KEY(course, payload)
      );
      CREATE TABLE IF NOT EXISTS concepts (
        course TEXT NOT NULL REFERENCES knowledge_courses(course), id TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(course, id)
      );
      CREATE TABLE IF NOT EXISTS concept_revisions (
        course TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(course, id, revision), FOREIGN KEY(course, id) REFERENCES concepts(course, id)
      );
      CREATE TABLE IF NOT EXISTS concept_proposals (
        course TEXT NOT NULL, id TEXT NOT NULL, concept TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(course, id), FOREIGN KEY(course, concept) REFERENCES concepts(course, id)
      );
      UPDATE runs SET status='failed', detail='Server wurde neu gestartet.' WHERE status='running';
    `);
    this.#transaction(() => {
      const legacy = this.db.prepare(`SELECT course, overview FROM runs WHERE overview IS NOT NULL
        AND course NOT IN (SELECT course FROM knowledge_courses)`).all();
      for (const row of legacy) this.#initial(row.course, JSON.parse(row.overview), 'migration');
    });
  }

  add(course, lecture, kind, name, bytes) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = [course, lecture, kind, name, hash];
    this.db.prepare('INSERT OR IGNORE INTO sources(course, lecture, kind, name, hash, bytes) VALUES(?,?,?,?,?,?)')
      .run(...key, bytes);
    return this.db.prepare('SELECT id FROM sources WHERE course=? AND lecture=? AND kind=? AND name=? AND hash=?').get(...key);
  }
  sources(course) {
    return this.db.prepare('SELECT id, lecture, kind, name FROM sources WHERE course=? ORDER BY id').all(course);
  }
  courses() {
    return this.db.prepare('SELECT slug FROM courses UNION SELECT course FROM sources ORDER BY 1').all().map(row => row.slug);
  }
  addCourse(course) {
    this.db.prepare('INSERT OR IGNORE INTO courses(slug) VALUES(?)').run(course);
  }
  cardState(course) {
    return this.db.prepare('SELECT status,detail FROM card_jobs WHERE course=?').get(course) || { status: 'idle', detail: '' };
  }
  cardProgress(course, status, detail = '') {
    this.db.prepare('INSERT OR REPLACE INTO card_jobs VALUES(?,?,?)').run(course, status, detail);
  }
  bytes(id) {
    return this.db.prepare('SELECT bytes FROM sources WHERE id=?').get(id).bytes;
  }
  cached(id, version) {
    const row = this.db.prepare('SELECT payload FROM extracts WHERE source=? AND version=?').get(id, version);
    return row && JSON.parse(row.payload);
  }
  cache(id, version, result) {
    this.db.prepare('INSERT OR REPLACE INTO extracts VALUES(?,?,?)').run(id, version, JSON.stringify(result));
  }
  progress(course, status, detail) {
    this.db.prepare(`INSERT INTO runs(course,status,detail) VALUES(?,?,?)
      ON CONFLICT(course) DO UPDATE SET status=excluded.status, detail=excluded.detail`).run(course, status, detail);
  }
  publish(course, result) {
    this.#transaction(() => {
      const published = this.#hasOverview(course);
      if (result.incremental && result.sources.length) {
        if (!published) throw problem(409, 'Die Kursübersicht fehlt. Starte die Analyse erneut.');
        this.#incremental(course, result);
      } else if (!result.incremental) {
        if (!published) this.#initial(course, result, 'analysis');
        else if (result.sources.some(source => !this.#publishedSource(course, source.id)))
          throw problem(409, 'Die Kursübersicht wurde veröffentlicht. Starte die Analyse erneut.');
      }
      this.progress(course, 'complete', '');
    });
  }
  state(course) {
    return this.db.prepare('SELECT status,detail FROM runs WHERE course=?').get(course) || { status: 'idle', detail: '' };
  }
  overview(course) {
    return this.#transaction(() => this.#overview(course), 'DEFERRED');
  }

  #overview(course) {
    if (!this.#hasOverview(course)) return undefined;
    const sources = this.db.prepare(`SELECT sources.id, lecture, kind, name FROM knowledge_sources
      JOIN sources ON sources.id=knowledge_sources.source WHERE knowledge_sources.course=? ORDER BY sources.id`)
      .all(course).map(source => ({ ...source }));
    const evidence = this.#payloads('SELECT payload FROM knowledge_evidence WHERE course=? ORDER BY rowid', course);
    const warnings = this.#payloads('SELECT payload FROM knowledge_warnings WHERE course=? ORDER BY rowid', course);
    const revisions = this.#payloads(`SELECT r.payload FROM concepts c JOIN concept_revisions r
      USING(course, id, revision) WHERE c.course=? ORDER BY c.rowid`, course);
    const topics = new Map();
    for (const { topic, author, ...entry } of revisions) {
      if (!topics.has(topic)) topics.set(topic, []);
      topics.get(topic).push(entry);
    }
    return { language: 'de', sources, topics: [...topics].map(([title, concepts]) => ({ title, concepts })), evidence, warnings };
  }

  history(course, id) {
    const revisions = this.#payloads('SELECT payload FROM concept_revisions WHERE course=? AND id=? ORDER BY revision', course, id);
    if (!revisions.length) throw problem(404, 'Konzept fehlt.');
    return revisions;
  }

  edit(course, id, baseRevision, patch) {
    checkRevision(baseRevision);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(field => !fields.includes(field))) throw problem(400, 'Ungültige Konzeptänderung.');
    return this.#transaction(() => {
      const current = this.#current(course, id);
      this.#checkCurrent(current, baseRevision);
      const updated = { ...current, ...patch };
      checkContent(updated);
      if (fields.every(field => current[field] === updated[field])) return current;
      return this.#saveRevision(course, updated, 'student', true);
    });
  }

  proposals(course) {
    return this.#transaction(() => {
      const proposals = this.#payloads("SELECT payload FROM concept_proposals WHERE course=? AND status='pending' ORDER BY rowid", course);
      return proposals.map(proposal => this.#proposalView(course, proposal, 'pending'));
    }, 'DEFERRED');
  }

  resolve(course, id, decision, baseRevision) {
    if (decision !== 'accept' && decision !== 'dismiss') throw problem(400, 'Ungültige Entscheidung.');
    if (decision === 'accept') checkRevision(baseRevision);
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT status, payload FROM concept_proposals WHERE course=? AND id=?').get(course, id);
      if (!row) throw problem(404, 'Vorschlag fehlt.');
      if (row.status !== 'pending') throw problem(409, 'Der Vorschlag wurde bereits geprüft.');
      const proposal = JSON.parse(row.payload);
      const status = decision === 'accept' ? 'accepted' : 'dismissed';
      if (decision === 'accept') {
        const current = this.#current(course, proposal.conceptId);
        this.#checkCurrent(current, baseRevision);
        this.#checkCurrent(current, proposal.baseRevision);
        this.#saveRevision(course, {
          ...current, ...proposal.proposed, evidenceIds: unique([...current.evidenceIds, ...proposal.evidenceIds])
        }, 'student', true);
      }
      this.db.prepare('UPDATE concept_proposals SET status=? WHERE course=? AND id=?').run(status, course, id);
      return this.#proposalView(course, proposal, status);
    });
  }

  #transaction(work, mode = 'IMMEDIATE') {
    this.db.exec('BEGIN ' + mode);
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #payloads(sql, ...params) {
    return this.db.prepare(sql).all(...params).map(row => JSON.parse(row.payload));
  }

  #hasOverview(course) {
    return !!this.db.prepare('SELECT course FROM knowledge_courses WHERE course=?').get(course);
  }

  #publishedSource(course, id) {
    return this.db.prepare('SELECT source FROM knowledge_sources WHERE course=? AND source=?').get(course, id);
  }

  #recordFindings(course, result, sources) {
    for (const id of sources) {
      const inserted = this.db.prepare(`INSERT INTO knowledge_sources(course, source)
        SELECT course, id FROM sources WHERE course=? AND id=?`).run(course, id);
      if (!inserted.changes) throw problem(400, 'Unbekannte Kursquelle.');
    }
    const evidence = new Set();
    for (const finding of result.evidence) {
      if (!sources.has(finding.sourceId)) throw problem(400, 'Unbekannte Quelle des Befunds.');
      this.db.prepare('INSERT INTO knowledge_evidence VALUES(?,?,?,?)')
        .run(course, finding.id, finding.sourceId, JSON.stringify(finding));
      evidence.add(finding.id);
    }
    for (const warning of result.warnings) {
      if (sources.has(warning.sourceId))
        this.db.prepare('INSERT OR IGNORE INTO knowledge_warnings VALUES(?,?)').run(course, JSON.stringify(warning));
    }
    return evidence;
  }

  #initial(course, result, author) {
    this.db.prepare('INSERT INTO knowledge_courses VALUES(?)').run(course);
    const evidence = this.#recordFindings(course, result, new Set(result.sources.map(source => source.id)));
    for (const topic of result.topics) {
      for (const entry of topic.concepts) {
        if (entry.evidenceIds.some(id => !evidence.has(id))) throw problem(400, 'Unbekannter Quellenverweis.');
        this.#createConcept(course, { ...entry, topic: topic.title }, author);
      }
    }
  }

  #incremental(course, result) {
    const sources = new Set(result.sources.map(source => source.id));
    const unpublished = [...sources].filter(id => !this.#publishedSource(course, id));
    if (!unpublished.length) return;
    if (unpublished.length !== sources.size)
      throw problem(409, 'Ein Teil der Quellen wurde inzwischen veröffentlicht. Starte die Analyse erneut.');
    const evidence = this.#recordFindings(course, result, sources);
    const bases = new Map();
    const support = new Map();
    const proposals = new Map();
    for (const change of result.changes) {
      const evidenceIds = change.evidenceIds;
      if (!evidenceIds.length || evidenceIds.some(id => !evidence.has(id))) throw problem(400, 'Unbekannter Quellenverweis.');
      if (change.kind === 'new') {
        this.#createConcept(course, { ...change, evidenceIds }, 'analysis');
        continue;
      }
      const id = change.conceptId;
      if (!bases.has(id)) bases.set(id, this.#current(course, id));
      const current = bases.get(id);
      checkRevision(change.baseRevision);
      const original = current.revision === change.baseRevision ? current : this.#revision(course, id, change.baseRevision);
      if (change.kind === 'support' && fields.every(field => original[field] === current[field])) {
        support.set(id, [...(support.get(id) || []), ...evidenceIds]);
      } else if (change.kind === 'support') {
        const review = {
          ...change, ...content(current), kind: 'uncertain',
          reason: 'Das Konzept wurde seit der Analyse bearbeitet. Prüfe, ob der Beleg zur aktuellen Formulierung passt. ' + change.reason
        };
        this.#queueProposal(proposals, review, evidenceIds, original, current.revision);
      } else if (change.kind === 'conflict' || change.kind === 'uncertain') {
        this.#queueProposal(proposals, change, evidenceIds, original, change.baseRevision);
      } else {
        throw problem(400, 'Unbekannte Änderungsart.');
      }
    }
    for (const [id, evidenceIds] of support) {
      const current = bases.get(id);
      const combined = unique([...current.evidenceIds, ...evidenceIds]);
      if (combined.length > current.evidenceIds.length)
        this.#saveRevision(course, { ...current, evidenceIds: combined }, 'analysis', current.edited);
    }
    for (const { change, evidenceIds, original, expected } of proposals.values()) {
      const baseRevision = bases.get(change.conceptId).revision === expected
        ? this.#current(course, change.conceptId).revision
        : expected;
      this.#saveProposal(course, change, evidenceIds, original, baseRevision);
    }
  }

  #queueProposal(proposals, change, evidenceIds, original, expected) {
    const key = JSON.stringify([change.kind, change.conceptId, original.revision, unique(evidenceIds).sort(), content(change)]);
    proposals.set(key, { change, evidenceIds, original, expected });
  }

  #createConcept(course, entry, author) {
    const id = randomUUID();
    checkContent(entry);
    this.db.prepare('INSERT INTO concepts VALUES(?,?,0)').run(course, id);
    return this.#saveRevision(course, { id, revision: 0, ...content(entry), evidenceIds: unique(entry.evidenceIds) }, author, false);
  }

  #saveRevision(course, entry, author, edited) {
    const revision = entry.revision + 1;
    const payload = { ...entry, revision, author, edited };
    this.db.prepare('INSERT INTO concept_revisions VALUES(?,?,?,?)').run(course, entry.id, revision, JSON.stringify(payload));
    this.db.prepare('UPDATE concepts SET revision=? WHERE course=? AND id=?').run(revision, course, entry.id);
    return payload;
  }

  #current(course, id) {
    const row = this.db.prepare(`SELECT r.payload FROM concepts c JOIN concept_revisions r
      USING(course, id, revision) WHERE c.course=? AND c.id=?`).get(course, id);
    if (!row) throw problem(404, 'Konzept fehlt.');
    return JSON.parse(row.payload);
  }

  #revision(course, id, revision) {
    const row = this.db.prepare('SELECT payload FROM concept_revisions WHERE course=? AND id=? AND revision=?')
      .get(course, id, revision);
    if (!row) throw problem(409, 'Die Ausgangsrevision fehlt. Starte die Analyse erneut.');
    return JSON.parse(row.payload);
  }

  #checkCurrent(current, baseRevision) {
    if (current.revision !== baseRevision) throw problem(409, 'Das Konzept wurde inzwischen geändert.');
  }

  #saveProposal(course, change, evidenceIds, original, baseRevision) {
    const originalEvidenceIds = unique(change.originalEvidenceIds ?? original.evidenceIds);
    if (originalEvidenceIds.some(id => !original.evidenceIds.includes(id)))
      throw problem(400, 'Unbekannter ursprünglicher Quellenverweis.');
    const proposed = { ...content(change), evidenceIds: unique([...originalEvidenceIds, ...evidenceIds]) };
    checkContent(proposed);
    const proposal = {
      id: randomUUID(), kind: change.kind, conceptId: change.conceptId, baseRevision,
      reason: change.reason, evidenceIds: unique(evidenceIds), originalEvidenceIds, original, proposed
    };
    this.db.prepare("INSERT INTO concept_proposals VALUES(?,?,?,'pending',?)")
      .run(course, proposal.id, proposal.conceptId, JSON.stringify(proposal));
  }

  #proposalView(course, proposal, status) {
    const current = this.#current(course, proposal.conceptId);
    return { ...proposal, status, currentRevision: current.revision, current };
  }
}
