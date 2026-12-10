import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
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
      UPDATE runs SET status='failed', detail='Server wurde neu gestartet.' WHERE status='running';
    `);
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
  publish(course, overview) {
    this.db.prepare("UPDATE runs SET overview=?,status='complete',detail='' WHERE course=?").run(JSON.stringify(overview), course);
  }
  state(course) {
    return this.db.prepare('SELECT status,detail FROM runs WHERE course=?').get(course) || { status: 'idle', detail: '' };
  }
  overview(course) {
    const row = this.db.prepare('SELECT overview FROM runs WHERE course=?').get(course);
    return row?.overview && JSON.parse(row.overview);
  }
}
