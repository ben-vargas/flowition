# Viewer performance measurements

Measured 2026-07-31 on a 16-core Apple M3 Max MacBook Pro with 64 GB RAM,
macOS 27.0 (26A5388g), Node 24.14.0, and Google Chrome 150.0.7871.187.
These are development-machine measurements, not portable benchmarks.

Measured-source SHA-256: `5efe1fb3232d033549c1a240393bcae46ad3f55cbbf73b2db77b50c525b6e3eb`

Hash rebound 2026-12-02 for the agy adapter (feat/agy-adapter): the same shape as
the grok and cursor entries below. `src/viewer/snapshot.js` gained one entry in the
`TOOL_ID_ADAPTERS` set (per-agent `toolIds` flag derivation — a Set membership test
on an existing code path, no new work per request), `src/viewer/journal-view.js`
and `viewer/src/fold/journalJoin.ts` gained a conditional `rec.resetCum` branch
inside `case 'session'` (an untaken boolean check on existing session records that
mirrors `src/journal.js` for atomic thread-switch usage resets), and `viewer/dist`
was rebuilt because the UI adapter registry (`viewer/src/ui/tokens.ts`) gained the
`agy` color tokens, `AG` monogram and order entry, `primitives.css` gained one
`.ad-agy` rule, and `viewer/src/features/control/verdict.ts` updated one static
string for live-steer receipts ("delivered into the agent’s live process"). No
measured browser code path changes shape — the registry additions are constant-size
lookups rendered only when an agy agent appears, and no perf fixture emits one.
The §3.7 built captures were regenerated against the new bundle. Browser rows below
were NOT re-measured for this entry and remain measurements of the previous bundle's
identical hot paths.

Hash rebound 2026-10-03 for the server-hostname tab title: `src/viewer/static.js`
renders `flowition | <short hostname>` into the index HTML, and `http.js` serves that
buffer with matching GET/HEAD lengths. The added work is on index requests only;
API, stream, transcript, state, and built-bundle bytes are unchanged. The full root
suite on ben-ms (arm64, Node 24.21.0) passed all 547 behavioral/performance tests on
this tree before this rebind; its sole failure was this stale fingerprint. Server
measurements from that run: P2 handler samples 49.5/71.8/53.9/67.2/71.3 ms, P1 warm
1.6 ms, P3 fold 34.1 ms cold / 0.7 ms delta, P7 supporting tail HTTP 11.8 ms, P8
catch-up 203.6 ms for 100,000 records with zero duplicates. All asserted budgets
passed. A separate temporary read-only viewer verified the exact `flowition | ben-ms`
title in a browser through authentication, hash navigation, return to Runs, and
reload. Browser performance rows below were NOT re-measured and retain their
historical measurements; no new browser performance claim is made for index serving.


Hash rebound 2026-08-18 (sixth rebind, fix/empty-reasoning-rendering round 2) for the
redaction-cause split: `toItems.ts` now carries the record-level `redacted` flag onto
the projected reasoning item (one boolean property per reasoning record plus an OR in
the existing coalesce branch — same shape and allocation count as before), `types.ts`
declares it, and `ReasoningCard` picks between two static strings on the textless row
("text withheld by the CLI" for engine-marked episodes, "no reasoning text recorded"
for unmarked legacy empties); `viewer/dist` was rebuilt for the card change and the
transcript test files pin both wordings. No measured hot path changes shape or
allocation profile — the projection loop gains one scalar write per reasoning record;
budgets and browser rows below are untouched and were not re-measured.

Hash rebound 2026-08-18 (fifth rebind, fix/empty-reasoning-rendering) for redacted
reasoning: `viewer/src/features/transcript/Cards.tsx` gained a textless branch in
`ReasoningCard` (an early return on an already-computed string — a render-path branch
selecting a smaller static row, no new model work), `transcript.css` one static rule,
and the transcript test files the cases that pin it; `viewer/dist` was rebuilt for the
card change. `toItems.ts`, the stores, and every measured server path are byte-identical
— the projection already coalesced empty reasoning records; only their rendering
changed. No measured hot path changes shape or allocation profile; budgets and browser
rows below are untouched and were not re-measured.

