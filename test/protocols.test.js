import test from 'node:test'
import assert from 'node:assert/strict'
import { makeParser } from '../src/adapters/protocols.js'

test('sawTerminal tracks each protocol completion signal', () => {
  const claude = makeParser('claude-stream')
  assert.equal(claude.sawTerminal, false)
  claude.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } })
  assert.equal(claude.sawTerminal, false)
  claude.push({ type: 'result', result: 'hi' })
  assert.equal(claude.sawTerminal, true)

  const amp = makeParser('claude-stream-eof')
  amp.push({ type: 'assistant', message: { content: [], stop_reason: 'end_turn' } })
  assert.equal(amp.sawTerminal, true)
  const ampResult = makeParser('claude-stream-eof')
  ampResult.push({ type: 'result', result: 'done' })
  assert.equal(ampResult.sawTerminal, true)

  const codex = makeParser('codex-jsonl')
  codex.push({ type: 'turn.completed', usage: {} })
  assert.equal(codex.sawTerminal, true)
  const failedCodex = makeParser('codex-jsonl')
  failedCodex.push({ type: 'turn.failed', error: { message: 'nope' } })
  assert.equal(failedCodex.sawTerminal, true)

  const droid = makeParser('droid-jsonl')
  droid.push({ type: 'completion' })
  assert.equal(droid.sawTerminal, true)

  const pi = makeParser('pi-jsonl')
  pi.push({ type: 'message_end', message: { role: 'assistant', content: 'step', stopReason: 'toolUse' } })
  assert.equal(pi.sawTerminal, false) // intermediate tool-use step is not terminal
  pi.push({ type: 'message_end', message: { role: 'assistant', content: 'done', stopReason: 'stop' } })
  assert.equal(pi.sawTerminal, true)
  const pi2 = makeParser('pi-jsonl')
  pi2.push({ type: 'agent_end' })
  assert.equal(pi2.sawTerminal, true)

  const opencode = makeParser('opencode-jsonl')
  opencode.push({ type: 'text', part: { id: 'p1', text: 'done' } })
  opencode.finish()
  assert.equal(opencode.sawTerminal, false)

  const cursor = makeParser('cursor-jsonl')
  cursor.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
  assert.equal(cursor.sawTerminal, false)
  cursor.push({ type: 'result', subtype: 'success', is_error: false, result: 'hi', usage: {} })
  assert.equal(cursor.sawTerminal, true)
  assert.equal(cursor.terminalRequired, true) // truncated stream must be refused even on exit 0
})

test('codex usage preserves cumulative totals and cached input subset', () => {
  const parser = makeParser('codex-jsonl')
  assert.deepEqual(parser.push({
    type: 'turn.completed',
    usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 30 },
  }), [{
    k: 'usage',
    input: 120,
    cachedInput: 80,
    output: 30,
    cumulative: true,
  }])
})

test('codex error ITEMS are non-fatal warnings, not tool calls; top-level errors still fail', () => {
  // observed in flo_4d922304: codex reports enabled under-development features as
  // an item.completed of type "error" mid-turn, and the turn then completes normally
  const parser = makeParser('codex-jsonl')
  const message = 'Under-development features enabled: default_mode_request_user_input. Expect instability.'
  assert.deepEqual(parser.push({ type: 'item.completed', item: { id: 'item_0', type: 'error', message } }),
    [{ k: 'warning', message }])
  assert.equal(parser.err, null)
  assert.deepEqual(parser.push({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'done' } }),
    [{ k: 'text', text: 'done' }])
  parser.push({ type: 'turn.completed', usage: {} })
  assert.equal(parser.sawTerminal, true)
  assert.deepEqual(parser.finish(), [{ k: 'result', text: 'done' }])
  // a message-less error item still records something rather than vanishing
  const [bare] = makeParser('codex-jsonl').push({ type: 'item.completed', item: { id: 'item_2', type: 'error' } })
  assert.equal(bare.k, 'warning')
  assert.match(bare.message, /"type":"error"/)

  // unrecognized item types keep the generic tool fallback
  assert.equal(makeParser('codex-jsonl').push({ type: 'item.completed', item: { id: 'item_3', type: 'web_search' } })[0].k, 'tool')

  // top-level error / turn.failed are unchanged: fatal, no result at finish
  const top = makeParser('codex-jsonl')
  top.push({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } })
  assert.deepEqual(top.push({ type: 'error', message: 'stream disconnected' }), [{ k: 'error', message: 'stream disconnected' }])
  assert.equal(top.err, 'stream disconnected')
  assert.deepEqual(top.finish(), [])
  const failed = makeParser('codex-jsonl')
  assert.deepEqual(failed.push({ type: 'turn.failed', error: { message: 'quota' } }), [{ k: 'error', message: 'quota' }])
  assert.deepEqual(failed.finish(), [])
})

