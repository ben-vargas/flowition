// Issue #3: a live mid-turn steer must not deadlock teardown. The claude CLI
// emits ONE `result` per TURN — a user message injected mid-turn is coalesced
// into the running turn and never gets a result of its own — so per-message
// outstanding accounting left stdin open forever after a consumed steer while
// the CLI (correctly) waited for EOF. These tests drive the REAL AgentJob
// process-turn machinery against scripted fake CLIs (test/fixtures/fake-claude.js,
// test/fixtures/fake-amp.js, test/fixtures/fake-agy.js) that reproduce the empirically verified stream
// behaviors — no real agent CLI, no API keys.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentJob } from '../src/agent-proc.js'
import { getAdapter } from '../src/adapters/index.js'
import { Journal } from '../src/journal.js'

const fx = (name) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name)
process.env.FLOWITION_CLAUDE_BIN = fx('fake-claude.js')

const SHIP = { type: 'object', properties: { ship: { type: 'boolean' } }, required: ['ship'] }
const HUNG = Symbol('hung')

const settle = (p) => p.then((r) => ({ ok: r }), (err) => ({ err }))
const within = (p, ms) => Promise.race([p, new Promise((resolve) => {
  const t = setTimeout(() => resolve(HUNG), ms)
  t.unref?.()
})])

