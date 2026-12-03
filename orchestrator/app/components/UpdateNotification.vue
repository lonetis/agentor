<script setup lang="ts">
import type { ImageUpdateInfo, UpdatableImage } from '~/types';

const {
  status,
  isChecking,
  isApplying,
  isPruning,
  isRestarting,
  applyErrors,
  applyingImages,
  lastPruneResult,
  updatesAvailable,
  isProductionMode,
  checkNow,
  applyUpdates,
  applyImage,
  pruneImages,
} = useUpdates();

function shortDigest(digest: string): string {
  if (!digest) return '';
  const hash = digest.startsWith('sha256:') ? digest.slice(7) : digest;
  return hash.slice(0, 12);
}

function imageName(fullName: string): string {
  const agentorMatch = fullName.match(/agentor-(\w+):/);
  if (agentorMatch) return agentorMatch[1]!;
  const parts = fullName.split(':')[0] ?? fullName;
  const segments = parts.split('/');
  return segments[segments.length - 1]!;
}

// Pair each image with its update key once per render.
const imageList = computed<{ info: ImageUpdateInfo; key: UpdatableImage }[]>(() =>
  ([
    ['orchestrator', status.value?.orchestrator],
    ['worker', status.value?.worker],
    ['traefik', status.value?.traefik],
  ] as const)
    .filter((pair): pair is [UpdatableImage, ImageUpdateInfo] => !!pair[1])
    .map(([key, info]) => ({ info, key })),
);

const anyApplyingImage = computed(() => applyingImages.value.size > 0);
const busy = computed(() => isApplying.value || anyApplyingImage.value || isChecking.value);
</script>

<template>
  <div>
    <!-- Orchestrator restarting with the new image -->
    <div
      v-if="isRestarting"
      role="status"
      class="rounded-lg border border-primary/30 bg-primary/10 p-3 text-center"
    >
      <div class="flex items-center justify-center gap-2 text-sm font-medium text-primary">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
        Reconnecting...
      </div>
      <p class="mt-1 text-xs text-muted">Orchestrator is restarting with the new image.</p>
    </div>

    <template v-else>
      <div v-if="!status" class="space-y-2" aria-busy="true">
        <span class="sr-only">Loading...</span>
        <USkeleton v-for="n in 3" :key="n" class="h-5 w-full" />
      </div>

      <!-- Image list -->
      <dl v-else class="grid items-center gap-x-3 gap-y-2 text-xs" style="grid-template-columns: auto minmax(0, 1fr)">
        <template v-for="{ info, key } in imageList" :key="info.name">
          <dt class="font-medium text-toned" :title="info.name">{{ imageName(info.name) }}</dt>
          <dd class="flex min-w-0 items-center gap-1.5">
            <template v-if="isProductionMode && info.updateAvailable">
              <span class="size-1.5 shrink-0 rounded-full bg-warning motion-safe:animate-pulse" aria-hidden="true" />
              <span class="min-w-0 truncate font-mono text-warning" :title="`${info.localDigest} → ${info.remoteDigest}`">
                {{ shortDigest(info.localDigest) }} → {{ shortDigest(info.remoteDigest) }}
              </span>
              <UButton
                size="xs"
                color="warning"
                variant="soft"
                class="ms-auto shrink-0"
                :aria-label="`Update ${imageName(info.name)}`"
                :loading="applyingImages.has(key)"
                :disabled="busy && !applyingImages.has(key)"
                @click="applyImage(key)"
              >
                Update
              </UButton>
            </template>
            <UBadge v-else-if="info.error" color="error" variant="subtle" size="sm" :title="info.error">error</UBadge>
            <template v-else-if="info.localDigest">
              <span class="font-mono text-muted" :title="info.localDigest">{{ shortDigest(info.localDigest) }}</span>
              <UIcon
                v-if="isProductionMode"
                name="i-lucide-check"
                class="size-3.5 text-success"
                role="img"
                aria-label="Up to date"
              />
            </template>
            <span v-else class="italic text-dimmed">not found</span>
          </dd>
        </template>
      </dl>

      <div v-if="applyErrors.length > 0" class="mt-2 space-y-1">
        <p v-for="(err, i) in applyErrors" :key="i" role="alert" class="flex items-start gap-1.5 text-xs text-error">
          <UIcon name="i-lucide-circle-alert" class="mt-px size-3.5 shrink-0" />
          <span>{{ err }}</span>
        </p>
      </div>

      <!-- Actions -->
      <div v-if="status" class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-default pt-3">
        <UButton
          v-if="isProductionMode && updatesAvailable > 0"
          size="xs"
          icon="i-lucide-download"
          :loading="isApplying"
          :disabled="isChecking || anyApplyingImage"
          @click="applyUpdates"
        >
          Update all
        </UButton>
        <UButton
          v-if="isProductionMode"
          size="xs"
          color="neutral"
          variant="soft"
          icon="i-lucide-refresh-cw"
          :loading="isChecking"
          :disabled="isApplying || anyApplyingImage"
          @click="checkNow"
        >
          Check for updates
        </UButton>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-trash-2"
          :loading="isPruning"
          :disabled="isApplying || anyApplyingImage"
          @click="pruneImages"
        >
          Prune dangling images
        </UButton>
        <span v-if="lastPruneResult" class="text-xs text-muted" role="status">
          {{ lastPruneResult.imagesDeleted }} removed
        </span>
      </div>
    </template>
  </div>
</template>
