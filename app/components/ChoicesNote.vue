<script setup lang="ts">
// The optional comment of a `choices` line's buttons (utils/markdown.ts),
// mounted by ChatMarkdown at their end: "Add a comment" opens a field, and the
// option clicked next goes with it in one message (`Note: …`, utils/
// questionsCard.ts), read here by the view (ChatView, ReviewQuestion) from the
// field (`.w-note-input`). Without a comment, a click still sends at once.
// Hidden once the buttons are answered (`.w-choices.done`).
const open = ref(false)
const field = ref<HTMLInputElement | null>(null)
async function show() {
  open.value = true
  await nextTick()
  field.value?.focus()
}
</script>

<template>
  <input v-if="open" ref="field" class="w-note-input" maxlength="1000" :placeholder="tl('Comment, sent with the option you pick')"
    :aria-label="tl('Add a comment')" data-testid="choices-note" @keydown.enter.prevent>
  <button v-else type="button" class="w-note-toggle" data-testid="choices-note-open" @click.stop="show">
    <UIcon name="i-lucide-message-square-plus" aria-hidden="true" />{{ tl('Add a comment') }}
  </button>
</template>
