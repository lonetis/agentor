<script setup lang="ts">
import { copyText } from '~/utils/clipboard';

/**
 * Account → MCP access: the MCP server URL to configure in an agent (Claude
 * Code, Codex, …) and the OAuth applications the user has authorized, each
 * revocable. The Account modal only shows this section when the server has MCP
 * enabled (it passes the URL from `/api/setup/status`).
 */
const props = defineProps<{ active: boolean; mcpUrl: string }>();

const toast = useToast();
const { confirm } = useConfirm();

interface AuthorizedApp {
  clientId: string;
  name: string;
  uri?: string;
  scopes: string[];
  authorizedAt: string;
}

const apps = ref<AuthorizedApp[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref('');
const copied = ref<'url' | 'command' | null>(null);
const revokingId = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const setupCommand = computed(() => `claude mcp add --transport http agentor ${props.mcpUrl}`);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    apps.value = await $fetch<AuthorizedApp[]>('/api/account/oauth-apps');
    loaded.value = true;
  } catch (err) {
    error.value = fetchErrorMessage(err, 'Failed to load authorized applications');
  } finally {
    loading.value = false;
  }
}

watch(() => props.active, (active) => {
  if (active) load();
}, { immediate: true });

async function copy(kind: 'url' | 'command', text: string) {
  if (await copyText(text)) {
    copied.value = kind;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied.value = null), 1500);
    return;
  }
  toast.add({
    title: 'Copy failed — select the URL and copy it manually',
    color: 'error',
    icon: 'i-lucide-circle-alert',
  });
}

async function revoke(app: AuthorizedApp) {
  const ok = await confirm({
    title: `Revoke access for ${app.name}?`,
    description: 'The application loses access to your account immediately and its tokens are deleted. It has to ask for your approval again to reconnect.',
    confirmLabel: 'Revoke',
    icon: 'i-lucide-shield-alert',
  });
  if (!ok) return;
  error.value = '';
  revokingId.value = app.clientId;
  try {
    await $fetch(`/api/account/oauth-apps/${encodeURIComponent(app.clientId)}`, { method: 'DELETE' });
    apps.value = apps.value.filter((a) => a.clientId !== app.clientId);
  } catch (err) {
    error.value = fetchErrorMessage(err, 'Failed to revoke access');
  } finally {
    revokingId.value = null;
  }
}
</script>

<template>
  <div class="space-y-6" data-testid="account-mcp">
    <section class="space-y-3" aria-labelledby="mcp-server-heading">
      <div class="space-y-1">
        <h3 id="mcp-server-heading" class="text-sm font-semibold text-highlighted">MCP server</h3>
        <p class="text-xs text-muted">
          Connect an AI agent to Agentor through this MCP server. It signs in with your account via OAuth and can do
          everything you can do in the dashboard.
        </p>
      </div>
      <div class="space-y-1.5">
        <div class="text-xs font-medium text-default">Server URL</div>
        <div class="flex items-center gap-2">
          <code
            class="min-w-0 flex-1 truncate select-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
            :title="mcpUrl"
            data-testid="mcp-url"
          >{{ mcpUrl }}</code>
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            :icon="copied === 'url' ? 'i-lucide-check' : 'i-lucide-copy'"
            aria-label="Copy MCP URL"
            @click="copy('url', mcpUrl)"
          />
        </div>
      </div>
      <div class="space-y-1.5">
        <div class="text-xs font-medium text-default">Claude Code</div>
        <div class="flex items-center gap-2">
          <code
            class="min-w-0 flex-1 truncate select-all rounded-md bg-elevated px-2 py-1.5 font-mono text-xs text-default"
            :title="setupCommand"
            data-testid="mcp-setup-command"
          >{{ setupCommand }}</code>
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            :icon="copied === 'command' ? 'i-lucide-check' : 'i-lucide-copy'"
            aria-label="Copy Claude Code command"
            @click="copy('command', setupCommand)"
          />
        </div>
      </div>
    </section>

    <section class="space-y-3" aria-labelledby="mcp-apps-heading">
      <h3 id="mcp-apps-heading" class="text-sm font-semibold text-highlighted">Authorized applications</h3>
      <div v-if="loading && !loaded" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
        Loading applications…
      </div>
      <div
        v-else-if="loaded && apps.length === 0"
        class="rounded-lg border border-dashed border-default p-5 text-center text-sm text-muted"
        data-testid="mcp-apps-empty"
      >
        No applications authorized.
      </div>
      <ul v-else-if="apps.length > 0" class="divide-y divide-default overflow-hidden rounded-lg border border-default">
        <li
          v-for="app in apps"
          :key="app.clientId"
          class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5"
          data-testid="mcp-app"
        >
          <UIcon name="i-lucide-plug" class="size-4 shrink-0 text-muted" />
          <div class="min-w-0 flex-1 basis-48">
            <div class="truncate text-sm font-medium text-highlighted" :title="app.name">{{ app.name }}</div>
            <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
              <span>Authorized {{ new Date(app.authorizedAt).toLocaleString() }}</span>
              <UBadge v-for="scope in app.scopes" :key="scope" color="neutral" variant="subtle" class="font-mono">
                {{ scope }}
              </UBadge>
            </div>
          </div>
          <UButton
            size="sm"
            color="error"
            variant="ghost"
            class="ms-auto"
            :loading="revokingId === app.clientId"
            data-testid="mcp-app-revoke"
            @click="revoke(app)"
          >
            Revoke
          </UButton>
        </li>
      </ul>
      <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    </section>
  </div>
</template>
