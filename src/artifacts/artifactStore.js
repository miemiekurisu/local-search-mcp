import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { CONFIG, ensureDir, safeJoin } from '../config/index.js';

const ARTIFACT_TTL_MS = CONFIG.artifactTtlDays * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 3600000;

export class ArtifactStore {
  constructor(baseDir = CONFIG.artifactDir) {
    this.baseDir = baseDir;
    ensureDir(this.baseDir);
    this._closed = false;
    this._cleanupRunning = null;
    this._initialCleanupDone = new Promise((resolve) => { this._resolveInitialCleanup = resolve; });
    // Startup cleanup must never block the event loop: a large artifact tree on
    // a slow disk used to stall the first MCP request for the whole scan.
    this._initialCleanup = setImmediate(() => {
      this._initialCleanup = null;
      this._cleanupOld().finally(() => {
        this._resolveInitialCleanup?.();
        this._resolveInitialCleanup = null;
      });
    });
    if (typeof this._initialCleanup.unref === 'function') this._initialCleanup.unref();
    this._cleanupTimer = setInterval(() => {
      this._cleanupOld().catch(() => {});
    }, CLEANUP_INTERVAL_MS);
    this._cleanupTimer.unref();
  }

  _cleanupOld() {
    if (this._closed) return Promise.resolve();
    if (this._cleanupRunning) return this._cleanupRunning;
    const running = this._runCleanup()
      .catch((err) => {
        console.error('[artifactStore] cleanup failed:', err?.message || err);
      })
      .finally(() => {
        if (this._cleanupRunning === running) this._cleanupRunning = null;
      });
    this._cleanupRunning = running;
    return running;
  }

