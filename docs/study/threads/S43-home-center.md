# S43: Study mode and the Home center become one system

Brief by Adit, 2026-12. Read docs/study/BOARD.md and SPEC.md first; `test/unit/study-hub.test.ts` is
the spec.

**Goal.** The Home center is a page the laptop serves on the private network, running this
repository's own engine. Private docs live under `<root>/private/`: their events go to
`private/log/<device>.jsonl`, their ink to `private/ink/`, and they travel between the notebook and
the laptop over the hub's HTTP API — never through the vault's own sync. With the `hub` setting set,
Today shows the laptop's page in a frame; messages from it open problems, katas, drills, theorems
and docs through `ctx.ui`.

## 2026-12-12 · devin · DONE

Landed as briefed. What changed:

- **`src/study/store/events.ts`:** `EventStore` takes an `isPrivate` predicate. Private events are
  appended to `<root>/private/log/<device>.jsonl` (a predicate that throws counts as private), read
  back alongside `log/` (`readAll` lists both folders), watched (`watch` touches on both) and
  rotated in both (the part cache carries the folder). Public log lines are byte for byte as before.
- **`src/study/ink/`:** `inkPath`/`deviceOf`/`inkFolder` take an optional `docPath`; a doc under
  `<root>/private/` reads and writes `<root>/private/ink/<doc>.<device>.json`. `DocInkStore` takes
  `docPath`; `storeOf` resolves it from the content index, so page ink, block canvases and figure
  surfaces of a shown private doc all file privately. A doc the index does not know (the `problems`
  fallback) keeps filing under `ink/`, so pre-S43 files stay reachable and `blocks/home.ts` ink
  migration still reads `ink/problems.<device>.json`.
- **`src/study/hub/sync.ts` (new):** `cleanHub` (trims, adds `https://`, allows http only to this
  computer, rejects credentials/`javascript:`), `isPrivateEvent` (item/doc in a `private/` doc, or
  in no known doc), `openFromHub`, and `HubSync`: POSTs this device's unacknowledged events, GETs
  the hub's into `<root>/private/log/hub.jsonl` deduped by id (only lines the log parser itself
  accepts are written, so they dedupe on the next read), GETs `files?rev=` and writes only
  `private/<name>.md` whose text changed — every other path (`..`, nested, non-md, backslash,
  absolute) refused. `online` is the only failure signal; two rounds never run at once.
- **`src/study/hub/register.ts` (new):** Obsidian `requestUrl` (`throw: false`, JSON content type,
  8 s limit); sync at start, every minute while visible, on `visibilitychange` to visible, and 2 s
  after an event is logged; `pulled` reloads the event store, `settled` emits `'hub'`.
- **`src/study/context.ts`, `index.ts`:** `hub: ''` setting, `ctx.hub: HubLink | null`, an `'hub'`
  change kind; the event store is built with `isPrivateEvent(loader.index(), root, e)`.
- **Settings:** `parseStudySettings` cleans `hub`; the settings tab has a "Home center" row whose
  change calls `plugin.study.hub.sync()`.
- **Today (`panels/today.ts`, styles):** with `hub` set, one thin row ("Notebook's own Today" /
  "Home center's Today") sits over either the notebook's panel or a full-height frame at
  `<hub>/?in=notebook#today`. The frame element is built once per address and only hidden/shown —
  renders, syncs and events never reload it. Offline: exactly today's panel plus "Laptop not
  reachable. This is the notebook's own plan." A succeeding sync switches to the page by itself
  unless the panel was touched or scrolled in the last 30 s (`pointerdown`/`scroll` capture on
  `contentEl`) or the button chose the notebook's own. `message` events are honoured only when
  `event.source` is the frame and `event.origin` the hub's origin.
- **`scripts/study-scan.mjs`:** reads `private/log/*.jsonl` too (the hub's log and private devices').
- **Docs:** SPEC.md "Home center (S43)" (what goes where; the vault's sync plugin must ignore
  `private/`); FORMAT.md lists the `private/` layout; README has a Study mode settings note.

**Repairs to existing tests.** `study-view.test.ts`'s settings check and two `run_study_test.py`
settings checks gained `hub: ''` in their expected settings objects. `test/fixtures/study/tracks.md`'s
`putnam` track lost its `2026-12-05` deadline: the fixture predates it, so since Dec 5 no live track
served the fixture's problem areas and "Today lists the engine plan's picks" failed on a clean
checkout (verified: the same 2 failures occur with every change stashed). Undated, weight 3, it
stays live; nothing asserted its deadline.

