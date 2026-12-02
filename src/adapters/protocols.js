// Stateful parsers that normalize each CLI's JSONL stream into flowition events:
//   {k:'session', id, model?}       provider session/thread id
//   {k:'text'|'reasoning', text}    reasoning may carry redacted:true — see below
//   {k:'tool', name, input?, id?} {k:'tool-result', name?, output?, isError?, toolUseId?}
//   {k:'usage', input, output, cost?, cumulative?}
//   {k:'result', text, structured?, isError?}            (one per completed turn)
//   {k:'error', message}
//   {k:'warning', message}          non-fatal provider notice — recorded, never fails the turn
// push(obj) is called per parsed JSON line; finish() when the process closes.
//
// Tool ids (DESIGN §8 E11): `tool.id` and `tool-result.toolUseId` join a call to its
// result WITHOUT relying on emission order — the only correct pairing when a provider
// runs tools in parallel. Ids are OPAQUE and ADAPTER-SCOPED: claude/amp/grok, codex,
// opencode and cursor carry the protocol's own id; droid and pi have no id in their wire format,
// so the parser synthesizes one and pairs the halves FIFO (the only information those
// protocols give). agy has no tool-call id either, but every step carries a
// conversation-unique step_index, so its ids are synthesized from that (non-positional).
// Synthesized ids are prefixed with the caller's `idSeed` (the turn ordinal — a parser
// instance lives for exactly one turn) so a multi-turn transcript never reuses an id
// across attempts.

// Empty-reasoning policy (uniform across every parser): a FINAL reasoning block whose
// text is empty is emitted as {k:'reasoning', text:'', redacted:true} — Claude Code
// ≥2.1 headless redacts thinking to a signature-only block, and the transcript must
// still record that reasoning happened (the viewer's Thinking… liveness reads it)
// without inventing text. An empty INCREMENTAL payload (pi/cursor deltas, opencode
// part snapshots) is dropped instead: a later event carries the block's text if there
// is any, so an empty one is mid-stream noise, not an observable redaction.
const reasoning = (text) => text ? { k: 'reasoning', text } : { k: 'reasoning', text: '', redacted: true }

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const tokens = (v) => typeof v === 'number' && Number.isFinite(v) ? v : 0
// A protocol-supplied id: strings only — a number or object id would collide with the
// synthesized namespace and is not worth guessing at.
const wireId = (...vals) => vals.find((v) => typeof v === 'string' && v !== '')

// Mixin state for protocols that must synthesize ids (droid, pi). Explicit wire ids
// always win; the FIFO fallback is positional by necessity, not by preference.
class ToolIds {
  constructor(idSeed) { this.prefix = idSeed ? String(idSeed) + '-' : ''; this.n = 0; this.outstanding = [] }
  // an opening tool call: record the id (given or synthesized) as outstanding
  begin(id, name) {
    const tid = id ?? `${this.prefix}tool${++this.n}`
    this.outstanding.push({ id: tid, name })
    return tid
  }
  // a closing tool result: an explicit id needs no matching; otherwise prefer the
  // oldest outstanding call of the SAME name, falling back to the oldest of any name
  end(id, name) {
    if (id != null) {
      const i = this.outstanding.findIndex((o) => o.id === id)
      if (i !== -1) this.outstanding.splice(i, 1)
      return id
    }
    let i = name != null ? this.outstanding.findIndex((o) => o.name === name) : -1
    if (i === -1) i = this.outstanding.length ? 0 : -1
    if (i === -1) return undefined
    return this.outstanding.splice(i, 1)[0].id
  }
}

// Every parser exposes:
//   sawTerminal      — the protocol's own completion event was observed
//   terminalRequired — a finish()-synthesized result without sawTerminal is
//                      partial output and must be refused even on exit code 0.
//                      Only opencode legitimately completes at clean EOF.

