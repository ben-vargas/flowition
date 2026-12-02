#!/usr/bin/env node
// Scripted stand-in for the Antigravity CLI (agy 1.5.22) in `--input-format
// stream-json --output-format stream-json` mode, reproducing its verified turn
// model, which does NOT share claude's coalescing: a user message arriving on
// stdin while a turn is running is QUEUED and run as its OWN turn, each turn
// closing with its own `event: "result"`, and the process exits cleanly at
// stdin EOF once the last buffered message has finished. result.usage is
// conversation-CUMULATIVE — across turns in one process AND across
// `--conversation <id>` resumed processes (persisted via FAKE_AGY_STATE) —
// with input_tokens excluding cache_read_tokens and output_tokens including
// thinking_tokens. Verified argv rejections are reproduced too: -p/--print,
// --cwd, a --json-schema whose root is not `type: "object"`, and an
// effort-suffixed --model combined with --effort all exit 1.
// Knobs (env):
//   FAKE_TURN_MS          turn duration in ms (default 200)
//   FAKE_LINGER_MS        delay between stdin EOF (idle) and exit (default 0)
//   FAKE_DIE_MID_TURN     exit(1) with NO result the moment a message lands mid-turn
//   FAKE_DIE_IN_TURN      turn number (this process) that starts (user_input +
//                         an ACTIVE tool) and then exits (code 1, or
//                         FAKE_DIE_SIGNAL if set) with no result
//   FAKE_DIE_SIGNAL       signal name (e.g. SIGTERM) used by FAKE_DIE_IN_TURN
//   FAKE_LATE_SESSION_TURN turn number on which conversation_id first appears
//                         (earlier lines omit it)
//   FAKE_LATE_SESSION_ID  conversation_id emitted once FAKE_LATE_SESSION_TURN
//                         is reached (defaults to the normal conv id)
//   FAKE_USAGE_SERIES     comma-separated `in:out` cumulative totals per turn
//                         (e.g. `120:12,150:15`) overriding the default formula
//   FAKE_EXIT_AFTER_TURN  turn number after whose result the process exits 0,
//                         dropping any buffered messages
//   FAKE_ERROR_TURN       turn number whose result is status ERROR (others succeed)
//   FAKE_ERROR_HALTS      after the ERROR result, run nothing more (buffered and
//                         later messages are dropped) — the process idles until
//                         stdin EOF, so only a prompt stdin close lets it exit
//   FAKE_STALL_AFTER_ERROR after the ERROR result, the next buffered turn starts
//                         and then hangs forever (ignores stdin EOF)
//   FAKE_STARTUP_ERROR    error text: emit ONLY a 0-turn ERROR result envelope
//                         with all-zero usage (Google's real shape for a bad
//                         /model or unknown --conversation) and exit 1
//   FAKE_STARTUP_STDERR   text written to stderr, then exit 1 with no stdout
//   FAKE_NO_SESSION       omit conversation_id from every line
//   FAKE_PROMPT_JSON      response text used when the prompt carries an OUTPUT
//                         CONTRACT (no --json-schema); default: a minimal value
//                         synthesized from the contract's schema
//   FAKE_AGY_STATE        file persisting the conversation's turn/step counters
//                         across processes (cumulative usage, step_index)
import fs from 'node:fs'

const TURN_MS = Number(process.env.FAKE_TURN_MS || 200)
const LINGER_MS = Number(process.env.FAKE_LINGER_MS || 0)
const ERROR_TURN = Number(process.env.FAKE_ERROR_TURN || 0)
const DIE_IN_TURN = Number(process.env.FAKE_DIE_IN_TURN || 0)
const DIE_SIGNAL = process.env.FAKE_DIE_SIGNAL || ''
const EXIT_AFTER_TURN = Number(process.env.FAKE_EXIT_AFTER_TURN || 0)
const LATE_SESSION_TURN = Number(process.env.FAKE_LATE_SESSION_TURN || 0)
const LATE_SESSION_ID = process.env.FAKE_LATE_SESSION_ID || ''
const USAGE_SERIES = (process.env.FAKE_USAGE_SERIES || '')
  .split(',')
  .filter(Boolean)
  .map((p) => p.split(':').map(Number))
