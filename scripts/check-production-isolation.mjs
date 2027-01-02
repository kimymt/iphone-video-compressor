import { readdir, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';

async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { await inspect(file); continue; }
    assert(!/ingest\.worker|ios27-validation|ios27\.html/.test(entry.name), `Development artifact shipped: ${file}`);
    if (/\.(js|html)$/.test(entry.name)) {
      const content = await readFile(file, 'utf8');
      assert(!/experimental-stream-ingest|pending-ingests/.test(content), `Development ingestion code shipped: ${file}`);
      assert(!/__movieCompresser/.test(content), `E2E hooks shipped: ${file}`);
    }
  }
}

// _headers だけを変えた公開でも、導入済みの PWA が HTML と Worker を取得し直すこと (vite.config.ts)
async function inspectPrecache() {
  const headersRevision = createHash('sha256').update(await readFile('dist/_headers')).digest('hex').slice(0, 8);
  const serviceWorker = await readFile('dist/sw.js', 'utf8');
  const entries = [...serviceWorker.matchAll(/\{url:"([^"]+\.(?:html|js))",revision:(null|"[^"]*")\}/g)];
  for (const pattern of [/^index\.html$/, /^assets\/index-.+\.js$/, /^assets\/compressor\.worker-.+\.js$/]) {
    assert(entries.some(([, url]) => pattern.test(url)), `Missing from the precache: ${pattern}`);
  }
  for (const [, url, revision] of entries) {
    assert(revision.endsWith(`-${headersRevision}"`), `Header changes would not reach installed PWAs: ${url}`);
  }
}

await inspect('dist');
await inspectPrecache();
console.log('Production isolation passed');
