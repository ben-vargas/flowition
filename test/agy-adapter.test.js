// agy (Antigravity CLI) adapter: argv construction, stream-json stdin delivery
// (never -p/--print, never argv), keepOpen live steering, --conversation resume,
// native --json-schema alongside the stream-json formats, system preamble on
// fresh turns only, bin override, and the effort map (omitted → no flag).
import test from 'node:test'
import assert from 'node:assert/strict'
import { getAdapter, listAdapters } from '../src/adapters/index.js'
import { schemaInstruction } from '../src/schema.js'

const agy = getAdapter('agy')
const BASE = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions']
const msg = (text) => JSON.stringify({ event: 'user', message: { content: text } }) + '\n'

test('agy is registered alongside the other adapters', () => {
  assert.ok(listAdapters().includes('agy'))
  assert.equal(agy.name, 'agy')
  assert.equal(agy.protocol, 'agy-jsonl')
})

test('agy fresh turn: stream-json in/out, permissions skipped, prompt as a stdin user event, stdin kept open', () => {
  const b = agy.build({
    spec: { model: 'gemini-4-carbon', effort: 'high' },
    prompt: 'do the thing', mode: 'fresh', sessionId: null,
  })
  assert.deepEqual(b.argv, [...BASE, '--model', 'gemini-4-carbon', '--effort', 'high'])
  assert.equal(b.stdin, msg('do the thing'))
  assert.deepEqual(JSON.parse(b.stdin), { event: 'user', message: { content: 'do the thing' } })
  assert.equal(b.keepOpen, true)
  assert.deepEqual(b.tempFiles, [])

  // no options → base flags only (no --model, no --effort)
  const bare = agy.build({ spec: {}, prompt: 'x', mode: 'fresh', sessionId: null })
  assert.deepEqual(bare.argv, BASE)
})

test('agy never passes -p/--print/--cwd and never puts the prompt on argv', () => {
  const b = agy.build({
    spec: { model: 'gemini-4-carbon', effort: 'low', system: 'be terse', cwd: 'packages/app', schema: { type: 'object' } },
    prompt: 'secret prompt text', mode: 'fresh', sessionId: null,
  })
  // in --input-format stream-json the prompt comes ONLY from stdin, and -p
  // greedily consumes the next flag as prompt text
  assert.ok(!b.argv.includes('-p'))
  assert.ok(!b.argv.includes('--print'))
  // AgentJob already spawn()s with cwd: spec.cwd
  assert.ok(!b.argv.includes('--cwd'))
  assert.ok(!b.argv.includes('packages/app'))
  for (const a of b.argv) {
    assert.ok(!a.includes('secret prompt text'), a)
    assert.ok(!a.includes('be terse'), a) // system rides the stdin preamble, not a flag
  }
  assert.match(JSON.parse(b.stdin).message.content, /secret prompt text/)
})

test('agy resume turn: --conversation <sid>, no system preamble repeated', () => {
  const sid = '7f0c2d4e-1a2b-4c3d-9e8f-0123456789ab'
  const b = agy.build({
    spec: { model: 'gemini-4-carbon', system: 'be terse' },
    prompt: 'follow up', mode: 'resume', sessionId: sid,
  })
  assert.deepEqual(b.argv, [...BASE, '--conversation', sid, '--model', 'gemini-4-carbon'])
  assert.equal(b.stdin, msg('follow up'))
  assert.equal(b.keepOpen, true)
  // a fresh turn never carries --conversation
  assert.ok(!agy.build({ spec: {}, prompt: 'x', mode: 'fresh', sessionId: null }).argv.includes('--conversation'))
})

