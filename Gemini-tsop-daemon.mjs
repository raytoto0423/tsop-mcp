#!/usr/bin/env node
// Gemini-tsop-daemon.mjs — v0.4.0 Persistent Local IPC Daemon for TS-Op
// Keeps DiskProjectCache (fs.watch dirty queue) & IncrementalTsSession hot across CLI calls.
// Uses Windows Named Pipe (\\.\pipe\tsop-daemon-<hash>) or POSIX Unix Domain Socket.

import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_VERSION,
  sha256,
  loadProjectFromDisk,
  buildSymbolMap,
  inspectSymbol,
  getOrCreateSession,
  executeTransactionOnDisk,
  planTransactionOnDisk,
  generateReceipt,
  verifyReceipt,
  verifyAllReceipts,
  undoTransactionOnDisk,
  getTransactionHistory,
  enableProjectWatcher,
  clearProjectDiskCache,
  clearSessionCache,
  getProjectDiskCacheStats,
} from './Gemini-tsop-engine.mjs';

export function getDaemonEndpoint(rootDir, subDir = '') {
  const absKey = resolve(rootDir, subDir || '');
  const hash = sha256(absKey).slice(0, 12);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\tsop-daemon-${hash}`;
  }
  return join(tmpdir(), `tsop-daemon-${hash}.sock`);
}

export function getDaemonMetaPath(rootDir) {
  return join(resolve(rootDir), '.tsop', 'daemon.json');
}

export function readDaemonMeta(rootDir) {
  const p = getDaemonMetaPath(rootDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export async function callDaemon(endpoint, method, params = {}, timeoutMs = 30000) {
  // Bursts of simultaneous clients can hit transient connect errors (busy named pipe / listen backlog): retry those only.
  const RETRYABLE = new Set(['EBUSY', 'ECONNREFUSED', 'ECONNRESET', 'EAGAIN', 'EPIPE', 'ENOENT']);
  let lastErr;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await callDaemonOnce(endpoint, method, params, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (!(err && err.connectPhase && RETRYABLE.has(err.code))) throw err;
      await new Promise((r) => setTimeout(r, Math.min(400, 25 * (attempt + 1)) + Math.floor(Math.random() * 40)));
    }
  }
  throw lastErr;
}

function callDaemonOnce(endpoint, method, params = {}, timeoutMs = 30000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let settled = false;
    let buf = '';
    let connected = false;
    const decoder = new StringDecoder('utf8');
    const socket = net.createConnection(endpoint);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        rejectPromise(new Error(`TS-Op daemon request timed out after ${timeoutMs}ms (${method})`));
      }
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    socket.on('connect', () => {
      connected = true;
      socket.write(JSON.stringify({ id: reqId, method, params }) + '\n');
    });

    socket.on('data', (chunk) => {
      buf += decoder.write(chunk);
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        try {
          const msg = JSON.parse(line);
          if (msg.error) finish(new Error(msg.error));
          else finish(null, msg.result);
        } catch (e) {
          finish(e);
        }
      }
    });

    socket.on('error', (err) => {
      if (!connected) err.connectPhase = true;
      finish(err);
    });
    const onEnd = () => {
      if (settled) return;
      const rest = (buf + decoder.end()).trim();
      if (rest) {
        try {
          const msg = JSON.parse(rest);
          if (msg.error) return finish(new Error(msg.error));
          return finish(null, msg.result);
        } catch {
          /* fall through */
        }
      }
      finish(new Error(`TS-Op daemon closed the connection without a complete response (${method})`));
    };
    socket.on('end', onEnd);
    socket.on('close', onEnd);
  });
}

function metaMatchesSub(meta, subDir) {
  if (!meta) return false;
  const norm = (v) => (v ? String(v).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '');
  return norm(meta.subDir) === norm(subDir);
}

export async function getDaemonStatus(rootDir, subDir = '') {
  const rawMeta = readDaemonMeta(rootDir);
  const meta = metaMatchesSub(rawMeta, subDir) ? rawMeta : null;
  const endpoint = meta?.endpoint || getDaemonEndpoint(rootDir, subDir);
  try {
    const res = await callDaemon(endpoint, 'status', {}, 2500);
    return { running: true, endpoint, ...res };
  } catch {
    return { running: false, endpoint, meta };
  }
}

export async function stopDaemon(rootDir, subDir = '') {
  const rawMeta = readDaemonMeta(rootDir);
  const meta = metaMatchesSub(rawMeta, subDir) ? rawMeta : null;
  const endpoint = meta?.endpoint || getDaemonEndpoint(rootDir, subDir);
  try {
    const res = await callDaemon(endpoint, 'shutdown', {}, 3000);
    return { ok: true, stopped: true, endpoint, ...res };
  } catch (err) {
    return { ok: false, stopped: false, endpoint, error: err.message };
  }
}

export async function startDaemonServer(opts = {}) {
  const absRoot = resolve(opts.rootDir || '.');
  const subDir = opts.subDir || undefined;
  const idleMs = Number(opts.idleMs ?? 900000);
  const endpoint = opts.endpoint || getDaemonEndpoint(absRoot, subDir || '');
  const startedAt = new Date().toISOString();
  let requestCount = 0;

  if (process.platform !== 'win32' && existsSync(endpoint)) {
    try { unlinkSync(endpoint); } catch { /* ignore */ }
  }

  // Pre-warm DiskProjectCache + fs.watch + IncrementalTsSession
  const tWarm0 = Date.now();
  const watchInfo = enableProjectWatcher(absRoot, { subDir });
  const initProj = loadProjectFromDisk(absRoot, { subDir, useDiskCache: true, trustWatcher: true });
  getOrCreateSession(initProj.scanRoot, initProj.files, initProj.compilerOptions);
  const warmupMs = Date.now() - tWarm0;

  let idleTimer = null;
  let server = null;

  const cleanup = () => {
    if (idleTimer) clearTimeout(idleTimer);
    clearProjectDiskCache(initProj.scanRoot);
    clearSessionCache(initProj.scanRoot);
    const metaPath = getDaemonMetaPath(absRoot);
    if (existsSync(metaPath)) {
      try {
        const cur = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (cur.pid === process.pid) unlinkSync(metaPath);
      } catch { /* ignore */ }
    }
    if (process.platform !== 'win32' && existsSync(endpoint)) {
      try { unlinkSync(endpoint); } catch { /* ignore */ }
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleMs > 0) {
      idleTimer = setTimeout(() => {
        if (server) server.close(cleanup);
      }, idleMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    }
  };

  function handleMethod(method, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Invalid request: params must be an object');
    requestCount++;
    resetIdleTimer();
    const targetDir = params.rootDir ? resolve(params.rootDir) : absRoot;
    {
      const relT = relative(absRoot, targetDir);
      if (relT.startsWith('..') || isAbsolute(relT)) throw new Error(`Daemon request rootDir is outside the daemon root: ${params.rootDir}`);
    }
    const targetSub = params.subDir !== undefined ? params.subDir : subDir;

    if (method === 'ping') {
      return { ok: true, pong: true, pid: process.pid, version: ENGINE_VERSION };
    }
    if (method === 'status') {
      return {
        ok: true,
        pid: process.pid,
        version: ENGINE_VERSION,
        rootDir: absRoot,
        subDir: subDir || null,
        endpoint,
        startedAt,
        warmupMs,
        requestCount,
        watcherActive: (() => {
          const cs = getProjectDiskCacheStats();
          return cs.entries.some((e) => e.watcherActive);
        })(),
        cacheStats: getProjectDiskCacheStats(),
        memoryMB: +(process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1),
      };
    }
    if (method === 'map') {
      const t0 = Date.now();
      const proj = loadProjectFromDisk(targetDir, { subDir: targetSub, useDiskCache: true, trustWatcher: true, watch: true });
      const res = buildSymbolMap(proj.files);
      return { ok: true, ...res, elapsedMs: Date.now() - t0, watchHit: proj.watchHit };
    }
    if (method === 'inspect') {
      const proj = loadProjectFromDisk(targetDir, { subDir: targetSub, useDiskCache: true, trustWatcher: true, watch: true });
      const { session } = getOrCreateSession(proj.scanRoot, proj.files, proj.compilerOptions);
      return { ok: true, ...inspectSymbol(proj.files, params.file, params.symbol, proj.compilerOptions, session) };
    }
    if (method === 'plan') {
      return planTransactionOnDisk(targetDir, params.ops, {
        subDir: targetSub,
        strictCheck: params.strictCheck,
        useCache: true,
        trustWatcher: true,
        watch: true,
      });
    }
    if (method === 'apply') {
      return executeTransactionOnDisk(targetDir, params.ops, {
        subDir: targetSub,
        dryRun: !!params.dryRun,
        strictCheck: params.strictCheck,
        useCache: true,
        trustWatcher: true,
        watch: true,
      });
    }
    if (method === 'undo') {
      const undone = undoTransactionOnDisk(targetDir, { txId: params.txId, force: !!params.force });
      try { enableProjectWatcher(absRoot, { subDir: targetSub }); } catch { /* best effort */ }
      return undone;
    }
    if (method === 'history') {
      return getTransactionHistory(targetDir, { limit: params.limit || 20 });
    }
    if (method === 'receipt') {
      const { allowExternalPaths: _a, ...safeParams } = params || {};
      return generateReceipt(targetDir, safeParams);
    }
    if (method === 'verify') {
      const { allowExternalPaths: _b, ...safeV } = params || {};
      if (safeV.all) return verifyAllReceipts(targetDir, safeV);
      return verifyReceipt(targetDir, safeV);
    }
    if (method === 'shutdown') {
      setTimeout(() => {
        if (server) server.close(cleanup);
      }, 20);
      return { ok: true, shuttingDown: true, pid: process.pid };
    }
    throw new Error(`Unknown daemon method: ${method}`);
  }

  server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {
      // Ignore client disconnects (EPIPE / ECONNRESET) gracefully
    });
    let buf = '';
    const decoder = new StringDecoder('utf8');
    const drain = (final) => {
      let nl;
      while (true) {
        nl = buf.indexOf('\n');
        let line;
        if (nl !== -1) { line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); }
        else if (final && buf.trim()) { line = buf.trim(); buf = ''; }
        else break;
        if (!line) continue;
        let reqId = null;
        try {
          const req = JSON.parse(line);
          if (req && typeof req === 'object' && req.id !== undefined) reqId = req.id;
          const result = handleMethod(req.method, req.params === undefined || req.params === null ? {} : req.params);
          if (!socket.destroyed && socket.writable) {
            socket.write(JSON.stringify({ id: req.id, result }) + '\n');
          }
        } catch (err) {
          if (!socket.destroyed && socket.writable) {
            socket.write(JSON.stringify({ id: reqId, error: err?.message || String(err) }) + '\n');
          }
        }
      }
      if (final && !socket.destroyed) socket.end();
    };
    socket.on('data', (chunk) => {
      buf += decoder.write(chunk);
      drain(false);
      // A client may half-close right after writing a request without a trailing newline (and on Windows named pipes the
      // peer's EOF can race ahead of a reply): answer as soon as the buffered text is one complete JSON object.
      if (buf.trim() && !buf.includes('\n')) {
        let complete = false;
        try { const o = JSON.parse(buf.trim()); complete = !!o && typeof o === 'object'; } catch { /* partial */ }
        if (complete) { buf += '\n'; drain(false); }
      }
    });
    socket.on('end', () => {
      buf += decoder.end();
      drain(true);
    });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(endpoint, () => {
      server.removeListener('error', rejectPromise);
      resolvePromise();
    });
  });

  const metaPath = getDaemonMetaPath(absRoot);
  mkdirSync(dirname(metaPath), { recursive: true });
  writeFileSync(
    metaPath,
    JSON.stringify({ pid: process.pid, endpoint, rootDir: absRoot, subDir: subDir || null, startedAt, version: ENGINE_VERSION }, null, 2) + '\n',
    'utf8'
  );

  resetIdleTimer();

  return {
    server,
    endpoint,
    warmupMs,
    watcherActive: watchInfo.watcherActive,
    fileCount: watchInfo.fileCount,
    close: () =>
      new Promise((res) => {
        server.close(() => {
          cleanup();
          res();
        });
      }),
  };
}

// Direct CLI entry when spawned as background daemon process
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  let rootDir = '.';
  let subDir;
  let idleMs = 900000;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) rootDir = args[++i];
    else if (args[i] === '--sub' && args[i + 1]) subDir = args[++i];
    else if (args[i] === '--idle-ms' && args[i + 1]) idleMs = Number(args[++i]);
  }
  startDaemonServer({ rootDir, subDir, idleMs })
    .then((info) => {
      process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, endpoint: info.endpoint, warmupMs: info.warmupMs, fileCount: info.fileCount }) + '\n');
    })
    .catch((err) => {
      process.stderr.write(`[TS-Op Daemon Error] ${err.message}\n`);
      process.exit(1);
    });
}
