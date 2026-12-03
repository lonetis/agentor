<script setup lang="ts">
import { useDialogLabel } from '~/composables/useDialogLabel';

/** Read-only view of the orchestrator configuration (`GET /api/settings`,
 * admin only). Sections and item types are rendered generically, so new server
 * sections (e.g. the Rex gateway) show up without client changes. */
const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();

interface SettingItem {
  key: string;
  label: string;
  value: unknown;
  type: string;
  sensitive?: boolean;
}

interface SettingSection {
  id: string;
  label: string;
  items: SettingItem[];
}

// /api/settings is admin-only and only needed while the modal is open — fetch
// on open, never at page load.
const { data: sections, status, error, execute } = useFetch<SettingSection[]>('/api/settings', {
  default: () => [],
  immediate: false,
  watch: false,
});

watch(open, (isOpen) => {
  if (isOpen) {
    filter.value = '';
    execute();
  }
}, { immediate: true });

function close() {
  open.value = false;
}

// --- Filter -----------------------------------------------------------------

const filter = ref('');

function valueText(item: SettingItem): string {
  const v = item.value;
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const visibleSections = computed<SettingSection[]>(() => {
  const q = filter.value.trim().toLowerCase();
  if (!q) return sections.value;
  return sections.value
    .map((s) => ({
      ...s,
      items: s.label.toLowerCase().includes(q)
        ? s.items
        : s.items.filter((i) => `${i.label} ${i.key} ${valueText(i)}`.toLowerCase().includes(q)),
    }))
    .filter((s) => s.items.length > 0);
});

// --- Collapsible sections -----------------------------------------------------

const expandedSections = ref<Set<string>>(new Set());

function toggleSection(id: string) {
  const s = new Set(expandedSections.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  expandedSections.value = s;
}

function isSectionExpanded(id: string): boolean {
  // While filtering every matching section is shown open.
  return filter.value.trim() !== '' || expandedSections.value.has(id);
}

// Expand all sections by default once loaded
watch(sections, (val) => {
  if (val.length > 0 && expandedSections.value.size === 0) {
    expandedSections.value = new Set(val.map((s) => s.id));
  }
}, { immediate: true });

function expandAll() {
  expandedSections.value = new Set(sections.value.map((s) => s.id));
}

function collapseAll() {
  expandedSections.value = new Set();
}

// --- Presentation -----------------------------------------------------------

const SECTION_ICONS: Record<string, string> = {
  'docker': 'i-lucide-container',
  'worker-defaults': 'i-lucide-cpu',
  'git-providers': 'i-lucide-git-branch',
  'domain-mapping': 'i-lucide-globe',
  'network': 'i-lucide-network',
  'logging': 'i-lucide-scroll-text',
  'authentication': 'i-lucide-lock',
  'app-types': 'i-lucide-layout-grid',
  'rex': 'i-lucide-square-terminal',
  'rex-gateway': 'i-lucide-square-terminal',
};

function sectionIcon(id: string): string {
  return SECTION_ICONS[id] ?? 'i-lucide-sliders-horizontal';
}

type BadgeColor = 'success' | 'warning' | 'error' | 'neutral';

function statusColor(value: unknown): BadgeColor {
  const v = String(value).toLowerCase();
  if (['configured', 'enabled', 'running', 'ok', 'active', 'on'].includes(v)) return 'success';
  if (['starting', 'pending', 'degraded'].includes(v)) return 'warning';
  if (['error', 'failed', 'unhealthy'].includes(v)) return 'error';
  return 'neutral';
}

/** List values may hold objects (e.g. app-type definitions) — show them compactly. */
function listEntry(v: unknown): string {
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function isList(item: SettingItem): item is SettingItem & { value: unknown[] } {
  return Array.isArray(item.value);
}
</script>

<template>
  <UModal v-model:open="open" :ui="{ content: 'sm:max-w-3xl modal-sheet' }" :content="dialogContent">
    <template #content>
      <div class="flex min-h-0 flex-1 flex-col">
        <header class="shrink-0 space-y-3 border-b border-default px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
              <h2 :id="titleId" class="text-base font-semibold text-highlighted">System Settings</h2>
              <p class="text-xs text-muted">
                Read-only view of all system configuration. Values are set via environment variables in
                <code class="font-mono">.env</code>.
              </p>
            </div>
            <div class="flex items-center gap-1">
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-chevrons-up-down" @click="expandAll">
                Expand all
              </UButton>
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-chevrons-down-up" @click="collapseAll">
                Collapse all
              </UButton>
            </div>
          </div>
          <UInput
            v-model="filter"
            icon="i-lucide-search"
            placeholder="Filter settings"
            aria-label="Filter settings"
            size="sm"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="w-full"
          />
        </header>

        <div class="modal-sheet-body settings-body min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          <div v-if="(status === 'pending' || status === 'idle') && sections.length === 0" class="flex items-center justify-center gap-2 py-8 text-sm text-muted">
            <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
            Loading settings...
          </div>

          <div
            v-else-if="error"
            role="alert"
            class="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 bg-error/5 p-3 text-sm text-error"
          >
            <UIcon name="i-lucide-circle-alert" class="size-4 shrink-0" />
            <span class="min-w-0 flex-1">{{ fetchErrorMessage(error, 'Failed to load settings') }}</span>
            <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="execute()">Retry</UButton>
          </div>

          <p v-else-if="filter && visibleSections.length === 0" class="py-8 text-center text-sm text-muted">
            No settings match "{{ filter }}".
          </p>

          <div v-else class="space-y-3">
            <section
              v-for="section in visibleSections"
              :key="section.id"
              class="overflow-hidden rounded-lg border border-default"
              :data-settings-section="section.id"
            >
              <button
                type="button"
                class="flex w-full items-center justify-between gap-3 bg-elevated/50 px-4 py-2.5 text-left transition-colors hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                :aria-expanded="isSectionExpanded(section.id)"
                @click="toggleSection(section.id)"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <UIcon :name="sectionIcon(section.id)" class="size-4 shrink-0 text-muted" />
                  <span class="truncate text-sm font-medium text-highlighted">{{ section.label }}</span>
                  <UBadge color="neutral" variant="subtle" class="shrink-0">
                    {{ section.items.length }} {{ section.items.length === 1 ? 'item' : 'items' }}
                  </UBadge>
                </span>
                <UIcon
                  name="i-lucide-chevron-down"
                  class="size-4 shrink-0 text-muted transition-transform motion-reduce:transition-none"
                  :class="isSectionExpanded(section.id) ? '' : '-rotate-90'"
                />
              </button>

              <dl v-if="isSectionExpanded(section.id)" class="divide-y divide-default">
                <!-- Phones: label stacked above its value. -->
                <div
                  v-for="item in section.items"
                  :key="item.key"
                  class="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:items-start sm:gap-4"
                >
                  <dt class="min-w-0 shrink-0 sm:w-52">
                    <span class="block break-words text-xs font-medium text-default">{{ item.label }}</span>
                    <span class="block truncate font-mono text-xs text-dimmed" :title="item.key">{{ item.key }}</span>
                  </dt>
                  <dd class="min-w-0 flex-1">
                    <UBadge v-if="item.type === 'status'" :color="statusColor(item.value)" variant="subtle">
                      {{ item.value }}
                    </UBadge>
                    <UBadge v-else-if="item.type === 'boolean'" :color="item.value ? 'success' : 'neutral'" variant="subtle">
                      {{ item.value ? 'enabled' : 'disabled' }}
                    </UBadge>
                    <div v-else-if="isList(item)" class="flex flex-wrap gap-1">
                      <span v-if="item.value.length === 0" class="text-xs text-muted">none</span>
                      <UBadge
                        v-for="(v, i) in item.value"
                        :key="i"
                        color="neutral"
                        variant="outline"
                        class="max-w-full break-all font-mono"
                      >
                        {{ listEntry(v) }}
                      </UBadge>
                    </div>
                    <span v-else-if="item.value !== null && item.value !== undefined && typeof item.value === 'object'" class="break-all font-mono text-xs text-default">
                      {{ JSON.stringify(item.value) }}
                    </span>
                    <span v-else class="break-all font-mono text-xs text-default">
                      {{ item.value === null || item.value === undefined || item.value === '' ? '—' : item.value }}
                    </span>
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </div>

        <footer class="flex shrink-0 justify-end border-t border-default px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
          <UButton color="neutral" variant="outline" size="sm" @click="close">Close</UButton>
        </footer>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
/* Phone sheet: the header clears the notch and the footer the home indicator. */
@media (max-width: 639px) {
  .settings-body.modal-sheet-body {
    padding-top: 1rem;
    padding-bottom: 1rem;
  }
}
</style>
