# Step 3 — AI conversation: fix save/publish race

## User

Here is the evidence from `trace.txt` (harness with `DEBUG_DRAFT_RACE=1` and `SAVE_COMMIT_DELAY_MS=450`):

The trace shows **`POST /publish` runs and finishes before `POST /draft` commits the new draft**. Instrumentation has `ENTER POST /draft` with `payload: {"content":"draft B"}`, then **`ENTER` / `EXIT POST /publish`** at the same wall-clock millisecond with `readCurrentDraftBeforeAssign: "draft A"` and `published: "draft A"` — while committed storage is still `"draft A"` because **`PRE_COMMIT` / `EXIT` for save B happen hundreds of milliseconds later**, after the delay.

The harness confirms it: publish returns **`draft A`** and save B returns **`draft B`**, then probes show **`current` is `draft B`** but **`published` stays `draft A`**.

**Fix requirement:** publish must always reflect the **most recent saved draft**, including one whose simulated commit is still in flight. The fix should be minimal and keep `GET /current` reflecting the **committed** draft after the artificial delay (so we still model slow writes), while `/publish` must not read only that delayed field.

## Assistant

Root cause: `/publish` assigned `publishedDraft = currentDraft`, but `currentDraft` is intentionally updated only inside the delayed `setTimeout` for `/draft`, so any publish that arrives during that window reads the **previous** commit.

Fix: introduce **`latestDraftContent`**, set **synchronously** when a valid `/draft` body is accepted (same order as the handler validates `content`), and set **`publishedDraft = latestDraftContent`** on `/publish`. The delayed callback still sets **`currentDraft = content`** when the write “commits,” so `GET /current` stays a committed view. **`POST /reset`** clears `currentDraft`, `latestDraftContent`, and `publishedDraft`.

After the change, the trace shows publish **between** save B enter and save B `PRE_COMMIT`, with `readCommittedDraft: "draft A"` but **`readLatestDraftBeforeAssign: "draft B"`** and **`published: "draft B"`** — i.e. publish reflects the newest draft even though the commit latency has not elapsed.
