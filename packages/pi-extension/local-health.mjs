import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const modelId = 'cirno-gemma-e4b';
const modelBase = 'http://127.0.0.1:18080/v1';
const modelList = new URL(modelBase + '/models');
const bodyLimit = 64 * 1024;
const supervisorFlag = '--supervise-cirno-local';
const modulePath = fileURLToPath(import.meta.url);

export function isManagedLocal(model) {
  return model?.provider === 'cirno-local' && model.id === modelId
    && model.api === 'openai-completions'
    && (model.baseUrl === modelBase || model.baseUrl === modelBase + '/');
}

function probeModels(token, signal, sendRequest) {
  return new Promise(resolve => {
    // Direct HTTP to the fixed numeric loopback address, with no redirect handling.
    const req = sendRequest(modelList, {
      method: 'GET', agent: false, signal,
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    }, res => {
      if (res.statusCode !== 200) {
        res.destroy();
        resolve(res.statusCode === 503 ? 'LOCAL_INFERENCE_LOADING' : 'LOCAL_INFERENCE_HTTP_ERROR');
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > bodyLimit) {
          res.destroy();
          resolve('LOCAL_INFERENCE_BAD_RESPONSE');
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        try {
          const models = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.data;
          if (!Array.isArray(models)) resolve('LOCAL_INFERENCE_BAD_RESPONSE');
          else resolve(models.some(model => model?.id === modelId) ? null : 'LOCAL_INFERENCE_MODEL_MISSING');
        } catch {
          resolve('LOCAL_INFERENCE_BAD_RESPONSE');
        }
      });
      res.once('error', () => resolve('LOCAL_INFERENCE_UNREACHABLE'));
    });
    req.once('error', error => resolve(error.code === 'ECONNREFUSED'
      ? 'LOCAL_INFERENCE_REFUSED' : 'LOCAL_INFERENCE_UNREACHABLE'));
    req.end();
  });
}

function launchSupervisor(project) {
  const env = Object.fromEntries([
    'PATH', 'HOME', 'XDG_CACHE_HOME', 'HF_HOME', 'HF_HUB_CACHE', 'LLAMA_CACHE', 'TMPDIR',
  ].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const child = spawn(process.execPath, [modulePath, supervisorFlag], {
    cwd: project, env: { ...env, HF_HUB_OFFLINE: '1' },
    detached: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.unref();
  child.stdin.unref?.();
  return child;
}

export class LocalInferenceHealth {
  constructor(project, {
    sendRequest = request, probeTimeoutMs = 700, startupTimeoutMs = 30_000, pollIntervalMs = 350,
  } = {}) {
    this.project = resolve(project);
    this.sendRequest = sendRequest;
    this.probeTimeoutMs = probeTimeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.lifetime = new AbortController();
    this.service = null;
    this.releasing = null;
  }

  async check(model, { signal, start = true } = {}) {
    if (!isManagedLocal(model)) return { status: 'unmanaged' };
    const active = signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal;
    const cancelled = { status: 'cancelled' };
    const unavailable = code => ({ status: 'unavailable', code });
    if (active.aborted) return cancelled;

    let token;
    try {
      token = (await readFile(join(this.project, '.runtime', 'llama.token'), {
        encoding: 'utf8', signal: active,
      })).trim();
      if (!/^[\x21-\x7e]{32,512}$/.test(token)) return unavailable('LOCAL_INFERENCE_TOKEN_INVALID');
    } catch {
      return active.aborted ? cancelled : unavailable('LOCAL_INFERENCE_TOKEN_MISSING');
    }

    const probe = signal => probeModels(token,
      AbortSignal.any([signal, AbortSignal.timeout(this.probeTimeoutMs)]), this.sendRequest);
    let service;
    let deadline;
    try {
      let code = await probe(active);
      if (active.aborted) return cancelled;
      if (!code) {
        if (this.service) this.service.ready = true;
        return { status: 'ready' };
      }
      if (!start || code !== 'LOCAL_INFERENCE_REFUSED') return unavailable(code);
      if (this.releasing) await this.releasing;
      if (active.aborted) return cancelled;
      service = this.service ?? this.startService();
      if (service.waiters++ === 0) service.ready = false;
      deadline = AbortSignal.timeout(this.startupTimeoutMs);
      const warming = AbortSignal.any([active, deadline, service.lifetime.signal]);
      while (!warming.aborted) {
        await delay(this.pollIntervalMs, undefined, { signal: warming });
        code = await probe(warming);
        if (warming.aborted) break;
        if (!code) {
          service.ready = true;
          return { status: 'ready' };
        }
        if (!['LOCAL_INFERENCE_REFUSED', 'LOCAL_INFERENCE_UNREACHABLE', 'LOCAL_INFERENCE_LOADING'].includes(code)) {
          return unavailable(code);
        }
      }
    } catch {
      // Cancellation, process exit and network errors are reported with fixed status codes.
    } finally {
      if (service && --service.waiters === 0 && !service.ready) await this.release(service);
    }
    if (active.aborted) return cancelled;
    if (deadline?.aborted) return unavailable('LOCAL_INFERENCE_START_TIMEOUT');
    if (service) return unavailable('LOCAL_INFERENCE_START_FAILED');
    return unavailable('LOCAL_INFERENCE_UNREACHABLE');
  }

  startService() {
    const child = launchSupervisor(this.project);
    const service = { child, lifetime: new AbortController(), waiters: 0, ready: false };
    this.service = service;
    service.exited = new Promise(resolve => {
      const done = () => {
        if (this.service === service) this.service = null;
        service.lifetime.abort();
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
      child.stdin.on('error', () => {});
    });
    return service;
  }

  release(service) {
    if (service !== this.service) return this.releasing;
    this.service = null;
    service.child.stdin.end();
    const timer = new AbortController();
    this.releasing = Promise.race([service.exited, delay(1500, undefined, { signal: timer.signal })])
      .finally(() => {
        timer.abort();
        this.releasing = null;
      });
    return this.releasing;
  }

  async close() {
    this.lifetime.abort();
    await (this.service ? this.release(this.service) : this.releasing);
  }
}

async function superviseLocalService() {
  const child = spawn(join(process.cwd(), 'scripts', 'start-llama.sh'), [], {
    detached: true, stdio: 'ignore',
  });
  await new Promise(resolve => {
    let stopping = false;
    const signalGroup = signal => {
      if (!child.pid) return false;
      try { process.kill(-child.pid, signal); return true; }
      catch { return false; }
    };
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      process.stdin.destroy();
      if (signalGroup('SIGTERM')) {
        const deadline = Date.now() + 650;
        while (Date.now() < deadline && signalGroup(0)) await delay(25);
        if (Date.now() >= deadline) signalGroup('SIGKILL');
      }
      resolve();
    };
    child.once('error', stop);
    child.once('exit', stop);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    process.stdin.once('end', stop);
    process.stdin.once('error', stop);
    process.stdin.resume();
  });
}

if (process.argv[1] === modulePath && process.argv[2] === supervisorFlag) {
  void superviseLocalService().catch(() => { process.exitCode = 1; });
}
