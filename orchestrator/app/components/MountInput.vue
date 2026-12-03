<script setup lang="ts">
import type { MountConfig } from '~/types';

const props = defineProps<{
  modelValue: MountConfig;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: MountConfig];
  remove: [];
}>();

function update(field: keyof MountConfig, value: string | boolean) {
  emit('update:modelValue', { ...props.modelValue, [field]: value });
}
</script>

<template>
  <!-- Wraps on narrow screens instead of squeezing the two paths. -->
  <div class="flex flex-wrap sm:flex-nowrap gap-2 items-center">
    <UInput
      :model-value="modelValue.source"
      placeholder="/host/path"
      aria-label="Host path"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      size="sm"
      class="flex-1 min-w-[8rem] font-mono"
      @update:model-value="update('source', $event)"
    />
    <UIcon name="i-lucide-arrow-right" class="size-3.5 text-dimmed shrink-0" aria-hidden="true" />
    <UInput
      :model-value="modelValue.target"
      placeholder="/container/path"
      aria-label="Container path"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      size="sm"
      class="flex-1 min-w-[8rem] font-mono"
      @update:model-value="update('target', $event)"
    />
    <UCheckbox
      :model-value="modelValue.readOnly || false"
      label="Read-only"
      size="sm"
      class="shrink-0"
      @update:model-value="update('readOnly', $event === true)"
    />
    <UButton
      icon="i-lucide-x"
      size="sm"
      color="neutral"
      variant="ghost"
      class="shrink-0"
      aria-label="Remove mount"
      @click="emit('remove')"
    />
  </div>
</template>
