<script lang="ts">
import type { Pane, Subagent } from '#shared/types'
import { showSubagents } from '~/composables/useSubagents'

type Group = { pane: Pane, items: Map<string, Subagent>, count: number | null }

// Shared by the task total, role lines and usage rows. The cards themselves may be cached.
const liveGroups = computed(() => {
  const groups = new Map<string, Group>()
  if (!showSubagents.value || !herdrState.value.ok || cachedAt.value !== null) return groups
  for (const pane of herdrState.value.panes) {
    const agents = pane.subagents
    if (agents === undefined || agents?.length === 0 || pane.lostToRestart || paneStale(pane)) continue
    const items = new Map<string, Subagent>()
    for (const agent of agents ?? []) items.set(agent.id, agent)
    let count = 0
    for (const agent of items.values()) if (agent.running) count++
    if (count || agents === null) groups.set(pane.id, { pane, items, count: agents === null ? null : count })
  }
  return groups
})

function groupsFor(panes: Pane[]) {
  const live = liveGroups.value
  const groups = new Set<Group>()
  for (const pane of panes) {
    const group = live.get(pane.id)
    if (group) groups.add(group)
  }
  return groups
}

function total(groups: Set<Group>) {
  let count = 0
  for (const group of groups) {
    if (group.count === null) return tl('not available')
    count += group.count
  }
  return count > 1 ? count : 0
}

// A task can contribute a pair split across roles, but separate singleton
// cards and cards with an unknown total never contribute to a heading.
function headingGroups(rows: Pane[][]) {
  const groups = new Set<Group>()
  const live = liveGroups.value
  if (!live.size) return groups
  for (const row of rows) {
    if (row.length === 1) {
      const group = live.get(row[0]!.id)
      if (group && group.count !== null && group.count > 1) groups.add(group)
      continue
    }
    const card = groupsFor(row)
    const count = total(card)
    if (typeof count === 'number' && count) for (const group of card) groups.add(group)
  }
  return groups
}

// Keep only running branches. Walk up first so even a child reported before its
// parent appears beneath it. A repeated edge never adds a second row.
function branchRows(items: Map<string, Subagent>) {
  const children = new Map<string | undefined, Subagent[]>()
  const included = new Set<string>()
  for (const agent of items.values()) {
    if (!agent.running) continue
    let node: Subagent | undefined = agent
    while (node && !included.has(node.id)) {
      included.add(node.id)
      const parent: Subagent | undefined = node.parentId ? items.get(node.parentId) : undefined
      const siblings = children.get(parent?.id)
      if (siblings) siblings.push(node)
      else children.set(parent?.id, [node])
      node = parent
    }
  }
  const rows: { agent: Subagent, depth: number }[] = []
  function visit(agent: Subagent, depth: number) {
    if (!included.delete(agent.id)) return
    rows.push({ agent, depth })
    for (const child of children.get(agent.id) ?? []) visit(child, depth + 1)
  }
  for (const root of children.get(undefined) ?? []) visit(root, 0)
  // A cycle has no root; still show the reported work exactly once.
  for (const id of included) visit(items.get(id)!, 0)
  return rows
}
</script>

<script setup lang="ts">
defineOptions({ inheritAttrs: false })
const props = defineProps<{ panes?: Pane[], title: string, groupedPanes?: Pane[], headingRows?: Pane[][] }>()
const open = ref(false)
const groups = computed(() => props.headingRows ? headingGroups(props.headingRows) : groupsFor(props.panes ?? []))
const count = computed(() => total(groups.value))
const label = computed(() => typeof count.value === 'string' ? tl(`${props.title} · Sub-agents not available`)
  : tl(`${props.title} · ${count.value} running sub-agents`))