test('malformed JSON event shapes are skipped without throwing', () => {
  for (const protocol of [
    'claude-stream',
    'claude-stream-eof',
    'codex-jsonl',
    'droid-jsonl',
    'opencode-jsonl',
    'pi-jsonl',
    'cursor-jsonl',
  ]) {
    const parser = makeParser(protocol)
    for (const value of [null, [], 'event', 1, {}, { type: 'assistant' }]) {
      assert.doesNotThrow(() => parser.push(value), `${protocol}: ${JSON.stringify(value)}`)
    }
  }

  const claude = makeParser('claude-stream')
  assert.deepEqual(claude.push({ type: 'assistant', message: { content: null } }), [])
  assert.deepEqual(claude.push({ type: 'assistant', message: { content: {} } }), [])
  assert.deepEqual(claude.push({ type: 'assistant' }), [])
  assert.deepEqual(claude.push({ type: 'assistant', message: { content: [null, {}] } }), [])
  assert.doesNotThrow(() => claude.push({
    type: 'user',
    message: { content: [{ type: 'tool_result', content: [null, {}] }] },
  }))

  const pi = makeParser('pi-jsonl')
  assert.doesNotThrow(() => pi.push({
    type: 'message_end',
    message: { role: 'assistant', content: [null, {}] },
  }))

  const cursor = makeParser('cursor-jsonl')
  assert.deepEqual(cursor.push({ type: 'assistant', message: { content: null } }), [])
  assert.deepEqual(cursor.push({ type: 'assistant', message: { content: [null, {}] } }), [])
  assert.deepEqual(cursor.push({ type: 'thinking' }), [])
  assert.deepEqual(cursor.push({ type: 'tool_call', subtype: 'started' }), [{ k: 'tool', name: 'tool', input: '{}' }])
  assert.deepEqual(cursor.push({ type: 'tool_call', subtype: 'completed' }), [{ k: 'tool-result', output: '', isError: false }])
})

test('cursor maps init/text/thinking/result and prefers the last assistant text', () => {
  const parser = makeParser('cursor-jsonl')
  const sid = '2404ad0f-aaaa-bbbb-cccc-1234567890ab'
  assert.deepEqual(parser.push({
    type: 'system', subtype: 'init', apiKeySource: 'env', cwd: '/tmp', session_id: sid, model: 'GPT-5.4 Mini Medium', permissionMode: 'default',
  }), [{ k: 'session', id: sid, model: 'GPT-5.4 Mini Medium' }])
  // the user event is cursor echoing the prompt — emitted as nothing
  assert.deepEqual(parser.push({
    type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'the prompt' }] }, session_id: sid,
  }), [])
  // thinking deltas pass through per delta; the completed marker carries no text
  assert.deepEqual(parser.push({ type: 'thinking', subtype: 'delta', text: '**Planning**\n', session_id: sid }), [{ k: 'reasoning', text: '**Planning**\n' }])
  assert.deepEqual(parser.push({ type: 'thinking', subtype: 'completed', session_id: sid }), [])
  assert.deepEqual(parser.push({
    type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first message' }] }, session_id: sid,
  }), [{ k: 'text', text: 'first message' }])
  assert.deepEqual(parser.push({
    type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '{"ok":true}' }] }, session_id: sid,
  }), [{ k: 'text', text: '{"ok":true}' }])
  // result.result concatenates every assistant text with no separator — the LAST
  // assistant message is the real final answer (the JSON payload in schema mode);
  // usage keys are camelCase and cache reads/writes count as input
  assert.deepEqual(parser.push({
    type: 'result', subtype: 'success', duration_ms: 16558, is_error: false,
    result: 'first message{"ok":true}', session_id: sid,
    usage: { inputTokens: 11953, outputTokens: 231, cacheReadTokens: 45568, cacheWriteTokens: 7 },
  }), [
    { k: 'usage', input: 11953 + 45568 + 7, output: 231 },
    { k: 'result', text: '{"ok":true}', isError: false },
  ])
  assert.equal(parser.sawTerminal, true)
})

test('cursor result falls back to m.result and maps error subtypes', () => {
  // a turn with no assistant event falls back to the result field
  const bare = makeParser('cursor-jsonl')
  assert.deepEqual(bare.push({ type: 'result', subtype: 'success', is_error: false, result: 'fallback', usage: {} }).at(-1), { k: 'result', text: 'fallback', isError: false })

  // is_error and a non-success subtype each mark the result as an error
  const err = makeParser('cursor-jsonl')
  assert.equal(err.push({ type: 'result', subtype: 'success', is_error: true, result: 'x', usage: {} }).at(-1).isError, true)
  const subErr = makeParser('cursor-jsonl')
  assert.equal(subErr.push({ type: 'result', subtype: 'error_during_execution', is_error: false, result: 'x', usage: {} }).at(-1).isError, true)

  // a malformed result with an ABSENT or null subtype is an error too — only an
  // explicit success may be cached as success
  const noSub = makeParser('cursor-jsonl')
  assert.equal(noSub.push({ type: 'result', is_error: false, result: 'x', usage: {} }).at(-1).isError, true)
  const nullSub = makeParser('cursor-jsonl')
  assert.equal(nullSub.push({ type: 'result', subtype: null, is_error: false, result: 'x', usage: {} }).at(-1).isError, true)
})

