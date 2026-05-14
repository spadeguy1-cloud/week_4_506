# review.md

## Full review session — prompt

You are a fresh AI reviewer with no prior context except the diff below. Review this fix critically. Look for failure modes it doesn't address, edge cases missed, assumptions it makes about the system, alternative approaches that might be cleaner, and anything a senior engineer would push back on. Assume the code has problems and find them. Lead with findings ordered by severity; include file/line references where possible based on the diff. Be thorough and direct.

```diff
diff --git a/app/server.js b/app/server.js
index 118e865..3865df7 100644
--- a/app/server.js
+++ b/app/server.js
@@ -6,6 +6,24 @@
 const express = require('express');
 const path = require('path');
 
+const DEBUG_DRAFT_RACE =
+  process.env.DEBUG_DRAFT_RACE === '1' || process.env.DEBUG_DRAFT_RACE === 'true';
+
+function raceInstrument(phase, route, extra = {}) {
+  if (!DEBUG_DRAFT_RACE) return;
+  const wall = new Date().toISOString();
+  const monoMs = performance.now().toFixed(3);
+  const snapshot = {
+    currentDraft,
+    publishedDraft,
+    ...extra,
+  };
+  // stderr so harness can separate app instrument lines from other stdout
+  console.error(
+    `[DRAFT_RACE_INSTRUMENT] ${wall} mono=${monoMs}ms ${phase} ${route} ${JSON.stringify(snapshot)}`,
+  );
+}
+
 const app = express();
 app.use(express.json());
 app.use(express.static(path.join(__dirname, 'static')));
@@ -13,12 +31,19 @@ app.use(express.static(path.join(__dirname, 'static')));
 // ---------------------------------------------------------------------------
 // In-memory storage
 // ---------------------------------------------------------------------------
-// `currentDraft` is the most recent saved draft.
+// `currentDraft` is the most recently *committed* saved draft (after the
+// artificial SAVE_COMMIT_DELAY_MS latency).
+//
+// `latestDraftContent` is updated synchronously when a /draft request is
+// accepted. /publish reads this so it always sees the newest save, including
+// one whose commit timeout has not fired yet.
+//
 // `publishedDraft` is what /publish has marked as live.
 //
 // In a real app these would live in a database. For this assignment, in-memory
 // is fine — the bug is in the timing, not the storage.
 let currentDraft = '';
+let latestDraftContent = '';
 let publishedDraft = '';
 
 // SAVE_COMMIT_DELAY_MS controls how long a /draft request takes to commit.
@@ -38,42 +63,90 @@ const SAVE_COMMIT_DELAY_MS = parseInt(process.env.SAVE_COMMIT_DELAY_MS || '200',
 // Note the artificial delay: the draft is not committed to currentDraft
 // until SAVE_COMMIT_DELAY_MS milliseconds after the request arrives.
 app.post('/draft', (req, res) => {
+  raceInstrument('ENTER', 'POST /draft', {
+    requestType: 'save-draft',
+    payload: req.body,
+  });
+
   const { content } = req.body;
   if (typeof content !== 'string') {
+    raceInstrument('EXIT', 'POST /draft', {
+      requestType: 'save-draft',
+      outcome: 'validation_error',
+      payload: req.body,
+    });
     return res.status(400).json({ error: 'content must be a string' });
   }
 
+  latestDraftContent = content;
+
   // Simulate write latency.
   setTimeout(() => {
+    raceInstrument('PRE_COMMIT', 'POST /draft', {
+      requestType: 'save-draft',
+      payload: { content },
+    });
     currentDraft = content;
+    raceInstrument('EXIT', 'POST /draft', {
+      requestType: 'save-draft',
+      outcome: 'committed',
+      payload: { content },
+      response: { ok: true, saved: content },
+    });
     res.json({ ok: true, saved: content });
   }, SAVE_COMMIT_DELAY_MS);
 });
 
-// POST /publish — mark the most recent saved draft as live.
-//
-// THE BUG: this reads currentDraft *immediately*. If a /draft request is
-// in flight (its timeout hasn't fired), publishedDraft will be set to the
-// older saved value, not the in-flight one.
+// POST /publish — mark the most recent saved draft as live (including any
+// save still committing — see latestDraftContent).
 app.post('/publish', (req, res) => {
-  publishedDraft = currentDraft;
+  raceInstrument('ENTER', 'POST /publish', {
+    requestType: 'publish',
+    payload: req.body,
+    readCommittedDraft: currentDraft,
+    readLatestDraftBeforeAssign: latestDraftContent,
+  });
+  publishedDraft = latestDraftContent;
+  raceInstrument('EXIT', 'POST /publish', {
+    requestType: 'publish',
+    outcome: 'published',
+    readCommittedDraft: currentDraft,
+    readLatestDraftBeforeAssign: latestDraftContent,
+    response: { ok: true, published: publishedDraft },
+  });
   res.json({ ok: true, published: publishedDraft });
 });
 
 // GET /published — return the currently published draft.
 app.get('/published', (req, res) => {
+  raceInstrument('ENTER', 'GET /published', { requestType: 'read-published' });
+  raceInstrument('EXIT', 'GET /published', {
+    requestType: 'read-published',
+    response: { published: publishedDraft },
+  });
   res.json({ published: publishedDraft });
 });
 
 // GET /current — return the currently saved (committed) draft.
 app.get('/current', (req, res) => {
+  raceInstrument('ENTER', 'GET /current', { requestType: 'read-current' });
+  raceInstrument('EXIT', 'GET /current', {
+    requestType: 'read-current',
+    response: { current: currentDraft },
+  });
   res.json({ current: currentDraft });
 });
 
 // Reset endpoint for tests.
 app.post('/reset', (req, res) => {
+  raceInstrument('ENTER', 'POST /reset', { requestType: 'reset' });
   currentDraft = '';
+  latestDraftContent = '';
   publishedDraft = '';
+  raceInstrument('EXIT', 'POST /reset', {
+    requestType: 'reset',
+    outcome: 'cleared',
+  });
   res.json({ ok: true });
 });
```

