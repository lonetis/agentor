<script setup lang="ts">
const colorMode = useColorMode();

const modes = [
  { value: 'system', icon: 'i-lucide-monitor', label: 'Default' },
  { value: 'light', icon: 'i-lucide-sun', label: 'White' },
  { value: 'dark', icon: 'i-lucide-moon', label: 'Dark' },
] as const;
</script>

<template>
  <div data-theme-toggle class="flex items-center rounded-md bg-elevated p-0.5" role="group" aria-label="Theme">
    <UTooltip v-for="mode in modes" :key="mode.value" :text="mode.label">
      <button
        type="button"
        class="rounded p-1 transition-colors pointer-coarse:p-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        :class="colorMode.preference === mode.value
          ? 'bg-default text-highlighted shadow-sm'
          : 'text-dimmed hover:text-highlighted'"
        :aria-label="`${mode.label} theme`"
        :aria-pressed="colorMode.preference === mode.value"
        @click="colorMode.preference = mode.value"
      >
        <UIcon :name="mode.icon" class="size-3.5" />
      </button>
    </UTooltip>
  </div>
</template>