test('agy prepends spec.system as a delimited preamble on fresh turns only', () => {
  const spec = { system: 'be terse' }
  const content = (b) => JSON.parse(b.stdin).message.content
  assert.equal(content(agy.build({ spec, prompt: 'hi', mode: 'fresh', sessionId: null })),
    '[system instructions]\nbe terse\n[task]\nhi')
  // the resumed conversation already carries it — never repeat it
  assert.equal(content(agy.build({ spec, prompt: 'hi', mode: 'resume', sessionId: 's1' })), 'hi')
  assert.equal(content(agy.build({ spec: {}, prompt: 'hi', mode: 'fresh', sessionId: null })), 'hi')
  // there is no system-prompt flag of any spelling
  const b = agy.build({ spec, prompt: 'hi', mode: 'fresh', sessionId: null })
  assert.ok(!b.argv.some((a) => /system/.test(a)))
})

test('agy schema turn: native --json-schema coexists with the stream-json formats', () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
  const b = agy.build({ spec: { schema }, prompt: 'x', mode: 'fresh', sessionId: null })
  assert.deepEqual(b.argv, [...BASE, '--json-schema', JSON.stringify(schema)])
  assert.equal(b.argv[b.argv.indexOf('--output-format') + 1], 'stream-json')
  assert.equal(b.argv[b.argv.indexOf('--input-format') + 1], 'stream-json')
  // native schema: the prompt is NOT augmented with a schema instruction
  assert.equal(JSON.parse(b.stdin).message.content, 'x')
  // resume keeps the schema flag (schema-corrective turns)
  const r = agy.build({ spec: { schema }, prompt: 'fix', mode: 'resume', sessionId: 's1' })
  assert.deepEqual(r.argv, [...BASE, '--conversation', 's1', '--json-schema', JSON.stringify(schema)])
})

test('agy caps: live steer, resume, native schema, provider session ids, model pass-through', () => {
  assert.deepEqual(agy.caps, { steer: 'live', resume: true, schema: 'native', selfSession: false, acceptsModel: true })
  assert.equal(agy.validateSpec, undefined)
})

test('agy live steer: same user event shape, framed so the steer turn produces the full updated answer', () => {
  // agy runs a steer as its OWN turn whose reply becomes the agent's final
  // result — a bare "steer me" invites a one-line acknowledgement
  const framed = 'Message from the orchestrator while you were working:\n- steer me\nIncorporate it and provide your updated final answer.'
  assert.equal(agy.userMessage('steer me'), JSON.stringify({ event: 'user', message: { content: framed } }))
  // a native (object-root) schema needs no contract — --json-schema covers the turn
  assert.equal(JSON.parse(agy.userMessage('steer me', { schema: { type: 'object' } })).message.content, framed)
  // a prompt-contract schema re-states the contract, since the steer's reply is the final answer
  const arr = { type: 'array', items: { type: 'string' } }
  assert.equal(JSON.parse(agy.userMessage('steer me', { schema: arr })).message.content, framed + schemaInstruction(arr))
  // build() still sends the initial prompt unframed
  assert.equal(JSON.parse(agy.build({ spec: {}, prompt: 'plain', mode: 'fresh', sessionId: null }).stdin).message.content, 'plain')
})