## Full review session — AI response

I’ll review the diff as-is, focusing on behavioral correctness and race edge cases rather than making any changes.
## Findings

1. **Publishes uncommitted/unsuccessful saves** — `app/server.js` around added `/draft` and `/publish`
   - `latestDraftContent = content` happens immediately when `/draft` is accepted, before the artificial commit delay and before the `/draft` response succeeds.
   - `/publish` then publishes `latestDraftContent`, meaning it can publish a draft that has not actually been committed to `currentDraft`.
   - This changes the model from “publish most recent saved draft” to “publish most recent received valid payload.”
   - If the intended invariant is that only committed saves can be published, this fix violates it. A cleaner fix would likely make `/publish` wait for pending draft commits or serialize draft/publish operations through a shared queue/state machine.

2. **`/reset` does not cancel pending draft commits** — `app/server.js` around `/reset` and `/draft` timeout
   - `/reset` clears `currentDraft`, `latestDraftContent`, and `publishedDraft`, but any previously scheduled `/draft` `setTimeout` still runs later and sets `currentDraft = content`.
   - Example:
     1. `POST /draft { content: "old" }`
     2. Immediately `POST /reset`
     3. After `SAVE_COMMIT_DELAY_MS`, `currentDraft` becomes `"old"` again.
   - This bug likely existed before, but the new design makes state semantics more important. If tests use `/reset` between cases, pending timers can leak state across tests.

3. **Published state can diverge from committed state in surprising ways** — `app/server.js` around `/publish`
   - After `/draft` is received but before its timeout fires, `/publish` returns the new content while `/current` still returns the old committed draft.
   - That may be intentional per the new comments, but it creates a semantic mismatch:
     - `/publish` says the content is live.
     - `/current` says the same content is not yet saved/committed.
   - A senior reviewer would likely ask whether publishing should implicitly commit the draft, block until commit, or expose “pending draft” separately.

4. **No protection against stale delayed commits after newer state changes** — `app/server.js` around `setTimeout`
   - Each `/draft` timeout blindly writes `currentDraft = content`.
   - With the current fixed delay, ordinary requests probably commit in arrival order, but the code has no versioning/token check.
   - If delay behavior changes, timers are delayed unpredictably under event-loop pressure, or future code introduces variable latency/failures, an older save could overwrite a newer committed draft.
   - A safer pattern would track a monotonically increasing draft version and only commit if the timeout corresponds to the latest accepted save.

5. **Instrumentation may leak full draft content and request payloads** — `app/server.js` around `raceInstrument`
   - Debug logs include `req.body`, `content`, `currentDraft`, `latestDraftContent`, and `publishedDraft`.
   - Even behind `DEBUG_DRAFT_RACE`, this can expose user-authored draft content into stderr/log aggregation.
   - If this is not strictly test-only code, logging should redact or truncate content.

6. **Instrumentation depends on global `performance` availability** — `app/server.js` around `raceInstrument`
   - `performance.now()` is used without importing `performance` from `node:perf_hooks`.
   - Modern Node exposes global `performance`, but older supported Node versions may not.
   - If the assignment/runtime pins a recent Node version this is fine; otherwise this can crash only when `DEBUG_DRAFT_RACE` is enabled.

7. **The fix adds significant diagnostic code to production path** — `app/server.js` throughout
   - The behavior fix is small, but the diff adds logging calls to every route.
   - Even gated, this increases noise and maintenance cost in a tiny server.
   - If this instrumentation was only for debugging the race, it should probably be removed before merging or isolated behind a test/debug helper.

## Higher-level concern

This fix treats “latest accepted draft content” as the source of truth. That may satisfy a narrow race test, but it sidesteps the core consistency problem. A cleaner approach would be to model pending saves explicitly and make `/publish` either:

- await the latest pending save before publishing;
- serialize `/draft` and `/publish` operations;
- or promote the pending draft to committed during publish.