class ClaudeStreamParser {
  // Claude Code stream-json — also spoken by amp (-x --stream-json), droid (exec -o stream-json),
  // and grok (--output-format streaming-messages-json).
  // opts.turnEnd: emit a synthetic turn-end on assistant stop_reason=end_turn — needed for CLIs
  // (amp) that run turns with stdin open but only flush the result event at stdin EOF.
  constructor(opts = {}) { this.lastText = null; this.turnEnd = !!opts.turnEnd; this.sawTerminal = false; this.terminalRequired = true }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.type === 'system' && (m.subtype === 'init' || m.session_id)) {
      if (typeof m.session_id === 'string') out.push({ k: 'session', id: m.session_id, model: m.model })
      return out
    }
    if (m.type === 'assistant' && isRecord(m.message) && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (!isRecord(b)) continue
        if (b.type === 'text' && typeof b.text === 'string') { this.lastText = b.text; out.push({ k: 'text', text: b.text }) }
        else if (b.type === 'thinking' && typeof b.thinking === 'string') out.push(reasoning(b.thinking))
        else if (b.type === 'tool_use' && typeof b.name === 'string') out.push({ k: 'tool', name: b.name, input: JSON.stringify(b.input ?? {}), ...(wireId(b.id) !== undefined ? { id: b.id } : {}) })
      }
      if (typeof m.session_id === 'string') out.unshift({ k: 'session', id: m.session_id })
      if (this.turnEnd && m.message.stop_reason === 'end_turn' && !m.parent_tool_use_id) {
        this.sawTerminal = true
        out.push({ k: 'turn-end' })
      }
      return out
    }
    if (m.type === 'user' && isRecord(m.message) && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (!isRecord(b)) continue
        if (b.type === 'tool_result') {
          const text = Array.isArray(b.content)
            ? b.content.filter(isRecord).map((c) => typeof c.text === 'string' ? c.text : '').join('')
            : typeof b.content === 'string' ? b.content : ''
          out.push({ k: 'tool-result', output: text, isError: !!b.is_error, ...(wireId(b.tool_use_id) !== undefined ? { toolUseId: b.tool_use_id } : {}) })
        }
      }
      return out
    }
    if (m.type === 'result') {
      this.sawTerminal = true
      const usage = isRecord(m.usage) ? m.usage : {}
      out.push({
        k: 'usage',
        input: tokens(usage.input_tokens) + tokens(usage.cache_read_input_tokens) + tokens(usage.cache_creation_input_tokens),
        output: tokens(usage.output_tokens),
        cost: m.total_cost_usd,
      })
      out.push({
        k: 'result',
        text: typeof m.result === 'string' ? m.result : this.lastText ?? '',
        structured: m.structured_output ?? m.structured_result,
        isError: !!m.is_error || (typeof m.subtype === 'string' && m.subtype !== 'success'),
      })
      return out
    }
    return out
  }
  finish() { return [] }
}

