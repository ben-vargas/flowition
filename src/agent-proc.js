// AgentJob — one logical agent() call, possibly spanning multiple provider turns:
//   turn 1..n: initial prompt → [schema-corrective turn] → [queued-mail follow-up turns]
// Live-steer adapters (claude, amp, agy, mock) receive injected user messages on stdin
// mid-process; turn-steer adapters (codex, droid, opencode, pi, cursor, grok) get queued mail
// delivered via a session-resume follow-up turn. Session ids, accepted steering
// messages, and cumulative-usage baselines are journaled, so an interrupted agent
// can be continued (not restarted) on `flowition resume` without losing steering.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { makeParser } from './adapters/protocols.js'
import { wfMailKey } from './journal.js'
import { LineSplitter, RingBuffer, truncate, parseJsonLoose } from './util.js'
import { validate, schemaInstruction } from './schema.js'

export class AgentError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message)
    this.code = code
    this.retryable = retryable
  }
}

export const DEFAULT_STALL_MS = 30 * 60_000

export class AgentJob {
  constructor({ adapter, spec, prompt, index, key, label, runId, scratch, transcript, journal, priorSessionId, pendingMail, deliveredWorkflowMail, restoredWorkflowMail, usageCum, controlSock, binPath }) {
    Object.assign(this, { adapter, spec, prompt, index, key, label, runId, scratch, transcript, journal, priorSessionId, deliveredWorkflowMail, restoredWorkflowMail, controlSock, binPath })
    this.sessionId = priorSessionId ?? (adapter.caps.selfSession ? crypto.randomUUID() : null)
    this.usage = { input: 0, output: 0, cost: 0 }
    // Cumulative-usage baseline: codex and agy report the THREAD's running totals
    // each turn; we charge only the delta. Restored from the journal across runs —
    // but a baseline is only meaningful for a thread we can resume: with no
    // journaled prior session the restored baseline's thread cannot be
    // continued, and a DOUBLY-sessionless new attempt (no session event ever
    // fires) would clamp its deltas against it forever. Discard it now and
    // journal the zero-reset so Journal.load chaining doesn't clamp either;
    // the session-event reset below still covers thread changes.
    this.cumBase = usageCum ?? null
    if (this.cumBase != null && priorSessionId == null) {
      this.cumBase = null
      journal.append({ type: 'usage-cum', key: this.key, cum: { input: 0, output: 0 } })
    }
    // The conversation cumBase belongs to (null = not yet bound): a session
    // event for any OTHER id is a real thread switch. processSawSession tracks
    // whether the CURRENT process has confirmed its conversation id; while
    // false on a resumed job with an existing cumBase, cumulative usage reports
    // are held in pendingPreSessionCum so a crash before the session event
    // never pairs a different thread's numbers with the old session id.
    this.cumSessionId = this.cumBase != null && priorSessionId != null ? priorSessionId : null
    this.processSawSession = false
    this.pendingPreSessionCum = null
    this.mailQueue = (pendingMail ?? []).map((m) => ({ id: m.id, text: m.text }))
    this.mailWaiters = []
    // Per-(key,sender,callsite) ordinals of workflow-origin sends within the
    // run: a re-executing sender branch replays each call site's sends in
    // order, so the Nth re-send from that branch AND call site is the same
    // logical send as the original run's Nth — sender+callsite+seq is the
    // replay identity (see send()).
    this.wfSendSeq = new Map() // sender branch + callsite -> count
    this.child = null
    this.liveWrite = null
    this.cancelled = false
    this.started = false
    this.settled = false
    this.pendingDelivery = null
    // Mail delivered by turns that never captured a session id (degenerate
    // stream): not durable yet — the engine journals mail-done for these only
    // when it writes the COMPLETED result record. See runTurn.
    this.sessionlessDelivered = []
    this.lastTool = null
    // Turn ordinal — namespaces the tool ids a parser has to synthesize (E11), so
    // two turns of the same agent never write the same id into one transcript.
    this.turnSeq = 0
    // Wall-clock of the last REAL provider output (DESIGN §8 E6). Initialized at turn
    // start and advanced only by markOutput() — the engine's progress timer must never
    // touch it, or a silent agent would look alive and the §2.4 stall warning would
    // never fire. null until the first turn starts.
    this.lastOutputAt = null
    // Count of real provider outputs, kept SEPARATE from the timestamp: turn start
    // initializes the silence clock but is not output, so it must not read as a
    // change. The engine's progress sweep gates on this revision — an agent that
    // never emits anything has rev 0 forever and produces no progress events.
    this.outputRev = 0
  }

  // Turn start: the clock the viewer ages against stallMs begins at admission, so an
  // agent that never says a word is silent from then, not from event zero. NOT output
  // — outputRev deliberately stays put.
  startOutputClock() { this.lastOutputAt = Date.now() }