const STATE = process.env.FAKE_AGY_STATE
const HALTS = !!process.env.FAKE_ERROR_HALTS
const STALL_AFTER_ERROR = !!process.env.FAKE_STALL_AFTER_ERROR
const NO_SESSION = !!process.env.FAKE_NO_SESSION
const args = process.argv.slice(2)
const die = (msg) => { process.stderr.write(`fake-agy: ${msg}\n`); process.exit(1) }

// argv contract: prompts come ONLY from stdin (-p would swallow the next flag),
// and AgentJob already spawns in spec.cwd (no --cwd)
for (const bad of ['-p', '--print', '--cwd']) {
  if (args.includes(bad)) { process.stderr.write(`fake-agy: unexpected ${bad}\n`); process.exit(2) }
}
if (args[args.indexOf('--input-format') + 1] !== 'stream-json' || args[args.indexOf('--output-format') + 1] !== 'stream-json') {
  process.stderr.write('fake-agy: stream-json in/out required\n')
  process.exit(2)
}
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const ci = args.indexOf('--conversation')
const resumed = ci !== -1
const conv = resumed ? args[ci + 1] : 'fake-agy-conv-1'
const schemaArg = flag('--json-schema')
const schema = schemaArg !== undefined
if (schema) {
  let parsed
  try { parsed = JSON.parse(schemaArg) } catch { die('invalid --json-schema') }
  // real agy 1.5.22: only a root object schema is accepted
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.type !== 'object') die('--json-schema root must be type "object"')
}
const model = flag('--model')
if (model && flag('--effort') && /-(low|medium|high|xhigh|max)$/i.test(model)) die(`--model ${model} conflicts with --effort=${flag('--effort')}`)

if (process.env.FAKE_STARTUP_STDERR) {
  process.stderr.write(process.env.FAKE_STARTUP_STDERR + '\n')
  process.exit(1)
}

const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
const st = STATE ? load() : {}
let convTurns = resumed ? st.turns ?? 0 : 0
let step = resumed ? st.step ?? 0 : 0
const save = () => { if (STATE) fs.writeFileSync(STATE, JSON.stringify({ turns: convTurns, step })) }

let turn = 0 // turns run by THIS process
const emitId = () => !NO_SESSION && (!LATE_SESSION_TURN || turn >= LATE_SESSION_TURN)
const activeConv = () => (LATE_SESSION_TURN && LATE_SESSION_ID) ? LATE_SESSION_ID : conv
const out = (o) => process.stdout.write(JSON.stringify(emitId() ? { conversation_id: activeConv(), ...o } : o) + '\n')

if (process.env.FAKE_STARTUP_ERROR) {
  out({
    event: 'result',
    result: {
      status: 'ERROR', error: process.env.FAKE_STARTUP_ERROR, num_turns: 0, finished_reason: 'error',
      usage: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
    },
  })
  process.exit(1)
}

out({ event: 'init', init: { model: model || 'gemini-fake-low', cwd: process.cwd(), tools: [], permission_mode: 'always-proceed' } })

// a minimal value conforming to the schema subset flowition validates
function sample(s) {
  if (s == null || typeof s !== 'object') return null
  if (s.const !== undefined) return s.const
  if (Array.isArray(s.enum)) return s.enum[0]
  if (Array.isArray(s.anyOf)) return sample(s.anyOf[0])
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') ?? 'null' : s.type
  switch (t) {
    case 'object': return Object.fromEntries((s.required ?? Object.keys(s.properties ?? {})).map((k) => [k, sample(s.properties?.[k])]))
    case 'array': return Array.from({ length: Math.max(1, s.minItems ?? 1) }, () => sample(s.items))
    case 'string': return 'ok'.padEnd(s.minLength ?? 0, 'k')
    case 'integer': case 'number': return s.minimum ?? 1
    case 'boolean': return true
    case 'null': return null
    default: return 'ok'
  }
}
const CONTRACT = 'OUTPUT CONTRACT:'
function contractAnswer(text) {
  if (process.env.FAKE_PROMPT_JSON) return process.env.FAKE_PROMPT_JSON
  const tail = text.slice(text.lastIndexOf(CONTRACT))
  try { return JSON.stringify(sample(JSON.parse(tail.slice(tail.indexOf('\n') + 1)))) } catch { return 'null' }
}