class CodexJsonlParser {
  // codex exec --json
  constructor() { this.lastMsg = null; this.err = null; this.sawTerminal = false; this.terminalRequired = true }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.type === 'thread.started' && typeof m.thread_id === 'string') return [{ k: 'session', id: m.thread_id }]
    if (m.type === 'item.completed' && isRecord(m.item)) {
      const it = m.item
      if (it.type === 'agent_message' && typeof it.text === 'string') { this.lastMsg = it.text; out.push({ k: 'text', text: this.lastMsg }) }
      else if (it.type === 'reasoning' && typeof it.text === 'string') out.push(reasoning(it.text))
      else if (it.type === 'command_execution' && typeof it.command === 'string') {
        // codex reports a completed tool as ONE item — both halves are synthesized
        // from its id, so the pair joins even though it never streamed separately
        const id = wireId(it.id)
        out.push({ k: 'tool', name: 'shell', input: it.command, ...(id !== undefined ? { id } : {}) })
        out.push({ k: 'tool-result', name: 'shell', output: it.aggregated_output ?? '', isError: it.status === 'failed', ...(id !== undefined ? { toolUseId: id } : {}) })
      } else if (it.type === 'error') {
        // an error ITEM is a non-fatal notice (e.g. "Under-development features
        // enabled: …") — the turn carries on. Real failures arrive as top-level
        // `error` / `turn.failed` messages below, so this must not set this.err.
        out.push({ k: 'warning', message: typeof it.message === 'string' ? it.message : JSON.stringify(it).slice(0, 500) })
      } else if (typeof it.type === 'string') {
        const id = wireId(it.id)
        out.push({ k: 'tool', name: it.type, input: JSON.stringify(it).slice(0, 2000), ...(id !== undefined ? { id } : {}) })
      }
      return out
    }
    if (m.type === 'turn.completed') {
      this.sawTerminal = true
      const u = isRecord(m.usage) ? m.usage : {}
      return [{
        k: 'usage',
        input: tokens(u.input_tokens),
        cachedInput: tokens(u.cached_input_tokens),
        output: tokens(u.output_tokens),
        cumulative: true,
      }]
    }
    if (m.type === 'turn.failed' || m.type === 'error') {
      if (m.type === 'turn.failed') this.sawTerminal = true
      this.err = isRecord(m.error) && typeof m.error.message === 'string'
        ? m.error.message
        : typeof m.message === 'string' ? m.message : 'codex turn failed'
      return [{ k: 'error', message: this.err }]
    }
    return out
  }
  finish() {
    if (this.err) return []
    if (this.lastMsg != null) return [{ k: 'result', text: this.lastMsg }]
    return []
  }
}

class OpencodeJsonlParser {
  // opencode run --format json
  constructor() { this.parts = new Map(); this.auto = 0; this.session = null; this.err = null; this.sawTerminal = false; this.terminalRequired = false }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    const part = isRecord(m.part) ? m.part : {}
    const info = isRecord(m.info) ? m.info : {}
    const sid = m.sessionID ?? part.sessionID ?? info.sessionID
    if (typeof sid === 'string' && !this.session) { this.session = sid; out.push({ k: 'session', id: sid }) }
    const type = m.type ?? part.type
    if (type === 'text') {
      const id = part.id ?? m.id ?? `auto${this.auto++}`
      const text = part.text ?? m.text
      if (typeof text !== 'string') return out
      const prev = this.parts.get(id)
      this.parts.set(id, text)
      if (prev !== text) {
        const delta = typeof prev === 'string' && text.startsWith(prev) ? text.slice(prev.length) : text
        if (delta) out.push({ k: 'text', text: delta })
      }
    } else if (type === 'reasoning') {
      const text = part.text ?? m.text
      // parts are cumulative snapshots, never final blocks — an empty one is
      // "not filled yet", so it is dropped rather than marked redacted
      if (typeof text === 'string' && text) out.push({ k: 'reasoning', text })
    } else if (type === 'tool' || type === 'tool_use') {
      const st = isRecord(part.state) ? part.state : isRecord(m.state) ? m.state : null
      if (st?.status === 'completed' || st?.status === 'error') {
        const id = wireId(part.id, m.id)
        out.push({ k: 'tool', name: typeof (part.tool ?? m.tool) === 'string' ? part.tool ?? m.tool : 'tool', input: JSON.stringify(st.input ?? {}).slice(0, 2000), ...(id !== undefined ? { id } : {}) })
        out.push({ k: 'tool-result', output: typeof st.output === 'string' ? st.output : JSON.stringify(st.output ?? ''), isError: st.status === 'error', ...(id !== undefined ? { toolUseId: id } : {}) })
      }
    } else if (type === 'step_finish' || type === 'step-finish') {
      const tok = isRecord(part.tokens) ? part.tokens : isRecord(m.tokens) ? m.tokens : {}
      const cache = isRecord(tok.cache) ? tok.cache : {}
      out.push({
        k: 'usage',
        input: tokens(tok.input) + tokens(cache.read) + tokens(cache.write),
        output: tokens(tok.output) + tokens(tok.reasoning),
        cost: part.cost ?? m.cost,
      })
    } else if (type === 'error') {
      this.err = typeof m.error === 'string' ? m.error.slice(0, 500) : JSON.stringify(m.error ?? m).slice(0, 500)
      out.push({ k: 'error', message: this.err })
    }
    return out
  }
  finish() {
    if (this.err) return []
    const text = [...this.parts.values()].join('\n\n').trim()
    return text ? [{ k: 'result', text }] : []
  }
}