As written, the server now has two draft truths: committed `currentDraft` and speculative `latestDraftContent`, and `/publish` chooses the speculative one. That assumption deserves pushback.

# My engagement with the review

## 1. Publishes uncommitted/unsuccessful saves

**Classification: Real concern, addressed.**

The reviewer is right that the first Step 3 fix changed the source of truth from "committed save" to "latest accepted valid payload." The assignment says publish should reflect the most recent saved draft even if the save is in flight, but the cleaner interpretation is that publish should wait for that in-flight save to become the committed draft before publishing.

**What I changed:** removed `latestDraftContent` and replaced it with `latestSavePromise`. `/draft` creates a promise for its delayed commit. `/publish` captures the latest in-flight save promise at request entry, awaits it if present, then publishes `currentDraft`. The regenerated trace now shows `/publish` entering before save B commits, waiting, and exiting after save B commits with `published: "draft B"`.

## 2. `/reset` does not cancel pending draft commits

**Classification: Real concern, addressed.**

This was a good catch. `/reset` is part of the repository's intended test/harness interface. Even if the bug existed in the original app, a pending save resurrecting old content after reset would make tests and harnesses flaky and would make the state model harder to reason about.

**What I changed:** added `resetVersion`. Each save captures the current version; `/reset` increments it and clears `latestSavePromise`. When a delayed save fires, it only commits if its captured reset version still matches the current reset version. Otherwise the timer resolves as `discarded_after_reset` and does not write `currentDraft`.

## 3. Published state can diverge from committed state

**Classification: Real concern, addressed.**

This concern follows directly from the speculative `latestDraftContent` approach. Under that version, `GET /published` could show `draft B` while `GET /current` still showed `draft A` until the save delay completed. That is surprising unless the API explicitly distinguishes "accepted" from "committed" drafts.

**What I changed:** `/publish` now waits for the in-flight save before setting `publishedDraft`. After publish returns, both `GET /current` and `GET /published` agree on `draft B` in the harness trace.

## 4. No protection against stale delayed commits after newer state changes

**Classification: Real concern, partially addressed / out of scope.**

The reset-specific stale write is addressed with `resetVersion`. I did not add a per-save monotonically increasing version that discards older saves when newer saves arrive. In this app, `SAVE_COMMIT_DELAY_MS` is a single fixed delay and Node timers scheduled by sequential request handlers will normally fire in request order, so ordinary multiple-save traffic keeps last-request-wins behavior.

A broader versioning scheme would be warranted if the assignment introduced variable per-save latency, failures, retries, or a durable store. I chose not to add that abstraction now because it would change save semantics: an earlier valid `/draft` could return `ok` while being deliberately skipped just because a later draft arrived. That is a different product decision than the race being fixed here.

## 5. Instrumentation may leak full draft content and request payloads

**Classification: Real concern, out of scope.**

The reviewer is correct for a production system. The instrumentation logs request bodies and state snapshots, which could be sensitive. For this assignment, the trace explicitly needs payload values so a reader can see that old `draft A` was published instead of new `draft B`, and logging is gated behind `DEBUG_DRAFT_RACE`.

If this were production code, I would remove this instrumentation before release or redact/truncate payloads. I did not change it here because the assignment requires trace-level visibility.

## 6. Instrumentation depends on global `performance` availability

**Classification: Context-irrelevant.**

The point is generally valid for older Node versions, but this repository requires Node `>=20.0.0` in `package.json`, and Node 20 provides global `performance`. Importing from `node:perf_hooks` would be harmless, but it is not needed for the declared runtime.

## 7. Diagnostic code in the production path

**Classification: Real concern, out of scope.**

The reviewer is right that the diff carries debugging instrumentation through every route. However, Step 1 and Step 2 of this assignment require instrumentation and a trace that demonstrates the race. The instrumentation is gated by `DEBUG_DRAFT_RACE`, so normal execution does not emit logs. I kept it because removing it would undermine the trace/debugging artifacts the assignment asks for.

## Higher-level concern: two draft truths / speculative source of truth

**Classification: Real concern, addressed.**

This was the core design feedback. I agreed with it and changed the fix. The current implementation no longer has `latestDraftContent` as a second content source. The only draft content that `/publish` publishes is `currentDraft`; the difference is that `/publish` waits for the relevant pending save before reading it.

# What changed in the fix as a result of the review

The review changed the fix materially:

1. Removed speculative `latestDraftContent`.
2. Added `latestSavePromise` so `/publish` waits for the latest in-flight save that existed when publish arrived.
3. Added `resetVersion` so `/reset` invalidates pending delayed save commits.
4. Regenerated `trace.txt` after the new fix. The trace now shows:
   - `POST /publish` enters while save B is still in flight with `awaitingInFlightSave: true`.
   - save B reaches `PRE_COMMIT` and `EXIT` with `currentDraft: "draft B"`.
   - `/publish` exits after that with `publishedDraft: "draft B"`.
5. Re-ran `npm test`; both tests pass.
