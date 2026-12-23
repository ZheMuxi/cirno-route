import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PreferenceModel, createPreferenceEvent, PREFERENCE_STATE_MAX_BYTES } from './preference-model.mjs';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const OWNER = /^(\d+)-([a-f0-9-]{36})$/;
const MAX_BYTES = PREFERENCE_STATE_MAX_BYTES + 160;
const VERSION = '1';

class PreferenceError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function forget(file, action = unlinkSync) {
  try { action(file); } catch {}
}

function reapAbandonedLock(lock) {
  let names;
  try { names = readdirSync(lock); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names) {
    const owner = OWNER.exec(name);
    if (!owner || !UUID.test(owner[2])) continue;
    const pid = Number(owner[1]);
    if (!Number.isSafeInteger(pid) || pid < 1) continue;
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') forget(join(lock, name)); }
  }
}

async function lockFile(file) {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(`${lock}.`);
  const owner = `${process.pid}-${randomUUID()}`;
  let acquired = false;
  try {
    writeFileSync(join(staging, owner), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        // A populated directory can replace only a missing or empty lock. A
        // reaper removes an exact dead owner's entry, which cannot remove a new
        // writer's lock even if multiple processes reap at once.
        renameSync(staging, lock);
        acquired = true;
        return () => { forget(join(lock, owner)); forget(lock, rmdirSync); };
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        reapAbandonedLock(lock);
        await delay(15);
      }
    }
    throw new PreferenceError('PREFERENCES_BUSY');
  } finally {
    if (!acquired) { forget(join(staging, owner)); forget(staging, rmdirSync); }
  }
}

function statKey(stat) {
  return stat ? `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}` : '';
}

function readModelFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_BYTES)) throw new PreferenceError('PREFERENCES_FILE_INVALID');
    const raw = Buffer.alloc(Number(stat.size) + 1);
    let bytes = 0;
    while (bytes < raw.length) {
      const read = readSync(fd, raw, bytes, raw.length - bytes, null);
      if (!read) break;
      bytes += read;
    }
    if (bytes !== Number(stat.size)) throw new PreferenceError('PREFERENCES_FILE_INVALID');
    const data = JSON.parse(raw.toString('utf8', 0, bytes));
    if (data?.schema_version !== VERSION || Object.keys(data).length !== 4 || typeof data.enabled !== 'boolean'
      || !(data.generation === null || (typeof data.generation === 'string' && UUID.test(data.generation)))
      || !data.model) throw new PreferenceError('PREFERENCES_FILE_INVALID');
    return { key: statKey(stat), enabled: data.enabled, generation: data.generation,
      model: new PreferenceModel(data.model), count: data.model.events.length };
  } finally { closeSync(fd); }
}

export class PreferenceStore {
  #cache;

  constructor(config) {
    this.file = config?.file;
    this.defaultEnabled = config?.enabled === true;
  }