class PiJsonlParser {
  // pi --mode json
  constructor(opts = {}) { this.final = null; this.cur = ''; this.err = null; this.aborted = false; this.sawTerminal = false; this.terminalRequired = true; this.ids = new ToolIds(opts.idSeed) }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.type === 'message_update') {
      const ev = isRecord(m.assistantMessageEvent) ? m.assistantMessageEvent : isRecord(m.event) ? m.event : {}
      if (ev.type === 'text_delta') {
        const text = ev.delta ?? ev.text
        if (typeof text === 'string') this.cur += text
      } else if (ev.type === 'thinking_delta' && typeof ev.delta === 'string' && ev.delta) out.push({ k: 'reasoning', text: ev.delta })
      else if (ev.type === 'error') { this.err = JSON.stringify(ev).slice(0, 500); out.push({ k: 'error', message: this.err }) }
      return out
    }
    if (m.type === 'agent_end' || m.type === 'session_end') {
      this.sawTerminal = true
      return out
    }
    if (m.type === 'message_end') {
      const msg = isRecord(m.message) ? m.message : {}
      // an assistant message ending in toolUse is an INTERMEDIATE step — only a
      // message that actually stops the agent counts as the terminal event
      if (msg.stopReason && msg.stopReason !== 'toolUse' && msg.stopReason !== 'tool_use') this.sawTerminal = true
      if (msg.role === 'assistant') {
        const text = Array.isArray(msg.content)
          ? msg.content.filter((c) => isRecord(c) && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('')
          : typeof msg.content === 'string' ? msg.content : this.cur
        if (text) { this.final = text; out.push({ k: 'text', text }) }
        this.cur = ''
        const u = isRecord(msg.usage) ? msg.usage : {}
        const cost = isRecord(u.cost) ? u.cost.total : undefined
        out.push({ k: 'usage', input: tokens(u.input) + tokens(u.cacheRead) + tokens(u.cacheWrite), output: tokens(u.output), cost })
      }
      if (msg.stopReason === 'error') { this.err = msg.errorMessage ?? 'pi turn error'; out.push({ k: 'error', message: this.err }) }
      if (msg.stopReason === 'aborted') this.aborted = true
      return out
    }
    if (m.type === 'tool_execution_start') {
      const name = m.toolName ?? 'tool'
      return [{ k: 'tool', name, input: JSON.stringify(m.args ?? {}).slice(0, 2000), id: this.ids.begin(wireId(m.toolCallId, m.toolUseId, m.id), name) }]
    }
    if (m.type === 'tool_execution_end') {
      const id = this.ids.end(wireId(m.toolCallId, m.toolUseId, m.id), m.toolName)
      return [{ k: 'tool-result', name: m.toolName, output: typeof m.result === 'string' ? m.result : JSON.stringify(m.result ?? '').slice(0, 4000), isError: !!m.isError, ...(id !== undefined ? { toolUseId: id } : {}) }]
    }
    return out
  }
  finish() {
    if (this.err || this.aborted) return []
    const text = this.final ?? this.cur
    return text ? [{ k: 'result', text }] : []
  }
}

