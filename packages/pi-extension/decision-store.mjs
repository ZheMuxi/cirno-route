import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { openPrivateDatabase, transaction } from './online-store.mjs';

const MAX_BYTES = 8 * 1024 * 1024;

// One row per settled user task. Workers share its retention and privacy
// boundary. Candidate details stay off the common statistics query path.
export class DecisionStore {
  #db;
  constructor({ file, enabled, limit = 500 }) {
    this.file = resolve(file);
    this.limit = limit;
    this.initial = { enabled, generation:'initial' };
  }
  #connect(create = false) {
    if (this.#db) return this.#db;
    const db = openPrivateDatabase(this.file,create);
    if (!db) return null;
    try {
      db.exec('PRAGMA busy_timeout=75; PRAGMA cache_size=-512; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;'
        + 'CREATE TABLE IF NOT EXISTS log_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, generation TEXT NOT NULL) STRICT;'
        + 'CREATE TABLE IF NOT EXISTS decisions (seq INTEGER PRIMARY KEY, group_id TEXT UNIQUE NOT NULL, bytes INTEGER NOT NULL,'
        + ' summary TEXT NOT NULL, details TEXT NOT NULL) STRICT;');
      this.#db = db;
      return db;
    } catch (e) { db.close(); throw e; }
  }

  status() {
    const row = this.#connect()?.prepare('SELECT enabled,generation FROM log_settings WHERE id=1').get();
    return row ? { enabled:row.enabled === 1, generation:row.generation } : { ...this.initial };
  }

  configure(action) {
    if (!['on','off','clear'].includes(action)) throw Error('INVALID_HISTORY_ACTION');
    const db = this.#connect(true);
    transaction(db,true,() => {
      const was = this.status();
      if (action === 'clear') db.exec('DELETE FROM decisions');
      const enabled = action === 'clear' ? was.enabled : action === 'on';
      if (enabled === was.enabled && action !== 'clear') return;
      db.prepare('INSERT OR REPLACE INTO log_settings VALUES (1,?,?)').run(+enabled,randomUUID());
    });
  }

  #allowed(generation) {
    const state = this.status();
    return state.enabled && generation === state.generation;
  }

  append(generation, group, rows) {
    if (!this.#allowed(generation)) return false;
    const db = this.#connect(true);
    const summary = JSON.stringify(rows.map(({ detail, ...row }) => row));
    const details = JSON.stringify(rows.map(row => row.detail));
    const bytes = Buffer.byteLength(summary) + Buffer.byteLength(details);
    if (bytes > MAX_BYTES) throw Error('DECISION_TOO_LARGE');
    return transaction(db,true,() => {
      if (!this.#allowed(generation)) return false;
      const result = db.prepare('INSERT OR IGNORE INTO decisions(group_id,bytes,summary,details) VALUES (?,?,?,?)')
        .run(group,bytes,summary,details);
      if (!result.changes) return false;
      // Enforce both budgets without reading any older scorecards into JS.
      const { total, n } = db.prepare('SELECT sum(bytes) AS total,count(*) AS n FROM decisions').get();
      if (n > this.limit || total > MAX_BYTES) {
        db.prepare('DELETE FROM decisions WHERE seq <= (SELECT max(seq) FROM (SELECT seq,'
          + 'row_number() OVER (ORDER BY seq DESC) AS n,sum(bytes) OVER (ORDER BY seq DESC) AS size '
          + 'FROM decisions) WHERE n>? OR size>?)').run(this.limit,MAX_BYTES);
      }
      return true;
    });
  }

  // A later manual rating may fill one unreviewed root, never resurrect a
  // cleared, evicted or paused run. No Pi message or session ID is used.
  feedback(generation, group, rating) {
    if (!['good','bad'].includes(rating)) return false;
    const db = this.#connect();
    if (!db) return false;
    return transaction(db,true,() => {
      if (!this.#allowed(generation)) return false;
      const found = db.prepare('SELECT summary FROM decisions WHERE group_id=?').get(group);
      if (!found) return false;
      const rows = JSON.parse(found.summary);
      if (rows[0].feedback !== 'none' || rows[0].outcome !== 'completed') return false;
      rows[0].feedback = rating;
      db.prepare('UPDATE decisions SET summary=? WHERE group_id=?').run(JSON.stringify(rows),group);
      return true;
    });
  }

  rows(limit = this.limit) {
    const db = this.#connect();
    if (!db) return [];
    const rows = [];
    for (const item of db.prepare('SELECT group_id,summary FROM decisions ORDER BY seq DESC LIMIT ?').iterate(limit)) {
      for (const row of JSON.parse(item.summary)) rows.push({ ...row, group:item.group_id });
    }
    return rows;
  }

  detail(group) {
    const found = this.#connect()?.prepare('SELECT summary,details FROM decisions WHERE group_id=?').get(group);
    if (!found) return [];
    const details = JSON.parse(found.details);
    return JSON.parse(found.summary).map((row,i) => ({ ...row, detail:details[i] }));
  }

  close() {
    this.#db?.close();
    this.#db = undefined;
  }
}
