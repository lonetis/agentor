<script setup lang="ts">
import type { AgentUsageInfo } from '~/types';
import type { BadgeColor } from '~/utils/worker';

const { status, error, retry, refreshing, refresh } = useUsage();

// Ticks the relative times ("5m ago"); pauses while the page is hidden and
// catches up as soon as it is shown again.
const now = ref(Date.now());
usePolling(() => { now.value = Date.now(); }, 30_000);

function barColor(utilization: number): string {
  if (utilization >= 80) return 'bg-error';
  if (utilization >= 50) return 'bg-warning';
  return 'bg-success';
}

function textColor(utilization: number): string {
  if (utilization >= 80) return 'text-error';
  if (utilization >= 50) return 'text-warning';
  return 'text-success';
}

function relativeTime(iso: string | null, nowMs: number = Date.now()): string {
  if (!iso) return '';
  const diff = new Date(iso).getTime() - nowMs;
  if (diff <= 0) return 'now';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function fetchedAgo(iso: string | undefined): string {
  if (!iso) return '';
  const diff = now.value - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m ago`;
}

function authBadge(agent: AgentUsageInfo): { label: string; color: BadgeColor } {
  switch (agent.authType) {
    case 'oauth': return { label: 'OAuth', color: 'success' };
    case 'api-key': return { label: 'API key', color: 'info' };
    default: return { label: 'not configured', color: 'neutral' };
  }
}
</script>

<template>
  <section class="space-y-3" aria-labelledby="usage-heading">
    <div class="flex items-center gap-2">
      <h2 id="usage-heading" class="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
        <UIcon name="i-lucide-activity" class="size-3.5" />
        Agent usage
      </h2>
      <UTooltip text="Refresh usage">
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-refresh-cw"
          aria-label="Refresh usage"
          class="ms-auto pointer-coarse:p-2"
          :loading="refreshing"
          :disabled="refreshing"
          @click="refresh()"
        />
      </UTooltip>
    </div>

    <div
      v-if="!status && error"
      role="alert"
      class="flex items-center gap-2 rounded-lg border border-default px-3 py-2 text-xs text-error"
      :title="error"
    >
      <UIcon name="i-lucide-circle-alert" class="size-3.5 shrink-0" />
      <span class="flex-1">Couldn't load usage</span>
      <UButton size="xs" color="neutral" variant="soft" @click="retry()">Retry</UButton>
    </div>

    <div v-else-if="!status" class="space-y-2" aria-busy="true">
      <span class="sr-only">Loading...</span>
      <USkeleton v-for="n in 3" :key="n" class="h-16 w-full rounded-lg" />
    </div>

    <!-- Nothing polled for this user yet (no agent login / key so far). -->
    <div
      v-else-if="status.agents.length === 0"
      class="rounded-lg border border-dashed border-default px-3 py-5 text-center"
      data-testid="usage-empty"
    >
      <UIcon name="i-lucide-activity" class="mx-auto size-5 text-dimmed" />
      <p class="mt-2 text-sm text-highlighted">No usage data yet</p>
      <p class="mt-1 text-xs text-muted">
        Log in to an agent inside one of your workers (or add its API key in Account settings), then refresh.
      </p>
      <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-refresh-cw" class="mt-3" :loading="refreshing" @click="refresh()">
        Refresh now
      </UButton>
    </div>

    <div v-else class="space-y-3">
      <div v-for="agent in status.agents" :key="agent.agentId" class="system-card">
        <!-- Agent header -->
        <div class="system-card-header flex-wrap">
          <span class="text-highlighted">{{ agent.displayName }}</span>
          <span v-if="fetchedAgo(agent.lastFetchTime)" class="font-normal text-muted" :title="agent.lastFetchTime">
            {{ fetchedAgo(agent.lastFetchTime) }}
          </span>
          <span class="ms-auto flex items-center gap-1">
            <UBadge v-if="agent.planType" color="secondary" variant="subtle" size="sm">{{ agent.planType }}</UBadge>
            <UBadge :color="authBadge(agent).color" variant="subtle" size="sm">{{ authBadge(agent).label }}</UBadge>
          </span>
        </div>

        <!-- Usage windows -->
        <div v-if="agent.windows.length > 0" class="space-y-1.5 px-3 py-2.5">
          <div v-for="(w, i) in agent.windows" :key="i" class="flex items-center gap-2 text-xs">
            <span class="w-14 shrink-0 truncate text-right text-muted" :title="w.label">{{ w.label }}</span>
            <div
              class="h-1.5 flex-1 overflow-hidden rounded-full bg-accented"
              role="progressbar"
              :aria-valuenow="Math.round(w.utilization)"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-label="`${agent.displayName} ${w.label} usage`"
            >
              <div
                class="h-full rounded-full motion-safe:transition-all duration-500"
                :class="barColor(w.utilization)"
                :style="{ width: `${Math.min(100, w.utilization)}%` }"
              />
            </div>
            <span class="w-9 shrink-0 text-right font-mono tabular-nums" :class="textColor(w.utilization)">
              {{ Math.round(w.utilization) }}%
            </span>
            <span
              v-if="w.resetsAt"
              class="w-14 shrink-0 text-right tabular-nums text-dimmed"
              :title="`Resets ${new Date(w.resetsAt).toLocaleString()}`"
            >
              {{ relativeTime(w.resetsAt, now) }}
            </span>
            <span v-else class="w-14 shrink-0" />
          </div>
        </div>

        <!-- No usage data -->
        <p v-else-if="agent.authType === 'api-key'" class="px-3 py-2.5 text-xs text-muted">No usage data for API key auth</p>
        <p v-else-if="agent.authType === 'none'" class="px-3 py-2.5 text-xs text-muted">Not configured</p>

        <!-- Error -->
        <p v-if="agent.error" class="px-3 pb-2.5 text-xs text-error">{{ agent.error }}</p>
      </div>
    </div>
  </section>
</template>