test('opencode emits text once and counts cache writes as input', () => {
  const parser = makeParser('opencode-jsonl')
  assert.deepEqual(parser.push({
    type: 'text',
    part: { id: 'p1', text: 'hello' },
  }), [{ k: 'text', text: 'hello' }])
  assert.deepEqual(parser.push({
    type: 'text',
    part: { id: 'p1', text: 'hello' },
  }), [])
  assert.deepEqual(parser.push({
    type: 'step_finish',
    part: {
      tokens: { input: 10, cache: { read: 20, write: 30 }, output: 4, reasoning: 5 },
      cost: 0.25,
    },
  }), [{ k: 'usage', input: 60, output: 9, cost: 0.25 }])
  assert.deepEqual(parser.finish(), [{ k: 'result', text: 'hello' }])
})

test('grok streaming-messages-json rides claude-stream: init, blocks, wire-id pairing, result', () => {
  // doc-derived grok wire lines — Anthropic Messages stream-json, snake_case usage
  const p = makeParser('claude-stream')
  const sid = '0198b1c2-1234-7abc-8def-0123456789ab'
  assert.deepEqual(p.push({ type: 'system', subtype: 'init', session_id: sid, model: 'grok-4', uuid: 'line-1' }),
    [{ k: 'session', id: sid, model: 'grok-4' }])
  assert.deepEqual(p.push({
    type: 'assistant', uuid: 'line-2',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan it' },
        { type: 'text', text: 'working' },
        { type: 'tool_use', id: 'toolu_g1', name: 'bash', input: { command: 'ls' } },
      ],
    },
  }), [
    { k: 'reasoning', text: 'plan it' },
    { k: 'text', text: 'working' },
    { k: 'tool', name: 'bash', input: '{"command":"ls"}', id: 'toolu_g1' },
  ])
  // tool_result pairs by the wire tool_use_id, never by order
  assert.deepEqual(p.push({
    type: 'user', uuid: 'line-3',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_g1', content: 'a.txt', is_error: false }] },
  }), [{ k: 'tool-result', output: 'a.txt', isError: false, toolUseId: 'toolu_g1' }])
  assert.equal(p.sawTerminal, false)
  assert.deepEqual(p.push({
    type: 'result', subtype: 'success', is_error: false, result: 'done', uuid: 'line-4',
    usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 7 },
    total_cost_usd: 0.12,
    structured_output: { ok: true },
  }), [
    { k: 'usage', input: 35, output: 7, cost: 0.12 },
    { k: 'result', text: 'done', structured: { ok: true }, isError: false },
  ])
  assert.equal(p.sawTerminal, true)
})

test('grok error subtypes, contentless schema turns, and unknown blocks are handled', () => {
  // schema-retry exhaustion is an error result, not a success with no payload
  const err = makeParser('claude-stream')
  const errOut = err.push({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, usage: {} })
  assert.equal(errOut.at(-1).isError, true)
  assert.equal(err.sawTerminal, true)

  // a contentless schema turn (init then result only) still captures the session —
  // capture must not depend on an assistant frame ever arriving
  const bare = makeParser('claude-stream')
  assert.deepEqual(bare.push({ type: 'system', subtype: 'init', session_id: 'sid-schema', model: 'grok-4' }),
    [{ k: 'session', id: 'sid-schema', model: 'grok-4' }])
  const bareOut = bare.push({ type: 'result', subtype: 'success', result: '{"ok":true}', structured_output: { ok: true }, usage: {} })
  assert.deepEqual(bareOut.at(-1), { k: 'result', text: '{"ok":true}', structured: { ok: true }, isError: false })

  // inline backend web-search blocks and stray uuid fields are ignored silently —
  // accepted v1 transcript-fidelity limitation, never a throw or a bogus event
  const odd = makeParser('claude-stream')
  assert.deepEqual(odd.push({
    type: 'assistant', uuid: 'x',
    message: {
      role: 'assistant',
      content: [
        { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'q' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv1', content: [] },
        { type: 'text', text: 'searched' },
      ],
    },
  }), [{ k: 'text', text: 'searched' }])
  assert.doesNotThrow(() => odd.push({ type: 'system', subtype: 'compact_boundary', uuid: 'y' }))

  // a stream truncated before result stays non-terminal (terminalRequired refusal)
  const cut = makeParser('claude-stream')
  cut.push({ type: 'system', subtype: 'init', session_id: 'sid-cut' })
  cut.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } })
  assert.equal(cut.sawTerminal, false)
  assert.equal(cut.terminalRequired, true)
  assert.deepEqual(cut.finish(), [])
})

test('empty reasoning: final blocks become explicit redaction markers, empty deltas are dropped', () => {
  // Claude Code ≥2.1 headless redacts thinking — empty text, crypto signature only
  // (verified 2026-08-18 on claude-fable-5 and claude-sonnet-5, CLI 2.1.235)
  const claude = makeParser('claude-stream')
  assert.deepEqual(
    claude.push({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 'EqQBCkgIBRABGAI' }] } }),
    [{ k: 'reasoning', text: '', redacted: true }],
  )
  assert.deepEqual(
    claude.push({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'plan it' }] } }),
    [{ k: 'reasoning', text: 'plan it' }],
  )

  const codex = makeParser('codex-jsonl')
  assert.deepEqual(
    codex.push({ type: 'item.completed', item: { type: 'reasoning', text: '' } }),
    [{ k: 'reasoning', text: '', redacted: true }],
  )

  const droid = makeParser('droid-jsonl')
  assert.deepEqual(droid.push({ type: 'reasoning', text: '' }), [{ k: 'reasoning', text: '', redacted: true }])
  assert.deepEqual(droid.push({ type: 'reasoning', text: 'thought' }), [{ k: 'reasoning', text: 'thought' }])

  // incremental payloads: an empty one is mid-stream noise, never a redaction marker
  const opencode = makeParser('opencode-jsonl')
  assert.deepEqual(opencode.push({ type: 'reasoning', part: { text: '' } }), [])
  const pi = makeParser('pi-jsonl')
  assert.deepEqual(pi.push({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '' } }), [])
  const cursor = makeParser('cursor-jsonl')
  assert.deepEqual(cursor.push({ type: 'thinking', subtype: 'delta', text: '' }), [])
})