class DroidJsonlParser {
  // droid exec -o stream-json: system.init / message / tool events / completion
  constructor(opts = {}) { this.lastText = null; this.err = null; this.final = null; this.sawTerminal = false; this.terminalRequired = true; this.ids = new ToolIds(opts.idSeed) }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.type === 'system' && typeof m.session_id === 'string') return [{ k: 'session', id: m.session_id, model: m.model }]
    if (m.type === 'message' && m.role === 'assistant' && typeof m.text === 'string' && m.text) {
      this.lastText = m.text
      return [{ k: 'text', text: m.text }]
    }
    if (m.type === 'reasoning' && typeof m.text === 'string') return [reasoning(m.text)]
    if (m.type === 'tool_use' || m.type === 'tool_call') {
      const name = m.name ?? m.toolName ?? 'tool'
      return [{ k: 'tool', name, input: JSON.stringify(m.input ?? m.parameters ?? {}).slice(0, 2000), id: this.ids.begin(wireId(m.id, m.tool_use_id, m.toolCallId), name) }]
    }
    if (m.type === 'tool_result') {
      // droid's tool_result carries no name, so a nameless FIFO match is all there is
      const id = this.ids.end(wireId(m.tool_use_id, m.id, m.toolCallId), m.name ?? m.toolName)
      return [{ k: 'tool-result', output: typeof m.output === 'string' ? m.output : JSON.stringify(m.output ?? m.result ?? '').slice(0, 4000), isError: !!m.is_error, ...(id !== undefined ? { toolUseId: id } : {}) }]
    }
    if (m.type === 'completion') {
      this.sawTerminal = true
      const u = isRecord(m.usage) ? m.usage : {}
      out.push({
        k: 'usage',
        input: tokens(u.input_tokens) + tokens(u.cache_read_input_tokens) + tokens(u.cache_creation_input_tokens),
        output: tokens(u.output_tokens),
      })
      this.final = { k: 'result', text: m.finalText ?? this.lastText ?? '' }
      out.push(this.final)
      return out
    }
    if (m.type === 'error') { this.err = m.message ?? JSON.stringify(m).slice(0, 400); return [{ k: 'error', message: this.err }] }
    return out
  }
  finish() {
    if (this.err || this.final) return []
    return this.lastText != null ? [{ k: 'result', text: this.lastText }] : []
  }
}