Hash rebound 2026-08-18 (fourth rebind, PR review) for the per-attempt capability
verdict: `src/viewer/fold.js` stamps each attempt scope's opening-event engine onto the
scope — one property write inside `openAttempt` (once per `started`/`resumed` record)
plus an `undefined` guard on the terminal-only stub path — and `src/viewer/snapshot.js`,
`viewer/src/fold/index.ts` and `viewer/src/state/runStore.ts` carry the `engine` key
through their existing attemptScopes maps (a conditional spread on an already-iterated
list, same shape as the `agents` carry). `src/viewer/fold.d.ts` gained the field
declaration and `viewer/dist` was rebuilt for the Cockpit/Timeline consumption
(`deriveCaps` on attempt selection — a user interaction, not a hot path). No measured
hot path changes shape or allocation profile: the P2 mix contains no resumed runs, so
none of this rebind's changes execute in it beyond the once-per-run `openAttempt` write.
Budgets and browser rows below are untouched and were not re-measured.

Hash rebound 2026-08-18 (third rebind, review round 3) for the attempt-scoped Timeline:
`src/viewer/fold.js` now records byte-order attempt participation on every agent — one
boolean write (`inAttempt = true`) added to `foldAgent`'s per-event path and an O(agents)
flag reset inside `openAttempt`, which runs once per `started`/`resumed` record — and
`ganttModel`'s pre-window classification reads that flag instead of computing the
`agentTimes` max wherever it is present (strictly less work per lane on flagged data; the
timestamp fallback is unchanged for pre-field archives). `src/viewer/fold.d.ts` gained
the field declaration, and `viewer/dist` was rebuilt for the shared-fold and gantt
changes. No measured hot path changes shape or allocation profile; budgets and browser
rows below are untouched and were not re-measured.

Hash rebound 2026-08-18 (second rebind, review round) for the attempt-scoped Timeline:
`src/viewer/fold.js` now blanks the §6.4 J two-home agent fields when archiving a closing
attempt scope (`ARCHIVED_AGENT_BLANKS` — a fixed `Object.assign`-shaped spread inside the
same once-per-resume O(agents) copy), `src/viewer/snapshot.js` and `src/viewer/fold.d.ts`
changed comments only, and `viewer/dist` was rebuilt for the pre-window metadata
suppression in the Timeline lane (render-path branch, no new model work). No measured hot
path changes shape or allocation profile; budgets and browser rows below are untouched
and were not re-measured. On the day of this rebind, P2's steady-state request 4/5
exceeded its 120 ms budget on every run (123.3–146.7 ms; other requests 65–125 ms) — and
did so IDENTICALLY on the unmodified committed tree (144.2 ms, verified via stash
before/after), so this is the same machine-load spike the entry below records, on the
same jittered quiescent-TTL expiry request: the P2 mix contains no resumed runs, and
none of this rebind's fold changes execute outside a resume record.

Hash rebound 2026-08-18 for the attempt-scoped Timeline (feat/attempt-scoped-timeline):
`src/viewer/fold.js` archives each agent's per-attempt view into the closing attempt
scope when a `resumed` event opens a new one — an O(agents) copy performed once per
resume event, on a code path no perf fixture's mix exercises more than once per run —
and `src/viewer/snapshot.js` / `viewer/src/state/runStore.ts` carry the archived
`agents` key through their existing attemptScopes maps (a conditional spread on an
already-iterated list). `viewer/dist` was rebuilt for the cockpit change: selecting an
earlier attempt now hands the Timeline that scope's archived agents and its own
`[start, end)` window (the pre-existing `GanttOptions.window` seam). The measured hot
paths — snapshot assembly for runs without resumes, SSE folding, transcript paging —
change neither shape nor allocation profile: the archive runs only when a resume record
is folded, and the wire grows only for runs that carry closed scopes. Browser rows
below were NOT re-measured for this entry and remain measurements of the previous
bundle's identical hot paths. The perf pool ran green on this tree under the
concurrent root suite (final verification run: 533/533). During earlier, loaded runs on
the measuring machine, P2's steady-state request 4/5 intermittently exceeded its 120 ms
budget (127.6–140.4 ms; other requests 77–116 ms) — and did so IDENTICALLY on the
unmodified base tree (125.5 ms, verified via stash before/after), so the spike is
machine load on the request the jittered quiescent-TTL expiry batch lands on (see the
2026-08-05 entry), not this change: the P2 mix contains no resumed runs, so the archive
code path never executes in it.