let running = false
let ended = false
let halted = false
let errored = false
const queue = []

function maybeExit() {
  if (running || queue.length || !ended) return
  setTimeout(() => process.exit(0), LINGER_MS)
}

function runTurn(text) {
  running = true
  turn++
  convTurns++
  out({ event: 'step_update', step_update: { step_type: 'user_input', step_index: ++step, state: 'DONE' } })
  const toolStep = ++step
  out({ event: 'step_update', step_update: { step_type: 'tool', step_index: toolStep, state: 'ACTIVE', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { path: 'README.md' } } } })
  if (turn === DIE_IN_TURN) {
    save()
    if (DIE_SIGNAL) { process.kill(process.pid, DIE_SIGNAL); return }
    process.exit(1)
  }
  // hangs: never completes, never exits (the interval keeps the event loop alive past stdin EOF)
  if (errored && STALL_AFTER_ERROR) { setInterval(() => {}, 1 << 30); return }
  setTimeout(() => {
    out({ event: 'step_update', step_update: { step_type: 'tool', step_index: toolStep, state: 'DONE', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { path: 'README.md' }, output: 'readme contents' } } })
    const summary = `turn:${turn} resumed:${resumed} msg:${text.replace(/\n/g, ' ').slice(0, 400)}`
    const contract = !schema && text.includes(CONTRACT)
    const answer = schema ? '{"ship":true}' : contract ? contractAnswer(text) : summary
    const resp = ++step
    // text streams in chunks; thinking is redacted (tokens only, no delta)
    out({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: resp, state: 'ACTIVE', text_delta: answer.slice(0, 7) } })
    out({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: resp, state: 'ACTIVE', text_delta: answer.slice(7) } })
    out({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: resp, state: 'DONE', usage: { thinking_tokens: 4 } } })
    const error = turn === ERROR_TURN
    const custom = USAGE_SERIES[turn - 1]
    const usage = custom
      ? { input_tokens: custom[0], cache_read_tokens: 0, output_tokens: custom[1], thinking_tokens: 0, total_tokens: custom[0] + custom[1] }
      : { input_tokens: 60 * convTurns, cache_read_tokens: 40 * convTurns, output_tokens: 10 * convTurns, thinking_tokens: 4 * convTurns, total_tokens: 70 * convTurns }
    out({
      event: 'result',
      result: {
        status: error ? 'ERROR' : 'SUCCESS',
        ...(error ? { error: 'model backend unavailable' } : { response: answer }),
        ...(schema && !error ? { structured_output: { ship: true } } : {}),
        num_turns: convTurns,
        usage,
      },
    })
    save()
    running = false
    if (error) errored = true
    if (error && HALTS) { halted = true; queue.length = 0 }
    if (turn === EXIT_AFTER_TURN) process.exit(0)
    if (queue.length) runTurn(queue.shift())
    else maybeExit()
  }, TURN_MS)
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let m
    try { m = JSON.parse(line) } catch { continue }
    if (m.event !== 'user' || halted) continue
    const text = typeof m.message?.content === 'string' ? m.message.content : ''
    if (!running) runTurn(text)
    else if (process.env.FAKE_DIE_MID_TURN) process.exit(1)
    else queue.push(text) // agy's real model: queued as its own next turn
  }
})
process.stdin.on('end', () => { ended = true; maybeExit() })
