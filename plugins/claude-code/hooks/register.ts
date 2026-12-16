import type { EngineInterface, Register } from 'claude-code'
import { cli } from './cli'

const COMMAND = [cli, 'hook', '--agent', 'claude-code', '--live']
const isEdit = (tool: string) => tool === 'Edit' || tool === 'Write'

type Edit = { tool: string; agentId?: string; json: string }

/** Tells the CLI that an edit will not be applied, so the editor closes it. */
function cancel($: EngineInterface, id: string, edit: Omit<Edit, 'json'>, file: string) {
  const message = { id, tool: edit.tool, agent_id: edit.agentId, cancel: file }
  void $.process
    .hookEnv()
    .then(env => $.process.run(COMMAND, { env, stdin: JSON.stringify(message) + '\n' }))
    .catch(() => {})
}

type Child = ReturnType<EngineInterface['process']['open']>

/** Closes the pipe of a response. The CLI then drops the edits that were cut short. */
async function close($: EngineInterface, children: Map<string | undefined, Child>, agent: string | undefined) {
  const child = children.get(agent)
  if (!child) return
  const started = await child.catch(() => undefined)
  if (started) await $.process.end({ token: started.token })
  if (children.get(agent) === child) children.delete(agent)
}

/** Passes Edit and Write arguments on to the Melopita CLI while the model writes
 * them. It only observes: every chunk goes on unchanged and nothing waits for
 * the CLI, so a missing or slow editor never holds up a response. */
export const register: Register = on => {
  /** Edits the model is writing or has written that have not run yet, by call id. */
  const waiting = new Map<string, Edit>()
  /** CLIs reading a response, by agent: undefined is the main conversation. */
  const children = new Map<string | undefined, Child>()

  on('turn.step', async function* ($, e, next) {
    const stream = next(e)
    const ids = new Map<number, string>()
    let child: Child | undefined
    let sent: Promise<unknown> = Promise.resolve()
    const send = (message: object) => {
      sent = sent
        .then(async () => {
          if (!child) {
            child = $.process.hookEnv().then(env => $.process.open({ argv: COMMAND, env }))
            children.set(e.agentId, child)
          }
          const { token } = await child
          await $.process.send({ token, text: JSON.stringify(message) + '\n' })
        })
        .catch(() => {})
    }
    try {
      for await (const chunk of stream) {
        if (chunk.kind === 'tool' && isEdit(chunk.name)) {
          ids.set(chunk.index, chunk.id)
          waiting.set(chunk.id, { tool: chunk.name, agentId: e.agentId, json: '' })
          send({ id: chunk.id, tool: chunk.name, agent_id: e.agentId })
        } else if (chunk.kind === 'input') {
          const id = ids.get(chunk.index)
          const edit = id === undefined ? undefined : waiting.get(id)
          if (edit) {
            edit.json += chunk.json
            send({ id, json: chunk.json })
          }
        }
        yield chunk
      }
    } finally {
      // After an interruption the engine refuses this: see turn.complete.
      void sent.then(() => child && close($, children, e.agentId)).catch(() => {})
    }
    return await stream.result
  })

  // A refused, failed or interrupted edit never reaches the editor's own hook.
  on('tool.call', { tool: ['Edit', 'Write'] }, async ($, e, next) => {
    let applied = false
    try {
      const ran = await next(e)
      applied = ran.deny === undefined && ran.isError !== true
      return ran
    } finally {
      if (e.tool_use_id !== undefined) {
        waiting.delete(e.tool_use_id)
        if (!applied) cancel($, e.tool_use_id, e, e.file_path)
      }
    }
  })

  on('turn.complete', async ($, e, next) => {
    await close($, children, e.agentId).catch(() => {})
    for (const [id, edit] of waiting) {
      if (edit.agentId !== e.agentId) continue
      waiting.delete(id)
      try {
        cancel($, id, edit, JSON.parse(edit.json).file_path)
      } catch {
        // The arguments never were a whole object: the CLI has dropped the edit.
      }
    }
    return next(e)
  })
}
