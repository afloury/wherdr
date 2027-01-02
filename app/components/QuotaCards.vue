<script setup lang="ts">
import { type QuotaRow, quotaDailyBudget, quotaKnown, quotaPeriodDays, quotaPeriodPassed, quotaShown, resetText } from '~/utils/quotas'

const props = defineProps<{ rows: QuotaRow[], now: number, limitedLabel: (q: QuotaRow['q']) => string }>()

const tip = ref<{ key: string, part: 'time' | 'usage' | 'both' } | null>(null)

function hover(event: PointerEvent, key: string, time: number) {
  if (event.pointerType === 'touch') return
  const bar = (event.currentTarget as HTMLElement).getBoundingClientRect()
  // The whole track answers for usage. Inside the box, reserve its outer
  // bands for time alone and show both readings along the middle line.
  const inBox = time > 0 && event.clientX - bar.left <= Math.max(10, bar.width * time / 100)
  const onLine = Math.abs(event.clientY - (bar.top + bar.height / 2)) <= 4
  const part = !inBox ? 'usage' : onLine ? 'both' : 'time'
  if (tip.value?.key !== key || tip.value.part !== part) tip.value = { key, part }
}

const cards = computed(() => {
  const { now, rows } = props
  const display = quotaDisplay.value
  const result = []
  for (const { key, agent, q } of rows) {
    if (q.limited) {
      result.push({ key, agent, limit: props.limitedLabel(q) })
      continue
    }
    const w = q.week ?? q.month
    if (!w) continue
    const unknown = !quotaKnown(q, now)
    const daily = quotaDailyBudget(w, q.at, now)
    const total = unknown ? null : quotaShown(w, now, display)
    const period = q.week ? 'week' : 'month'
    const passed = quotaPeriodPassed(w, now, period)
    const quota = total === null ? t('Quota unknown') : tl(`${total}% ${display}`)
    result.push({
      key, agent, total,
      timeTip: passed === null ? '' : tl(`${Math.round(passed)}% through ${quotaPeriodDays(w, period)} days`),
      usageTip: total === null ? t('Usage is not known') : quota,
      time: passed === null ? 0 : display === 'used' ? passed : 100 - passed,
      barLabel: passed === null ? quota : tl(`${quota}, ${Math.round(passed)}% of the ${period} has passed`),
      reset: resetText(w, now, language, 'card') || '?',
      budget: daily === null ? t('?/day') : daily > 0 && daily < 1 ? t('<1%/day remaining') : tl(`${daily}%/day remaining`),
    })
  }
  return result
})
</script>

<template>
  <section v-if="cards.length" class="quotas quota-cards" :aria-label="t(quotaDisplay === 'used' ? 'Used quotas' : 'Remaining quotas')">
    <div v-for="card in cards" :key="card.key" class="quota quota-card" :class="{ unknown: !('limit' in card) && card.total === null }" role="group" :aria-label="card.agent === 'glm' ? t('Z.AI/GLM') : kindLabel(card.agent)">
      <div v-if="'limit' in card" class="quota-budget">
        <AgentAvatar :agent="card.agent" />
        <span>{{ card.limit }}</span>
      </div>
      <template v-else>
        <div class="quota-top">
          <span v-if="card.agent === 'glm'" class="avatar" aria-hidden="true">Z</span>
          <AgentAvatar v-else :agent="card.agent" />
          <b v-if="card.total !== null">{{ card.total }}<small>% {{ t(quotaDisplay) }}</small></b>
          <b v-else>?</b>
        </div>
        <div class="quota-reset"><UIcon name="i-lucide-rotate-cw" />{{ card.reset }}</div>
        <div class="quota-budget">
          <UTooltip
            :open="tip?.key === card.key"
            :text="!card.timeTip || tip?.part === 'usage' ? card.usageTip : tip?.part === 'time' ? card.timeTip : `${card.timeTip}\n${card.usageTip}`"
            :content="{ sideOffset: 13 }"
            :ui="{ content: 'h-auto', text: 'whitespace-pre-line' }"
            disable-closing-trigger disable-hoverable-content
            @update:open="open => { if (!open && tip?.key === card.key) tip = null }"
          >
            <div
              class="quota-period" role="img" tabindex="0" :aria-label="card.barLabel" :style="{ '--time': `${card.time}%` }"
              @pointermove="hover($event, card.key, card.time)"
              @focus="tip = { key: card.key, part: 'both' }"
              @click="tip = { key: card.key, part: 'both' }"
            >
              <div class="quota-bar"><i v-if="card.total !== null" :style="{ width: `${card.total}%` }" /></div>
            </div>
          </UTooltip>
          <span>{{ card.budget }}</span>
        </div>
      </template>
    </div>
  </section>
</template>