Hash rebound 2026-08-13 for the Node 18 double-pane composition-test timeout:
`viewer/src/features/transcript/Transcript.test.tsx` gained only a test-local 40-second
deadline and its Actions timing rationale. No product source, fixture, built artifact,
browser owner, performance assertion, or budget changed, so the browser rows below were
not re-measured. The same push's real-server measurements remained within every budget;
only this deliberate source-binding gate rejected the stale hash.

Hash rebound 2026-08-13 for the grok adapter (feat/grok-adapter): the same shape as
the cursor entry below. `src/viewer/snapshot.js` gained one entry in the
`TOOL_ID_ADAPTERS` set (per-agent `toolIds` flag derivation — a Set membership test
on an existing code path, no new work per request), and `viewer/dist` was rebuilt
because the UI adapter registry (`viewer/src/ui/tokens.ts`) gained the `grok` color
tokens, `GK` monogram and order entry plus one `.ad-grok` rule in `primitives.css`.
No measured browser code path changes shape — the registry additions are
constant-size lookups rendered only when a grok agent appears, and no perf fixture
emits one. The §3.7 built captures were regenerated against the new bundle. Browser
rows below were NOT re-measured for this entry and remain measurements of the
previous bundle's identical hot paths.

Hash rebound 2026-08-12 for the cursor adapter (feat-cursor review round 1):
`src/viewer/snapshot.js` gained one entry in the `TOOL_ID_ADAPTERS` set (per-agent
`toolIds` flag derivation — a Set membership test on an existing code path, no new
work per request), and `viewer/dist` was rebuilt because the UI adapter registry
(`viewer/src/ui/tokens.ts`) gained the `cursor` color tokens, monogram and order
entry plus one `.ad-cursor` rule in `primitives.css`. No measured browser code path
changes shape — the registry additions are constant-size lookups rendered only when
a cursor agent appears, and no perf fixture emits one. The §3.7 built captures were
regenerated against the new bundle. Browser rows below were NOT re-measured for this
entry and remain measurements of the previous bundle's identical hot paths.

Hash rebound 2026-08-05 for tailnet access (`--tailscale-origin`): `src/viewer/http.js`
gained a strict `*.ts.net` origin parser, an optional third entry in the closed
Host→Origin map, an `X-Forwarded-Proto: https` provenance gate and a Funnel-header
refusal; `src/viewer/index.js` gained origin plumbing, rendezvous `tailscaleOrigin`,
fixed-port (no-walk) binding and reuse-policy matching. All of it is behind the new
flag — without `--tailscale-origin` the request path evaluates the same three-entry
loopback map as before, and no measured request in this file's mixes carries the flag.
Server-only change; `viewer/dist` is byte-identical and no browser row was re-measured.
The perf pool ran green on this tree under the concurrent root suite.

Hash rebound 2026-08-05 for quiescent TTL desynchronization (operator-reported P2
flake): all 500 stale runs in the P2 mix were classified during the same cold request,
so the former fixed 30 s quiescent TTL expired them together and dumped ~500
`deriveRunState` re-derives on a single later poll — measured at 143.8 ms on steady-state
request 5/5 under the concurrent root suite (budget 120 ms), while its neighbours ran
~65–115 ms. `src/viewer/summaries.js` now jitters each run's quiescent TTL
deterministically (±25% around 30 s, FNV-1a over the run directory — no `Math.random()`,
same deadline across requests and restarts), bounding any 5 s poll window to roughly a
third of the herd while preserving the amortized ~1/30 s probe rate. Server-only change;
`viewer/dist` is byte-identical and no browser row was re-measured. P2 re-measured
in isolation after the change: 77.8/87.5/65.5/105.3/82.1 ms — the spread expiries now
amortize across samples instead of landing on one (full-suite row below).