// ── agy-jsonl (Antigravity CLI 1.5.22, --output-format stream-json) ─────────
// Lines below mirror the verified NDJSON shapes: event-keyed init / step_update /
// result, conversation_id on every line.
const agyStep = (step_update, conversation_id = 'conv-1') => ({ event: 'step_update', conversation_id, step_update })
const agyResult = (result, conversation_id = 'conv-1') => ({ event: 'result', conversation_id, result })

test('agy-jsonl: init emits the session with its model, deduplicated across later lines', () => {
  const p = makeParser('agy-jsonl')
  assert.equal(p.sawTerminal, false)
  assert.equal(p.terminalRequired, true)
  assert.deepEqual(p.push({
    event: 'init', conversation_id: 'conv-1',
    init: { model: 'gemini-4-carbon-low', cwd: '/w', tools: ['view_file'], permission_mode: 'always-proceed' },
  }), [{ k: 'session', id: 'conv-1', model: 'gemini-4-carbon-low' }])
  // every later line carries the same conversation_id — no repeated session events
  assert.deepEqual(p.push(agyStep({ step_type: 'user_input', step_index: 0, state: 'DONE' })), [])
  // a step_update arriving before (or without) init still captures the session
  const late = makeParser('agy-jsonl')
  assert.deepEqual(late.push(agyStep({ step_type: 'checkpoint', step_index: 1 }, 'conv-9')), [{ k: 'session', id: 'conv-9' }])
  const r = late.push(agyResult({ status: 'SUCCESS', response: 'x', usage: {} }, 'conv-9'))
  assert.ok(!r.some((e) => e.k === 'session'))
  // a result-only stream still captures the session
  const only = makeParser('agy-jsonl')
  assert.deepEqual(only.push(agyResult({ status: 'SUCCESS', response: 'x', usage: {} }, 'conv-r'))[0], { k: 'session', id: 'conv-r' })
})

test('agy-jsonl: chunked text_delta streams through and backs a response-less result', () => {
  const p = makeParser('agy-jsonl')
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 2, state: 'ACTIVE', text_delta: 'Hel' })), [{ k: 'text', text: 'Hel' }])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 2, state: 'ACTIVE', text_delta: 'lo' })), [{ k: 'text', text: 'lo' }])
  // empty / non-string deltas are noise
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 2, state: 'ACTIVE', text_delta: '' })), [])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 2, state: 'DONE' })), [])
  const out = p.push(agyResult({ status: 'SUCCESS', usage: {} }))
  assert.equal(p.sawTerminal, true)
  assert.deepEqual(out.at(-1), { k: 'result', text: 'Hello', isError: false })
  // an explicit response wins over the accumulated deltas
  const q = makeParser('agy-jsonl')
  q.push(agyStep({ step_type: 'agent_response', step_index: 2, text_delta: 'streamed' }))
  assert.equal(q.push(agyResult({ status: 'SUCCESS', response: 'final', usage: {} })).at(-1).text, 'final')
})

test('agy-jsonl: thinking deltas stream; thinking_tokens without a delta is a redaction marker', () => {
  const p = makeParser('agy-jsonl')
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 3, state: 'ACTIVE', thinking_delta: 'plan it' })),
    [{ k: 'session', id: 'conv-1' }, { k: 'reasoning', text: 'plan it' }])
  // the step already streamed thinking text — its DONE adds no marker
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 3, state: 'DONE', usage: { thinking_tokens: 12 } })), [])
  // a different step that thought but streamed nothing → explicit redaction, once
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 5, state: 'DONE', usage: { thinking_tokens: 7 } })),
    [{ k: 'reasoning', text: '', redacted: true }])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 5, state: 'DONE', usage: { thinking_tokens: 7 } })), [])
  // no thinking at all → nothing
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 6, state: 'DONE', usage: { thinking_tokens: 0 } })), [])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 7, state: 'ACTIVE', thinking_delta: '' })), [])
})

