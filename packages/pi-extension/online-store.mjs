import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const MODES = new Set(['off', 'local', 'hybrid']);
const MAX_STATE_BYTES = 1024 * 1024;
const BUSY_TIMEOUT_MS = 1500;
const HASH = /^[a-f0-9]{64}$/;
const CONTEXT_TOLERANCE = 8 * Number.EPSILON;
export const EVIDENCE = Object.freeze({ human: 1, review: 0.6, format: 0.1 });

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function ownedByUser(info) {
  return typeof process.getuid !== 'function' || info.uid === process.getuid();
}

function trustedSystemAlias(path, info) {
  // macOS exposes its standard temporary directories through these aliases.
  return process.platform === 'darwin' && info.uid === 0 && ['/tmp', '/var'].includes(path)
    && realpathSync(path) === `/private${path}`;
}

function prepareDirectory(path, create) {
  const parent = dirname(path);
  if (parent !== path) prepareDirectory(parent, create);
  let info = stat(path);
  if (!info && create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    info = stat(path);
  }
  if (info && !info.isDirectory() && !trustedSystemAlias(path, info)) {
    throw new Error('ONLINE_STORE_PATH_INVALID');
  }
}

function checkPrivateFile(path) {
  const info = stat(path);
  if (info && (!info.isFile() || !ownedByUser(info) || info.nlink !== 1 || (info.mode & 0o077) !== 0)) {
    throw new Error('ONLINE_STORE_FILE_INVALID');
  }
  return info;
}

function prepareFile(file, create) {
  const directory = dirname(file);
  prepareDirectory(directory, create);
  const info = stat(directory);
  if (!info?.isDirectory() || !ownedByUser(info) || (info.mode & 0o077) !== 0) {
    throw new Error('ONLINE_STORE_DIRECTORY_INVALID');
  }
  for (const suffix of ['-journal', '-wal', '-shm']) checkPrivateFile(file + suffix);
  if (!checkPrivateFile(file)) {
    if (!create) return false;
    try {
      const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      closeSync(fd);
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return !!checkPrivateFile(file);
}

function validateArmId(armId) {
  if (typeof armId !== 'string' || !HASH.test(armId)) throw new TypeError('ONLINE_STORE_ARM_INVALID');
}

function validateContextId(contextId) {
  if (typeof contextId !== 'string' || contextId.length !== 64 || !HASH.test(contextId)) {
    throw new TypeError('ONLINE_STORE_CONTEXT_INVALID');
  }
}

function decodeContext(row) {
  if (!row) return null;
  const { count, mass, centered } = row;
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(mass) || mass <= 0 || mass > count
    || !Number.isFinite(centered) || Math.abs(centered) - mass / 2 > mass * CONTEXT_TOLERANCE) {
    throw new TypeError('ONLINE_STORE_CONTEXT_INVALID');
  }
  return { count, mass, centered };
}

function encodeState(state) {
  if (!(state instanceof Float64Array) || !state.length || state.byteLength > MAX_STATE_BYTES
    || !state.every(Number.isFinite)) throw new TypeError('ONLINE_STORE_STATE_INVALID');
  const bytes = Buffer.allocUnsafe(state.byteLength);
  for (let i = 0; i < state.length; i++) bytes.writeDoubleLE(state[i], i * 8);
  return bytes;
}

function decodeState(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_STATE_BYTES
    || bytes.byteLength % 8 !== 0) throw new Error('ONLINE_STORE_STATE_INVALID');
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const state = new Float64Array(bytes.byteLength / 8);
  for (let i = 0; i < state.length; i++) state[i] = view.readDoubleLE(i * 8);
  if (!state.every(Number.isFinite)) throw new Error('ONLINE_STORE_STATE_INVALID');
  return state;
}

export function openPrivateDatabase(file, create) {
  if (!create && !stat(file)) return null;
  if (!prepareFile(file, create)) {
    if (create) throw new Error('ONLINE_STORE_FILE_INVALID');
    return null;
  }
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(file);
}