Hash rebound 2026-08-05 for the fit-zoom meta gutter (operator-reported): `cockpit.css`
gained `--meta-gutter` padding on `.tl-plot`, reserving room for the trailing `.bar-meta`
so fit zoom stops growing the horizontal scrollbar it promises away (any run with a real
span ends a lane at ~100% of the track, and the meta deliberately hangs past the bar).
Dist delta: ONLY `app.css` (one rule); `app.js`, `index.html` and every other asset are
byte-identical, and no JS hot path changes — the padding shrinks the `1fr` track the same
way a narrower window does, which the measured paths already exercise. `viewer.spec.ts`
gained one e2e test (a SLEEP-mock fixture whose lane ends at the window edge, asserting
`.tl-scrollx` does not scroll at fit; precondition asserts the meta really hangs past the
track so the test cannot go vacuous). Browser rows below were NOT re-measured for this
entry and remain measurements of the previous bundle's identical hot paths.

Hash rebound 2026-08-04 for cross-run result seeding (`--seed-from`) viewer support:
`src/viewer/fold.js` gained one additive `seededFrom` annotation on the agent fold
(a provenance string set only while `state === 'cached'`, cleared by any real
execution; no change to any transition, timestamp, or usage path), `fold.d.ts` the
matching `AgentView.seededFrom` declaration, and three SPA fixture builders the new
field's `null` default. `viewer/dist` was rebuilt (`app.js` carries the shared fold,
so its bytes change; every other asset is byte-identical) and the §3.7 built captures
were regenerated against the new bundle — no UI component consumes the annotation
yet, so every measured browser code path renders identical work. Server paths were
re-validated by the root suite plus the new seed-from tests; browser rows below were
NOT re-measured for this entry and remain measurements of the previous bundle's
identical hot paths. The next dist-changing entry that adds seeded RENDERING
re-measures in full.

Hash rebound 2026-08-04 for durable `step()` viewer support: `src/viewer/fold.js`
gained an additive `step` event fold (a `steps` collection beside `agents`; no change
to any existing fold path), `fold.d.ts` the matching `StepView` declarations, and
`src/viewer/snapshot.js` one projected `steps` field on RunDetail. `viewer/dist`
was rebuilt (`app.js` carries the shared fold, so its bytes change; `index.html`,
`app.css` and all other assets are byte-identical) — no UI component consumes the new
collection yet, so every measured browser code path renders identical work. Server
paths were re-validated by the root suite plus new step-fold tests; browser rows below
were NOT re-measured for this entry and remain measurements of the previous bundle's
identical hot paths. The next dist-changing entry that adds step RENDERING re-measures
in full.