  async _runCleanup() {
    const now = Date.now();
    let entries;
    try {
      entries = await fs.promises.readdir(this.baseDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[artifactStore] cleanup scan error:', err.message);
      }
      return;
    }
    let scanned = 0;
    for (const entry of entries) {
      if (this._closed) return;
      // Dirent.isDirectory() is false for symlinks, so a symlinked "kind"
      // directory is skipped instead of followed.
      if (!entry.isDirectory()) continue;
      const dirPath = safeJoin(this.baseDir, entry.name);
      try {
        await this._cleanupKindDir(dirPath, now);
      } catch (err) {
        console.error(`[artifactStore] cleanup error in ${dirPath}:`, err.message);
      }
      scanned += 1;
      if (scanned % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async _cleanupKindDir(dirPath, now) {
    let files;
    try {
      files = await fs.promises.readdir(dirPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    let processed = 0;
    for (const file of files) {
      if (this._closed) return;
      if (!file.endsWith('.txt') && !file.endsWith('.json')) continue;
      const filePath = safeJoin(dirPath, file);
      let lstat;
      try {
        lstat = await fs.promises.lstat(filePath);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      let remove = false;
      if (lstat.isSymbolicLink()) {
        remove = true;
      } else if (!lstat.isDirectory() && now - lstat.mtimeMs > ARTIFACT_TTL_MS) {
        remove = true;
      }
      if (remove) {
        try {
          await fs.promises.unlink(filePath);
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
      }
      processed += 1;
      if (processed % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    try {
      const remaining = await fs.promises.readdir(dirPath);
      if (remaining.length === 0) await fs.promises.rmdir(dirPath);
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err?.code)) throw err;
    }
  }

  writeText(kind, text, metadata = {}) {
    const id = `${kind}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const textValue = text || '';
    const dir = safeJoin(this.baseDir, kind);
    ensureDir(dir);
    const textPath = safeJoin(dir, `${id}.txt`);
    const metaPath = safeJoin(dir, `${id}.json`);
    fs.writeFileSync(textPath, textValue, 'utf8');
    fs.writeFileSync(metaPath, JSON.stringify({
      id,
      kind,
      created_at: new Date().toISOString(),
      text_chars: textValue.length,
      ...metadata
    }, null, 2), 'utf8');
    return `artifact://${kind}/${id}.txt`;
  }

  read(ref, offset = 0, limit = 8000) {
    let fd;
    try {
      const { kind, file } = parseArtifactRef(ref);
      const filePath = safeJoin(this.baseDir, kind, file);
      fd = fs.openSync(filePath, 'r');
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) {
        throw Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' });
      }
      const totalBytes = stat.size;
      const probe = Buffer.allocUnsafe(1);
      const byteAt = (position) => {
        const n = fs.readSync(fd, probe, 0, 1, position);
        return n === 1 ? probe[0] : -1;
      };
      const startRaw = Math.max(0, Number(offset) || 0);
      let start = Math.min(startRaw, totalBytes);
      while (start > 0 && start < totalBytes && (byteAt(start) & 0xc0) === 0x80) start++;
      const endRaw = Math.min(totalBytes, start + Math.max(1, Number(limit) || 8000));
      let end = endRaw;
      while (end > start && end < totalBytes && (byteAt(end) & 0xc0) === 0x80) end--;

      // Read only the requested window; large artifacts must never be loaded whole.
      let window = Buffer.allocUnsafe(Math.max(0, end - start));
      let windowRead = 0;
      while (windowRead < window.length) {
        const n = fs.readSync(fd, window, windowRead, window.length - windowRead, start + windowRead);
        if (n <= 0) break;
        windowRead += n;
      }

      // New artifacts record character count at write time. Fall back to the
      // streaming decode only for older files, so a bounded read of a large
      // artifact no longer scans the whole file on every call.
      let totalChars = null;
      try {
        const metaPath = safeJoin(this.baseDir, kind, `${path.basename(file, path.extname(file))}.json`);
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (Number.isFinite(meta.text_chars) && meta.text_chars >= 0) totalChars = meta.text_chars;
      } catch {
        /* metadata missing or malformed: use the compatibility scan below */
      }
      if (totalChars === null) {
        const decoder = new TextDecoder('utf-8');
        const chunk = Buffer.allocUnsafe(65536);
        totalChars = 0;
        let position = 0;
        while (position < totalBytes) {
          const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, totalBytes - position), position);
          if (n <= 0) break;
          totalChars += decoder.decode(chunk.subarray(0, n), { stream: true }).length;
          position += n;
        }
        totalChars += decoder.decode().length;
      }

      return {
        artifact_ref: ref,
        offset: start,
        limit: end - start,
        total_bytes: totalBytes,
        total_chars: totalChars,
        text: window.subarray(0, windowRead).toString('utf8')
      };
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw Object.assign(new Error('Artifact not found'), { code: 'ARTIFACT_NOT_FOUND' });
      }
      if (err.message === 'unsafe path traversal' ||
          err.message === 'invalid artifact ref path' ||
          err.message === 'invalid artifact ref') {
        throw Object.assign(new Error('Invalid artifact reference'), { code: 'INVALID_ARTIFACT_REF' });
      }
      throw Object.assign(new Error('Failed to read artifact'), { code: 'ARTIFACT_READ_ERROR' });
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch (closeErr) {
          if (closeErr?.code !== 'EBADF') {
            console.error('[artifactStore] failed to close fd:', closeErr.message);
          }
        }
      }
    }
  }

  close() {
    this._closed = true;
    if (this._cleanupTimer) clearInterval(this._cleanupTimer);
    this._cleanupTimer = null;
    if (this._initialCleanup) {
      clearImmediate(this._initialCleanup);
      this._initialCleanup = null;
    }
    if (this._resolveInitialCleanup) {
      this._resolveInitialCleanup();
      this._resolveInitialCleanup = null;
    }
    return this._cleanupRunning || Promise.resolve();
  }
}

function parseArtifactRef(ref) {
  if (!String(ref).startsWith('artifact://')) throw new Error('invalid artifact ref');
  const rest = String(ref).slice('artifact://'.length);
  const parts = rest.split('/');
  if (parts.length !== 2) throw new Error('invalid artifact ref path');
  return { kind: parts[0], file: path.basename(parts[1]) };
}
