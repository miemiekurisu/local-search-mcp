// createKernel() mkdirs CONFIG.artifactDir / CONFIG.browserStateDir and, unless the paper
// cache is disabled, CONFIG.paperCache.* -- all of which default to /data/... , writable in
// the container but not on a developer machine. Any suite that builds a real kernel (or lets
// createApp build one for it) must redirect those BEFORE src/config/index.js is evaluated,
// so this file has to be the first import in that suite. Importing it late is useless: ESM
// evaluates static imports in source order, so src modules listed above it would already
// have read the /data defaults.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PAPER_CACHE_PATHS = {
  PAPER_CACHE_DIR: 'papers',
  PAPER_CACHE_MANIFEST: 'papers/manifest.json',
  PAPER_CACHE_RAW_DIR: 'papers/raw',
  PAPER_CACHE_TEXT_DIR: 'papers/text',
  PAPER_CACHE_SECTION_DIR: 'papers/sections',
  PAPER_CACHE_CHUNK_DIR: 'papers/chunks',
  PAPER_CACHE_TMP_DIR: 'papers/tmp'
};
const NEEDED = ['ARTIFACT_DIR', 'BROWSER_STATE_DIR', ...Object.keys(PAPER_CACHE_PATHS)];

if (NEEDED.some((name) => !process.env[name])) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-scratch-'));
  const set = (name, rel) => { if (!process.env[name]) process.env[name] = path.join(scratch, rel); };
  set('ARTIFACT_DIR', 'artifacts');
  set('BROWSER_STATE_DIR', 'state');
  for (const [name, rel] of Object.entries(PAPER_CACHE_PATHS)) set(name, rel);
  process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
}