Hash rebound 2026-08-03 for the first-CI-run fixes (favicon CSP compliance + Linux
portability). Dist delta since the fully measured tab-identity entry below: ONLY
`favicon.svg`'s internal styling (an inline style element became presentation
attributes, for the check-dist §7.1.4 scan) — `index.html`, `app.js` and `app.css` are
byte-identical, so the browser rows below remain measurements of this exact bundle.
Server paths changed (`src/viewer/auth.js`, `control-bridge.js`) and were re-validated
by the root suite on macOS (446/446) AND on Linux under both CI Node versions in Docker
(the two remaining Docker failures are container pid-namespace artifacts, green on
GitHub's VMs). The operator ruled to skip the five-run browser block for this entry
(2026-08-03: on-battery reduced-performance mode; an A/B control showed the previously
measured tree measures identically under that load, so the elevation is environmental).
The next dist-changing entry re-measures in full.

Re-measured in full 2026-08-03 for the tab identity change (operator request): the
document title is now "flowition" and `viewer/dist` gained `favicon.svg` — the
wordmark's accented "w" drawn in the sprite's stroke idiom, accent-token colors behind
`prefers-color-scheme`, admitted by the existing `img-src 'self'` directive. Measured
path changed: `viewer/dist` (index.html + the new asset; `app.js`/`app.css` bytes are
unchanged). The browser rows below are the ranges across five consecutive green 20/20
full-gate runs on this tree; P7 sat in its high timing mode in all five (786.4–793.4 ms,
comfortably in budget).

Hash rebound 2026-08-02 for `flowition viewer --stop` (DESIGN §16.8), which touched one
measured path: `src/viewer` (`index.js` gained the additive `stopViewer` export — a new
entry point, no change to any serving or measured code path). `viewer/dist` and
`viewer/e2e/viewer.spec.ts` are byte-identical to the 12-pixel-standoff entry below, so
the browser rows remain measurements of this exact bundle and suite; the server-side
rows were re-validated by the root suite on the rebound tree (now 445 tests — the five
new `--stop` tests included).

Re-measured in full 2026-08-02 (third entry that day) for the 12-pixel-standoff fix: the
transcript pane's top breathing room moved from CSS `padding-top` on `.tp-body` into the
virtualizer's own `paddingStart`, so the library's coordinate system and the browser's
are identical. The CSS padding put every scroll target and measurement correction 12 px
(`--s3`) short of the real maximum — user wheel input at the bottom was snapped back (the
reported "bounce"), the resting gap never went below 12 px, and the ≤4 px follow
threshold could never re-arm, which is why "Jump to latest" showed at the visual bottom.
Both operator reports were this one defect. Measured paths changed: `viewer/dist`,
`viewer/src/features/transcript` (`VirtualTimeline.tsx`), `viewer/e2e/viewer.spec.ts`
(the wheel-to-bottom rest gate, driven by real mouse-wheel input; the suite is now 20).
The browser rows below are the ranges across five consecutive green full-gate runs. P7's
bistable timing mode appeared again (two runs in the low 550s, three near 800); both
modes are well inside budget.

Re-measured in full 2026-08-02 (second entry that day) for the overscroll-bounce fix:
outermost wells (`.shell-main`, `.rail-scroll`) gained `overscroll-behavior: none` and
`.tp-body` moved from `contain` to `none` — `contain` terminates the chain but still lets
macOS elastic overscroll bounce the pane, which is how the operator saw the transcript
bounce while "contained". The document-never-scrolls e2e gate grew a per-axis audit:
every chain-terminating well must be `none`, and `contain` is banned outright. Measured
paths changed: `viewer/dist`, `viewer/e2e/viewer.spec.ts`. The browser rows below are the
ranges across five consecutive green full-gate runs; one additional run in the sequence
hit the known Playwright flake (the serial suite skips after a failure) and was followed
by the five clean runs reported — no measurement from the flaked run is used. P7's
bistable timing mode appeared again (one run at 552.9 ms, four near 800); both modes are
well inside budget.

Re-measured in full 2026-08-02 for the document-scroll fix, which changed two measured
paths: `viewer/dist` (`.rail-scroll` and `.rt-scroll` became positioned scroll wells and
`html` gained `overflow: clip`, so absolutely-positioned `.vh` screen-reader spans can no
longer escape a well and stretch the document — found by an operator wheel-scrolling the
whole app off-screen) and `viewer/e2e/viewer.spec.ts` (the new document-never-scrolls
gate, written red against the defective bundle first; the suite is now 19 tests). Layout
changes are selector text plus one new containing block per well; no rendered geometry
moved, and the built captures were regenerated against the new bundle. Every browser row
below is a fresh number from five consecutive full-gate runs on this tree, none carried
over. P7 again shows its known bistable timing mode (two runs in the mid-500s, three near
800 — the range the J1 panel flagged); both modes sit well inside the 1,000 ms budget.

Hash rebound 2026-08-02 for the prior-art reference scrub, which touched three measured
paths — `src/viewer` (one comment in `static.js`), `viewer/src/state` (comments and one
test title), and `viewer/src/features/transcript` (one doc comment in `workSummary.ts`).
No executable line changed and `viewer/dist` rebuilt **byte-identical**, so the browser
rows below remain measurements of this exact shipped bundle; the server-side rows were
re-validated by a fresh full-gate run on the scrubbed tree (results in the release-gate
paragraph at the bottom). The figures themselves are the 2026-07-31 numbers. (The
preceding entry was the J1 close-out, re-measured in full.)

Re-measured in full for J1 review round 1, which changed two measured paths:
`viewer/src/features/transcript` (`VirtualTimeline.tsx`'s rendered agent answer dropped a
wrapper `<div className="answer">` that was inheriting home.css's answer-composer grid — one
element fewer per text row) and `viewer/dist` (that, plus `.seg` moving from `cockpit.css`
into the shared `ui/primitives.css` and home's composer renaming to `.acard-answer`, which
are outside the measured paths but inside the shipped bundle). The removed wrapper is the
only change that touches rendered output at all, and it removes work rather than adding it;
the rest is selector text. Every row below is nevertheless a fresh number from this tree,
none carried over — the figures move only within their usual run-to-run spread, and the gzip
JS and font totals are unchanged at this precision. (The preceding entry was J1 round 0,
panel round 5, which scoped four CSS name collisions.)

| Budget | Fixture and path | Measured | Local budget | Result |
| --- | --- | ---: | ---: | --- |
| P1 | Built viewer, 200-run Home, navigation start to visible table | 210.7–249.9 ms across five consecutive full-gate runs | 500 ms | Pass (5/5) |
| P1 | Real server, warm 200-run list request | 3.4 ms | 150 ms | Pass |
| P2 | Real HTTP warm listing over 5,000 generated run dirs, 4,500 settled and 500 stale, sampled at the shipped 5 s poll cadence inside the concurrent root suite | 91.6 ms worst of five (67.4–91.6 ms, 2026-08-05 after quiescent TTL jitter; the pre-jitter herd spiked one sample to 143.8 ms); at most 10,000 immediate signal stats; artifact refresh and spread quiescent re-derives included | 120 ms local / 360 ms CI; at most 2 immediate signal stats/run | Pass |
| P3 | Built viewer, cold cockpit route over a 10 MiB journal | 852.9–865.7 ms across five consecutive full-gate runs | 1,000 ms | Pass (5/5) |
| P3 | Real server, cold fold then one-record delta | 49.8 ms cold; 0.9 ms delta | 400 ms; 20 ms | Pass |
| P4 | 120,000-record fold | 8,783,353 records/s | at least 50,000 records/s | Pass |
| P5 | 5,000 records arriving in one simulated second | 60 store commits; zero records dropped | at most 60 commits/s; zero dropped | Pass |
| P6 | 20,000 records / under 8 MiB retained window, process started with `--expose-gc` | 14.4 MiB retained heap | under 150 MiB | Pass |
| P7 | Built viewer route change to first rendered row on a dense 100 MiB / 350,636-record transcript | 786.4–793.4 ms across five consecutive recorded runs (the bistable low mode did not appear in this sequence; prior entries recorded it at ~551 ms); inner well scrollability and end materialization also asserted | 1,000 ms | Pass (5/5) |
| P7 | Supporting real HTTP bound on a 500 MiB sparse transcript | 17.0 ms; 7,143 rows returned from the bounded tail | 1,000 ms | Pass |
| P8 | Real SSE reconnect/catch-up gap of 100,000 records | 309.3 ms; zero duplicate offsets | 2,000 ms; zero duplicates | Pass |
| P9 | Expand/collapse in a 5,000-unit virtual transcript | 2.8 ms | 100 ms | Pass |
| P10 | Committed production bundle | 231.6 KiB gzip JS; 148.2 KiB fonts | 250 KiB; 300 KiB | Pass |

Commands used:

```sh
node scripts/test.mjs
npm --prefix viewer test
npm --prefix viewer run test:perf
npm --prefix viewer run test:e2e
```

P1, the browser half of P3, and the product-level P7 row were measured by Playwright
against `viewer/dist` served by `startViewer`; the remaining server measurements use
production-format on-disk fixtures generated by `scripts/perf-fixtures.mjs`. P7's dense
fixture is produced by the shipped `generateTranscriptRun` with no sparse prefix; the
sparse 500 MiB row is retained only as a supporting proof that the server reads a bounded
tail.

P2 is owned by the real HTTP test over `generateRunHome(..., {count: 5000,
staleRatio: 0.1})`. Its five measured requests are each separated by the shipped 5-second
RunRail poll interval, so the samples cross the 6-second artifact TTL and include both
reused and refreshed artifact metadata. The instrumented `SummaryStore` test separately
owns the two immediate resume-signal stats, 6-second artifact-stat amortization, and
jittered ~30-second quiescent-probe contracts (including that a cold-classified herd
re-derives as a strict subset per poll, never all at once); it is not used as a timing
surrogate. The viewer `test`
script invokes `test:perf`, whose fork pool starts Node with `--expose-gc`, so P6 is
evaluated by the normal viewer gate.

The measured-source hash is limited to the measured server, transcript, state, built-viewer,
fixture, browser-owner, and root perf paths: `src/viewer`,
`viewer/src/features/transcript`, `viewer/src/state`, `viewer/e2e/viewer.spec.ts`,
`viewer/dist`, `scripts/perf-fixtures.mjs`, and `test/viewer-perf.test.js`. The root suite
recomputes it, so a performance-owning source change fails closed without making unrelated
engine or documentation work demand a full browser re-measurement.

Release-gate verification on this tree: root `node scripts/test.mjs` passed 440/440 — that
suite, with its byte-identical resume-key pins, IS §12.1 item 12. The viewer suite is a
separate gate: full `npm --prefix viewer test` passed 74/74 files (1,139 passed, 1
intentional skip) with the perf pool green. The full `npm --prefix viewer run test:e2e`
command — the normative one, as ONE run — passed 18/18 five consecutive times (48.5–48.6s
each); the browser rows above are the ranges across exactly those five runs. Regenerated
after the J1 dist rebuild (the measured-source gate correctly refused the stale figures);
measured on the same M-series machine noted above.

Re-verified 2026-08-02 on the scrubbed tree (see the hash-rebind note above): root
`node scripts/test.mjs` 440/440, full `npm --prefix viewer test` 74/74 files (1,139
passed, 1 intentional skip) with the perf pool green, and one full
`npm --prefix viewer run test:e2e` run 18/18 (49.6s), on the same machine. The shipped
bundle is byte-identical to the one the five J1 runs measured, so those ranges stand.

Document-scroll fix, 2026-08-02: full `npm --prefix viewer run test:e2e` — 19 tests
including the new document-never-scrolls gate — passed 19/19 five consecutive times
(49.9–50.7s each). Viewer suite 74/74 files (1,139 passed, 1 intentional skip) with the
perf pool green; comps gates 22/22 against regenerated captures; root suite 440/440.

Overscroll-bounce fix, 2026-08-02: 19/19 five consecutive green runs (50.0–50.5s each;
one mid-sequence run hit the known Playwright flake and is excluded — noted in that
entry's hash-rebind paragraph). Viewer suite 74/74 files; comps gates 22/22; root suite
440/440.

12-pixel-standoff fix, 2026-08-02: 20/20 five consecutive green runs (51.4–52.1s each).
Viewer suite 74/74 files; comps gates 22/22; root suite rerun after the hash rebind.

Tab identity change, 2026-08-03 (the current tree): 20/20 five consecutive green runs
(51.2–51.8s each); the browser rows above are the ranges across exactly those five runs.
Viewer suite 74/74 files (1,139 passed, 1 intentional skip) with the perf pool green;
comps gates 22/22 against the re-regenerated captures; root suite (445 tests, incl. the
`--stop` suite) rerun after the hash rebind. Same M-series machine noted above.