  #fresh() {
    return { enabled: this.defaultEnabled, generation: null, model: new PreferenceModel(), count: 0 };
  }

  #read() {
    const stat = lstatSync(this.file, { bigint: true, throwIfNoEntry: false });
    const key = statKey(stat);
    if (this.#cache?.key !== key) {
      try {
        if (stat && !stat.isFile()) throw new PreferenceError('PREFERENCES_FILE_INVALID');
        this.#cache = stat ? readModelFile(this.file) : { ...this.#fresh(), key };
      } catch (error) {
        // Removal between stat and open is safe; look again on the next call.
        if (error.code === 'ENOENT') return this.#fresh();
        this.#cache = { key, error: new PreferenceError('PREFERENCES_FILE_INVALID') };
      }
    }
    if (this.#cache.error) throw this.#cache.error;
    return this.#cache;
  }

  #write({ enabled, generation, model }) {
    const state = model.exportState();
    const raw = JSON.stringify({ schema_version: VERSION, enabled, generation, model: state }) + '\n';
    if (Buffer.byteLength(raw) > MAX_BYTES) throw new PreferenceError('PREFERENCES_CAPACITY_REACHED');
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, raw);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.file);
      const key = statKey(lstatSync(this.file, { bigint: true }));
      this.#cache = { key, enabled, generation, model, count: state.events.length };
    } finally {
      if (fd !== undefined) closeSync(fd);
      forget(temporary);
    }
  }

  async #update(change, clearInvalid = false) {
    let unlock;
    try {
      unlock = await lockFile(this.file);
      let previous;
      try { previous = this.#read(); }
      catch (error) {
        if (!clearInvalid) throw error;
        previous = { ...this.#fresh(), enabled: false };
      }
      const next = change(previous);
      if (!next) return false;
      this.#write(next);
      return true;
    } catch (error) {
      throw error instanceof PreferenceError ? error : new PreferenceError('PREFERENCES_SAVE_FAILED');
    } finally { unlock?.(); }
  }

  generation() {
    try { return this.#read().generation; }
    catch { return undefined; }
  }

  lookup({ text, scope }) {
    if (!this.file) return null;
    try {
      const data = this.#read();
      return data.enabled ? data.model.predict({ text, scope }) : null;
    } catch { return null; }
  }

  async record({ text, scope, modelId, source, id, shouldRecord }) {
    if (!this.file || typeof id !== 'string' || !id || Buffer.byteLength(id) > 512) return false;
    try {
      const initial = this.#read();
      if (!initial.enabled || (shouldRecord && !shouldRecord())) return false;
      const event = createPreferenceEvent({ text, scope, modelId, source, receipt: id });
      if (!event) return false;
      return await this.#update(previous => {
        if (!previous.enabled || initial.generation !== previous.generation
          || (shouldRecord && !shouldRecord())) return null;
        // Mutate a copy so a failed save cannot affect routing in this process.
        const model = new PreferenceModel(previous.model.exportState());
        return model.addEvent(event) ? { ...previous, model } : null;
      });
    } catch { return false; }
  }

  status() {
    if (!this.file) return { configured: false, enabled: false, observations: 0 };
    try {
      const data = this.#read();
      return { configured: true, enabled: data.enabled, observations: data.count };
    } catch { return { configured: true, enabled: false, observations: 0, error: 'PREFERENCES_FILE_INVALID' }; }
  }

  configure({ enabled, clear = false }) {
    if (!this.file) throw new PreferenceError('PREFERENCES_UNAVAILABLE');
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new PreferenceError('PREFERENCES_CONFIG_INVALID');
    return this.#update(previous => {
      const nextEnabled = enabled ?? previous.enabled;
      if (!clear && nextEnabled === previous.enabled && (enabled === undefined || previous.key)) return null;
      return { enabled: nextEnabled, generation: randomUUID(), model: clear ? new PreferenceModel() : previous.model };
    }, clear);
  }
}

export function registerPreferenceCommand(pi, store, { notice, onChange, availability } = {}) {
  const show = notice ?? ((message, ctx) => ctx.ui.notify(message, 'info'));
  pi.registerCommand('bakaprefs', {
    description: '学习模型偏好：status / on / off / clear',
    handler: async (args, ctx) => {
      const option = args.trim().toLowerCase() || 'status';
      if (!['status', 'on', 'off', 'clear'].includes(option)) {
        show('用法：/baka prefs status | on | off | clear', ctx);
        return;
      }
      if (!store?.status().configured) { show('模型偏好学习未配置。', ctx); return; }
      try {
        if (option !== 'status') {
          onChange?.();
          await store.configure(option === 'clear' ? { clear: true } : { enabled: option === 'on' });
        }
        const status = store.status();
        if (status.error) throw new PreferenceError(status.error);
        show(`模型偏好学习：${status.enabled ? '开' : '关'}；${status.observations} 条记录。` + (status.enabled ? availability?.(ctx) ?? '' : ''), ctx);
      } catch (error) {
        const message = error?.code === 'PREFERENCES_FILE_INVALID'
          ? '模型偏好记录不可读取。可用 /baka prefs clear 重置记录。'
          : '模型偏好设置暂时不可更新。';
        show(message, ctx);
      }
    },
  });
}