async function until(fn, ms = 8000) {
  const t0 = Date.now()
  for (;;) {
    let v = null
    try { v = await fn() } catch { /* not ready */ }
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('until(): timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

// The fake CLIs read their scenario from FAKE_* env vars (inherited via spawn)
async function withKnobs(vars, fn) {
  for (const [k, v] of Object.entries(vars)) process.env[k] = String(v)
  try { return await fn() } finally { for (const k of Object.keys(vars)) delete process.env[k] }
}

const mkJob = ({ spec = {}, adapter = getAdapter('claude'), priorSessionId = null, usageCum = null } = {}) => {
  const transcript = []
  const journal = []
  const job = new AgentJob({
    adapter, spec, prompt: 'review the branch', index: 0, key: 'k0', label: 'steer-teardown',
    runId: 'flo_steertest', scratch: os.tmpdir(),
    transcript: { write: (kind, data) => transcript.push({ kind, ...data }) },
    journal: { append: (e) => journal.push(e) },
    priorSessionId, usageCum, pendingMail: [], controlSock: '', binPath: '',
  })
  return { job, transcript, journal }
}

// Await execute() with a hang guard: a regression here manifests as a promise
// that never settles with a live child underneath — kill it so the suite fails
// loudly instead of leaking a process past the test.
async function finish(job, done, ms = 15000) {
  const r = await within(done, ms)
  if (r === HUNG) { job.cancel(); await done }
  return r
}

test('claude: schema turn with no steer completes and closes down cleanly', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 200 }, async () => {
    const { job, journal } = mkJob({ spec: { schema: SHIP } })
    const done = settle(job.execute())
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on an unsteered schema turn')
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(r.ok.structured, { ship: true })
    assert.equal(journal.find((e) => e.type === 'session')?.sessionId, 'fake-session-1')
  }))

test('claude: a live steer consumed mid-turn ends with ONE terminal result — no teardown hang (issue #3)', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 2000 }, async () => {
    const { job, transcript, journal } = mkJob({ spec: { schema: SHIP } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    assert.equal(job.send('operator note: perf thresholds are flaky'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung after its terminal result — stdin never closed on the coalesced steer (issue #3)')
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(r.ok.structured, { ship: true })
    // the single result came from the turn that consumed the steer, with no
    // follow-up turn spun up to chase a second result that will never come
    assert.match(r.ok.text, /^turn:1 resumed:false steers:1/)
    assert.ok(!transcript.some((e) => e.kind === 'status' && /follow-up turn/.test(e.text)))
    // the steer is delivered, not dropped or stranded
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
    // the child exited (stdin EOF reached it) and was reaped
    await until(() => child.exitCode != null || child.signalCode != null)
    assert.equal(job.child, null)
  }))

test('claude: a steer landing after the terminal result queues and rides a --resume follow-up turn', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 100, FAKE_LINGER_MS: 1500 }, async () => {
    const { job, transcript, journal } = mkJob()
    const done = settle(job.execute())
    // the result parse closes stdin while the fake lingers before exiting —
    // exactly the post-result window a late steer can land in
    await until(() => job.child && job.child.stdin.writableEnded)
    assert.equal(job.send('late-steer'), 'queued')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung delivering a post-result steer')
    assert.ok(r.ok, r.err?.message)
    // the follow-up turn resumed the session and carried the queued message
    assert.match(r.ok.text, /resumed:true/)
    assert.match(r.ok.text, /late-steer/)
    assert.ok(transcript.some((e) => e.kind === 'status' && /delivering 1 queued message/.test(e.text)))
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
  }))

// PR #5 review (Codex bot P1 on src/agent-proc.js:436): a steer accepted AFTER
// the child generated its terminal result but BEFORE the parent parsed that
// stdout line is counted into liveSeqAtResult, outstanding zeroes, endStdin
// fires, and the success path journals mail-done — the bot read that as a
// silently lost steer. Probed against the real CLI (2026-08-18, claude
// 2.1.235, stream-json in/out): NOT lost — claude drains user messages
// buffered on stdin before EOF, answering each as its own turn with its own
// result, then exits 0 (in-the-wild match: flo_3a015a87 agent 0). The second
// result arrives before 'close' and overwrites turnResult, so the steer's
// answer wins (last-answer-wins, same as amp multi-turn) and mail-done is
// accurate. This test pins that implicit drain-at-EOF CLI contract: if a
// future claude CLI starts DISCARDING buffered input at EOF, update
// fake-claude.js to match — and the engine then needs a real requeue for
// raced steers instead of mail-done. The fake HOLDS the raced message until
// stdin EOF, so passing requires the engine to close stdin promptly on the
// result-1 parse: under the pre-fix per-result accounting outstanding stays
// above zero, endStdin never fires, turn 2 never runs, and the small stallMs
// below bounds that failure to seconds instead of the hang guard.
test('claude: a steer raced past an already-generated terminal result is drained at EOF as its own turn — its result wins (pins CLI drain-at-EOF contract, PR #5 review)', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 200, FAKE_RACE_STEER: 1 }, async () => {
    const { job, transcript, journal } = mkJob({ spec: { stallMs: 3000 } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    // accepted live before result 1 is parsed: liveSeq counts it, result 1
    // (generated without it) snapshots liveSeqAtResult, outstanding zeroes,
    // endStdin fires — exactly the window the review flagged
    assert.equal(job.send('raced steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung draining a raced steer at EOF')
    assert.ok(r.ok, r.err?.message)
    // result 1 reached the transcript WITHOUT reflecting the steer (steers:0,
    // the original prompt), and BOTH results were parsed (one usage-cum
    // journal record each) — the pin requires a result that did not reflect
    // the message followed by one that did, not any single steer-reflecting
    // result
    assert.ok(transcript.some((e) => e.kind === 'text' && /^turn:1 resumed:false steers:0 msg:review the branch/.test(e.text)))
    assert.equal(journal.filter((e) => e.type === 'usage-cum').length, 2)
    // the FINAL answer is turn 2's — the drained steer's own result arrived
    // before 'close' and overwrote result 1, with no follow-up spawn or requeue
    assert.match(r.ok.text, /^turn:2 resumed:false steers:0 msg:raced steer/)
    assert.ok(!transcript.some((e) => e.kind === 'status' && /follow-up turn|requeued/.test(e.text)))
    assert.equal(job.mailQueue.length, 0)
    // the steer's mail is journaled delivered — not dropped, not stranded
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
    // the child exited cleanly at EOF and was reaped
    await until(() => child.exitCode != null || child.signalCode != null)
    assert.equal(child.exitCode, 0)
    assert.equal(job.child, null)
  }))

test('claude: true early death with an unanswered injection still refuses as truncated', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 2000, FAKE_DIE_MID_TURN: 1 }, async () => {
    const { job, journal } = mkJob({ spec: { schema: SHIP } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('doomed steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'truncated')
    assert.match(r.err.message, /unanswered/)
    // the failed turn requeued the steer for a future attempt, undelivered
    assert.ok(job.mailQueue.some((m) => m.text === 'doomed steer'))
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

test('claude: an error result with a consumed steer surfaces provider_error — never a hang, mail requeued', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 2000, FAKE_ERROR_RESULT: 1 }, async () => {
    const { job, journal } = mkJob()
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('steer into failure'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on an error result — stdin must close when the turn is over either way')
    assert.equal(r.err?.code, 'provider_error')
    assert.ok(job.mailQueue.some((m) => m.text === 'steer into failure'))
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

// amp (claude-stream-eof) does NOT share claude's coalescing: a message sent
// without `steer: true` (userMessage never sets it) while the agent is busy is
// queued and run as its OWN turn with its own end_turn, and amp exits only once
// the assistant is done AND stdin is closed (owner's manual appendix) — so the
// per-message turn-end accounting must stay exactly as it is.
const ampUserMessage = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
const mkFakeAmp = (builds) => ({
  name: 'amp',
  protocol: 'claude-stream-eof',
  bin: () => fx('fake-amp.js'),
  caps: { steer: 'live', resume: true, schema: 'prompt', selfSession: false, acceptsModel: true },
  build({ mode, prompt }) {
    builds.push(mode)
    return { argv: [], stdin: ampUserMessage(prompt) + '\n', keepOpen: true, tempFiles: [] }
  },
  userMessage: ampUserMessage,
})

test('amp: a mid-turn message queues as its own turn — per-message accounting closes stdin after the second end_turn', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 1500 }, async () => {
    const builds = []
    const { job, journal } = mkJob({ adapter: mkFakeAmp(builds) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('queued steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on amp turn-per-message accounting')
    assert.ok(r.ok, r.err?.message)
    // the injected message ran as turn 2 in the SAME process; no follow-up spawn
    assert.match(r.ok.text, /^turn:2 steers:0 msg:queued steer/)
    assert.deepEqual(builds, ['fresh'])
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
  }))

test('amp: a process that exits with a valid result post-dating an unanswered injection is accepted, message requeued', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 1500, FAKE_AMP_COALESCE: 1 }, async () => {
    // hypothetical coalescing regression: the steer is consumed into turn 1
    // (single end_turn) and the process exits after its result — the finished
    // work must stand, with the steer redelivered via a follow-up turn instead
    // of the whole turn being refused as truncated and re-run
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkFakeAmp(builds) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('lost steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.ok(transcript.some((e) => e.kind === 'status' && /result accepted, message\(s\) requeued/.test(e.text)))
    // the follow-up turn resumed the session and redelivered the message
    assert.deepEqual(builds, ['fresh', 'resume'])
    assert.match(r.ok.text, /Message\(s\) from the orchestrator/)
    assert.match(r.ok.text, /lost steer/)
    const mail = journal.find((e) => e.type === 'mail')
    assert.equal(journal.filter((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped).length, 1)
  }))

// agy (agy-jsonl) also does NOT share claude's coalescing: with --input-format
// stream-json a user message arriving mid-turn is queued and run as its OWN
// turn with its own `result` event, and the process exits cleanly at stdin EOF
// once the last buffered message finishes (verified, agy 1.5.22). So agy needs
// per-RESULT accounting — stdin closes only when every message has its answer —
// and its conversation-cumulative usage must charge each turn's delta exactly
// once, within one process and across --conversation resumes. The real adapter
// (argv and all) drives test/fixtures/fake-agy.js, which rejects -p/--print/--cwd.
process.env.FLOWITION_AGY_BIN = fx('fake-agy.js')
const agyState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'flo-agy-')), 'conv.json')
// the real adapter, with every build recorded (mode + argv)
const mkAgy = (builds) => {
  const real = getAdapter('agy')
  const a = Object.create(real)
  a.build = function (args) {
    const b = real.build.call(this, args)
    builds.push({ mode: args.mode, argv: b.argv })
    return b
  }
  return a
}

test('agy: unsteered native-schema turn completes, pairs its tools, and exits cleanly at EOF', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 200, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds), spec: { schema: SHIP } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on an unsteered agy turn')
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(r.ok.structured, { ship: true })
    assert.equal(journal.find((e) => e.type === 'session')?.sessionId, 'fake-agy-conv-1')
    // native schema went out on argv; no schema-corrective follow-up turn
    assert.equal(builds.length, 1)
    assert.ok(builds[0].argv.includes('--json-schema'))
    // the tool pairs by its step_index id; redacted thinking is recorded
    const tool = transcript.find((e) => e.kind === 'tool')
    assert.deepEqual([tool.name, tool.id], ['view_file', 't1-step-2'])
    assert.equal(transcript.find((e) => e.kind === 'tool-result')?.toolUseId, 't1-step-2')
    assert.ok(transcript.some((e) => e.kind === 'reasoning' && e.redacted === true))
    assert.deepEqual([job.usage.input, job.usage.output], [100, 10])
    await until(() => child.exitCode != null || child.signalCode != null)
    assert.equal(child.exitCode, 0)
    assert.equal(job.child, null)
  }))

test('agy: a mid-turn live steer runs as turn 2 in the SAME process — per-result accounting, cumulative usage charged once', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 1500, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    assert.equal(job.send('operator note: perf thresholds are flaky'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on agy turn-per-message accounting')
    assert.ok(r.ok, r.err?.message)
    // turn 1 answered the prompt; the steer got its own turn and its answer wins
    assert.match(transcript.filter((e) => e.kind === 'text').map((e) => e.text).join(''), /turn:1 resumed:false msg:review the branch/)
    // (agy's userMessage frames the steer so its own turn yields the full answer)
    assert.match(r.ok.text, /^turn:2 resumed:false msg:Message from the orchestrator while you were working: - operator note: perf thresholds are flaky Incorporate it/)
    // no follow-up spawn: one build, no queued-delivery turn
    assert.deepEqual(builds.map((b) => b.mode), ['fresh'])
    assert.ok(!transcript.some((e) => e.kind === 'status' && /follow-up turn|requeued/.test(e.text)))
    // conversation-cumulative totals (100/10 then 200/20) charge the delta only
    assert.deepEqual([job.usage.input, job.usage.output], [200, 20])
    assert.deepEqual(journal.filter((e) => e.type === 'usage-cum').map((e) => e.cum), [{ input: 100, output: 10 }, { input: 200, output: 20 }])
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
    assert.equal(job.mailQueue.length, 0)
    await until(() => child.exitCode != null || child.signalCode != null)
    assert.equal(child.exitCode, 0)
    assert.equal(job.child, null)
  }))

test('agy: a steer landing after the result queues and rides a --conversation resume — cumulative usage continues across processes', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 100, FAKE_LINGER_MS: 1500, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds) })
    const done = settle(job.execute())
    // the result parse closes stdin while the fake lingers before exiting
    await until(() => job.child && job.child.stdin.writableEnded)
    assert.equal(job.send('late-steer'), 'queued')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung delivering a post-result agy steer')
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(builds.map((b) => b.mode), ['fresh', 'resume'])
    const resume = builds[1].argv
    assert.equal(resume[resume.indexOf('--conversation') + 1], 'fake-agy-conv-1')
    assert.match(r.ok.text, /resumed:true/)
    assert.match(r.ok.text, /late-steer/)
    assert.ok(transcript.some((e) => e.kind === 'status' && /delivering 1 queued message/.test(e.text)))
    // the resumed process reports the conversation's running totals (200/20) —
    // only its 100/10 growth is charged on top of turn 1's 100/10
    assert.deepEqual([job.usage.input, job.usage.output], [200, 20])
    // the same conversation id — no baseline reset between processes
    assert.equal(journal.filter((e) => e.type === 'session').length, 1)
    const mail = journal.find((e) => e.type === 'mail')
    assert.ok(journal.some((e) => e.type === 'mail-done' && e.id === mail.id && !e.dropped))
  }))