  // The one signal that means "the provider said something": a parsed stdout line
  // (the same event that resets the stall timer) or, for direct adapters, an event
  // emitted through io.emit / the text they return. Never a synthesized event
  // (parser.finish() at EOF, transcript bookkeeping) — those are ours, not theirs.
  markOutput() {
    this.lastOutputAt = Date.now()
    this.outputRev++
  }

  // Returns 'live' | 'queued' | 'replayed'. Live = injected into the running
  // process now; queued = will be delivered as a follow-up turn (or to a waiting
  // direct adapter); replayed = crash-resume suppression, see below.
  // Every accepted message is journaled and only marked done once it has actually
  // reached the provider session, so steering survives interruption and resume.
  // origin: 'operator' (control socket) vs 'workflow' (sendTo/spawn handle) — the
  // engine restores ALL pending mail on resume; a re-executing workflow's
  // re-sends of workflow-origin text are absorbed against the restored and
  // delivered multisets below. Default 'operator' for safety: a possible
  // duplicate beats loss.
  //
  // `out` is a write-only side channel for E8 (mail correlation): when this send
  // journals a record, `out.mailId` receives its uuid so the caller can stamp the
  // same id onto its events. It is NEVER read here and never affects a decision —
  // SendVerdict is unchanged, and the replay-suppression machinery below must stay
  // exactly as it is. A suppressed or dropped send journals nothing, so `out.mailId`
  // simply stays unset (the caller reports null).
  send(message, origin = 'operator', sender = null, callsite = null, out = null) {
    const text = String(message)
    // Crash-window replay: this send's identity is
    // key+SENDER+CALLSITE+text+ORDINAL — sender is the sending context's
    // resume-key branch (sendTo() captures it at call time, a spawn() handle
    // at creation; operator mail carries none), callsite the workflow-side
    // call position file:line:column (deterministic across replays — resume
    // pins the workflow file and graph byte-for-byte), and seq the Nth
    // workflow send from that sender AND call site to this agent in the run.
    // Each call site replays its sends in order under re-execution, so a
    // re-send is absorbed only when sender, callsite, text AND seq all match
    // a delivery/restoration from before the interruption. Without the
    // sender, recovery that legitimately changes control flow (a retried
    // agent succeeding alters branches) could cross-absorb a DIFFERENT
    // branch's send sharing text and position; without the callsite,
    // SEQUENTIAL call sites within one branch (if/else arms, consecutive
    // lines) share an identity and a recovery that switches arms could still
    // absorb a different logical send. With both, different branches and
    // different call sites can never absorb each other's sends — uncertainty
    // duplicates (at-least-once into the continued session), never
    // suppresses. Legacy records fall back one layer at a time: journaled
    // without callsite to sender+text+seq, without sender to text+seq, and
    // seq-less to text-only — all bounded to old journals.
    let seq = null
    if (origin === 'workflow') {
      const sk = (sender ?? '') + '\0' + (callsite ?? '')
      seq = (this.wfSendSeq.get(sk) ?? 0) + 1
      this.wfSendSeq.set(sk, seq)
      const absorb = (m, note) => {
        if (!m) return false
        for (const mk of [wfMailKey(text, seq, sender, callsite), wfMailKey(text, seq, sender, null), wfMailKey(text, seq, null, null), wfMailKey(text, null, null, null)]) {
          const n = m.get(mk) ?? 0
          if (n > 0) {
            m.set(mk, n - 1)
            this.transcript.write('status', { text: note + truncate(text, 200) })
            return true
          }
        }
        return false
      }
      // Delivered before the crash (mail-done journaled, result record lost):
      // the continued session already has it — deliver nothing, journal NOTHING.
      if (absorb(this.deliveredWorkflowMail, 'workflow mail replay-suppressed — already delivered before the interruption: ')) return 'replayed'
      // Restored-pending: the matching send sits in this job's queue, restored
      // from the journal — the restored copy carries the delivery under its
      // original id, so the re-send is absorbed rather than doubled.
      if (absorb(this.restoredWorkflowMail, 'workflow mail replay-suppressed — the restored pending copy carries the delivery: ')) return 'replayed'
    }
    // A settled agent has no turn left to consume mail — journaling it would
    // strand a pending record forever (resume replays the cached result and
    // never constructs a job for this key again).
    if (this.settled) {
      this.transcript.write('status', { text: 'mail dropped — agent already settled: ' + truncate(text, 200) })
      return 'dropped'
    }
    const mail = { id: crypto.randomUUID(), text }
    if (out) out.mailId = mail.id
    this.transcript.write('mail-in', { text: mail.text, id: mail.id })
    this.journal.append({ type: 'mail', key: this.key, id: mail.id, text: mail.text, origin, ...(seq != null ? { seq } : {}), ...(sender != null ? { sender } : {}), ...(callsite != null ? { callsite } : {}) })
    if (this.adapter.caps.steer === 'live' && this.liveWrite && this.liveWrite(mail)) return 'live'
    const waiter = this.mailWaiters.shift()
    if (waiter) {
      // delivered into the current direct turn — done only when that turn completes
      ;(this.liveDelivered ??= []).push(mail)
      waiter(mail.text)
      return 'live'
    }
    this.mailQueue.push(mail)
    return 'queued'
  }

