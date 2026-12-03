<script setup lang="ts">
import { useDialogLabel } from '~/composables/useDialogLabel';
import { useConfirmState } from '~/composables/useConfirm';

const { pending, settle } = useConfirmState();
const { titleId, content: dialogContent } = useDialogLabel();

// Closing the modal any other way (Escape, overlay click) counts as "cancel".
const open = computed({
  get: () => pending.value !== null,
  set: (value: boolean) => {
    if (!value) settle(false);
  },
});

// Keep the last request's text while the close animation runs.
const shown = ref(pending.value);
watch(pending, (value) => {
  if (value) shown.value = value;
});
</script>

<template>
  <!-- Confirms are mostly asked from inside another modal (discard changes,
       remove password, …). Modals have no z-index and stack in DOM order, and a
       portal keeps the place where it was first mounted — this one, mounted in
       app.vue at startup, would sit beneath every modal mounted later, with
       that modal's overlay swallowing the clicks. -->
  <UModal v-model:open="open" :content="dialogContent" :ui="{ overlay: 'z-[60]', content: 'max-w-md z-[60]' }">
    <template #content>
      <div class="p-5 space-y-4" data-testid="confirm-dialog">
        <div class="flex items-start gap-3">
          <UIcon
            :name="shown?.icon ?? (shown?.color === 'primary' || shown?.color === 'neutral' ? 'i-lucide-circle-help' : 'i-lucide-triangle-alert')"
            class="size-5 mt-0.5 shrink-0"
            :class="shown?.color === 'primary' || shown?.color === 'neutral' ? 'text-primary' : shown?.color === 'warning' ? 'text-warning' : 'text-error'"
          />
          <div class="min-w-0 space-y-1">
            <h2 :id="titleId" class="text-base font-semibold text-highlighted">{{ shown?.title }}</h2>
            <p v-if="shown?.description" class="text-sm text-muted whitespace-pre-line">{{ shown.description }}</p>
          </div>
        </div>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="settle(false)">
            {{ shown?.cancelLabel ?? 'Cancel' }}
          </UButton>
          <UButton :color="shown?.color ?? 'error'" autofocus @click="settle(true)">
            {{ shown?.confirmLabel ?? 'Confirm' }}
          </UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