test('agy: early death mid-turn with an unanswered steer refuses as truncated and requeues the mail', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 2000, FAKE_DIE_MID_TURN: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('doomed steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'truncated')
    assert.match(r.err.message, /unanswered/)
    assert.ok(job.mailQueue.some((m) => m.text === 'doomed steer'))
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

test('agy: an ERROR result with a live steer closes stdin promptly — provider_error, never a hang, mail requeued', { timeout: 30_000 }, () =>
  // FAKE_ERROR_HALTS: after the error the fake drops the buffered steer and idles
  // until stdin EOF — per-result accounting alone would leave one message
  // outstanding forever; only the error-result close lets the process exit.
  // The small stallMs bounds a regression to seconds instead of the hang guard.
  withKnobs({ FAKE_TURN_MS: 1000, FAKE_ERROR_TURN: 1, FAKE_ERROR_HALTS: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal } = mkJob({ adapter: mkAgy([]), spec: { stallMs: 4000 } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    assert.equal(job.send('steer into failure'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG, 'execute() hung on an agy error result — stdin must close when the turn fails')
    assert.equal(r.err?.code, 'provider_error')
    assert.match(r.err.message, /model backend unavailable/)
    assert.ok(job.mailQueue.some((m) => m.text === 'steer into failure'))
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
    await until(() => child.exitCode != null || child.signalCode != null)
    assert.equal(child.exitCode, 0) // exited at EOF, not stall-killed
  }))

test('agy: an ERROR result stays sticky — a buffered steer that later succeeds as its own turn cannot mask the failed task', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 1000, FAKE_ERROR_TURN: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, transcript, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('steer after failure'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    // the fake still ran the buffered steer as turn 2 and it succeeded…
    // (text streams in chunked deltas — join them to read the turn's answer)
    assert.match(transcript.filter((e) => e.kind === 'text').map((e) => e.text).join(''), /turn:2 resumed:false msg:Message from the orchestrator while you were working: - steer after failure/)
    // …but that answer addresses only the steer: the turn fails with turn 1's error
    assert.equal(r.err?.code, 'provider_error')
    assert.match(r.err.message, /model backend unavailable/)
    assert.ok(job.mailQueue.some((m) => m.text === 'steer after failure'))
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

const steerFramed = (text) => 'Message from the orchestrator while you were working: - ' + text

test('agy: each steer is acknowledged on its OWN result — A succeeds, B fails: only B is requeued, mail-done for A only', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_ERROR_TURN: 3, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, transcript, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('steer A'), 'live')
    assert.equal(job.send('steer B'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    const text = transcript.filter((e) => e.kind === 'text').map((e) => e.text).join('')
    assert.match(text, new RegExp('turn:2 resumed:false msg:' + steerFramed('steer A')))
    // turn 3 (steer B) failed → provider_error with B's error
    assert.equal(r.err?.code, 'provider_error')
    assert.match(r.err.message, /model backend unavailable/)
    const [a, b] = journal.filter((e) => e.type === 'mail')
    assert.deepEqual([a.text, b.text], ['steer A', 'steer B'])
    // A was answered by turn 2 and journaled done right then; B never was
    assert.deepEqual(journal.filter((e) => e.type === 'mail-done').map((e) => e.id), [a.id])
    assert.deepEqual(job.mailQueue.map((m) => m.text), ['steer B'])
  }))

test('agy: sessionless steers stay undurable until the turn completes (runTurn invariant)', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_NO_SESSION: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => job.child)
    await new Promise((res) => setTimeout(res, 200))
    assert.equal(job.send('quiet steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.equal(job.sessionId, null)
    // answered, but with no session to resume: stashed for the engine's result record
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
    assert.deepEqual(job.sessionlessDelivered.map((m) => m.text), ['quiet steer'])
  }))

test('agy: an ERROR result outranks a buffered turn that then stalls — provider_error (non-retryable), never stalled', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_ERROR_TURN: 1, FAKE_STALL_AFTER_ERROR: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, transcript, journal } = mkJob({ adapter: mkAgy([]), spec: { stallMs: 1500 } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    const child = job.child
    assert.equal(job.send('buffered steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    // the buffered turn really started after the error…
    assert.ok(transcript.filter((e) => e.kind === 'tool').length >= 2)
    // …and was stall-killed, yet the recorded error wins
    assert.equal(child.signalCode, 'SIGKILL')
    assert.equal(r.err?.code, 'provider_error')
    assert.equal(r.err.retryable, false)
    assert.match(r.err.message, /model backend unavailable/)
    assert.ok(job.mailQueue.some((m) => m.text === 'buffered steer'))
  }))

test('agy: a later turn cut off mid-way refuses as truncated even after an earlier valid result — steer requeued', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_DIE_IN_TURN: 2, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('steer into a crash'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'truncated')
    assert.match(r.err.message, /unanswered/)
    assert.deepEqual(job.mailQueue.map((m) => m.text), ['steer into a crash'])
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

test('agy: exit between turns with a steer unanswered — result accepted, steer rides a --conversation follow-up', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_EXIT_AFTER_TURN: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds) })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('steer between turns'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(builds.map((b) => b.mode), ['fresh', 'resume'])
    assert.ok(transcript.some((e) => e.kind === 'status' && /unanswered after a completed turn — result accepted/.test(e.text)))
    assert.match(r.ok.text, /resumed:true msg:Message\(s\) from the orchestrator while you were working: - steer between turns/)
    const mail = journal.find((e) => e.type === 'mail')
    assert.equal(journal.filter((e) => e.type === 'mail-done' && e.id === mail.id).length, 1)
  }))

test('agy: a sessionless process exiting with a steer unanswered refuses as truncated — the steer is never dropped', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_EXIT_AFTER_TURN: 1, FAKE_NO_SESSION: 1, FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal } = mkJob({ adapter: mkAgy([]) })
    const done = settle(job.execute())
    await until(() => job.child)
    await new Promise((res) => setTimeout(res, 200))
    assert.equal(job.send('sessionless steer'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'truncated')
    assert.deepEqual(job.mailQueue.map((m) => m.text), ['sessionless steer'])
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
  }))