export function transaction(db, write, action) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export class OnlineStore {
  #db;
  #closed = false;
  #file;
  #version;
  #initial;

  constructor(file, version) {
    if (typeof file !== 'string' || !file || typeof version !== 'string' || !version || version.length > 256) {
      throw new TypeError('ONLINE_STORE_CONFIG_INVALID');
    }
    this.#file = resolve(file);
    this.#version = version;
    this.#initial = { mode: null, generation: hash(JSON.stringify([this.#file, version])), arms: 0, updates: 0 };
  }

  #connect(create = false) {
    if (this.#closed) throw new Error('ONLINE_STORE_CLOSED');
    if (this.#db) return this.#db;
    const db = openPrivateDatabase(this.#file, create);
    if (!db) return null;
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
        PRAGMA cache_size = -1024;
        PRAGMA temp_store = MEMORY;
        PRAGMA trusted_schema = OFF;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS online_config (
          version TEXT PRIMARY KEY, mode TEXT CHECK (mode IN ('off', 'local', 'hybrid')),
          generation TEXT NOT NULL, arms INTEGER NOT NULL CHECK (arms >= 0),
          updates INTEGER NOT NULL CHECK (updates >= 0)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS online_arms (
          version TEXT NOT NULL, arm_id TEXT NOT NULL, state BLOB NOT NULL,
          count INTEGER NOT NULL CHECK (count > 0), PRIMARY KEY (version, arm_id)
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS online_receipts (
          version TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY (version, receipt)
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS online_contexts (
          version TEXT NOT NULL, arm_id TEXT NOT NULL, context_id TEXT NOT NULL,
          count INTEGER NOT NULL CHECK (count > 0), mass REAL NOT NULL CHECK (mass > 0 AND mass <= count),
          centered REAL NOT NULL CHECK (abs(centered) - mass / 2 <= mass * ${CONTEXT_TOLERANCE}),
          PRIMARY KEY (version, arm_id, context_id)
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS online_exploration (
          version TEXT PRIMARY KEY, count INTEGER NOT NULL CHECK (count > 0),
          last_trial INTEGER CHECK (last_trial > 0 AND last_trial <= count)
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS online_exploration_contexts (
          version TEXT NOT NULL, context_id TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
          effective_count REAL NOT NULL DEFAULT 0 CHECK (effective_count >= 0),
          last_trial INTEGER CHECK (last_trial > 0 AND last_trial <= count),
          PRIMARY KEY (version, context_id)
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS online_exploration_arms (
          version TEXT NOT NULL, context_id TEXT NOT NULL, arm_id TEXT NOT NULL,
          selection_count INTEGER NOT NULL DEFAULT 0 CHECK (selection_count >= 0),
          last_selected INTEGER CHECK (last_selected > 0),
          last_trial_global INTEGER CHECK (last_trial_global > 0),
          last_trial_context INTEGER CHECK (last_trial_context > 0),
          last_negative INTEGER CHECK (last_negative >= 0),
          consecutive_negative INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_negative >= 0),
          CHECK ((selection_count = 0) = (last_selected IS NULL)),
          CHECK ((last_trial_global IS NULL) = (last_trial_context IS NULL)),
          CHECK (last_trial_context <= last_selected),
          CHECK ((consecutive_negative = 0) = (last_negative IS NULL)),
          PRIMARY KEY (version, context_id, arm_id)
        ) WITHOUT ROWID, STRICT;`);
      this.#db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  #status(db) {
    if (!db) return { ...this.#initial };
    const row = db.prepare('SELECT mode, generation, arms, updates FROM online_config WHERE version = ?')
      .get(this.#version);
    return row ? { ...row } : { ...this.#initial };
  }

  #saveStatus(db, { mode, generation, arms, updates }) {
    db.prepare(`INSERT INTO online_config (version, mode, generation, arms, updates) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (version) DO UPDATE SET mode = excluded.mode, generation = excluded.generation,
        arms = excluded.arms, updates = excluded.updates`).run(this.#version, mode, generation, arms, updates);
  }

  status() {
    return this.#status(this.#connect());
  }

  read(armIds, contextId) {
    const ids = new Set(armIds);
    for (const id of ids) validateArmId(id);
    if (contextId !== undefined) validateContextId(contextId);
    const db = this.#connect();
    const result = new Map();
    if (!db || !ids.size) return result;
    return transaction(db, false, () => {
      const select = db.prepare('SELECT state, count FROM online_arms WHERE version = ? AND arm_id = ?');
      const selectContext = contextId === undefined ? null : db.prepare(
        'SELECT count, mass, centered FROM online_contexts WHERE version = ? AND arm_id = ? AND context_id = ?');
      for (const id of ids) {
        const row = select.get(this.#version, id);
        if (!row) continue;
        let data;
        try { data = { state:decodeState(row.state), count:row.count }; }
        catch {
          // Keep a corrupt arm distinct from one with no history. Never train
          // over the corrupt record or discard the other candidates' states.
          result.set(id, { invalid:true });
          continue;
        }
        if (selectContext) {
          try { data.context = decodeContext(selectContext.get(this.#version, id, contextId)); }
          catch { data.context = { invalid:true }; }
        }
        result.set(id, data);
      }
      return result;
    });
  }

  readExploration(armIds, contextId) {
    const ids = new Set(armIds);
    for (const id of ids) validateArmId(id);
    validateContextId(contextId);
    const db = this.#connect();
    const result = { globalCount: 0, contextCount: 0, lastGlobalTrial: null, lastContextTrial: null,
      effectiveCount: 0, arms: new Map() };
    const defaults = { selectionCount: 0, lastSelectedContextCount: null, lastTrialGlobalCount: null,
      lastTrialContextCount: null, lastNegativeContextCount: null, consecutiveHumanNegative: 0 };
    for (const id of ids) result.arms.set(id, { ...defaults });
    if (!db) return result;
    return transaction(db, false, () => {
      const global = db.prepare('SELECT count, last_trial FROM online_exploration WHERE version = ?')
        .get(this.#version);
      const context = db.prepare(`SELECT count, effective_count, last_trial FROM online_exploration_contexts
        WHERE version = ? AND context_id = ?`).get(this.#version, contextId);
      result.globalCount = global?.count ?? 0;
      result.contextCount = context?.count ?? 0;
      result.lastGlobalTrial = global?.last_trial ?? null;
      result.lastContextTrial = context?.last_trial ?? null;
      result.effectiveCount = context?.effective_count ?? 0;
      const select = db.prepare(`SELECT selection_count AS selectionCount,
        last_selected AS lastSelectedContextCount, last_trial_global AS lastTrialGlobalCount,
        last_trial_context AS lastTrialContextCount, last_negative AS lastNegativeContextCount,
        consecutive_negative AS consecutiveHumanNegative FROM online_exploration_arms
        WHERE version = ? AND context_id = ? AND arm_id = ?`);
      for (const id of ids) {
        const row = select.get(this.#version, contextId, id);
        if (row) result.arms.set(id, { ...row });
      }
      return result;
    });
  }

  recordSelection({ generation, contextId, armId, trial = false }) {
    validateArmId(armId);
    validateContextId(contextId);
    if (typeof generation !== 'string' || typeof trial !== 'boolean') {
      throw new TypeError('ONLINE_STORE_SELECTION_INVALID');
    }
    const db = this.#connect() ?? (generation === this.#initial.generation ? this.#connect(true) : null);
    if (!db) return false;
    return transaction(db, true, () => {
      const status = this.#status(db);
      if (status.mode === 'off' || status.generation !== generation) return false;
      const lastTrial = trial ? 1 : null;
      const global = db.prepare(`INSERT INTO online_exploration (version, count, last_trial) VALUES (?, 1, ?)
        ON CONFLICT (version) DO UPDATE SET count = count + 1,
          last_trial = CASE WHEN excluded.last_trial IS NOT NULL THEN count + 1 ELSE last_trial END
        RETURNING count`).get(this.#version, lastTrial);
      const context = db.prepare(`INSERT INTO online_exploration_contexts (version, context_id, count, last_trial)
        VALUES (?, ?, 1, ?) ON CONFLICT (version, context_id) DO UPDATE SET count = count + 1,
          last_trial = CASE WHEN excluded.last_trial IS NOT NULL THEN count + 1 ELSE last_trial END
        RETURNING count`).get(this.#version, contextId, lastTrial);
      db.prepare(`INSERT INTO online_exploration_arms
        (version, context_id, arm_id, selection_count, last_selected, last_trial_global, last_trial_context)
        VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT (version, context_id, arm_id)
        DO UPDATE SET selection_count = selection_count + 1, last_selected = excluded.last_selected,
          last_trial_global = coalesce(excluded.last_trial_global, last_trial_global),
          last_trial_context = coalesce(excluded.last_trial_context, last_trial_context)`)
        .run(this.#version, contextId, armId, context.count, trial ? global.count : null, trial ? context.count : null);
      return true;
    });
  }

  #recordContextEvidence(db, { contextId, armId, reward, source }) {
    const context = db.prepare(`INSERT INTO online_exploration_contexts (version, context_id, effective_count)
      VALUES (?, ?, ?) ON CONFLICT (version, context_id)
      DO UPDATE SET effective_count = effective_count + excluded.effective_count RETURNING count`)
      .get(this.#version, contextId, EVIDENCE[source]);
    if (source !== 'human') return;
    const negative = reward < 0.5;
    db.prepare(`INSERT INTO online_exploration_arms
      (version, context_id, arm_id, last_negative, consecutive_negative)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (version, context_id, arm_id)
      DO UPDATE SET last_negative = excluded.last_negative,
        consecutive_negative = CASE WHEN excluded.consecutive_negative = 0 THEN 0 ELSE consecutive_negative + 1 END`)
      .run(this.#version, contextId, armId, negative ? context.count : null, negative ? 1 : 0);
  }

  record({ id, armId, reward, generation, contextId, source = 'human' }, evolve, evolveContext) {
    validateArmId(armId);
    if (contextId !== undefined) {
      validateContextId(contextId);
      if (typeof evolveContext !== 'function') throw new TypeError('ONLINE_STORE_CONTEXT_INVALID');
    }
    if (typeof id !== 'string' || !id || id.length > 512 || typeof generation !== 'string'
      || typeof reward !== 'number' || !Number.isFinite(reward) || reward < 0 || reward > 1
      || typeof source !== 'string' || !Object.hasOwn(EVIDENCE, source)
      || typeof evolve !== 'function') throw new TypeError('ONLINE_STORE_RECORD_INVALID');
    const db = this.#connect() ?? (generation === this.#initial.generation ? this.#connect(true) : null);
    if (!db) return false;
    const receipt = hash(id);
    return transaction(db, true, () => {
      const status = this.#status(db);
      if (status.mode === 'off' || status.generation !== generation) return false;
      const inserted = db.prepare('INSERT OR IGNORE INTO online_receipts (version, receipt) VALUES (?, ?)')
        .run(this.#version, receipt);
      if (inserted.changes === 0) return false;
      const previous = db.prepare('SELECT state, count FROM online_arms WHERE version = ? AND arm_id = ?')
        .get(this.#version, armId);
      const previousContext = contextId === undefined ? null : decodeContext(db.prepare(
        'SELECT count, mass, centered FROM online_contexts WHERE version = ? AND arm_id = ? AND context_id = ?')
        .get(this.#version, armId, contextId));
      const state = encodeState(evolve(previous ? decodeState(previous.state) : null));
      const count = (previous?.count ?? 0) + 1;
      db.prepare(`INSERT INTO online_arms (version, arm_id, state, count) VALUES (?, ?, ?, ?)
        ON CONFLICT (version, arm_id) DO UPDATE SET state = excluded.state, count = excluded.count`)
        .run(this.#version, armId, state, count);
      if (contextId !== undefined) {
        const contextCount = (previousContext?.count ?? 0) + 1;
        const next = evolveContext(previousContext);
        const context = decodeContext({ count:contextCount, mass:next?.mass, centered:next?.centered });
        db.prepare(`INSERT INTO online_contexts (version, arm_id, context_id, count, mass, centered)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (version, arm_id, context_id)
          DO UPDATE SET count = excluded.count, mass = excluded.mass, centered = excluded.centered`)
          .run(this.#version, armId, contextId, context.count, context.mass, context.centered);
        this.#recordContextEvidence(db, { contextId, armId, reward, source });
      }
      this.#saveStatus(db, { ...status, arms: status.arms + (previous ? 0 : 1), updates: status.updates + 1 });
      return true;
    });
  }

  configure({ mode, clear = false } = {}) {
    if ((mode !== undefined && !MODES.has(mode)) || typeof clear !== 'boolean') {
      throw new TypeError('ONLINE_STORE_CONFIG_INVALID');
    }
    if (mode === undefined && !clear) return this.status();
    const db = this.#connect(true);
    return transaction(db, true, () => {
      const previous = this.#status(db);
      const nextMode = mode ?? previous.mode;
      if (!clear && nextMode === previous.mode) return previous;
      if (clear) {
        db.prepare('DELETE FROM online_arms WHERE version = ?').run(this.#version);
        db.prepare('DELETE FROM online_receipts WHERE version = ?').run(this.#version);
        db.prepare('DELETE FROM online_contexts WHERE version = ?').run(this.#version);
        db.prepare('DELETE FROM online_exploration WHERE version = ?').run(this.#version);
        db.prepare('DELETE FROM online_exploration_contexts WHERE version = ?').run(this.#version);
        db.prepare('DELETE FROM online_exploration_arms WHERE version = ?').run(this.#version);
      }
      const next = { mode: nextMode, generation: randomUUID(), arms: clear ? 0 : previous.arms,
        updates: clear ? 0 : previous.updates };
      this.#saveStatus(db, next);
      return next;
    });
  }

  close() {
    this.#db?.close();
    this.#db = undefined;
    this.#closed = true;
  }
}