**Hand-traced taps and syncs** (each followed from the tap to the file and back):

1. Settle a problem in a private doc → `isPrivateEvent` resolves the item's doc → `priv` →
   `private/log/<dev>.jsonl` → `readAll` → engine.
2. Settle in a public doc → `log/<dev>.jsonl`, identical bytes; `mark`, `attempt`, `open`,
   `drill`, `kata` the same rule (`open` routes by `e.doc`; `mark`/`attempt`/`drill` by the
   doc they name).
3. Settle an item in no known doc → `eventDoc` gives null → private (the index may not have
   loaded; nothing private leaks into the synced log).
4. Pencil stroke on a private doc's page/surface/figure → `storeOf` resolves `doc.path` →
   `private/ink/<doc>.<dev>.json`; `load()` lists only that folder; another device's file changing
   re-reads through `deviceOf`'s private prefix — a same-named public file is not matched.
5. Stroke on the `problems` fallback (item in no doc) → `ink/problems.<dev>.json` as before; the
   S12 migration still copies out of it into private docs' private ink.
6. Sync round (hub up): POST `{dev, events}` holds only this device's unacked ids → GET events →
   own-device and malformed lines dropped → appended to `private/log/hub.jsonl` → `pulled()` →
   `store.reload()` merges them → `changed('events')` → engine and panels update. GET files → only
   changed `private/<name>.md` written → vault `create`/`modify` → content loader rebuild → the
   pack's docs indexable and openable, its events routed private.
7. Sync round (hub away): any step's failure → `finish(false)` → `online = false` → `settled` →
   `emit('hub')` → Today shows the notebook's panel with the one line; nothing is written; nothing
   is toasted.
8. "Notebook's own Today" tap → `chosen` flips, the frame stays mounted (hidden); the panel
   rebuilds underneath. Toggling back restores the live page without a reload.
9. A hub `postMessage` `{homecenter:1, open:'problem', id, hidden}` → source/origin check →
   `ctx.ui.openProblem(id, {hidden})` in a new tab; Today's leaf is untouched. Wrong origin or a
   non-`homecenter:1` body does nothing; an unknown id toasts.
10. 30-second rule: a scroll or touch on the local panel within 30 s of a successful sync keeps the
    local panel; untouched, the next `emit('hub')` switches to the frame.

**What could not be tested:** a real iPad against a real laptop page — the frame URL, origin check,
visibility timing and requestUrl behaviour were verified only by the unit spec (fake adapter and
request stub), the mock view tests and the traces above, not on hardware. iPad checks to run on
first use:

1. Set `hub`, see the page fill Today under the thin row; pull the laptop off the network, see the
   one line and the notebook's own plan; bring it back, see the page return on the next sync.
2. While looking at the notebook's own plan, scroll, then let a sync land: it must not flip to the
   page for 30 s.
3. Tap a problem on the hub page: it opens in a new tab, hidden when the page asked for hidden;
   Today keeps its place.
4. Write in a private doc's margins and settle a private problem: `private/ink/` and
   `private/log/` grow; `log/` and `ink/` do not.
5. Dark mode: the thin row and frame read correctly.

## 2026-12-12 · review · fixes

Found in review and covered by the new `test/run_study_hub_test.py` (the built plugin against a stand-in server):

- A render re-appended the frame, which reloads an iframe: a round in progress was lost on every event. The
  row and frame now stay where they were made. Trace 8 above was wrong.
- One failed sync hid the page in the middle of a round. A page that is up now stays up, with a line saying so.
- The frame was loaded even when the hub was away, so it came back as an error page. It loads on the first success.
- The address was saved and synced on every key, which would have sent study events to half-typed addresses. It is
  taken when the box is left.
- Packs are written through the vault, so the content loader hears about them at once.

Known and older than this ticket: the unit test "append creates the folders and the file" fails now and then, when
two events get the same millisecond and their random ids sort the other way round.

## 2026-12-12 · claude · released in 0.16.0

Released on Adit's go-ahead. The gate (`npm run test:study`) passes on the release branch, and so does the
content check on a real study folder. The iPad checks are the five above; nothing has been run on an iPad yet.

Before setting the address: open the vault's sync plugin settings and see that its ignore list still has
`private/`. Rollback: clear the Home center setting, or pin 0.15.1 in BRAT.