test('agy-jsonl: two-phase ACTIVE→DONE tool pairs by step_index; repeated ACTIVE never duplicates', () => {
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  const active = { step_type: 'tool', step_index: 4, state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { command: 'ls' } } }
  assert.deepEqual(p.push(agyStep(active)), [{ k: 'tool', name: 'run_command', input: '{"command":"ls"}', id: 't1-step-4' }])
  assert.deepEqual(p.push(agyStep(active)), [])
  assert.deepEqual(p.push(agyStep({ ...active, state: 'DONE', tool_info: { ...active.tool_info, output: 'a.txt\n' } })),
    [{ k: 'tool-result', name: 'run_command', output: 'a.txt\n', isError: false, toolUseId: 't1-step-4' }])
  // a duplicate DONE is ignored too
  assert.deepEqual(p.push(agyStep({ ...active, state: 'DONE', tool_info: { output: 'again' } })), [])
  // name falls back to tool_info.name, then 'tool'; non-string output is JSON
  assert.equal(p.push(agyStep({ step_type: 'tool', step_index: 8, state: 'ACTIVE', tool_info: { name: 'grep' } }))[0].name, 'grep')
  const anon = p.push(agyStep({ step_type: 'tool', step_index: 9, state: 'DONE', tool_info: { output: { hits: 2 } } }))
  assert.equal(anon[0].name, 'tool')
  assert.equal(anon[0].input, '{}')
  assert.equal(anon[1].output, '{"hits":2}')
})

test('agy-jsonl: a one-shot DONE tool (no prior ACTIVE) emits both halves with one id', () => {
  const p = makeParser('agy-jsonl', { idSeed: 't2' })
  assert.deepEqual(p.push(agyStep({
    step_type: 'tool', step_index: 11, state: 'DONE', tool_name: 'view_file',
    tool_info: { name: 'view_file', parameters: { path: 'README.md' }, output: 'contents' },
  })).slice(1), [
    { k: 'tool', name: 'view_file', input: '{"path":"README.md"}', id: 't2-step-11' },
    { k: 'tool-result', name: 'view_file', output: 'contents', isError: false, toolUseId: 't2-step-11' },
  ])
  // long inputs and outputs are bounded
  const big = p.push(agyStep({ step_type: 'tool', step_index: 12, state: 'DONE', tool_info: { parameters: { x: 'y'.repeat(5000) }, output: 'z'.repeat(9000) } }))
  assert.equal(big[0].input.length, 2000)
  assert.equal(big[1].output.length, 4000)
})

test('agy-jsonl: tool_info.error marks the result an error, object or string form', () => {
  const p = makeParser('agy-jsonl')
  const objErr = p.push(agyStep({ step_type: 'tool', step_index: 1, state: 'DONE', tool_name: 'run_command',
    tool_info: { parameters: { command: 'false' }, error: { type: 'EXIT_CODE', message: 'exited 1' } } }))
  assert.deepEqual(objErr.at(-1), { k: 'tool-result', name: 'run_command', output: 'EXIT_CODE: exited 1', isError: true, toolUseId: 'step-1' })
  const strErr = p.push(agyStep({ step_type: 'tool', step_index: 2, state: 'DONE', tool_name: 'view_file', tool_info: { error: 'no such file' } }))
  assert.equal(strErr.at(-1).isError, true)
  assert.equal(strErr.at(-1).output, 'no such file')
  // an error alongside real output keeps the output but still flags the error
  const both = p.push(agyStep({ step_type: 'tool', step_index: 3, state: 'DONE', tool_name: 'x', tool_info: { output: 'partial', error: { message: 'timeout' } } }))
  assert.deepEqual([both.at(-1).output, both.at(-1).isError], ['partial', true])
  // an empty error string is not an error
  const clean = p.push(agyStep({ step_type: 'tool', step_index: 4, state: 'DONE', tool_name: 'x', tool_info: { output: 'ok', error: '' } }))
  assert.equal(clean.at(-1).isError, false)
})

test('agy-jsonl: subagent_info steps pair as a subagent tool call', () => {
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  const open = p.push(agyStep({ step_type: 'subagent', step_index: 20, state: 'ACTIVE', subagent_info: { task: 'research X' } }))
  assert.deepEqual(open, [{ k: 'tool', name: 'subagent', input: '{"task":"research X"}', id: 't1-step-20' }])
  assert.deepEqual(p.push(agyStep({ step_type: 'subagent', step_index: 20, state: 'ACTIVE', subagent_info: { task: 'research X' } })), [])
  assert.deepEqual(p.push(agyStep({ step_type: 'subagent', step_index: 20, state: 'DONE', subagent_info: { task: 'research X', output: 'found it' } })),
    [{ k: 'tool-result', name: 'subagent', output: 'found it', isError: false, toolUseId: 't1-step-20' }])
  // one-shot subagent completion with an error
  const failed = p.push(agyStep({ step_type: 'subagent', step_index: 21, state: 'DONE', subagent_info: { task: 't', error: { message: 'boom' } } }))
  assert.deepEqual(failed.map((e) => e.k), ['tool', 'tool-result'])
  assert.deepEqual([failed[1].isError, failed[1].output, failed[0].input], [true, 'boom', '{"task":"t"}'])
})

test('agy-jsonl: a subagent completion without explicit output surfaces its remaining details', () => {
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  const info = { subagents: [{ type_name: 'researcher', role: 'worker', conversation_id: 'sub-1', log_uri: 'file:///log', workspace_uris: ['file:///w'] }] }
  const done = p.push(agyStep({ step_type: 'subagent', step_index: 30, state: 'DONE', subagent_info: info }, 'conv-1'))
  assert.deepEqual(done.at(-1), { k: 'tool-result', name: 'subagent', output: JSON.stringify(info), isError: false, toolUseId: 't1-step-30' })
  // bounded like any output
  const big = p.push(agyStep({ step_type: 'subagent', step_index: 31, state: 'DONE', subagent_info: { notes: 'n'.repeat(9000) } }))
  assert.equal(big.at(-1).output.length, 4000)
  // an explicit output still wins, and an empty completion stays ''
  assert.equal(p.push(agyStep({ step_type: 'subagent', step_index: 32, state: 'DONE', subagent_info: { task: 't', result: 'r' } })).at(-1).output, 'r')
  assert.equal(p.push(agyStep({ step_type: 'subagent', step_index: 33, state: 'DONE', subagent_info: {} })).at(-1).output, '')
})

