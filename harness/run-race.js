'use strict';

/**
 * HTTP race harness: drives /reset, /draft, /publish the same way a fast user
 * would, with SAVE_COMMIT_DELAY_MS widened so the overlap is deterministic.
 *
 * Run: npm run harness
 *
 * Spawns the real app (DEBUG_DRAFT_RACE=1) so server stderr shows
 * DRAFT_RACE_INSTRUMENT lines alongside this script's [RACE_HARNESS] timeline.
 */

const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const DELAY_MS = parseInt(process.env.HARNESS_SAVE_COMMIT_DELAY_MS || '450', 10);

function log(line) {
  const wall = new Date().toISOString();
  const mono = performance.now().toFixed(3);
  console.log(`[RACE_HARNESS] ${wall} mono=${mono}ms ${line}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    s.on('error', reject);
  });
}

async function request(base, method, pathname, body) {
  const t0 = performance.now();
  const url = `${base}${pathname}`;
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  const elapsedMs = (performance.now() - t0).toFixed(1);
  return { status: res.status, body: json, elapsedMs };
}

async function waitForServer(base, maxAttempts = 80) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const r = await request(base, 'POST', '/reset', {});
      if (r.status === 200) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not become ready');
}

async function main() {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  log(
    `Starting child server on port ${port} with SAVE_COMMIT_DELAY_MS=${DELAY_MS}, DEBUG_DRAFT_RACE=1`,
  );

  const serverJs = path.join(__dirname, '..', 'app', 'server.js');
  const child = spawn(process.execPath, [serverJs], {
    env: {
      ...process.env,
      PORT: String(port),
      SAVE_COMMIT_DELAY_MS: String(DELAY_MS),
      DEBUG_DRAFT_RACE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (c) => process.stdout.write(`[server-out] ${c}`));
  child.stderr.on('data', (c) => process.stderr.write(`[server-err] ${c}`));

  try {
    await waitForServer(base);
    log('Server ready (POST /reset returned 200)');

    log('--- scenario: save A and wait; save B without waiting; publish immediately ---');

    log('action: POST /reset');
    await request(base, 'POST', '/reset', {});

    log('action: POST /draft { content: "draft A" } (await until HTTP completes)');
    const saveA = await request(base, 'POST', '/draft', { content: 'draft A' });
    log(`  response: ${saveA.status} ${JSON.stringify(saveA.body)} wall-time ${saveA.elapsedMs}ms`);

    const overlapStart = performance.now();
    log('action: POST /draft { content: "draft B" } (promise started, not awaited)');
    const pSaveB = request(base, 'POST', '/draft', { content: 'draft B' });
    log('action: POST /publish (issued immediately after save B was sent)');
    const pPublish = request(base, 'POST', '/publish', {});

    const saveB = await pSaveB;
    const publish = await pPublish;
    const overlapMs = (performance.now() - overlapStart).toFixed(1);

    log(`overlap window finished in ${overlapMs}ms (both HTTP responses received)`);
    log(`  save B response:   ${saveB.status} ${JSON.stringify(saveB.body)} (${saveB.elapsedMs}ms)`);
    log(`  publish response: ${publish.status} ${JSON.stringify(publish.body)} (${publish.elapsedMs}ms)`);

    const cur = await request(base, 'GET', '/current');
    const pub = await request(base, 'GET', '/published');
    log(`probe: GET /current -> ${JSON.stringify(cur.body)}`);
    log(`probe: GET /published -> ${JSON.stringify(pub.body)}`);

    const published = publish.body && publish.body.published;
    const finalCurrent = cur.body && cur.body.current;
    log('--- interpretation ---');
    if (published === 'draft A' && finalCurrent === 'draft B') {
      log(
        'RACE VISIBLE: publish bound to stale committed value "draft A" while save B later committed "draft B".',
      );
      log(
        'App instrumentation above should show POST /publish ENTER before POST /draft EXIT for save B.',
      );
    } else if (published === 'draft B') {
      log('Publish saw latest draft B (no stale read in this timing window).');
    } else {
      log(
        `Unexpected pair: published=${JSON.stringify(published)} finalCurrent=${JSON.stringify(finalCurrent)}`,
      );
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