const sheetGroups = computed(() => props.groupedPanes ? groupsFor(props.groupedPanes) : groups.value)
const sheetCount = computed(() => props.groupedPanes ? total(sheetGroups.value) : count.value)
const sections = computed(() => Array.from(sheetGroups.value, ({ pane, items, count }) => ({
  id: pane.id,
  name: pane.coordinator ? tl('Coordinator') : tl(taskAgentOf(pane)?.role || pane.role || pane.label || pane.name || kindLabel(pane.agent)),
  unavailable: count === null,
  rows: branchRows(items),
})))
const now = ref(0)
watch(() => open.value && sections.value.some(s => s.rows.some(({ agent }) => agent.running && agent.startedAt > 0)), (ticking, _, cleanup) => {
  if (!ticking) return
  now.value = Date.now()
  const timer = setInterval(() => { now.value = Date.now() }, 1000)
  cleanup(() => clearInterval(timer))
})
watch(() => open.value && !sheetCount.value, (hidden) => { if (hidden) open.value = false })
function duration(startedAt: number) {
  const s = Math.max(0, Math.floor((now.value - startedAt) / 1000))
  return s < 60 ? tl(`${s}s`) : tl(`${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`)
}
</script>

<template>
  <span
    v-if="count" v-bind="$attrs" role="button" tabindex="0" class="subagent-count" data-testid="subagent-count"
    aria-haspopup="dialog" :aria-expanded="open" :aria-label="label"
    @pointerdown.stop @contextmenu.stop.prevent @click.stop.prevent="open = true"
    @keydown.enter.stop.prevent="open = true" @keydown.space.stop.prevent="open = true"
  >[{{ count }}]</span>
  <AppSheet v-if="open && sheetCount" v-model:open="open" top :title="tl(`${title} · Sub-agents [${sheetCount}]`)">
    <section v-for="section in sections" :key="section.id" class="subagent-group">
      <h3>{{ section.name }}</h3>
      <p v-if="section.unavailable">{{ tl('Sub-agents not available') }}</p>
      <div
        v-for="{ agent, depth } in section.rows" :key="agent.id" class="subagent-row" :class="{ nested: depth }"
        :style="{ marginInlineStart: `min(${depth * 24}px, 35%)` }"
      >
        <div>
          <strong>{{ agent.name }}</strong>
          <small v-if="agent.model">{{ agent.model }}</small>
          <small v-if="!agent.running">{{ tl('Not running') }}</small>
          <time v-else-if="agent.startedAt > 0">{{ duration(agent.startedAt) }}</time>
        </div>
        <p v-if="agent.running && agent.activity">{{ agent.activity }}</p>
      </div>
    </section>
  </AppSheet>
</template>

<style scoped>
.subagent-count { position: relative; display: inline; flex: none; font: 600 11px/1 var(--mono); letter-spacing: 0; white-space: nowrap; cursor: pointer; vertical-align: baseline; }
.subagent-count::after { content: ''; position: absolute; width: max(100%, 44px); height: 44px; left: 50%; top: 50%; transform: translate(-50%, -50%); }
.subagent-group { text-align: left; color: var(--text); overflow-wrap: anywhere; }
.subagent-group + .subagent-group { margin-top: 16px; }
.subagent-group h3 { color: var(--muted); text-transform: uppercase; font: 600 11px/1.5 var(--mono); letter-spacing: .1em; padding-block: 5px; }
.subagent-row { position: relative; padding: 9px 0; border-top: 1px solid var(--line-soft); }
.subagent-row div { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; }
.subagent-row strong { font: 600 14px/1.4 var(--sans); }
.subagent-row small, .subagent-row time { color: var(--muted); font: 12px/1.4 var(--mono); }
.subagent-row time { margin-left: auto; }
.subagent-group p { color: var(--text-2); font: 14px/1.4 var(--sans); margin: 2px 0 0; }
.nested::before { content: ''; position: absolute; left: -19px; top: -3px; height: 23px; width: 12px; border: solid var(--muted); border-width: 0 0 1px 1px; }
</style>