test('agy-jsonl: checkpoint / finish / system_message / unknown steps and junk are ignored safely', () => {
  const p = makeParser('agy-jsonl')
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  for (const step_type of ['checkpoint', 'finish', 'system_message', 'something_new']) {
    assert.deepEqual(p.push(agyStep({ step_type, step_index: 1, state: 'DONE' })), [], step_type)
  }
  assert.doesNotThrow(() => p.push(agyStep({})))
  assert.deepEqual(p.push(null), [])
  assert.deepEqual(p.push([1, 2]), [])
  assert.deepEqual(p.push({ event: 'mystery' }), [])
  assert.deepEqual(p.push({ event: 'step_update', step_update: 'nope' }), [])
  assert.equal(p.sawTerminal, false)
})

test('agy-jsonl: result usage is conversation-cumulative — input adds cache reads, output already has thinking', () => {
  const p = makeParser('agy-jsonl')
  const out = p.push(agyResult({
    status: 'SUCCESS', response: 'done',
    usage: { input_tokens: 1200, cache_read_tokens: 800, output_tokens: 150, thinking_tokens: 90, total_tokens: 1350 },
  }))
  assert.deepEqual(out.find((e) => e.k === 'usage'), { k: 'usage', input: 2000, output: 150, cumulative: true })
  // missing / malformed / all-zero usage is NO report — never a {0,0}
  // cumulative event, which would read as the running totals dropping to zero
  const usageOf = (r) => makeParser('agy-jsonl').push(agyResult(r)).filter((e) => e.k === 'usage')
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: { input_tokens: 'many' } }), [])
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x' }), [])
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: 'lots' }), [])
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: [1, 2] }), [])
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } }), [])
  // either side alone is a real report
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: { cache_read_tokens: 5 } }), [{ k: 'usage', input: 5, output: 0, cumulative: true }])
  assert.deepEqual(usageOf({ status: 'SUCCESS', response: 'x', usage: { output_tokens: 3 } }), [{ k: 'usage', input: 0, output: 3, cumulative: true }])
})

test('agy-jsonl: a startup / 0-turn ERROR envelope (bad /model, unknown --conversation) emits no usage event', () => {
  // Google's real shape: num_turns 0, all-zero usage, finished_reason "error"
  const line = JSON.parse('{"event":"result","conversation_id":"conv-x","result":{"status":"ERROR","error":"model gemini-nope is not available","num_turns":0,"finished_reason":"error","usage":{"input_tokens":0,"cache_read_tokens":0,"output_tokens":0,"thinking_tokens":0,"total_tokens":0}}}')
  const p = makeParser('agy-jsonl')
  const out = p.push(line)
  assert.deepEqual(out, [
    { k: 'session', id: 'conv-x' },
    { k: 'result', text: 'model gemini-nope is not available', isError: true },
  ])
  assert.equal(p.sawTerminal, true)
})

test('agy-jsonl: dispatch is strict on `event` — unknown or missing events are ignored whatever they carry', () => {
  const p = makeParser('agy-jsonl')
  assert.deepEqual(p.push({ event: 'future_event', conversation_id: 'c', result: { status: 'SUCCESS', response: 'nope', usage: { input_tokens: 9 } } }), [])
  assert.deepEqual(p.push({ conversation_id: 'c', result: { status: 'SUCCESS', response: 'nope' } }), [])
  assert.deepEqual(p.push({ conversation_id: 'c', init: { model: 'm' } }), [])
  assert.deepEqual(p.push({ conversation_id: 'c', step_update: { step_type: 'tool', step_index: 1, state: 'DONE' } }), [])
  assert.deepEqual(p.push({ event: 'result', conversation_id: 'c', step_update: { step_type: 'tool', step_index: 1, state: 'DONE' } }), [])
  assert.deepEqual(p.push({ event: 'result', conversation_id: 'c', result: 'SUCCESS' }), [])
  assert.deepEqual(p.push({ event: 'step_update', conversation_id: 'c', result: { status: 'SUCCESS' } }), [])
  assert.equal(p.sawTerminal, false)
  // init without an init payload still captures the session
  assert.deepEqual(p.push({ event: 'init', conversation_id: 'c' }), [{ k: 'session', id: 'c' }])
})