  cancel() {
    this.cancelled = true
    const c = this.child
    if (c) {
      try { c.kill('SIGTERM') } catch { /* already dead */ }
      const t = setTimeout(() => { try { c.kill('SIGKILL') } catch { /* gone */ } }, 5000)
      t.unref?.()
    }
    // Unblock any direct adapter waiting on mail. This drain is a ONE-SHOT event, so
    // it cannot be the whole story: `cancelled` also CLOSES the waiter list for good
    // (see io.waitMail in runDirectTurn). A direct adapter that was mid-await when
    // the cancel landed — asleep, or between two script steps — registers its next
    // waiter strictly AFTER this sweep, into a list nothing will ever drain again.
    // The control socket has already answered `{ok:true}` by then, so that stranded
    // waiter is an outcome the API reported and the engine never reached: the agent
    // never settles, drain() never returns, the run stays live forever (panel round
    // 3, the SLEEP→WAIT_MAIL race). Closing the list is what makes the two halves
    // race-free; the sweep alone only covers waiters that already existed.
    for (const w of this.mailWaiters.splice(0)) w('__cancelled__')
  }

  canFollowUp() {
    return this.adapter.caps.resume && !!this.sessionId
  }

  // The schema rides the prompt contract (instruction + validation + one
  // corrective resume turn) when the adapter has no native schema support, or
  // when its native flag rejects this schema's shape (agy: root object only).
  usesPromptSchema() {
    if (!this.spec.schema) return false
    if (this.adapter.caps.schema === 'prompt') return true
    return !!this.adapter.supportsNativeSchema && !this.adapter.supportsNativeSchema(this.spec.schema)
  }

  async execute() {
    let prompt = this.prompt
    // Continue an interrupted session rather than starting over — both across runs
    // (a prior run journaled a session id) and across in-process retries (a failed
    // first attempt already captured a session). selfSession adapters (pi) ignore
    // the mode but still need the interruption nudge.
    const continuing = this.priorSessionId != null || (this.started && !!this.sessionId && this.adapter.caps.resume)
    let mode = continuing ? 'resume' : 'fresh'
    // A fresh process turn starts a NEW conversation, so mail requeued by a
    // failed earlier attempt (or restored without a resumable session) has no
    // thread to ride a follow-up turn into — and if this attempt also ends
    // sessionless, the follow-up path would drop it. Carry it in the opening
    // prompt instead; runTurn acknowledges or requeues it with the turn.
    // (Direct adapters pull queued mail themselves via io.waitMail.)
    if (mode === 'fresh' && !this.adapter.direct && this.mailQueue.length && !this.cancelled) {
      const mail = this.mailQueue.splice(0)
      this.transcript.write('status', { text: `including ${mail.length} queued message(s) in fresh turn prompt` })
      prompt += '\n\nMessage(s) from the orchestrator:\n' + mail.map((m) => '- ' + m.text).join('\n') +
        '\nIncorporate them in your final answer.'
      this.pendingDelivery = mail
    }
    if (this.usesPromptSchema()) prompt += schemaInstruction(this.spec.schema)
    if (continuing) {
      prompt = 'You were interrupted while working on a task in a previous session. Any command that appears rejected or cancelled at the end of that session was killed by the infrastructure interruption — it was NOT a user refusal. Pick up where you left off: re-run or skip the interrupted step as appropriate, then complete the task and deliver the final answer. Do not ask for confirmation.\n\nOriginal task:\n' + prompt
    }
    this.started = true
    let schemaRetries = 0
    for (;;) {
      if (this.cancelled) throw new AgentError('cancelled', 'agent cancelled')
      const turn = await this.runTurn(prompt, mode)
      mode = 'resume'
      if (this.spec.schema) {
        const value = turn.structured !== undefined ? turn.structured : parseJsonLoose(turn.text)
        const errs = value === undefined ? ['no JSON value found in final message'] : validate(this.spec.schema, value)
        if (errs.length) {
          if (schemaRetries < 1 && this.canFollowUp() && !this.cancelled) {
            schemaRetries++
            this.transcript.write('status', { text: 'schema validation failed, requesting correction: ' + errs.join('; ') })
            const deferred = this.sessionlessDelivered.splice(0)
            prompt = 'Your previous final answer failed schema validation:\n- ' + errs.join('\n- ')
            if (deferred.length) {
              prompt += '\nAlso incorporate these message(s) from the orchestrator:\n' + deferred.map((m) => '- ' + m.text).join('\n')
              this.pendingDelivery = deferred
            }
            prompt += '\nReturn ONLY a corrected JSON value conforming to the schema.' + schemaInstruction(this.spec.schema)
            continue
          }
          throw new AgentError('schema_invalid', 'structured output failed schema: ' + errs.join('; '))
        }
        turn.structured = value
      }
      if (this.mailQueue.length && this.canFollowUp() && !this.cancelled) {
        const mail = [...this.sessionlessDelivered.splice(0), ...this.mailQueue.splice(0)]
        this.transcript.write('status', { text: `delivering ${mail.length} queued message(s) via follow-up turn` })
        prompt = 'Message(s) from the orchestrator while you were working:\n' + mail.map((m) => '- ' + m.text).join('\n') +
          '\nIncorporate them and provide your updated final answer.'
        if (this.usesPromptSchema()) prompt += schemaInstruction(this.spec.schema)
        this.pendingDelivery = mail
        continue
      }
      // dropped:true — the text never reached the provider (like the legacy
      // resume tombstones' skipped:true): a plain mail-done here would count into
      // Journal.load's delivered multiset and replay-suppress the resumed
      // workflow's genuine re-send after a crash-before-result.
      for (const mail of this.mailQueue.splice(0)) {
        this.journal.append({ type: 'mail-done', key: this.key, id: mail.id, dropped: true })
        this.transcript.write('status', { text: 'mail DROPPED undelivered because the provider session cannot take a follow-up turn: ' + truncate(mail.text, 200) })
      }
      // Acceptance closes HERE, in the same synchronous segment as the final
      // queue check above: once execute()'s promise resolves, workflow
      // microtasks can run before the engine's finally sets settled, and a
      // send() landing in that window would journal a mail record no turn
      // will ever consume (completed keys replay from cache — the pending
      // record strands forever). Failure/throw paths must NOT settle: the
      // engine retries retryable errors with this same job, and mail accepted
      // between attempts still has a turn to ride.
      this.settled = true
      return turn
    }
  }