class CursorJsonlParser {
  // cursor-agent -p --output-format stream-json. The terminal `result` event's
  // `result` field concatenates EVERY assistant text of the turn with no
  // separator, so the LAST assistant message is preferred (in schema-prompt mode
  // it is the JSON payload); m.result is only a fallback for a turn that never
  // emitted an assistant event. Thinking arrives as per-delta events and is
  // passed through per delta (like pi) — the 'completed' subtype carries no text.
  constructor() { this.lastText = null; this.sawTerminal = false; this.terminalRequired = true }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.type === 'system' && m.subtype === 'init') {
      if (typeof m.session_id === 'string') out.push({ k: 'session', id: m.session_id, model: m.model })
      return out
    }
    // the user event is cursor echoing the prompt back — nothing to surface
    if (m.type === 'user') return out
    if (m.type === 'assistant' && isRecord(m.message) && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (isRecord(b) && b.type === 'text' && typeof b.text === 'string') { this.lastText = b.text; out.push({ k: 'text', text: b.text }) }
      }
      return out
    }
    if (m.type === 'thinking') {
      if (m.subtype === 'delta' && typeof m.text === 'string' && m.text) out.push({ k: 'reasoning', text: m.text })
      return out
    }
    if (m.type === 'tool_call') {
      // m.tool_call is a one-key wrapper whose key names the tool (shellToolCall,
      // readToolCall, …) — derived generically, never an exhaustive list. call_id
      // is a wire string (it can contain a literal newline) stable across the
      // started/completed pair.
      const wrap = isRecord(m.tool_call) ? m.tool_call : {}
      const key = Object.keys(wrap)[0]
      const call = isRecord(wrap[key]) ? wrap[key] : {}
      const id = wireId(m.call_id)
      if (m.subtype === 'started') {
        const name = typeof key === 'string' ? key.replace(/ToolCall$/, '') : 'tool'
        out.push({ k: 'tool', name, input: JSON.stringify(call.args ?? {}).slice(0, 2000), ...(id !== undefined ? { id } : {}) })
      } else if (m.subtype === 'completed') {
        // call.result wraps a success/failure-style variant object next to scalar
        // siblings (isBackground) — any record variant other than `success` is an error
        const res = isRecord(call.result) ? call.result : null
        const variant = res == null ? undefined : Object.hasOwn(res, 'success') ? 'success' : Object.keys(res).find((v) => isRecord(res[v]))
        out.push({
          k: 'tool-result',
          output: variant === undefined ? '' : JSON.stringify(res[variant] ?? '').slice(0, 4000),
          isError: res != null && !Object.hasOwn(res, 'success'),
          ...(id !== undefined ? { toolUseId: id } : {}),
        })
      }
      return out
    }
    if (m.type === 'result') {
      this.sawTerminal = true
      const u = isRecord(m.usage) ? m.usage : {}
      // camelCase usage keys (unlike claude's snake_case); no cost field
      out.push({
        k: 'usage',
        input: tokens(u.inputTokens) + tokens(u.cacheReadTokens) + tokens(u.cacheWriteTokens),
        output: tokens(u.outputTokens),
      })
      out.push({
        k: 'result',
        text: this.lastText ?? (typeof m.result === 'string' ? m.result : ''),
        // anything other than an explicit success subtype (including a missing one
        // on a malformed event) is an error — never cache malformed output as success
        isError: !!m.is_error || m.subtype !== 'success',
      })
      return out
    }
    return out
  }
  finish() { return [] }
}

