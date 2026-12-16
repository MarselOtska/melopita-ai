// Run with `claude plugin test plugins/claude-code`.
import { expect, test } from 'claude-code/testing'

const INPUT = ['{"file_path":"/a.ts",', '"content":"one\\n', 'two"}']
const STEP = { turnId: 't', index: 0, model: 'm', messageCount: 1 }

/** Stands for the engine: answers the process calls and records what the CLI gets. */
function engine(on: any, isMissing = false, interrupted = { now: false }) {
  const sent: any[] = []
  const read = (text: string) => text.trim().split('\n').map(line => JSON.parse(line))
  on('process.hookEnv', () => ({ value: { CLAUDE_CODE_SESSION_ID: 's' } }))
  on('process.open', () => {
    if (isMissing) throw new Error('ENOENT')
    return { value: { token: 'child' } }
  })
  on('process.send', (_: unknown, e: any) => {
    sent.push(...read(e.text))
    return { value: undefined }
  })
  on('process.end', () => {
    // As in a real interruption, calls made by the response itself no longer work.
    if (interrupted.now) throw new Error('aborted')
    sent.push('end')
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: any) => {
    sent.push(...read((e.init ?? e).stdin))
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  on('turn.step', async function* () {
    yield { kind: 'tool', index: 0, id: 'r1', name: 'Read' }
    yield { kind: 'input', index: 0, json: '{}' }
    yield { kind: 'tool', index: 1, id: 'w1', name: 'Write' }
    for (const json of INPUT) yield { kind: 'input', index: 1, json }
    yield { kind: 'stop', stopReason: 'tool_use', usage: null }
    return { turnId: STEP.turnId, index: STEP.index, answer: '', toolUses: [], stopReason: 'tool_use', usage: null }
  })
  return sent
}

async function step($: any) {
  const chunks: any[] = []
  for await (const chunk of $.turn.step(STEP)) chunks.push(chunk)
  await settled()
  return chunks
}
const settled = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

test('edits reach the CLI as they are written and the response is unchanged', async ($, on) => {
  const sent = engine(on)
  const chunks = await step($)
  expect(chunks.length).toBe(7)
  expect(sent).toEqual([
    { id: 'w1', tool: 'Write' },
    ...INPUT.map(json => ({ id: 'w1', json })),
    'end',
  ])
})

test('an interrupted response is closed when its turn ends', async ($, on) => {
  const interrupted = { now: true }
  const sent = engine(on, false, interrupted)
  on('turn.complete', () => ({ text: '' }))
  await step($)
  expect(sent.includes('end')).toBe(false)
  interrupted.now = false
  // A subagent that finishes meanwhile has its own pipe.
  await $.turn.complete({ turnId: 'u', agentId: 'a1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
  expect(sent.includes('end')).toBe(false)
  await $.turn.complete({ turnId: 't', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
  await settled()
  expect(sent.filter(m => m === 'end').length).toBe(1)
})

test('a response goes on when the CLI cannot start', async ($, on) => {
  engine(on, true)
  expect((await step($)).length).toBe(7)
})

test('an edit that fails or never runs is cancelled', async ($, on) => {
  const sent = engine(on)
  on('tool.call', () => ({ result: {}, text: 'no match', isError: true }))
  on('turn.complete', () => ({ text: '' }))
  await step($)
  sent.length = 0
  const ran = await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/a.ts', content: 'one' })
  expect(ran.isError).toBe(true)
  await settled()
  expect(sent).toEqual([{ id: 'w1', tool: 'Write', cancel: '/a.ts' }])

  await step($)
  sent.length = 0
  await $.turn.complete({ turnId: 't', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
  await settled()
  expect(sent).toEqual([{ id: 'w1', tool: 'Write', cancel: '/a.ts' }])
})

test('an applied edit is not cancelled', async ($, on) => {
  const sent = engine(on)
  on('tool.call', () => ({ result: {}, text: 'done' }))
  on('turn.complete', () => ({ text: '' }))
  await step($)
  sent.length = 0
  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/a.ts', content: 'one' })
  await $.turn.complete({ turnId: 't', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' })
  await settled()
  expect(sent).toEqual([])
})