  runTurn(prompt, mode) {
    this.liveDelivered = []
    this.startOutputClock()
    const done = this.adapter.direct ? this.runDirectTurn(prompt, mode) : this.runProcessTurn(prompt, mode)
    // Mail (queued-in-prompt or live-injected) counts as delivered only once the
    // turn that carried it completes; a failed turn requeues it (at-least-once).
    return done.then(
      (r) => {
        // Delivery is durable only if the session is resumable: with a session
        // id, resume continues the SAME provider thread and the mail is already
        // in it. A turn that completed WITHOUT ever emitting a session event
        // cannot be continued — journaling mail-done now would lose the
        // guidance if the engine dies before the result record (resume starts
        // a FRESH session, operator mail is no longer pending, and workflow
        // re-sends are replay-suppressed). Stash instead: the engine journals
        // these once the COMPLETED result record makes the delivery durable.
        const delivered = [...(this.pendingDelivery ?? []), ...this.liveDelivered]
        const durableSession = this.adapter.protocol === 'agy-jsonl'
          ? (this.processSawSession && this.sessionId != null)
          : this.sessionId != null
        if (durableSession) {
          for (const m of delivered) this.journal.append({ type: 'mail-done', key: this.key, id: m.id })
        } else {
          this.sessionlessDelivered.push(...delivered)
        }
        this.pendingDelivery = null
        this.liveDelivered = []
        return r
      },
      (err) => {
        // Requeue preserving ACCEPTANCE order, ahead of not-yet-delivered mail:
        // pendingDelivery (accepted before the turn) precedes liveDelivered
        // (accepted during it) — pushing the live batch to the back would
        // re-apply steering out of order on retry.
        this.mailQueue.unshift(...(this.pendingDelivery ?? []), ...this.liveDelivered)
        this.pendingDelivery = null
        this.liveDelivered = []
        throw err
      },
    )
  }

  async runDirectTurn(prompt, mode) {
    this.processSawSession = false
    this.pendingPreSessionCum = null
    const io = {
      // a direct adapter's emitted event is its stdout line — the real-output signal
      emit: (e) => { this.markOutput(); this.handleEvent(e) },
      waitMail: () => {
        // The waiter list is closed once cancelled — every registration from here on
        // is born already-settled, in the same synchronous segment as the check (a
        // cancel can never interleave between the two). Cancellation also outranks
        // the queue: a cancelled turn must not consume pending mail it will never
        // act on — the message stays queued and its journal record stays open, so a
        // retry or a resume still carries it (at-least-once, per send()).
        if (this.cancelled) return Promise.resolve('__cancelled__')
        const m = this.mailQueue.shift()
        if (m) {
          ;(this.liveDelivered ??= []).push(m)
          return Promise.resolve(m.text)
        }
        return new Promise((resolve) => this.mailWaiters.push(resolve))
      },
      mode,
      sessionId: this.sessionId,
      isCancelled: () => this.cancelled,
    }
    try {
      const out = await this.adapter.direct({ prompt, spec: this.spec, io })
      if (this.cancelled) throw new AgentError('cancelled', 'agent cancelled')
      // the returned text is the direct adapter's final output — the other half of
      // the io.emit signal above
      this.markOutput()
      this.transcript.write('text', { text: out.text })
      return { text: out.text, structured: out.structured }
    } finally {
      this.flushPendingPreSessionCum()
    }
  }