// agy tool/subagent step: a terminal state closes it; anything else opens it
const AGY_STEP_TERMINAL = new Set(['DONE', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED', 'INTERRUPTED'])
const agyErrorText = (e) => typeof e === 'string' ? e
  : isRecord(e) ? (typeof e.message === 'string' && e.message ? (typeof e.type === 'string' && e.type ? `${e.type}: ${e.message}` : e.message) : JSON.stringify(e))
    : ''
const agyOutput = (v) => typeof v === 'string' ? v : v != null ? JSON.stringify(v) : undefined

class AgyJsonlParser {
  // agy (Antigravity CLI) --output-format stream-json: NDJSON keyed by `event` —
  // init / step_update / result, dispatched STRICTLY on `event` (an unknown or
  // missing event is ignored even if it carries a result-shaped payload). One
  // parser lives for one PROCESS, which under --input-format stream-json may
  // run several turns (each stdin user message is its own turn with its own
  // `result`): per-turn scratch (fallback text, indexless redaction marker,
  // indexless FIFO ids) resets at every turn boundary, and sawTerminal tracks
  // the CURRENT turn — a user_input step opens a new turn and clears it, so a
  // process that dies mid-turn-2 reads as truncated even after turn 1's result.
  // step_index is unique within the conversation, so it is the tool id
  // (namespaced by idSeed) and its dedupe state (openedTools, reasoningSteps)
  // deliberately persists across turns; a step without one falls back to
  // ToolIds FIFO. agy emits fast tools ONE-SHOT (state DONE with no prior
  // ACTIVE) — both halves are synthesized from that single update.
  // result.usage is conversation-CUMULATIVE (across turns and --conversation
  // resumes), with input_tokens excluding cache_read_tokens and output_tokens
  // already including thinking_tokens. A startup / 0-turn error envelope
  // (unknown --conversation, bad /model) reports all-zero usage — that is "no
  // report", never a reset of the running totals, so it emits no usage event.
  constructor(opts = {}) {
    this.prefix = opts.idSeed ? String(opts.idSeed) + '-' : ''
    this.ids = new ToolIds(opts.idSeed)
    this.session = null
    this.turnText = ''
    this.turnRedactedEmitted = false // indexless thinking already surfaced this turn
    this.openedTools = new Map() // step_index -> { id, done }
    this.reasoningSteps = new Set() // step_indexes that streamed thinking or got a marker
    this.sawTerminal = false
    this.terminalRequired = true
  }
  // the FIRST conversation id seen wins for this parser (one process = one
  // conversation) — a later line can never re-point the session
  sessionEvent(id, model, out) {
    if (this.session !== null || typeof id !== 'string' || !id) return
    this.session = id
    out.push({ k: 'session', id, ...(typeof model === 'string' && model ? { model } : {}) })
  }
  // one tool-like step (tool or subagent): opens once per step_index, closes once
  pairedStep(s, name, input, done, isError, output, out) {
    const idx = Number.isInteger(s.step_index) ? s.step_index : null
    if (idx == null) {
      // no step_index: positional fallback — close the oldest open call of this
      // name, or synthesize both halves for a one-shot completion
      let id
      if (!done || !this.ids.outstanding.some((o) => o.name === name)) {
        id = this.ids.begin(undefined, name)
        out.push({ k: 'tool', name, input, id })
      }
      if (done) {
        id = this.ids.end(undefined, name)
        out.push({ k: 'tool-result', name, output: output ?? '', isError, ...(id !== undefined ? { toolUseId: id } : {}) })
      }
      return
    }
    let st = this.openedTools.get(idx)
    if (!st) {
      st = { id: `${this.prefix}step-${idx}`, done: false }
      this.openedTools.set(idx, st)
      out.push({ k: 'tool', name, input, id: st.id })
    }
    if (done && !st.done) {
      st.done = true
      out.push({ k: 'tool-result', name, output: output ?? '', isError, toolUseId: st.id })
    }
  }
  resetTurn() {
    this.turnText = ''
    this.turnRedactedEmitted = false
  }
  push(m) {
    const out = []
    if (!isRecord(m)) return out
    if (m.event === 'init') {
      const init = isRecord(m.init) ? m.init : {}
      this.sessionEvent(wireId(m.conversation_id, init.conversation_id), init.model, out)
      return out
    }
    if (m.event === 'step_update') {
      if (!isRecord(m.step_update)) return out
      const s = m.step_update
      this.sessionEvent(wireId(m.conversation_id, s.conversation_id), undefined, out)
      if (s.step_type === 'user_input') {
        // a new turn begins: its completion has not been seen yet
        this.resetTurn()
        this.sawTerminal = false
        return out
      }
      if (s.step_type === 'agent_response') {
        const indexed = Number.isInteger(s.step_index)
        let emittedThinking = false
        if (typeof s.thinking_delta === 'string' && s.thinking_delta) {
          emittedThinking = true
          if (indexed) this.reasoningSteps.add(s.step_index)
          else this.turnRedactedEmitted = true
          out.push({ k: 'reasoning', text: s.thinking_delta })
        }
        if (typeof s.text_delta === 'string' && s.text_delta) {
          this.turnText += s.text_delta
          out.push({ k: 'text', text: s.text_delta })
        }
        // thinking happened but its text was never streamed — record it as a
        // redaction marker (uniform empty-reasoning policy), once per step (or,
        // without a step_index, once per turn)
        const u = isRecord(s.usage) ? s.usage : {}
        if (s.state === 'DONE' && tokens(u.thinking_tokens) > 0) {
          const seen = emittedThinking || (indexed ? this.reasoningSteps.has(s.step_index) : this.turnRedactedEmitted)
          if (!seen) {
            if (indexed) this.reasoningSteps.add(s.step_index)
            else this.turnRedactedEmitted = true
            out.push(reasoning(''))
          }
        }
        return out
      }
      const done = typeof s.state === 'string' && AGY_STEP_TERMINAL.has(s.state)
      if (s.step_type === 'tool' || isRecord(s.tool_info)) {
        const info = isRecord(s.tool_info) ? s.tool_info : {}
        const name = wireId(s.tool_name, info.name) ?? 'tool'
        const errText = agyErrorText(info.error)
        const isError = !!errText || (done && s.state !== 'DONE')
        const output = done ? (agyOutput(info.output) ?? (isError ? errText || `status ${s.state}` : '')).slice(0, 4000) : undefined
        this.pairedStep(s, name, JSON.stringify(info.parameters ?? {}).slice(0, 2000), done, isError, output, out)
        return out
      }
      if (isRecord(s.subagent_info)) {
        const { output: subOut, result: subResult, response: subResponse, error: subError, ...rest } = s.subagent_info
        const errText = agyErrorText(subError)
        const isError = !!errText || (done && s.state !== 'DONE')
        let output
        if (done) {
          const explicit = agyOutput(subOut ?? subResult ?? subResponse)
          // no explicit output: the completion's remaining details (e.g.
          // { subagents: [{ type_name, role, conversation_id, log_uri, … }] })
          // are the only record of what ran — surface them, never ''
          output = (explicit || (isError ? errText || `status ${s.state}` : Object.keys(rest).length ? JSON.stringify(rest) : '')).slice(0, 4000)
        }
        this.pairedStep(s, 'subagent', JSON.stringify(rest).slice(0, 2000), done, isError, output, out)
        return out
      }
      // checkpoint / finish / system_message / unknown step types carry nothing to surface
      return out
    }
    if (m.event === 'result') {
      if (!isRecord(m.result)) return out
      const r = m.result
      this.sawTerminal = true
      this.sessionEvent(wireId(m.conversation_id, r.conversation_id), undefined, out)
      if (isRecord(r.usage)) {
        const input = tokens(r.usage.input_tokens) + tokens(r.usage.cache_read_tokens)
        const output = tokens(r.usage.output_tokens)
        if (input > 0 || output > 0) out.push({ k: 'usage', input, output, cumulative: true })
      }
      // only an explicit SUCCESS with no error is a success — ERROR, CANCELED,
      // INTERRUPTED, INVALID, a still-WAITING/RUNNING status, or a missing one is not
      const errText = agyErrorText(r.error)
      const isError = r.status !== 'SUCCESS' || !!errText
      const text = isError
        ? errText || (typeof r.response === 'string' && r.response ? r.response : `status ${r.status ?? 'unknown'}`)
        : typeof r.response === 'string' && r.response ? r.response : this.turnText
      out.push({ k: 'result', text, ...(r.structured_output != null ? { structured: r.structured_output } : {}), isError })
      // turn boundary: per-turn scratch resets, and an indexless call left open
      // by this turn can never be closed by a later turn's step (ids.n stays
      // monotonic, so synthesized ids never repeat). step_index-keyed dedupe
      // persists — the index is conversation-unique.
      this.resetTurn()
      this.ids.outstanding.length = 0
      return out
    }
    return out
  }
  finish() { return [] }
}

// opts.idSeed — namespace for ids this parser has to synthesize (droid/pi/agy). The
// caller passes the turn ordinal; protocols with their own ids ignore it.
export function makeParser(protocol, opts = {}) {
  switch (protocol) {
    case 'claude-stream': return new ClaudeStreamParser(opts)
    case 'claude-stream-eof': return new ClaudeStreamParser({ ...opts, turnEnd: true })
    case 'agy-jsonl': return new AgyJsonlParser(opts)
    case 'codex-jsonl': return new CodexJsonlParser(opts)
    case 'cursor-jsonl': return new CursorJsonlParser(opts)
    case 'droid-jsonl': return new DroidJsonlParser(opts)
    case 'opencode-jsonl': return new OpencodeJsonlParser(opts)
    case 'pi-jsonl': return new PiJsonlParser(opts)
    default: throw new Error(`unknown protocol: ${protocol}`)
  }
}