test('agy --json-schema only for a root object schema; every other root falls back to the prompt contract', () => {
  // verified against agy 1.5.22: only root type "object" is accepted (anyOf
  // UNDER an object root is fine); anything else hard-exits 1
  const native = [
    { type: 'object' },
    { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
    { type: 'object', anyOf: [{ required: ['a'] }, { required: ['b'] }] },
  ]
  for (const schema of native) {
    assert.equal(agy.supportsNativeSchema(schema), true, JSON.stringify(schema))
    const b = agy.build({ spec: { schema }, prompt: 'x', mode: 'fresh', sessionId: null })
    assert.deepEqual(b.argv, [...BASE, '--json-schema', JSON.stringify(schema)])
  }
  const fallback = [
    { type: 'array', items: { type: 'string' } },
    { type: 'string' },
    { type: 'boolean' },
    { type: ['object', 'null'] },
    { anyOf: [{ type: 'object' }, { type: 'array' }] },
    { properties: { a: { type: 'string' } } },
    {},
  ]
  for (const schema of fallback) {
    assert.equal(agy.supportsNativeSchema(schema), false, JSON.stringify(schema))
    const b = agy.build({ spec: { schema }, prompt: 'x', mode: 'fresh', sessionId: null })
    assert.ok(!b.argv.includes('--json-schema'), JSON.stringify(schema))
    // resume (schema-corrective turn) omits it too
    assert.ok(!agy.build({ spec: { schema }, prompt: 'x', mode: 'resume', sessionId: 's1' }).argv.includes('--json-schema'))
  }
  for (const junk of [null, undefined, [], 'object']) assert.equal(agy.supportsNativeSchema(junk), false)
})

test('FLOWITION_AGY_BIN overrides the agy executable', () => {
  const prior = process.env.FLOWITION_AGY_BIN
  delete process.env.FLOWITION_AGY_BIN
  try {
    assert.equal(agy.bin(), 'agy')
    process.env.FLOWITION_AGY_BIN = '/opt/agy'
    assert.equal(agy.bin(), '/opt/agy')
  } finally {
    if (prior === undefined) delete process.env.FLOWITION_AGY_BIN
    else process.env.FLOWITION_AGY_BIN = prior
  }
})

test('agy maps the portable effort vocabulary onto --effort; omitted effort passes no flag', () => {
  // agy --effort accepts low|medium|high|xhigh|max natively; none/minimal
  // collapse to the lowest accepted rung
  assert.deepEqual(
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((e) => agy.mapEffort(e)),
    ['low', 'low', 'low', 'medium', 'high', 'xhigh', 'max'],
  )
  const effortOf = (spec) => {
    const b = agy.build({ spec, prompt: 'x', mode: 'fresh', sessionId: null })
    const i = b.argv.indexOf('--effort')
    return i === -1 ? undefined : b.argv[i + 1]
  }
  assert.equal(effortOf({ effort: 'none' }), 'low')
  assert.equal(effortOf({ effort: 'max' }), 'max')
  assert.equal(effortOf({ effort: 'xhigh' }), 'xhigh')
  // omitted: NO --effort at all — a default would break fixed-effort models
  // (gemini-pro-orchestrator-neon) and override effort-suffixed slugs
  assert.equal(effortOf({}), undefined)
  assert.equal(effortOf({ model: 'gemini-pro-orchestrator-neon' }), undefined)
  assert.equal(effortOf({ model: 'gemini-4-carbon-low' }), undefined)
})

test('agy suppresses --effort for an effort-suffixed model slug even when spec.effort is set', () => {
  // agy 1.5.22 rejects `--model gemini-4-carbon-low --effort high` as a conflict
  const b = agy.build({ spec: { model: 'gemini-4-carbon-low', effort: 'high' }, prompt: 'x', mode: 'fresh', sessionId: null })
  assert.deepEqual(b.argv, [...BASE, '--model', 'gemini-4-carbon-low'])
  for (const model of ['gemini-4-carbon-medium', 'gemini-4-carbon-HIGH', 'x-xhigh', 'x-max']) {
    assert.ok(!agy.build({ spec: { model, effort: 'low' }, prompt: 'x', mode: 'fresh', sessionId: null }).argv.includes('--effort'), model)
  }
  // a base slug (or a fixed-effort model whose name merely contains a rung) keeps it
  for (const model of ['gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'gemini-lowkey']) {
    const argv = agy.build({ spec: { model, effort: 'max' }, prompt: 'x', mode: 'fresh', sessionId: null }).argv
    assert.equal(argv[argv.indexOf('--effort') + 1], 'max', model)
  }
})

test('agy passes both full and base model slugs through untouched', () => {
  for (const model of ['gemini-4-carbon-low', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon']) {
    const b = agy.build({ spec: { model }, prompt: 'x', mode: 'fresh', sessionId: null })
    assert.deepEqual(b.argv, [...BASE, '--model', model])
  }
})