test('agy: a startup failure with no result surfaces no_result with its stderr diagnostic', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_STARTUP_STDERR: 'authentication required: run `agy login`', FAKE_AGY_STATE: agyState() }, async () => {
    const { job } = mkJob({ adapter: mkAgy([]) })
    const r = await finish(job, settle(job.execute()))
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'no_result')
    assert.match(r.err.message, /stderr: authentication required/)
  }))

test('agy: a non-object root schema runs through the prompt contract — no --json-schema, validated from the text', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 200, FAKE_AGY_STATE: agyState() }, async () => {
    const LIST = { type: 'array', items: { type: 'string' }, minItems: 1 }
    const builds = []
    const { job, journal } = mkJob({ adapter: mkAgy(builds), spec: { schema: LIST } })
    const r = await finish(job, settle(job.execute()))
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(r.ok.structured, ['ok'])
    assert.equal(builds.length, 1)
    assert.ok(!builds[0].argv.includes('--json-schema'))
    assert.ok(journal.some((e) => e.type === 'session'))
  }))

test('agy: prompt-contract schema — a bad first answer gets ONE corrective resume turn', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 100, FAKE_PROMPT_JSON: '"not a list"', FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript } = mkJob({ adapter: mkAgy(builds), spec: { schema: { type: 'array', items: { type: 'string' } } } })
    const r = await finish(job, settle(job.execute()))
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'schema_invalid')
    assert.deepEqual(builds.map((b) => b.mode), ['fresh', 'resume'])
    assert.ok(builds.every((b) => !b.argv.includes('--json-schema')))
    assert.ok(transcript.some((e) => e.kind === 'status' && /requesting correction/.test(e.text)))
  }))

