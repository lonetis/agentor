<script setup lang="ts">
// Browser / installed-app chrome follows the colour mode (gray-50 / #0d1117,
// the page backgrounds). A single reactive tag: a static one in nuxt.config
// would be left behind as a duplicate.
const colorMode = useColorMode();
useHead({
  meta: [{ name: 'theme-color', content: computed(() => (colorMode.value === 'light' ? '#f9fafb' : '#0d1117')) }],
});
</script>

<template>
  <UApp>
    <NuxtPage />
    <ConfirmDialog />
  </UApp>
</template>
