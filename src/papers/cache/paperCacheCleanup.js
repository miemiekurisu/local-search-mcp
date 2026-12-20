import fs from 'fs';
import { CONFIG } from '../../config/index.js';
import { isExpired } from './paperCachePolicy.js';

export class PaperCacheCleanup {
  constructor(store, config = CONFIG.paperCache) {
    this.store = store;
    this.config = config;
    this._timer = null;
  }

  start(intervalMs = 6 * 60 * 60 * 1000) {
    if (this._timer || !this.store?.enabled) return;
    this._timer = setInterval(() => {
      this.cleanup(false).catch(err => {
        console.error('[local-search-mcp] paper cache cleanup failed:', err.message);
      });
    }, Math.max(60000, Number(intervalMs) || 6 * 60 * 60 * 1000));
    if (this._timer.unref) this._timer.unref();
  }

  close() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  async cleanup(dryRun = true) {
    if (!this.store.enabled) return { enabled: false };
    const steps = [];
    steps.push(await this._cleanupTmp(dryRun));
    const expired = this.store.manifest.queryExpired(new Date());
    steps.push(await this._cleanupExpired(expired, dryRun));
    const rawQuota = await this._enforceRawQuota(dryRun);
    steps.push(...rawQuota.steps);
    // Entries already planned for raw-quota removal must not be counted again
    // toward the total quota; in dry-run they still exist on disk.
    steps.push(...await this._enforceTotalQuota(dryRun, rawQuota.removedIds));
    const summary = this._summarize(steps, dryRun);
    return summary;
  }

  async _cleanupTmp(dryRun) {
    const tmpDir = this.config.tmpDir;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    let removed = 0;
    let files;
    try {
      files = await fs.promises.readdir(tmpDir);
    } catch {
      // Missing tmpDir, or the path was replaced by a file: nothing to clean.
      return { step: 'cleanup_tmp', removed: 0, dry_run: dryRun };
    }
    try {
      for (let index = 0; index < files.length; index++) {
        const f = files[index];
        const fp = tmpDir + '/' + f;
        try {
          // lstat never follows a symlink out of the cache directory.
          const stat = await fs.promises.lstat(fp);
          if ((stat.isFile() || stat.isSymbolicLink()) && stat.mtimeMs < cutoff) {
            if (!dryRun) await fs.promises.unlink(fp);
            removed++;
          }
        } catch {
          /* per-file errors (e.g. vanished between readdir and stat) are skipped */
        }
        if ((index + 1) % 100 === 0) await new Promise(resolve => setImmediate(resolve));
      }
    } catch {
      /* whole-tmpDir cleanup failure (e.g. dir replaced by a file) is skipped */
    }
    return { step: 'cleanup_tmp', removed, dry_run: dryRun };
  }

  async _cleanupExpired(expired, dryRun) {
    const removed = await this.store.cleanupItems(expired, dryRun);
    return { step: 'cleanup_expired', removed: removed.length, items: removed.length > 0 ? removed.slice(0, 5) : [], dry_run: dryRun };
  }

  async _enforceRawQuota(dryRun) {
    const steps = [];
    const removedIds = new Set();
    const rawMaxBytes = Number(this.config.rawMaxBytes);
    if (!Number.isFinite(rawMaxBytes) || rawMaxBytes <= 0) return { steps, removedIds };
    // Cover every raw/* subtype instead of a hand-maintained list that silently
    // stops applying when a new extractor variant is added.
    const raws = this.store.manifest.allEntries().filter(i => i.variant.startsWith('raw/'));
    const unpinned = raws.filter(i => !i.pinned && !isExpired(i, new Date()));
    unpinned.sort((a, b) => new Date(a.last_access_at) - new Date(b.last_access_at));
    let totalBytes = 0;
    for (const item of raws) totalBytes += item.size_bytes || 0;
    if (totalBytes <= rawMaxBytes) return { steps, removedIds };
    let freed = 0;
    const toRemove = [];
    for (const item of unpinned) {
      if (totalBytes - freed <= rawMaxBytes) break;
      freed += item.size_bytes || 0;
      toRemove.push(item);
    }
    const removed = await this.store.cleanupItems(toRemove, dryRun);
    if (removed.length > 0) {
      for (const item of removed) removedIds.add(item.id);
      steps.push({ step: 'enforce_raw_quota', removed: removed.length, bytes_freed: freed, dry_run: dryRun });
    }
    return { steps, removedIds };
  }

  // rawMaxBytes only bounds downloaded source files. Text/sections/chunks are
  // written on every fetch and had no cap at all, so the cache could grow without
  // limit even while reporting a healthy raw quota. Enforce the documented total
  // budget by evicting the least recently used unpinned entries.
  async _enforceTotalQuota(dryRun, excludedIds = new Set()) {
    const maxBytes = Number(this.config.maxBytes);
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return [];
    const items = this.store.manifest.allEntries().filter(i => !excludedIds.has(i.id));
    let totalBytes = 0;
    for (const item of items) totalBytes += item.size_bytes || 0;
    if (totalBytes <= maxBytes) return [];

    const now = new Date();
    const unpinned = items
      .filter(i => !i.pinned && !isExpired(i, now))
      .sort((a, b) => new Date(a.last_access_at || a.created_at || 0) - new Date(b.last_access_at || b.created_at || 0));
    let freed = 0;
    const toRemove = [];
    for (const item of unpinned) {
      if (totalBytes - freed <= maxBytes) break;
      freed += item.size_bytes || 0;
      toRemove.push(item);
    }
    const removed = await this.store.cleanupItems(toRemove, dryRun);
    if (removed.length === 0) return [];
    return [{ step: 'enforce_total_quota', removed: removed.length, bytes_freed: freed, dry_run: dryRun }];
  }

  _summarize(steps, dryRun) {
    const flat = [];
    let totalRemoved = 0;
    for (const s of steps) {
      if (Array.isArray(s)) {
        for (const ss of s) {
          flat.push(ss);
          totalRemoved += ss.removed || 0;
        }
      } else {
        flat.push(s);
        totalRemoved += s.removed || 0;
      }
    }
    return {
      dry_run: dryRun,
      steps: flat,
      total_removed: totalRemoved,
      stats: this.store.stats()
    };
  }
}
