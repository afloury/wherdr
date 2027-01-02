// The running agents of tasks (GET /api/pm/agents), by herdr-core address:
// their sidebar row, conversation header and search result name the task.
import type { TaskAgent } from '#shared/pm/taskAgents'
import { homePaneState, homeTaskAgent } from '~/utils/homeGrouping'
import type { Pane } from '#shared/types'
import { saveHomeSection } from '~/utils/offlineCache'
import { taskAgentTitle } from '~/utils/taskAgentRow'

export const taskAgents = ref<Record<string, TaskAgent>>({})
// The rows' durations follow this clock, moved on with each read.
export const taskAgentsNow = ref(Date.now())
// An unchanged answer leaves the rows as they are.
export function loadTaskAgents() {
  return homeRead<Record<string, TaskAgent>>('agents', '/api/pm/agents', (v) => {
    const next = v && typeof v === 'object' && !Array.isArray(v) ? v : {}
    if (JSON.stringify(next) !== JSON.stringify(taskAgents.value)) taskAgents.value = next
    saveHomeSection('agents', next)
  })
    .finally(() => { taskAgentsNow.value = Date.now() })
}

// By its address, else by its task and role labels (a re-attached or resumed terminal).
export const taskAgentOf = (p?: Pane | null) => homeTaskAgent(p, taskAgents.value)
export const homeAgentState = (p: Pane, individual: boolean) =>
  homePaneState(p, individual && showWaiting.value && !paneStale(p) && !offlineView.value ? taskAgentOf(p) : undefined)
// The pane's task title (without its key when a badge shows it), '' for a renamed pane or one that is no task's.
export const paneTaskTitle = (p?: Pane | null, withKey = true) => (p ? taskAgentTitle(p, taskAgentOf(p), withKey) : '')

// While the list is on screen: read now, then every 30 s while the page shows.
export function useTaskAgentsLoader() {
  let timer: ReturnType<typeof setInterval> | undefined
  onMounted(() => { loadTaskAgents(); timer = setInterval(() => { if (!document.hidden) loadTaskAgents() }, 30_000) })
  onBeforeUnmount(() => clearInterval(timer))
}