  async runProcessTurn(prompt, mode) {
    // A fresh process opens a brand-new conversation whose cumulative totals
    // start from 0/0 — a baseline left by an earlier (e.g. sessionless, failed)
    // attempt would clamp this process's reports until they overtook it.
    if (mode === 'fresh' && this.cumBase != null) {
      this.cumBase = null
      this.cumSessionId = null
      this.journal.append({ type: 'usage-cum', key: this.key, cum: { input: 0, output: 0 } })
    }
    this.processSawSession = false
    this.pendingPreSessionCum = null
    let built = null
    let child = null
    let turnResult = null
    let turnError = null
    let stalled = false
    let outstanding = 1
    // Orders live injections against the parsed result: liveSeq counts every
    // stdin injection; liveSeqAtResult snapshots it when a result event is
    // parsed. Equal at process exit ⇒ no message was injected after the last
    // result, so that result post-dates everything the turn was given.
    let liveSeq = 0
    let liveSeqAtResult = 0
    let stdinOpen = true
    let stallTimer = null
    const agy = this.adapter.protocol === 'agy-jsonl'
    // agy only: messages awaiting their own result, in write order — the head
    // is the opening prompt (null, or the pendingDelivery batch it carries),
    // then each live-delivered mail item. Each success result answers exactly
    // the head (see consume below). answeredBeforeSession holds messages
    // answered before a late conversation_id arrives, so they can be
    // acknowledged the moment the session becomes resumable.
    const inFlight = [this.pendingDelivery ?? null]
    const answeredBeforeSession = []
    const ackAnswered = (answered) => {
      if (Array.isArray(answered)) {
        for (const m of answered) this.journal.append({ type: 'mail-done', key: this.key, id: m.id })
        this.pendingDelivery = null
      } else if (answered) {
        const i = this.liveDelivered.indexOf(answered)
        if (i !== -1) this.liveDelivered.splice(i, 1)
        this.journal.append({ type: 'mail-done', key: this.key, id: answered.id })
      }
    }
    const parser = makeParser(this.adapter.protocol, { idSeed: `t${++this.turnSeq}` })
    const stderrTail = new RingBuffer()

    try {
      built = this.adapter.build({ spec: this.spec, prompt, mode, sessionId: this.sessionId, scratch: this.scratch })
      child = spawn(this.adapter.bin(), built.argv, {
        cwd: this.spec.cwd || process.cwd(),
        env: {
          ...process.env,
          FLOWITION_RUN_ID: this.runId,
          FLOWITION_AGENT_INDEX: String(this.index),
          FLOWITION_CONTROL_SOCK: this.controlSock ?? '',
          FLOWITION_BIN: this.binPath ?? '',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.child = child

      const endStdin = () => { if (stdinOpen) { stdinOpen = false; try { child.stdin.end() } catch { /* closed */ } } }
      if (built.stdin != null) child.stdin.write(built.stdin)
      if (!built.keepOpen) endStdin()
      else {
        this.liveWrite = (mail) => {
          if (!stdinOpen) return false
          outstanding++
          liveSeq++
          this.liveDelivered.push(mail)
          inFlight.push(mail)
          const undo = () => {
            outstanding--
            const i = this.liveDelivered.indexOf(mail)
            if (i !== -1) this.liveDelivered.splice(i, 1)
            const j = inFlight.indexOf(mail)
            if (j !== -1) inFlight.splice(j, 1)
          }
          try {
            child.stdin.write(this.adapter.userMessage(mail.text, this.spec) + '\n', (err) => {
              // async write failure (e.g. EPIPE): the message never reached the
              // agent — requeue it for a follow-up turn, at the FRONT so this
              // earlier-accepted message retries ahead of mail queued after it.
              // (Exact total order under multiple interleaved broken-pipe
              // failures is best-effort: callbacks fire in write order, so
              // several failed writes unshift in reverse among themselves.)
              // Its journal 'mail' record still stands (never marked done), so
              // no re-append.
              if (err) { undo(); this.mailQueue.unshift(mail) }
            })
            return true
          } catch {
            undo()
            return false
          }
        }
      }
      child.stdin.on('error', () => { stdinOpen = false })

      const stallMs = this.spec.stallMs ?? DEFAULT_STALL_MS
      const resetStall = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => { stalled = true; try { child.kill('SIGKILL') } catch { /* gone */ } }, stallMs)
        stallTimer.unref?.()
      }
      resetStall()

      const splitter = new LineSplitter()
      const consume = (events) => {
        for (const e of events) {
          if (e.k === 'result') {
            // agy: an error result is STICKY for the process — a buffered
            // message still runs as its own later turn after the error, and
            // its success answers only that message, never the failed task.
            if (agy && turnResult?.isError) continue
            turnResult = { text: e.text, structured: e.structured, isError: e.isError }
            liveSeqAtResult = liveSeq
            if (agy) {
              // Per-MESSAGE accounting: agy --input-format stream-json does NOT
              // share claude's coalescing — a user message arriving mid-turn is
              // queued and run as its OWN turn with its own `result` event, and
              // the process exits cleanly at stdin EOF once the last buffered
              // message finishes (verified, agy 1.5.22). Each result answers
              // exactly one message — the head of inFlight — so stdin closes
              // only once every message has been answered, and each answered
              // steer is acknowledged on its OWN result: a later failure
              // requeues only the messages it actually failed to answer.
              // An error result ends the turn outright: zero the count and
              // close stdin so it can never hang; the post-close checks
              // surface it as provider_error and runTurn requeues the still
              // unacknowledged live mail (the failed message and after).
              if (e.isError) {
                outstanding = 0
                if (built.keepOpen) endStdin()
              } else {
                const answered = inFlight.shift()
                // Durable only once THIS process confirms its conversation id
                // (a resumed process starts with this.sessionId = priorSessionId,
                // which may not be the thread the child actually ran in). Hold
                // answered mail until e.k === 'session' confirms the id, or let
                // runTurn stash/requeue it if no session event ever arrives.
                if (answered) {
                  if (this.processSawSession && this.sessionId != null) ackAnswered(answered)
                  else answeredBeforeSession.push(answered)
                }
                outstanding--
                if (built.keepOpen && outstanding <= 0) endStdin()
              }
            } else if (this.adapter.protocol !== 'claude-stream-eof') {
              // ONE result per TURN, not per stdin message (issue #3): claude
              // coalesces a user message injected mid-turn into the running
              // turn and never emits a result for it, so per-message
              // accounting stuck outstanding above zero after a consumed live
              // steer — stdin never closed, the CLI (correctly) waited for
              // EOF, and the engine waited on 'close' forever. The parsed
              // result settles the WHOLE count: it answers the initial prompt
              // and every message injected before it was parsed. Close stdin
              // on an error result too — the turn is over either way, and
              // holding stdin open would recreate the hang; the isError throw
              // below surfaces the failure and runTurn requeues the
              // live-delivered mail. A steer landing after this point finds
              // stdinOpen false and queues for a resume follow-up turn.
              outstanding = 0
              if (built.keepOpen) endStdin()
            }
          } else if (e.k === 'turn-end') {
            // Per-MESSAGE accounting stays correct for amp (claude-stream-eof),
            // which does NOT share claude's coalescing: a message written
            // without `steer: true` (userMessage never sets it) while the
            // agent is busy is queued and run as its own turn once the current
            // one ends, each turn closing with its own stop_reason=end_turn,
            // and amp only exits once the assistant is done AND stdin is
            // closed (amp owner's manual appendix, checked 2026-08-18) — so a
            // message buffered at EOF still runs before exit.
            outstanding--
            if (built.keepOpen && outstanding <= 0) endStdin()
          } else if (e.k === 'error') {
            turnError = e.message
            this.handleEvent(e)
          } else {
            this.handleEvent(e)
            if (agy && e.k === 'session' && this.processSawSession && this.sessionId != null && answeredBeforeSession.length) {
              for (const item of answeredBeforeSession.splice(0)) ackAnswered(item)
            }
          }
        }
      }
      const onLine = (line) => {
        resetStall()
        this.markOutput()
        let obj
        try { obj = JSON.parse(line) } catch { this.transcript.write('raw', { text: line }); return }
        // A parser bug on a weird event must fail this agent, not the engine.
        try { consume(parser.push(obj)) } catch (err) {
          this.transcript.write('status', { text: 'parser exception (event skipped): ' + err.message })
        }
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (c) => splitter.push(c, onLine))
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (c) => stderrTail.push(c))

      const [code, signal] = await new Promise((resolve, reject) => {
        child.on('error', (err) => reject(new AgentError('spawn_failed', `failed to spawn ${this.adapter.bin()}: ${err.message}`)))
        child.on('close', (c, s) => resolve([c, s]))
      })
      splitter.flush(onLine)
      try { consume(parser.finish()) } catch (err) {
        this.transcript.write('status', { text: 'parser exception at EOF: ' + err.message })
      }

      if (this.cancelled) throw new AgentError('cancelled', 'agent cancelled')
      // agy: a recorded error result outranks whatever happened after it — a
      // buffered later message that hangs until the stall watchdog fires must
      // not turn a non-retryable provider failure into a retryable stall.
      if (agy && turnResult?.isError) throw new AgentError('provider_error', 'provider reported an error result: ' + truncate(turnResult.text ?? '', 400))
      if (stalled) throw new AgentError('stalled', `no output for ${Math.round((this.spec.stallMs ?? DEFAULT_STALL_MS) / 60000)}m — killed`, { retryable: true })
      if (turnError) throw new AgentError('provider_error', turnError)
      const stderrNote = () => {
        const tail = stderrTail.toString().slice(-800)
        return tail ? '; stderr: ' + tail : ''
      }
      // Multi-message live turns: an earlier in-turn result must not stand in for
      // messages that never got answered (they'd be falsely marked delivered).
      // A process that produced no result and was never steered is a plain
      // startup failure — fall through to no_result and its stderr diagnostic.
      if (built.keepOpen && outstanding > 0 && !(turnResult == null && liveSeq === 0)) {
        // agy answers each message as its own turn, so a valid result stands for
        // the messages it answered regardless of later injections — but only if
        // no later turn was cut off mid-way (sawTerminal is per-turn) and the
        // unanswered tail can actually ride a resume follow-up turn; a
        // sessionless process must refuse rather than strand the steers.
        const acceptable = agy
          ? turnResult != null && !turnResult.isError && parser.sawTerminal !== false && this.canFollowUp()
          : turnResult != null && !turnResult.isError && liveSeq === liveSeqAtResult
        if (acceptable) {
          // The per-message count never settled, but a valid result post-dates
          // every injected message: the finished work stands — accept it and
          // requeue the unanswered tail for a resume follow-up turn instead of
          // refusing (a possible duplicate delivery beats discarding a
          // completed turn and re-running it from scratch). Splicing them out
          // of liveDelivered keeps runTurn from marking them done; unshift
          // keeps acceptance order ahead of mail queued after them.
          const unanswered = this.liveDelivered.splice(this.liveDelivered.length - Math.min(outstanding, this.liveDelivered.length))
          if (unanswered.length) {
            this.mailQueue.unshift(...unanswered)
            this.transcript.write('status', { text: `process exited with ${unanswered.length} injected message(s) ${agy ? 'unanswered after a completed turn' : 'unanswered but a result that post-dates them'} — result accepted, message(s) requeued for a follow-up turn` })
          }
        } else {
          throw new AgentError('truncated', `process exited (code ${code}${signal ? `, signal ${signal}` : ''}) with ${outstanding} injected message(s) unanswered — refusing stale result${stderrNote()}`, { retryable: signal != null })
        }
      }
      // Refuse results synthesized from partial output. Protocols with an explicit
      // completion event (codex/droid/pi/claude/amp/cursor/grok/agy) must have shown it regardless
      // of exit code; EOF-terminated protocols (opencode) additionally need exit 0.
      if (turnResult != null && parser.sawTerminal === false && (parser.terminalRequired || code !== 0)) {
        throw new AgentError('truncated', `process exited (code ${code}${signal ? `, signal ${signal}` : ''}) before the protocol's completion event — refusing partial result${stderrNote()}`, { retryable: signal != null })
      }
      if (turnResult == null) {
        throw new AgentError('no_result', `process exited (code ${code}${signal ? `, signal ${signal}` : ''}) without a final result${stderrNote()}`, { retryable: signal != null })
      }
      if (turnResult.isError) throw new AgentError('provider_error', 'provider reported an error result: ' + truncate(turnResult.text ?? '', 400))
      return turnResult
    } finally {
      this.flushPendingPreSessionCum()
      if (stallTimer) clearTimeout(stallTimer)
      this.child = null
      this.liveWrite = null
      for (const f of built?.tempFiles ?? []) {
        try { fs.unlinkSync(f) } catch { /* already gone */ }
      }
    }
  }