test('agy-jsonl: the first conversation id wins for the parser — later lines never re-point the session', () => {
  const p = makeParser('agy-jsonl')
  assert.deepEqual(p.push({ event: 'init', conversation_id: 'conv-a', init: { model: 'm' } }), [{ k: 'session', id: 'conv-a', model: 'm' }])
  assert.deepEqual(p.push(agyStep({ step_type: 'checkpoint', step_index: 1 }, 'conv-b')), [])
  assert.ok(!p.push(agyResult({ status: 'SUCCESS', response: 'x' }, 'conv-c')).some((e) => e.k === 'session'))
  assert.equal(p.session, 'conv-a')
  // non-string / empty ids never claim the slot
  const q = makeParser('agy-jsonl')
  assert.deepEqual(q.push({ event: 'init', conversation_id: 42, init: {} }), [])
  assert.deepEqual(q.push({ event: 'init', conversation_id: '', init: {} }), [])
  assert.deepEqual(q.push({ event: 'init', conversation_id: 'conv-z', init: {} }), [{ k: 'session', id: 'conv-z' }])
})

test('agy-jsonl: sawTerminal tracks the CURRENT turn — a turn that starts after a result and is cut off reads as truncated', () => {
  const p = makeParser('agy-jsonl')
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  p.push(agyStep({ step_type: 'user_input', step_index: 0, state: 'DONE' }))
  assert.equal(p.sawTerminal, false)
  p.push(agyResult({ status: 'SUCCESS', response: 'one' }))
  assert.equal(p.sawTerminal, true)
  // turn 2 begins and the process dies mid-turn
  p.push(agyStep({ step_type: 'user_input', step_index: 3, state: 'DONE' }))
  p.push(agyStep({ step_type: 'tool', step_index: 4, state: 'ACTIVE', tool_name: 'x' }))
  assert.equal(p.sawTerminal, false)
  p.push(agyResult({ status: 'SUCCESS', response: 'two' }))
  assert.equal(p.sawTerminal, true)
})

test('agy-jsonl: an indexless redaction marker is once per turn and suppressed by streamed indexless thinking', () => {
  const p = makeParser('agy-jsonl')
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  const marker = { k: 'reasoning', text: '', redacted: true }
  // thinking streamed and DONE in the same frame (no step_index) — no marker
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', state: 'DONE', thinking_delta: 'hmm', usage: { thinking_tokens: 3 } })),
    [{ k: 'reasoning', text: 'hmm' }])
  // a later indexless DONE in the same turn already had its thinking surfaced
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', state: 'DONE', usage: { thinking_tokens: 3 } })), [])
  p.push(agyResult({ status: 'SUCCESS', response: 'x' }))
  // next turn: redacted thinking with no index → exactly one marker
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', state: 'DONE', usage: { thinking_tokens: 3 } })), [marker])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', state: 'DONE', usage: { thinking_tokens: 3 } })), [])
  // a user_input boundary also resets it
  p.push(agyStep({ step_type: 'user_input', step_index: 9, state: 'DONE' }))
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', state: 'DONE', usage: { thinking_tokens: 3 } })), [marker])
  // indexed: a delta in the SAME frame as DONE suppresses the marker too
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 10, state: 'DONE', thinking_delta: 'x', usage: { thinking_tokens: 1 } })),
    [{ k: 'reasoning', text: 'x' }])
})

test('agy-jsonl: step_index dedupe persists across turns — a re-reported step never re-opens or re-closes', () => {
  // step_index is conversation-unique, so a late duplicate update for a step
  // from turn 1 that arrives after turn 1's result is still a duplicate
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  const tool = { step_type: 'tool', step_index: 4, state: 'DONE', tool_name: 'x', tool_info: { output: 'o' } }
  assert.equal(p.push(agyStep(tool)).length, 2)
  p.push(agyStep({ step_type: 'agent_response', step_index: 5, state: 'DONE', usage: { thinking_tokens: 2 } }))
  p.push(agyResult({ status: 'SUCCESS', response: 'one' }))
  assert.deepEqual(p.push(agyStep(tool)), [])
  assert.deepEqual(p.push(agyStep({ step_type: 'agent_response', step_index: 5, state: 'DONE', usage: { thinking_tokens: 2 } })), [])
})

test('agy-jsonl: structured_output rides on the result when present', () => {
  const p = makeParser('agy-jsonl')
  const out = p.push(agyResult({ status: 'SUCCESS', response: '{"ok":true}', structured_output: { ok: true }, usage: {} }))
  assert.deepEqual(out.at(-1), { k: 'result', text: '{"ok":true}', structured: { ok: true }, isError: false })
  // a falsy non-null structured value is still a value; explicit null is "absent"
  assert.equal(makeParser('agy-jsonl').push(agyResult({ status: 'SUCCESS', response: 'x', structured_output: false })).at(-1).structured, false)
  assert.equal('structured' in makeParser('agy-jsonl').push(agyResult({ status: 'SUCCESS', response: 'x', structured_output: null })).at(-1), false)
  assert.equal('structured' in makeParser('agy-jsonl').push(agyResult({ status: 'SUCCESS', response: 'x' })).at(-1), false)
})