test('agy: a live steer under a prompt-contract schema re-states the contract, so the steer turn answers in JSON', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, journal } = mkJob({ adapter: mkAgy(builds), spec: { schema: { type: 'array', items: { type: 'boolean' } } } })
    const done = settle(job.execute())
    await until(() => journal.some((e) => e.type === 'session'))
    assert.equal(job.send('also check perf'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.deepEqual(r.ok.structured, [true])
    assert.deepEqual(builds.map((b) => b.mode), ['fresh'])
  }))

test('cumulative usage baseline never drops within a session: 100/10 → zero report → 120/12 charges only 20/2', () => {
  const { job, journal } = mkJob({ adapter: getAdapter('agy'), priorSessionId: 'conv-1', usageCum: { input: 100, output: 10 } })
  job.handleEvent({ k: 'session', id: 'conv-1' })
  job.handleEvent({ k: 'usage', input: 0, output: 0, cumulative: true })
  assert.deepEqual(job.cumBase, { input: 100, output: 10 })
  assert.deepEqual([job.usage.input, job.usage.output], [0, 0])
  job.handleEvent({ k: 'usage', input: 120, output: 12, cumulative: true })
  assert.deepEqual([job.usage.input, job.usage.output], [20, 2])
  // a partially lower report keeps the higher side
  job.handleEvent({ k: 'usage', input: 130, output: 5, cumulative: true })
  assert.deepEqual([job.usage.input, job.usage.output], [30, 2])
  assert.deepEqual(journal.filter((e) => e.type === 'usage-cum').map((e) => e.cum), [{ input: 120, output: 12 }, { input: 130, output: 12 }])
  // a real thread change still zeroes the baseline
  job.handleEvent({ k: 'session', id: 'conv-2' })
  assert.equal(job.cumBase, null)
  job.handleEvent({ k: 'usage', input: 7, output: 1, cumulative: true })
  assert.deepEqual([job.usage.input, job.usage.output], [37, 3])
})

test('agy: a 0-turn startup ERROR between same-session processes never re-charges the conversation totals', { timeout: 30_000 }, async () => {
  const state = agyState()
  fs.writeFileSync(state, JSON.stringify({ turns: 1, step: 3 }))
  const builds = []
  // a prior run already charged turn 1 (100/10) against this conversation
  const { job, journal } = mkJob({ adapter: mkAgy(builds), priorSessionId: 'fake-agy-conv-1', usageCum: { input: 100, output: 10 } })
  const first = await withKnobs({ FAKE_STARTUP_ERROR: 'conversation temporarily unavailable', FAKE_AGY_STATE: state }, () => finish(job, settle(job.execute())))
  assert.equal(first.err?.code, 'provider_error')
  assert.match(first.err.message, /conversation temporarily unavailable/)
  assert.deepEqual(job.cumBase, { input: 100, output: 10 })
  assert.ok(!journal.some((e) => e.type === 'usage-cum'), 'the zero envelope must not journal a baseline drop')
  // same-session resume: the conversation's totals are now 200/20 — charge 100/10
  const second = await withKnobs({ FAKE_TURN_MS: 100, FAKE_AGY_STATE: state }, () => finish(job, settle(job.execute())))
  assert.ok(second.ok, second.err?.message)
  assert.deepEqual(builds.map((b) => b.mode), ['resume', 'resume'])
  assert.deepEqual([job.usage.input, job.usage.output], [100, 10])
  assert.deepEqual(journal.filter((e) => e.type === 'usage-cum').map((e) => e.cum), [{ input: 200, output: 20 }])
})

// Journal.load over the in-memory journal a mkJob collected
const loadJournal = (entries) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-jrnl-'))
  fs.writeFileSync(path.join(dir, 'journal.jsonl'), entries.map((e) => JSON.stringify({ t: 0, ...e })).join('\n') + '\n')
  return Journal.load(dir)
}