  applyCumulativeUsage(repIn, repOut) {
    const base = this.cumBase ?? { input: 0, output: 0 }
    const next = {
      input: Math.max(base.input ?? 0, repIn),
      output: Math.max(base.output ?? 0, repOut),
    }
    this.usage.input += next.input - (base.input ?? 0)
    this.usage.output += next.output - (base.output ?? 0)
    if (this.cumBase == null || next.input !== base.input || next.output !== base.output) {
      this.cumBase = next
      this.journal.append({ type: 'usage-cum', key: this.key, cum: next })
    }
  }

  // If a resumed process reported cumulative usage and exited without ever
  // emitting a session event, flush the held totals against the prior baseline
  // so crash-window spend is not lost.
  flushPendingPreSessionCum() {
    if (this.pendingPreSessionCum == null) return
    const pre = this.pendingPreSessionCum
    this.pendingPreSessionCum = null
    this.applyCumulativeUsage(pre.input, pre.output)
  }

  // NOTE: handleEvent deliberately does NOT mark output. It also runs for events the
  // engine synthesizes itself (parser.finish() at EOF), and marking there would make
  // a process that emitted nothing look like it had spoken. Real output is marked by
  // its two true sources: onLine (process adapters) and io.emit/the returned text
  // (direct adapters).
  handleEvent(e) {
    switch (e.k) {
      case 'session':
        if (e.id) {
          this.processSawSession = true
          const pre = this.pendingPreSessionCum
          this.pendingPreSessionCum = null
          if (e.id === this.sessionId) {
            if (pre != null) {
              this.cumSessionId = e.id
              this.applyCumulativeUsage(pre.input, pre.output)
            }
          } else {
            // a NEW provider thread starts its cumulative usage from zero — the old
            // baseline would clamp every delta until the new totals overtook it.
            // The baseline belongs to the thread cumSessionId names (the
            // journaled prior thread, or the one this job's reports were bound
            // to): only that SAME thread keeps it, anything else switches
            // atomically in one journal record (session + resetCum + optional
            // pre-session totals for the new thread).
            if (this.sessionId == null && this.cumSessionId == null && this.cumBase != null) {
              // fresh/sessionless process that already charged cumulative usage
              // from 0/0 before its first conversation id: bind it without reset.
              this.cumSessionId = e.id
              this.sessionId = e.id
              this.journal.append({ type: 'session', key: this.key, sessionId: e.id })
              if (pre != null) this.applyCumulativeUsage(pre.input, pre.output)
            } else if (pre != null) {
              // resumed process reported usage BEFORE confirming a DIFFERENT
              // conversation id (with or without a prior saved cumBase): record
              // the thread switch and pre-session totals in one atomic record.
              this.sessionId = e.id
              this.usage.input += pre.input
              this.usage.output += pre.output
              this.cumBase = { ...pre }
              this.cumSessionId = e.id
              this.journal.append({ type: 'session', key: this.key, sessionId: e.id, resetCum: true, cum: { ...pre } })
            } else if (this.cumBase != null && e.id !== this.cumSessionId) {
              this.sessionId = e.id
              this.cumBase = null
              this.cumSessionId = null
              this.journal.append({ type: 'session', key: this.key, sessionId: e.id, resetCum: true })
            } else {
              this.sessionId = e.id
              this.journal.append({ type: 'session', key: this.key, sessionId: e.id })
            }
          }
        }
        break
      case 'text': this.transcript.write('text', { text: e.text }); break
      // redacted rides through like the tool id below — undefined never reaches the file
      case 'reasoning': this.transcript.write('reasoning', { text: e.text, redacted: e.redacted }); break
      case 'tool':
        this.lastTool = e.name
        // E11: the id rides through untouched — undefined never reaches the file
        // (JSON.stringify drops it), so an adapter without ids writes what it always did
        this.transcript.write('tool', { name: e.name, input: e.input, id: e.id })
        break
      case 'tool-result': this.transcript.write('tool-result', { name: e.name, output: e.output, isError: e.isError, toolUseId: e.toolUseId }); break
      case 'usage':
        if (e.cumulative) {
          // Thread-cumulative report (codex, agy): charge only the growth since
          // the journaled baseline. cachedInput is a subset of input — never
          // added. agy's totals span every turn of the conversation, including
          // several turns in one process and --conversation resumes. Within
          // one thread the baseline only ever RISES: a lower report (a 0-turn
          // error envelope, a stale line) must not drop it, or the next real
          // report would re-charge everything already counted.
          const repIn = e.input ?? 0
          const repOut = e.output ?? 0
          if (!this.processSawSession && this.sessionId != null) {
            // Resumed job with a known prior conversation id (with or without a
            // saved cumBase): hold pre-session totals until the running process
            // confirms its conversation id (or exits), so a thread switch can be
            // journaled atomically without ever attributing a different thread's
            // numbers to the old session id.
            this.pendingPreSessionCum = {
              input: Math.max(this.pendingPreSessionCum?.input ?? 0, repIn),
              output: Math.max(this.pendingPreSessionCum?.output ?? 0, repOut),
            }
          } else {
            if (this.processSawSession && this.sessionId) this.cumSessionId = this.sessionId
            this.applyCumulativeUsage(repIn, repOut)
          }
        } else {
          // Per-event report (claude/amp/droid/opencode/pi/cursor/grok/mock): journal the
          // job's RUNNING totals after every event — one line per usage event,
          // an accepted volume — so Journal.load's cumTrack chaining charges
          // crash-window spend (tokens reported after the last result record)
          // for these adapters exactly as it does for codex. The totals are
          // monotone within a job; a restored baseline means a prior attempt's
          // records exist that this attempt's from-zero totals would clamp
          // against, so journal the zero-reset first, exactly like the codex
          // session-change path. (A prior sessionless attempt's baseline was
          // already discarded — and its reset journaled — in the constructor.)
          if (this.cumBase != null) {
            this.cumBase = null
            this.journal.append({ type: 'usage-cum', key: this.key, cum: { input: 0, output: 0 } })
          }
          this.usage.input += e.input ?? 0
          this.usage.output += e.output ?? 0
          this.usage.cost += e.cost ?? 0
          this.journal.append({ type: 'usage-cum', key: this.key, cum: { input: this.usage.input, output: this.usage.output } })
        }
        break
      case 'error': this.transcript.write('status', { text: 'error: ' + e.message }); break
      // non-fatal: recorded like an error but never reaches turnError or lastTool
      case 'warning': this.transcript.write('status', { text: 'warning: ' + e.message }); break
    }
  }
}
