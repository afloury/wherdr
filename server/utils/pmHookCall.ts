// A call to a project's inbound webhook (POST /api/pm/hook). The bearer token
// alone picks the project and the kind (pmHooks.ts byToken, constant-time); the
// body must match its kind's schema (shared/pm/hooks.ts). message: a wake of the
// project's coordinator; task: a task the engine starts like any other, unless
// the light check sets it aside for the user. Every call with a valid token is in
// the project's log (outcome, why refused or set aside), never the token.
import { randomUUID } from 'node:crypto'
import { HOOK_LIMITS, hookFramed, hookPayload, manualMergeOn, setAsideWhy, type Hook } from '../../shared/pm/hooks'
import type { Wake } from '../../shared/pm/wakes'
import { minuteStamp } from '../../shared/pm/automations'
import { coordinatorKey } from '../../shared/pm/workspace'
import type { PmStore } from './pmStore'

export interface HookCallDeps {
  store: PmStore
  byToken: (token: string) => Promise<Hook | null>
  // The user told of a task set aside (a push).
  notify?: (title: string, body: string, project: string) => Promise<unknown>
}
export interface HookAnswer { status: number, body: Record<string, unknown> }

// Per hook: its calls in the last minute, and when each kind of refusal was last logged.
const recent = new Map<string, number[]>()
const refusalLogged = new Map<string, number>()
export const resetHookRates = () => { recent.clear(); refusalLogged.clear() }
function overRate(id: string, now: number) {
  const calls = (recent.get(id) ?? []).filter(t => now - t < 60_000)
  const over = calls.length >= HOOK_LIMITS.perMinute
  recent.set(id, over ? calls : [...calls, now])
  return over
}

export const SET_ASIDE_WAIT = (why: string) => `Set aside by the webhook check: ${why}. Read it; start it from its card if it is legitimate, or remove it.`

// body: the raw body, or null when over HOOK_LIMITS.body.
export async function hookCall(deps: HookCallDeps, authorization: string | undefined, body: Buffer | null, now = Date.now()): Promise<HookAnswer> {
  const { store } = deps
  const token = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? '')?.[1]
  const hook = token ? await deps.byToken(token) : null
  // Missing, malformed, wrong, revoked, or its project gone: one answer for all.
  if (!hook) return { status: 401, body: { error: 'Missing or invalid webhook token', code: 'unauthorized' } }
  const by = `webhook ${hook.name}`
  const log = (text: string, task?: string) => store.logProject(hook.project, { by, text, ...(task ? { task } : {}) })
  const refuse = async (status: number, code: string, error: string) => {
    // Logged once a minute per code: a flood of refused calls cannot push the
    // hook's earlier calls out of the log (it keeps the last 500 entries).
    const key = `${hook.id} ${code}`
    if (now - (refusalLogged.get(key) ?? -Infinity) >= 60_000) { refusalLogged.set(key, now); await log(`refused (${status}): ${error}`) }
    return { status, body: { error, code } }
  }
  if (overRate(hook.id, now)) return refuse(429, 'rate_limited', `At most ${HOOK_LIMITS.perMinute} calls a minute`)
  if (!body) return refuse(413, 'too_large', `The body is over ${HOOK_LIMITS.body / 1024} KB`)
  let json: unknown
  try { json = JSON.parse(body.toString('utf8')) } catch { return refuse(400, 'bad_json', 'Invalid JSON') }
  const pay = hookPayload(hook.kind, json)
  if ('error' in pay) return refuse(400, 'bad_input', pay.error)

  // The frame is never cut: a framed payload over the store's cap is refused, never truncated.
  const framed = (text: string) => { const f = hookFramed(hook.name, text); return f.length > HOOK_LIMITS.framed ? null : f }
  const tooLong = () => refuse(413, 'too_large', `Once framed for agents (each line quoted), the payload is over ${HOOK_LIMITS.framed} characters: send fewer lines`)

  if (pay.kind === 'message') {
    const reason = framed(pay.text)
    if (!reason) return tooLong()
    // A member's: its workspace's coordinator. Delivered as a wake once it is idle, its autopilot on or not.
    const key = coordinatorKey(hook.project, await store.projects()), c = await store.coordinator(key)
    // Each call its own wake, never merged into a pending one: two calls at once, or a
    // delivery saving the pending wake meanwhile, can then never drop a message.
    const w: Wake = { id: randomUUID().replace(/-/g, '').slice(0, 8), coordinator: key, kind: 'webhook', about: hook.name, reasons: [reason], createdAt: now, tries: 0 }
    await store.saveWakes([w])
    await log(`message for the coordinator, wake ${w.id}${c?.terminal ? '' : ': the coordinator is not running, the wake waits for it up to an hour'}`)
    return { status: 202, body: { ok: true, wake: w.id, ...(c?.terminal ? {} : { coordinator: 'not running' }) } }
  }

  const types = Object.keys((await store.workflow(hook.project))?.taskTypes ?? {})
  if (!types.length) return refuse(409, 'no_workflow', 'The project has no workflow')
  if (pay.type && !types.includes(pay.type)) return refuse(400, 'bad_input', `type: one of ${types.join(', ')}`)
  const why = setAsideWhy(pay)
  // Everything the service sent, its title too, reaches agents only inside the frame: the
  // task's own title is the webhook's name and the time, as an automation's.
  const description = framed([`Title: ${pay.title}`, '', pay.description, ...(pay.source ? ['', `Source: ${pay.source}`] : [])].join('\n'))
  if (!description) return tooLong()
  const mark = { id: hook.id, name: hook.name, ...(manualMergeOn(hook) ? { manualMerge: true as const } : {}), ...(why ? { setAside: why } : {}) }
  // Its marks, its hold or set-aside in the task's first write: never startable without them.
  // Not set aside: held for the engine's start (pmMechanic.ts startHeld), within the autopilot's limits and pace.
  const task = await store.addTask({ project: hook.project, title: `${hook.name} · ${minuteStamp(now)}`, description, type: pay.type ?? types[0], addedBy: by }, {
    origin: 'webhook', hook: mark, ...(why ? { state: 'waiting', waiting: SET_ASIDE_WAIT(why) } : { held: 'Waits for the engine to start it' }),
    log: [{ at: now, by, text: why ? `added, set aside: ${why}` : 'added; the engine starts it' }],
  })
  await log(why ? `added ${task.id}, set aside: ${why}` : `added ${task.id}`, task.id)
  if (why) await deps.notify?.(`${task.id} set aside`, `${task.title}: ${why}`, hook.project).catch(() => {})
  return { status: 202, body: { ok: true, task: task.id, ...(why ? { setAside: why } : {}) } }
}