test('agy: a queued steer carried by a resumed process\'s opening prompt is acknowledged on turn 1 — a later live steer failing requeues only itself', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_ERROR_TURN: 2, FAKE_AGY_STATE: agyState() }, async () => {
    const builds = []
    const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds), priorSessionId: 'fake-agy-conv-1' })
    // no process yet: A queues and rides the follow-up turn as pendingDelivery
    assert.equal(job.send('steer A'), 'queued')
    const done = settle(job.execute())
    await until(() => builds.length === 2 && job.child && job.liveWrite)
    assert.equal(job.send('steer B'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.deepEqual(builds.map((b) => b.mode), ['resume', 'resume'])
    const text = transcript.filter((e) => e.kind === 'text').map((e) => e.text).join('')
    assert.match(text, /turn:1 resumed:true msg:Message\(s\) from the orchestrator while you were working: - steer A/)
    // turn 2 (steer B) failed
    assert.equal(r.err?.code, 'provider_error')
    assert.match(r.err.message, /model backend unavailable/)
    const [a, b] = journal.filter((e) => e.type === 'mail')
    assert.deepEqual([a.text, b.text], ['steer A', 'steer B'])
    assert.deepEqual(journal.filter((e) => e.type === 'mail-done').map((e) => e.id), [a.id])
    assert.deepEqual(job.mailQueue.map((m) => m.text), ['steer B'])
    assert.equal(job.pendingDelivery, null)
  }))

// sessionless agy: turn 1 answers the prompt, turn 2 answers A, turn 3 (B)
// starts and the process dies → truncated with A and B requeued
async function sessionlessTruncatedThenRetry() {
  const builds = []
  const { job, transcript, journal } = mkJob({ adapter: mkAgy(builds) })
  const first = settle(job.execute())
  await until(() => job.child)
  await new Promise((res) => setTimeout(res, 200))
  assert.equal(job.send('steer A'), 'live')
  assert.equal(job.send('steer B'), 'live')
  const r1 = await finish(job, first)
  assert.notEqual(r1, HUNG)
  assert.equal(r1.err?.code, 'truncated')
  assert.equal(r1.err?.retryable, true, 'signal-terminated truncation is retryable under engine retry policy')
  assert.deepEqual(job.mailQueue.map((m) => m.text), ['steer A', 'steer B'])
  const r2 = await finish(job, settle(job.execute()))
  assert.notEqual(r2, HUNG)
  return { job, transcript, journal, builds, r1, r2 }
}

test('agy: requeued mail rides the opening prompt of a fresh sessionless retry — never dropped', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_NO_SESSION: 1, FAKE_DIE_IN_TURN: 3, FAKE_DIE_SIGNAL: 'SIGTERM', FAKE_AGY_STATE: agyState() }, async () => {
    const { job, transcript, journal, builds, r2 } = await sessionlessTruncatedThenRetry()
    assert.ok(r2.ok, r2.err?.message)
    assert.deepEqual(builds.map((b) => b.mode), ['fresh', 'fresh'])
    assert.match(r2.ok.text, /turn:1 resumed:false msg:review the branch\s+Message\(s\) from the orchestrator: - steer A - steer B Incorporate them/)
    assert.ok(transcript.some((e) => e.kind === 'status' && /including 2 queued message\(s\) in fresh turn prompt/.test(e.text)))
    assert.equal(job.sessionId, null)
    assert.ok(!journal.some((e) => e.type === 'mail-done' && e.dropped), 'no mail may be dropped')
    assert.ok(!journal.some((e) => e.type === 'mail-done'))
    assert.deepEqual(job.sessionlessDelivered.map((m) => m.text), ['steer A', 'steer B'])
    assert.deepEqual(job.mailQueue, [])
  }))

test('agy: a fresh sessionless retry starts its cumulative usage from zero — 200/20 then 100/10 totals 300/30', { timeout: 30_000 }, () =>
  withKnobs({ FAKE_TURN_MS: 800, FAKE_NO_SESSION: 1, FAKE_DIE_IN_TURN: 3, FAKE_DIE_SIGNAL: 'SIGTERM', FAKE_AGY_STATE: agyState() }, async () => {
    const { job, journal, r2 } = await sessionlessTruncatedThenRetry()
    assert.ok(r2.ok, r2.err?.message)
    assert.deepEqual([job.usage.input, job.usage.output], [300, 30])
    assert.deepEqual(journal.filter((e) => e.type === 'usage-cum').map((e) => e.cum),
      [{ input: 100, output: 10 }, { input: 200, output: 20 }, { input: 0, output: 0 }, { input: 100, output: 10 }])
    // no result records: the crash-window chain recovers the whole spend
    const st = loadJournal(journal)
    assert.deepEqual([st.failedUsage.input, st.failedUsage.output], [300, 30])
  }))

test('cumulative usage reported BEFORE the process\'s first conversation id binds to that thread — 100/10 → id → 120/12 charges 120/12', () => {
  const { job, journal } = mkJob({ adapter: getAdapter('agy') })
  job.handleEvent({ k: 'usage', input: 100, output: 10, cumulative: true })
  job.handleEvent({ k: 'session', id: 'conv-late' })
  assert.deepEqual(job.cumBase, { input: 100, output: 10 })
  assert.equal(job.cumSessionId, 'conv-late')
  job.handleEvent({ k: 'usage', input: 120, output: 12, cumulative: true })
  assert.deepEqual([job.usage.input, job.usage.output], [120, 12])
  assert.ok(!journal.some((e) => e.type === 'usage-cum' && e.cum.input === 0 && e.cum.output === 0), 'no spurious zero reset')
  const st = loadJournal(journal)
  assert.deepEqual([st.failedUsage.input, st.failedUsage.output], [120, 12])
  // a genuine switch to another thread afterwards still resets
  job.handleEvent({ k: 'session', id: 'conv-other' })
  assert.equal(job.cumBase, null)
})