test('agy-jsonl: only SUCCESS without an error is a success — every other status fails the turn', () => {
  const resultOf = (r) => makeParser('agy-jsonl').push(agyResult(r)).at(-1)
  assert.deepEqual(resultOf({ status: 'SUCCESS', response: 'ok' }), { k: 'result', text: 'ok', isError: false })
  for (const status of ['ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING']) {
    assert.deepEqual(resultOf({ status }), { k: 'result', text: `status ${status}`, isError: true }, status)
  }
  assert.deepEqual(resultOf({}), { k: 'result', text: 'status unknown', isError: true })
  // error text preference: r.error, then r.response, then the status
  assert.deepEqual(resultOf({ status: 'ERROR', error: 'quota exhausted', response: 'partial' }), { k: 'result', text: 'quota exhausted', isError: true })
  assert.deepEqual(resultOf({ status: 'CANCELED', response: 'partial' }), { k: 'result', text: 'partial', isError: true })
  assert.deepEqual(resultOf({ status: 'ERROR', error: { type: 'RATE_LIMIT', message: 'slow down' } }), { k: 'result', text: 'RATE_LIMIT: slow down', isError: true })
  // a non-empty error poisons even a SUCCESS status
  assert.deepEqual(resultOf({ status: 'SUCCESS', response: 'ok', error: 'late failure' }), { k: 'result', text: 'late failure', isError: true })
  assert.equal(resultOf({ status: 'SUCCESS', response: 'ok', error: '' }).isError, false)
})

test('agy-jsonl: multi-turn process — per-turn text and scratch reset after each result', () => {
  // one process runs one turn per stdin message, each closing with its own result
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  p.push({ event: 'init', conversation_id: 'conv-1', init: {} })
  p.push(agyStep({ step_type: 'user_input', step_index: 0, state: 'DONE' }))
  p.push(agyStep({ step_type: 'agent_response', step_index: 1, text_delta: 'first' }))
  assert.equal(p.push(agyResult({ status: 'SUCCESS', usage: {} })).at(-1).text, 'first')
  // turn 2: user_input resets the fallback accumulator — no bleed from turn 1
  p.push(agyStep({ step_type: 'user_input', step_index: 2, state: 'DONE' }))
  p.push(agyStep({ step_type: 'agent_response', step_index: 3, text_delta: 'second' }))
  assert.equal(p.push(agyResult({ status: 'SUCCESS', usage: {} })).at(-1).text, 'second')
  // even without a user_input step, the result itself resets the accumulator
  p.push(agyStep({ step_type: 'agent_response', step_index: 4, text_delta: 'third' }))
  assert.equal(p.push(agyResult({ status: 'SUCCESS', usage: {} })).at(-1).text, 'third')
  assert.equal(p.push(agyResult({ status: 'SUCCESS', usage: {} })).at(-1).text, '')
})

test('agy-jsonl: a stream truncated before result stays non-terminal and finish() synthesizes nothing', () => {
  const p = makeParser('agy-jsonl')
  p.push({ event: 'init', conversation_id: 'conv-cut', init: {} })
  p.push(agyStep({ step_type: 'agent_response', step_index: 1, text_delta: 'partial' }, 'conv-cut'))
  p.push(agyStep({ step_type: 'tool', step_index: 2, state: 'ACTIVE', tool_name: 'x' }, 'conv-cut'))
  assert.equal(p.sawTerminal, false)
  assert.equal(p.terminalRequired, true)
  assert.deepEqual(p.finish(), [])
})

test('agy-jsonl: an explicit null structured_output does not shadow the text answer', () => {
  const p = makeParser('agy-jsonl')
  const r = p.push(agyResult({ status: 'SUCCESS', response: '{"a":1}', structured_output: null })).at(-1)
  assert.deepEqual(r, { k: 'result', text: '{"a":1}', isError: false })
  assert.ok(!('structured' in r))
})

test('agy-jsonl: an empty SUCCESS response falls back to the streamed turn text', () => {
  const p = makeParser('agy-jsonl')
  p.push(agyStep({ step_type: 'agent_response', step_index: 2, text_delta: 'streamed answer' }))
  assert.equal(p.push(agyResult({ status: 'SUCCESS', response: '' })).at(-1).text, 'streamed answer')
})

test('agy-jsonl: a non-string top-level conversation_id never shadows a valid nested one', () => {
  const init = makeParser('agy-jsonl')
  assert.deepEqual(init.push({ event: 'init', conversation_id: 42, init: { conversation_id: 'conv-n1', model: 'm' } }), [{ k: 'session', id: 'conv-n1', model: 'm' }])
  const step = makeParser('agy-jsonl')
  assert.deepEqual(step.push({ event: 'step_update', conversation_id: null, step_update: { step_type: 'checkpoint', step_index: 1, conversation_id: 'conv-n2' } }), [{ k: 'session', id: 'conv-n2' }])
  const res = makeParser('agy-jsonl')
  assert.deepEqual(res.push({ event: 'result', conversation_id: '', result: { status: 'SUCCESS', response: 'x', conversation_id: 'conv-n3' } })[0], { k: 'session', id: 'conv-n3' })
})

test('agy-jsonl: an INTERRUPTED step is terminal — it closes the call as an error', () => {
  const p = makeParser('agy-jsonl', { idSeed: 't1' })
  p.push(agyStep({ step_type: 'tool', step_index: 4, state: 'ACTIVE', tool_name: 'run_command', tool_info: { parameters: { command: 'sleep 9' } } }))
  assert.deepEqual(p.push(agyStep({ step_type: 'tool', step_index: 4, state: 'INTERRUPTED', tool_name: 'run_command', tool_info: {} })),
    [{ k: 'tool-result', name: 'run_command', output: 'status INTERRUPTED', isError: true, toolUseId: 't1-step-4' }])
})
