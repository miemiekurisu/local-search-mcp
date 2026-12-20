// Node's test runner treats an empty event loop as a cancelled async test.
// Production deliberately unrefs timers that must not keep a server alive, so a
// direct unit test that awaits one of those timers can be cancelled on Node 22.
// Keep the test process alive until the global after hook runs; this changes
// test-runner behaviour only and leaves production timer refs untouched.
//
// This file is loaded through NODE_OPTIONS, so it also runs inside child
// processes spawned by tests (node -e, src/mcp_server.js, scripts/stdio_proxy.js)
// which inherit both NODE_OPTIONS and NODE_TEST_CONTEXT. Only arm the interval
// for a test file the runner launched directly: that process has
// NODE_TEST_CONTEXT and argv[1] inside the tests directory, while spawned
// helpers either have no argv[1] (node -e) or live under src/ or scripts/.
import { after } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = process.argv[1];
const relativeEntry = entry ? path.relative(testsRoot, path.resolve(entry)) : '';
const isDirectTestFile =
  Boolean(process.env.NODE_TEST_CONTEXT) &&
  relativeEntry !== '' &&
  relativeEntry !== '..' &&
  !relativeEntry.startsWith('..' + path.sep) &&
  !path.isAbsolute(relativeEntry);

if (isDirectTestFile) {
  const keepAlive = setInterval(() => {}, 1000);
  after(() => clearInterval(keepAlive));
}