test('agy: a late conversation id retroactively acknowledges opening batch A and live steer B before C fails', { timeout: 30_000 }, () =>
  withKnobs({
    FAKE_TURN_MS: 500, FAKE_LATE_SESSION_TURN: 3, FAKE_LATE_SESSION_ID: 'conv-late-durable',
    FAKE_ERROR_TURN: 3, FAKE_ERROR_HALTS: 1, FAKE_AGY_STATE: agyState(),
  }, async () => {
    const builds = []
    const { job, journal } = mkJob({ adapter: mkAgy(builds) })
    // A queues before execute() and rides the fresh opening prompt as pendingDelivery
    assert.equal(job.send('steer A'), 'queued')
    const done = settle(job.execute())
    await until(() => job.child && job.liveWrite)
    assert.equal(job.send('steer B'), 'live')
    assert.equal(job.send('steer C'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'provider_error')
    assert.equal(job.sessionId, 'conv-late-durable')
    const [a, b, c] = journal.filter((e) => e.type === 'mail')
    assert.deepEqual([a.text, b.text, c.text], ['steer A', 'steer B', 'steer C'])
    assert.deepEqual(journal.filter((e) => e.type === 'mail-done').map((e) => e.id), [a.id, b.id])
    assert.deepEqual(job.mailQueue.map((m) => m.text), ['steer C'])
    assert.equal(job.pendingDelivery, null)
  }))

test('agy: a resumed process reporting usage BEFORE switching to a new conversation id reconciles both usage and journal', { timeout: 30_000 }, () =>
  withKnobs({
    FAKE_TURN_MS: 500, FAKE_LATE_SESSION_TURN: 2, FAKE_LATE_SESSION_ID: 'conv-B',
    FAKE_USAGE_SERIES: '120:12,150:15', FAKE_AGY_STATE: agyState(),
  }, async () => {
    const builds = []
    const { job, journal } = mkJob({
      adapter: mkAgy(builds), priorSessionId: 'conv-A', usageCum: { input: 100, output: 10 },
    })
    // seed journal with conversation A's prior baseline so Journal.load sees A + B
    const seeded = [{ type: 'usage-cum', key: 'k0', cum: { input: 100, output: 10 } }]
    const done = settle(job.execute())
    await until(() => job.child && job.liveWrite)
    assert.equal(job.send('turn 2 on B'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.equal(job.sessionId, 'conv-B')
    // B's true spend is 150/15 — NOT 170/17 (double-counting the pre-session 20/2)
    assert.deepEqual([job.usage.input, job.usage.output], [150, 15])
    assert.deepEqual(job.cumBase, { input: 150, output: 15 })
    const st = loadJournal([...seeded, ...journal])
    // A (100/10) + B (150/15) = 250/25
    assert.deepEqual([st.failedUsage.input, st.failedUsage.output], [250, 25])
  }))

test('pre-session usage below or straddling prior baseline reconciles cleanly on late thread switch', () => {
  // below baseline on both axes: A=100/10, B reports 80/8 then id=B then 150/15
  const below = mkJob({ adapter: getAdapter('agy'), priorSessionId: 'conv-A', usageCum: { input: 100, output: 10 } })
  below.job.handleEvent({ k: 'usage', input: 80, output: 8, cumulative: true })
  below.job.handleEvent({ k: 'session', id: 'conv-B' })
  below.job.handleEvent({ k: 'usage', input: 150, output: 15, cumulative: true })
  assert.deepEqual([below.job.usage.input, below.job.usage.output], [150, 15])
  const stBelow = loadJournal([{ type: 'usage-cum', key: 'k0', cum: { input: 100, output: 10 } }, ...below.journal])
  assert.deepEqual([stBelow.failedUsage.input, stBelow.failedUsage.output], [250, 25])

  // mixed axes: A=100/20, B reports 120/10 then id=B then 150/15
  const mixed = mkJob({ adapter: getAdapter('agy'), priorSessionId: 'conv-A', usageCum: { input: 100, output: 20 } })
  mixed.job.handleEvent({ k: 'usage', input: 120, output: 10, cumulative: true })
  mixed.job.handleEvent({ k: 'session', id: 'conv-B' })
  mixed.job.handleEvent({ k: 'usage', input: 150, output: 15, cumulative: true })
  assert.deepEqual([mixed.job.usage.input, mixed.job.usage.output], [150, 15])
  const stMixed = loadJournal([{ type: 'usage-cum', key: 'k0', cum: { input: 100, output: 20 } }, ...mixed.journal])
  assert.deepEqual([stMixed.failedUsage.input, stMixed.failedUsage.output], [250, 35])
})

test('agy: resumed process defers mail-done until THIS process confirms its conversation id — crash before id preserves steer for A', { timeout: 30_000 }, () =>
  withKnobs({
    FAKE_TURN_MS: 400, FAKE_NO_SESSION: 1, FAKE_DIE_IN_TURN: 3, FAKE_DIE_SIGNAL: 'SIGTERM',
    FAKE_AGY_STATE: agyState(),
  }, async () => {
    const builds = []
    const { job, journal } = mkJob({ adapter: mkAgy(builds), priorSessionId: 'conv-A' })
    const seeded = [{ type: 'session', key: 'k0', sessionId: 'conv-A' }]
    const done = settle(job.execute())
    await until(() => job.child && job.liveWrite)
    // turn 1 = prompt, turn 2 = steer B1 (succeeds without confirming conv-A),
    // turn 3 = steer B2 (process dies by signal before any session event arrives)
    assert.equal(job.send('steer B1'), 'live')
    assert.equal(job.send('steer B2'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.equal(r.err?.code, 'truncated')
    assert.equal(r.err?.retryable, true)
    // Because the child never confirmed conv-A, NO mail-done was journaled:
    // replaying the journal restores conv-A with BOTH steers still pending.
    assert.deepEqual(journal.filter((e) => e.type === 'mail-done'), [])
    const st = loadJournal([...seeded, ...journal])
    assert.equal(st.sessions.get('k0'), 'conv-A')
    assert.deepEqual(st.pendingMail.get('k0').map((m) => m.text), ['steer B1', 'steer B2'])
  }))

test('atomic session+usage-cum switch: every journal prefix recovers exact spend with no torn baseline', () => {
  const { job, journal } = mkJob({
    adapter: getAdapter('agy'), priorSessionId: 'conv-A', usageCum: { input: 100, output: 10 },
  })
  const seeded = [
    { type: 'session', key: 'k0', sessionId: 'conv-A' },
    { type: 'usage-cum', key: 'k0', cum: { input: 100, output: 10 } },
  ]
  // Pre-session report 130/13 is held until session confirms conv-B -> one atomic record
  job.handleEvent({ k: 'usage', input: 130, output: 13, cumulative: true })
  assert.deepEqual(journal, [], 'pre-session usage must not mutate conv-A baseline before session confirms')
  job.handleEvent({ k: 'session', id: 'conv-B' })
  job.handleEvent({ k: 'usage', input: 150, output: 15, cumulative: true })
  assert.deepEqual([job.usage.input, job.usage.output], [150, 15])

  // Check EVERY journal prefix after the seeded state
  const full = [...seeded, ...journal]
  assert.equal(journal.length, 2, 'one atomic session+resetCum+cum record, then one usage-cum for 150/15')

  // Prefix 1 (before switch): conv-A at 100/10 — resuming conv-A to 140/14 charges 40/4 -> 140/14
  const p1 = loadJournal(full.slice(0, 2))
  assert.equal(p1.sessions.get('k0'), 'conv-A')
  assert.deepEqual(p1.usageCum.get('k0'), { input: 100, output: 10 })
  assert.deepEqual([p1.failedUsage.input, p1.failedUsage.output], [100, 10])
  const p1Resumed = loadJournal([...full.slice(0, 2), { type: 'usage-cum', key: 'k0', cum: { input: 140, output: 14 } }])
  assert.deepEqual([p1Resumed.failedUsage.input, p1Resumed.failedUsage.output], [140, 14])

  // Prefix 2 (right after atomic switch): conv-B at 130/13, total spend = 230/23 (100 A + 130 B)
  const p2 = loadJournal(full.slice(0, 3))
  assert.equal(p2.sessions.get('k0'), 'conv-B')
  assert.deepEqual(p2.usageCum.get('k0'), { input: 130, output: 13 })
  assert.deepEqual([p2.failedUsage.input, p2.failedUsage.output], [230, 23])

  // Full journal: conv-B at 150/15, total spend = 250/25 (100 A + 150 B)
  const p3 = loadJournal(full)
  assert.equal(p3.sessions.get('k0'), 'conv-B')
  assert.deepEqual(p3.usageCum.get('k0'), { input: 150, output: 15 })
  assert.deepEqual([p3.failedUsage.input, p3.failedUsage.output], [250, 25])
})

test('agy: resumed job with NO prior usage baseline holds pre-session usage so switching to conv-B does not double-count', { timeout: 30_000 }, () =>
  withKnobs({
    FAKE_TURN_MS: 400, FAKE_LATE_SESSION_TURN: 2, FAKE_LATE_SESSION_ID: 'conv-B',
    FAKE_USAGE_SERIES: '130:13,150:15', FAKE_AGY_STATE: agyState(),
  }, async () => {
    const builds = []
    // Journal captured conv-A before any usage-cum was written (usageCum: null)
    const { job, journal } = mkJob({ adapter: mkAgy(builds), priorSessionId: 'conv-A', usageCum: null })
    const seeded = [{ type: 'session', key: 'k0', sessionId: 'conv-A' }]
    const done = settle(job.execute())
    await until(() => job.child && job.liveWrite)
    assert.equal(job.send('turn 2 on B'), 'live')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.equal(job.sessionId, 'conv-B')
    // Must charge 150/15 — NOT 280/28 (130+150)
    assert.deepEqual([job.usage.input, job.usage.output], [150, 15])
    const st = loadJournal([...seeded, ...journal])
    assert.equal(st.sessions.get('k0'), 'conv-B')
    assert.deepEqual([st.failedUsage.input, st.failedUsage.output], [150, 15])
  }))

test('agy: deferred steering from an unconfirmed process rides into any subsequent follow-up turn', { timeout: 30_000 }, () =>
  withKnobs({
    FAKE_TURN_MS: 300, FAKE_LINGER_MS: 800, FAKE_NO_SESSION: 1, FAKE_AGY_STATE: agyState(),
  }, async () => {
    const builds = []
    // Resumed job with priorSessionId conv-A; child omits session_id (unconfirmed).
    // Turn 1 answers prompt + live steer X (stashed in sessionlessDelivered).
    // Post-result steer Y arrives while child lingers -> queued -> triggers a
    // follow-up turn on conv-A, which MUST carry BOTH X and Y in its prompt.
    const { job, journal } = mkJob({ adapter: mkAgy(builds), priorSessionId: 'conv-A' })
    const done = settle(job.execute())
    await until(() => job.child && job.liveWrite)
    assert.equal(job.send('steer X'), 'live')
    await until(() => job.child && job.child.stdin.writableEnded)
    assert.equal(job.send('steer Y'), 'queued')
    const r = await finish(job, done)
    assert.notEqual(r, HUNG)
    assert.ok(r.ok, r.err?.message)
    assert.equal(builds.length, 2)
    assert.match(r.ok.text, /steer X/)
    assert.match(r.ok.text, /steer Y/)
    assert.deepEqual(job.sessionlessDelivered.map((m) => m.text), ['steer X', 'steer Y'])
    assert.equal(journal.filter((e) => e.type === 'mail-done').length, 0)
  }))
