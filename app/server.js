// Save-and-Publish Draft Editor
//
// This app has a known race condition between /draft and /publish.
// See README.md for the bug description and what you're being asked to do.

const express = require('express');
const path = require('path');

const DEBUG_DRAFT_RACE =
  process.env.DEBUG_DRAFT_RACE === '1' || process.env.DEBUG_DRAFT_RACE === 'true';

function raceInstrument(phase, route, extra = {}) {
  if (!DEBUG_DRAFT_RACE) return;
  const wall = new Date().toISOString();
  const monoMs = performance.now().toFixed(3);
  const snapshot = {
    currentDraft,
    publishedDraft,
    ...extra,
  };
  // stderr so harness can separate app instrument lines from other stdout
  console.error(
    `[DRAFT_RACE_INSTRUMENT] ${wall} mono=${monoMs}ms ${phase} ${route} ${JSON.stringify(snapshot)}`,
  );
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'static')));

// ---------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------
// `currentDraft` is the most recently *committed* saved draft (after the
// artificial SAVE_COMMIT_DELAY_MS latency).
//
// `latestSavePromise` points at the newest in-flight save, if any. /publish
// awaits the promise it sees at request entry so it publishes the newest save
// that had arrived before publish, without publishing uncommitted content.
//
// `publishedDraft` is what /publish has marked as live.
//
// In a real app these would live in a database. For this assignment, in-memory
// is fine — the bug is in the timing, not the storage.
let currentDraft = '';
let publishedDraft = '';
let latestSavePromise = null;
let resetVersion = 0;

// SAVE_COMMIT_DELAY_MS controls how long a /draft request takes to commit.
// In production this would represent database write latency, network latency,
// or any other delay between "request received" and "value updated."
//
// Set to 200ms by default to make the race condition reliably reproducible.
// Tests may override this via environment variable.
const SAVE_COMMIT_DELAY_MS = parseInt(process.env.SAVE_COMMIT_DELAY_MS || '200', 10);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// POST /draft — save the current draft text.
//
// Note the artificial delay: the draft is not committed to currentDraft
// until SAVE_COMMIT_DELAY_MS milliseconds after the request arrives.
app.post('/draft', async (req, res) => {
  raceInstrument('ENTER', 'POST /draft', {
    requestType: 'save-draft',
    payload: req.body,
  });

  const { content } = req.body;
  if (typeof content !== 'string') {
    raceInstrument('EXIT', 'POST /draft', {
      requestType: 'save-draft',
      outcome: 'validation_error',
      payload: req.body,
    });
    return res.status(400).json({ error: 'content must be a string' });
  }

  const saveResetVersion = resetVersion;

  // Simulate write latency.
  const savePromise = new Promise((resolve) => {
    setTimeout(() => {
      raceInstrument('PRE_COMMIT', 'POST /draft', {
        requestType: 'save-draft',
        payload: { content },
        resetVersion: saveResetVersion,
      });

      if (saveResetVersion === resetVersion) {
        currentDraft = content;
      }
      resolve(saveResetVersion === resetVersion);
    }, SAVE_COMMIT_DELAY_MS);
  });
  latestSavePromise = savePromise;
  const committed = await savePromise;
  if (latestSavePromise === savePromise) {
    latestSavePromise = null;
  }
  raceInstrument('EXIT', 'POST /draft', {
    requestType: 'save-draft',
    outcome: committed ? 'committed' : 'discarded_after_reset',
    payload: { content },
    response: { ok: true, saved: content },
  });
  res.json({ ok: true, saved: content });
});

// POST /publish — mark the most recent saved draft as live. If a save had
// arrived before publish but is still committing, wait for it first.
app.post('/publish', async (req, res) => {
  const saveToPublish = latestSavePromise;
  raceInstrument('ENTER', 'POST /publish', {
    requestType: 'publish',
    payload: req.body,
    readCommittedDraft: currentDraft,
    awaitingInFlightSave: Boolean(saveToPublish),
  });
  if (saveToPublish) {
    await saveToPublish;
  }
  publishedDraft = currentDraft;
  raceInstrument('EXIT', 'POST /publish', {
    requestType: 'publish',
    outcome: 'published',
    readCommittedDraft: currentDraft,
    response: { ok: true, published: publishedDraft },
  });
  res.json({ ok: true, published: publishedDraft });
});

// GET /published — return the currently published draft.
app.get('/published', (req, res) => {
  raceInstrument('ENTER', 'GET /published', { requestType: 'read-published' });
  raceInstrument('EXIT', 'GET /published', {
    requestType: 'read-published',
    response: { published: publishedDraft },
  });
  res.json({ published: publishedDraft });
});

// GET /current — return the currently saved (committed) draft.
app.get('/current', (req, res) => {
  raceInstrument('ENTER', 'GET /current', { requestType: 'read-current' });
  raceInstrument('EXIT', 'GET /current', {
    requestType: 'read-current',
    response: { current: currentDraft },
  });
  res.json({ current: currentDraft });
});

// Reset endpoint for tests.
app.post('/reset', (req, res) => {
  raceInstrument('ENTER', 'POST /reset', { requestType: 'reset' });
  resetVersion += 1;
  currentDraft = '';
  publishedDraft = '';
  latestSavePromise = null;
  raceInstrument('EXIT', 'POST /reset', {
    requestType: 'reset',
    outcome: 'cleared',
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Server startup
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '3000', 10);

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Draft editor running on http://localhost:${PORT}`);
    console.log(`SAVE_COMMIT_DELAY_MS = ${SAVE_COMMIT_DELAY_MS}`);
  });
}

module.exports = app;
