# Reflection

## On building the apparatus

### Why do we create a harness? Why is it worth the time, instead of just asking AI to fix the bug directly?

The harness turned the race from a vague timing complaint into repeatable evidence. It forced the old draft to be saved, started a new save without waiting, and published immediately, so the bug appeared on demand instead of depending on lucky clicking. That made the AI fix accountable to an observed failure, not just to a guess about what the code probably did.

### Why is isolation important? Why does the harness drive the failing code path under controlled conditions instead of running the full app and hoping the bug fires?

Isolation matters because races can disappear when timing changes slightly. The harness controlled the save delay, reset state between runs, and recorded the exact order of `/draft` and `/publish`, which made the failure deterministic. Running the full app manually would have mixed in browser timing and human speed, making it harder to know whether a pass meant the bug was fixed or just did not happen that time.

### How does modular design help in debugging? This bug had a clear seam between "save" and "publish." How would the debugging have been different if the same logic were buried in a 500-line monolithic handler with no clear boundaries?

The separate `/draft` and `/publish` handlers gave the harness and instrumentation obvious places to observe the bug: save enters, publish reads state, save commits later. If that logic were buried in one large handler, I would first have had to discover where state was read and written before I could even prove the race. Clear seams made it possible to instrument narrowly and fix the state handoff without refactoring unrelated behavior.

## On the review

### What kinds of problems with a fix can a code review catch that an automated test cannot? Be specific — name a category of issue.

Review can catch semantic and design problems that still satisfy the narrow test. In this assignment, the first passing fix published `latestDraftContent` immediately, which passed the regression test but created a questionable distinction between accepted content and committed content. The test only checked the race scenario; review caught the broader consistency model.

### Quote from your review. Paste 1–3 lines from your actual review session — the most useful or interesting point your reviewer raised — and explain why testing alone wouldn't have surfaced it.

> This changes the model from "publish most recent saved draft" to "publish most recent received valid payload."
> If the intended invariant is that only committed saves can be published, this fix violates it.

That was the most useful review point because the automated test passed under the speculative `latestDraftContent` fix. Testing alone did not ask whether "saved" should mean accepted by the handler or committed after the delayed save; the reviewer forced that design distinction, which led me to change the fix so `/publish` waits for the in-flight save before publishing committed state.
