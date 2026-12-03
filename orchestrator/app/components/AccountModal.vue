<script lang="ts">
/** The Account modal's sections (`initialSection` prop, e.g. to deep-link to SSH keys). */
export type AccountSection = 'profile' | 'env' | 'ssh' | 'agents' | 'rex' | 'mcp';
</script>

<script setup lang="ts">
import { normalizeUsername, usernameProblem } from '~~/shared/username';
import { PREDEFINED_ENV_VAR_KEYS } from '~~/shared/types';
import type { UserSshKey } from '~~/shared/types';
import type { TabsItem } from '@nuxt/ui';
import { useDialogLabel } from '~/composables/useDialogLabel';

/**
 * Account settings: one dialog with a section navigation (vertical on wide
 * screens, a scrollable tab row on phones). Every form keeps its own save row,
 * so saving one section never submits another; Close stays visible in the
 * header.
 */
const props = defineProps<{ initialSection?: AccountSection }>();
const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();
const { client, user: currentUser } = useAuth();
const { confirm } = useConfirm();

function close() {
  open.value = false;
}

// --- Section navigation -------------------------------------------------------

const section = ref<AccountSection>(props.initialSection ?? 'profile');
const mcpUrl = ref<string | null>(null);

const sections = computed<(TabsItem & { value: AccountSection })[]>(() => [
  { label: 'Profile & security', value: 'profile', icon: 'i-lucide-user-round' },
  { label: 'Environment variables', value: 'env', icon: 'i-lucide-variable' },
  { label: 'SSH', value: 'ssh', icon: 'i-lucide-key-round' },
  { label: 'Agent logins', value: 'agents', icon: 'i-lucide-bot' },
  { label: 'Rex', value: 'rex', icon: 'i-lucide-square-terminal' },
  // MCP can be disabled server-side (plain-http public URL or MCP_ENABLED=false).
  ...(mcpUrl.value ? [{ label: 'MCP access', value: 'mcp' as const, icon: 'i-lucide-plug' }] : []),
]);

const sectionModel = computed({
  get: () => section.value,
  set: (value: string | number) => {
    section.value = String(value) as AccountSection;
  },
});

// Vertical navigation once the dialog is wide enough for a sidebar; a
// scrollable tab row above the content on phones and narrow tablets.
const wide = ref(false);
let wideQuery: MediaQueryList | undefined;
function onWideChange(e: MediaQueryListEvent) {
  wide.value = e.matches;
}
onMounted(() => {
  wideQuery = window.matchMedia('(min-width: 768px)');
  wide.value = wideQuery.matches;
  wideQuery.addEventListener('change', onWideChange);
});
onBeforeUnmount(() => wideQuery?.removeEventListener('change', onWideChange));

const PANEL_CLASS = 'account-panel modal-sheet-body flex-1 min-h-0 min-w-0 overflow-y-auto rounded-none px-4 pt-4 sm:px-6 sm:pt-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40';
const tabsUi = computed(() =>
  wide.value
    ? {
        root: 'flex-1 min-h-0 items-stretch gap-0',
        list: 'w-56 shrink-0 gap-0.5 overflow-y-auto border-s-0 ms-0 border-e border-default p-3',
        indicator: 'hidden',
        trigger: 'w-full justify-start px-2.5 py-2 hover:bg-elevated/60 data-[state=active]:bg-elevated data-[state=active]:text-highlighted',
        content: PANEL_CLASS,
      }
    : {
        root: 'flex-1 min-h-0 gap-0',
        list: 'shrink-0 overflow-x-auto px-2 sm:px-4 scroll-px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        trigger: 'shrink-0 px-2.5 py-2.5',
        content: PANEL_CLASS,
      },
);

/** Names the tab list (UTabs has no prop for it) and keeps the active tab
 * visible in the scrolling phone tab row. Runs after the dialog rendered. */
function revealActiveTab() {
  nextTick(() => requestAnimationFrame(() => {
    const dialog = document.querySelector<HTMLElement>(`[aria-labelledby="${titleId}"]`);
    dialog?.querySelector('[role="tablist"]')?.setAttribute('aria-label', 'Account sections');
    dialog
      ?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }));
}

watch(section, revealActiveTab);
watch(() => props.initialSection, (value) => {
  if (open.value && value) section.value = value;
});

// --- Shared helpers ---------------------------------------------------------

function errorText(err: unknown, fallback: string): string {
  return fetchErrorMessage(err, fallback);
}

/** better-auth client calls resolve with `{ error }` instead of throwing. */
function authError(res: unknown): string | null {
  const e = (res as { error?: { message?: string } | null } | null)?.error;
  return e ? e.message || 'Request failed' : null;
}

// --- Profile ----------------------------------------------------------------

const profile = reactive({ name: '', email: '', username: '' });
const profileLoading = ref(false);
const profileError = ref('');
const profileSuccess = ref('');

async function handleProfileSave() {
  profileError.value = '';
  profileSuccess.value = '';
  const u = currentUser.value;
  if (!u) return;

  const newName = profile.name.trim();
  const newEmail = profile.email.trim().toLowerCase();
  if (!newName) {
    profileError.value = 'Name is required';
    return;
  }
  if (!newEmail || !newEmail.includes('@')) {
    profileError.value = 'Valid email is required';
    return;
  }
  const newUsername = normalizeUsername(profile.username);
  const currentUsername = (u as { username?: string | null }).username ?? '';
  const usernameChanged = newUsername !== currentUsername;
  if (usernameChanged) {
    const problem = usernameProblem(newUsername);
    if (problem) {
      profileError.value = problem;
      return;
    }
  }

  profileLoading.value = true;
  try {
    if (newName !== u.name || usernameChanged) {
      const failed = authError(await client.updateUser({
        ...(newName !== u.name ? { name: newName } : {}),
        ...(usernameChanged ? { username: newUsername } : {}),
      }));
      if (failed) {
        profileError.value = failed;
        return;
      }
    }
    if (newEmail !== u.email) {
      const failed = authError(await client.changeEmail({ newEmail }));
      if (failed) {
        profileError.value = failed;
        return;
      }
    }
    profileSuccess.value = 'Profile updated';
  } catch (err) {
    profileError.value = errorText(err, 'Failed to update profile');
  } finally {
    profileLoading.value = false;
  }
}

// --- Password & passkeys ----------------------------------------------------

interface CredentialSummary {
  hasPassword: boolean;
  passkeyCount: number;
}

interface PasskeyRow {
  id: string;
  name?: string | null;
  createdAt?: string;
  deviceType?: string | null;
}

const credentials = ref<CredentialSummary>({ hasPassword: true, passkeyCount: 0 });
// Passkeys need the dashboard on a stable HTTPS origin (Traefik dashboard or an
// https BETTER_AUTH_URL); the server reports whether that is the case.
const passkeysEnabled = ref(false);

const password = reactive({ current: '', next: '', confirm: '' });
const passwordLoading = ref(false);
const passwordError = ref('');
const passwordSuccess = ref('');

const passkeys = ref<PasskeyRow[]>([]);
const passkeyError = ref('');
const passkeySuccess = ref('');
const passkeyAddName = ref('');
const passkeyAddLoading = ref(false);
const passkeyRemovingId = ref<string | null>(null);

const canRemovePassword = computed(
  () => passkeysEnabled.value && credentials.value.hasPassword && credentials.value.passkeyCount > 0,
);
const isLastCredential = computed(() => !credentials.value.hasPassword && credentials.value.passkeyCount <= 1);

function clearSecurityMessages() {
  passwordError.value = '';
  passwordSuccess.value = '';
  passkeyError.value = '';
  passkeySuccess.value = '';
}

async function refreshCredentialSummary() {
  try {
    credentials.value = await $fetch<CredentialSummary>('/api/account/credentials');
  } catch {
    credentials.value = { hasPassword: true, passkeyCount: 0 };
  }
}

async function refreshPasskeys() {
  try {
    const result = (await client.passkey.listUserPasskeys()) as { data?: PasskeyRow[] | null; error?: { message?: string } | null };
    if (result?.error) {
      passkeyError.value = result.error.message || 'Failed to load passkeys';
      passkeys.value = [];
      return;
    }
    passkeys.value = result?.data ?? [];
  } catch (err) {
    passkeyError.value = errorText(err, 'Failed to load passkeys');
    passkeys.value = [];
  }
}

async function loadServerStatus() {
  try {
    const status = await $fetch<{ passkeysEnabled: boolean; mcpUrl: string | null }>('/api/setup/status');
    passkeysEnabled.value = !!status.passkeysEnabled;
    mcpUrl.value = status.mcpUrl ?? null;
  } catch {
    passkeysEnabled.value = false;
    mcpUrl.value = null;
  }
}

async function handlePasswordSave() {
  clearSecurityMessages();
  if (!password.next || !password.confirm) {
    passwordError.value = 'New password and confirmation are required';
    return;
  }
  if (password.next.length < 8) {
    passwordError.value = 'New password must be at least 8 characters';
    return;
  }
  if (password.next !== password.confirm) {
    passwordError.value = 'New passwords do not match';
    return;
  }
  if (credentials.value.hasPassword && !password.current) {
    passwordError.value = 'Current password is required';
    return;
  }

  passwordLoading.value = true;
  try {
    if (credentials.value.hasPassword) {
      const failed = authError(await client.changePassword({
        currentPassword: password.current,
        newPassword: password.next,
        revokeOtherSessions: false,
      }));
      if (failed) {
        passwordError.value = failed;
        return;
      }
      passwordSuccess.value = 'Password changed';
    } else {
      // No password yet — better-auth's setPassword is server-only, so it goes
      // through Agentor's wrapper endpoint.
      await $fetch('/api/account/set-password', {
        method: 'POST',
        body: { newPassword: password.next },
        retry: 2,
        retryDelay: 500,
      });
      passwordSuccess.value = 'Password set';
    }
    password.current = '';
    password.next = '';
    password.confirm = '';
    await refreshCredentialSummary();
  } catch (err) {
    passwordError.value = errorText(err, credentials.value.hasPassword ? 'Failed to change password' : 'Failed to set password');
  } finally {
    passwordLoading.value = false;
  }
}

async function handleRemovePassword() {
  clearSecurityMessages();
  const ok = await confirm({
    title: 'Remove your password?',
    description: 'You will sign in with a passkey only. You can set a new password at any time.',
    confirmLabel: 'Remove password',
  });
  if (!ok) return;
  passwordLoading.value = true;
  try {
    await $fetch('/api/account/remove-password', { method: 'POST', retry: 2, retryDelay: 500 });
    passwordSuccess.value = 'Password removed';
    await refreshCredentialSummary();
  } catch (err) {
    passwordError.value = errorText(err, 'Failed to remove password');
  } finally {
    passwordLoading.value = false;
  }
}

async function handleAddPasskey() {
  clearSecurityMessages();
  passkeyAddLoading.value = true;
  try {
    const failed = authError(await client.passkey.addPasskey({ name: passkeyAddName.value.trim() || undefined }));
    if (failed) {
      passkeyError.value = failed;
      return;
    }
    passkeySuccess.value = 'Passkey added';
    passkeyAddName.value = '';
    await Promise.all([refreshCredentialSummary(), refreshPasskeys()]);
  } catch (err) {
    passkeyError.value = errorText(err, 'Failed to register passkey');
  } finally {
    passkeyAddLoading.value = false;
  }
}

async function handleDeletePasskey(p: PasskeyRow) {
  clearSecurityMessages();
  // Defensive client-side guard — the server enforces it too (passkey-guard).
  if (isLastCredential.value) {
    passkeyError.value = 'Set a password first — you cannot remove your last passkey';
    return;
  }
  const ok = await confirm({
    title: `Remove passkey "${p.name || 'Unnamed passkey'}"?`,
    description: 'You can no longer sign in with it. The credential stays on your device until you delete it there.',
    confirmLabel: 'Remove passkey',
  });
  if (!ok) return;
  passkeyRemovingId.value = p.id;
  try {
    const failed = authError(await client.passkey.deletePasskey({ id: p.id }));
    if (failed) {
      passkeyError.value = failed;
      return;
    }
    passkeySuccess.value = 'Passkey removed';
    await Promise.all([refreshCredentialSummary(), refreshPasskeys()]);
  } catch (err) {
    passkeyError.value = errorText(err, 'Failed to remove passkey');
  } finally {
    passkeyRemovingId.value = null;
  }
}

// --- Environment variables --------------------------------------------------

// Stored uniformly, keyed by env var name. The predefined list is only a UI
// affordance: PREDEFINED_ENV_VAR_KEYS plus every git provider's token variable
// (e.g. GITLAB_<NAME>_TOKEN of a self-managed GitLab).
const { gitProviders, ready: gitProvidersReady } = useGitProviders();
const predefinedKeys = computed(() => [
  ...new Set<string>([...PREDEFINED_ENV_VAR_KEYS, ...gitProviders.value.map((p) => p.tokenEnvVar)]),
]);
const predefinedHints = computed<Record<string, string>>(() =>
  Object.fromEntries(gitProviders.value.map((p) => [p.tokenEnvVar, `${p.displayName} token`])),
);
const predefinedEnv = reactive<Record<string, string>>({});
const customEnv = ref<{ key: string; value: string }[]>([]);
const envVisible = reactive<Record<string, boolean>>({});
const envLoadState = ref<'idle' | 'loading' | 'loaded' | 'error'>('idle');
const envLoadError = ref('');
const envSaving = ref(false);
const envError = ref('');
const envSuccess = ref('');
const envSnapshot = ref('');

const {
  envVars: envVarsRef,
  credentials: agentCreds,
  fetchEnvVars,
  fetchCredentials,
  save: saveEnvVars,
  resetCredential,
} = useUserEnvVars();

/** The list a save would send: predefined slots with a value + custom rows with a key. */
function collectEnvVars() {
  return [
    ...predefinedKeys.value
      .map((key) => ({ key, value: predefinedEnv[key] ?? '' }))
      .filter((e) => e.value.length > 0),
    ...customEnv.value
      .map((e) => ({ key: e.key.trim(), value: e.value }))
      .filter((e) => e.key.length > 0),
  ];
}

const envDirty = computed(() => envLoadState.value === 'loaded' && JSON.stringify(collectEnvVars()) !== envSnapshot.value);

function applyEnvVars() {
  const v = envVarsRef.value;
  const known = predefinedKeys.value;
  for (const k of Object.keys(predefinedEnv)) delete predefinedEnv[k];
  for (const k of known) predefinedEnv[k] = '';
  const custom: { key: string; value: string }[] = [];
  for (const { key, value } of v?.envVars ?? []) {
    if (known.includes(key)) predefinedEnv[key] = value;
    else custom.push({ key, value });
  }
  customEnv.value = custom;
  envSnapshot.value = JSON.stringify(collectEnvVars());
}

async function loadEnvVars() {
  envLoadState.value = 'loading';
  envLoadError.value = '';
  // Providers first: their token variables decide which stored env vars show
  // as predefined slots rather than custom rows.
  const [envResult] = await Promise.allSettled([fetchEnvVars(), gitProvidersReady()]);
  if (envResult.status === 'rejected') {
    envLoadError.value = errorText(envResult.reason, 'Failed to load env vars');
    envLoadState.value = 'error';
    return;
  }
  applyEnvVars();
  envLoadState.value = 'loaded';
}

function addCustomEnvVar() {
  customEnv.value.push({ key: '', value: '' });
  // Focus the new row's KEY field (UInput forwards data-testid to its <input>).
  nextTick(() => {
    const inputs = document.querySelectorAll<HTMLInputElement>('[data-testid="account-custom-env-vars"] input[data-testid="custom-env-key"]');
    inputs[inputs.length - 1]?.focus();
  });
}

function removeCustomEnvVar(index: number) {
  customEnv.value.splice(index, 1);
}

function toggleVisible(field: string) {
  envVisible[field] = !envVisible[field];
}

async function handleEnvSave() {
  envError.value = '';
  envSuccess.value = '';
  envSaving.value = true;
  try {
    await saveEnvVars({ envVars: collectEnvVars() });
    applyEnvVars();
    envSuccess.value = 'Env vars saved';
    // Git-provider token status drives the repo autocomplete — refresh it so a
    // newly saved (or removed) token works without a page reload.
    useGitRepos().invalidate();
    await useGitProviders().refresh();
  } catch (err) {
    envError.value = errorText(err, 'Failed to save');
  } finally {
    envSaving.value = false;
  }
}

// --- Inbound SSH public key -------------------------------------------------

// authorized_keys for the SSH app and the Rex gateway — its own endpoint, not an env var.
const sshKey = ref('');
const sshSavedKey = ref('');
const sshLoading = ref(false);
const sshError = ref('');
const sshSuccess = ref('');

async function loadSshKey() {
  try {
    const { sshPublicKey } = await $fetch<UserSshKey>('/api/account/ssh-key');
    sshKey.value = sshPublicKey || '';
    sshSavedKey.value = sshKey.value;
  } catch (err) {
    sshError.value = errorText(err, 'Failed to load your SSH public key');
  }
}

async function handleSshSave() {
  sshError.value = '';
  sshSuccess.value = '';
  sshLoading.value = true;
  try {
    const { sshPublicKey } = await $fetch<UserSshKey>('/api/account/ssh-key', {
      method: 'PUT',
      body: { sshPublicKey: sshKey.value },
    });
    sshKey.value = sshPublicKey || '';
    sshSavedKey.value = sshKey.value;
    sshSuccess.value = 'SSH public key saved';
  } catch (err) {
    sshError.value = errorText(err, 'Failed to save');
  } finally {
    sshLoading.value = false;
  }
}

// --- Agent logins -----------------------------------------------------------

const AGENT_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
function agentLabel(id: string): string {
  return AGENT_LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

const credsLoadState = ref<'idle' | 'loading' | 'loaded' | 'error'>('idle');
const credsLoadError = ref('');
const credResetId = ref<string | null>(null);
const credResetError = ref('');
const credResetSuccess = ref('');

async function loadCredentials() {
  credsLoadState.value = 'loading';
  credsLoadError.value = '';
  try {
    await fetchCredentials();
    credsLoadState.value = 'loaded';
  } catch (err) {
    credsLoadError.value = errorText(err, 'Failed to load agent logins');
    credsLoadState.value = 'error';
  }
}

async function handleResetCredential(agentId: string) {
  credResetError.value = '';
  credResetSuccess.value = '';
  const label = agentLabel(agentId);
  const ok = await confirm({
    title: `Reset the ${label} login?`,
    description: `Signs ${label} out in all of your workers. To log in again, run the ${label} CLI in any worker.`,
    confirmLabel: 'Reset',
    icon: 'i-lucide-rotate-ccw',
  });
  if (!ok) return;
  credResetId.value = agentId;
  try {
    await resetCredential(agentId);
    credResetSuccess.value = `${label} login reset — log in again inside a worker`;
  } catch (err) {
    credResetError.value = errorText(err, 'Failed to reset credential');
  } finally {
    credResetId.value = null;
  }
}

// --- Open / close -----------------------------------------------------------

watch(open, async (isOpen) => {
  if (!isOpen) return;
  section.value = props.initialSection ?? 'profile';
  revealActiveTab();

  const u = currentUser.value;
  profile.name = u?.name || '';
  profile.email = u?.email || '';
  profile.username = (u as { username?: string | null } | undefined)?.username || '';
  profileError.value = '';
  profileSuccess.value = '';
  password.current = '';
  password.next = '';
  password.confirm = '';
  passkeyAddName.value = '';
  clearSecurityMessages();
  envError.value = '';
  envSuccess.value = '';
  sshError.value = '';
  sshSuccess.value = '';
  credResetError.value = '';
  credResetSuccess.value = '';

  // Everything below the profile tab loads in the background, each section
  // reporting its own failure.
  loadEnvVars();
  loadSshKey();
  loadCredentials();
  await Promise.all([refreshCredentialSummary(), loadServerStatus()]);
  // A deep link to MCP on a server without MCP falls back to the first section.
  if (section.value === 'mcp' && !mcpUrl.value) section.value = 'profile';
  if (passkeysEnabled.value) await refreshPasskeys();
  else passkeys.value = [];
}, { immediate: true });

// Child sections fetch their data when their tab becomes visible.
const sshActive = computed(() => open.value && section.value === 'ssh');
const rexActive = computed(() => open.value && section.value === 'rex');
const mcpActive = computed(() => open.value && section.value === 'mcp');

const CARD = 'rounded-lg border border-default bg-default';
const CARD_BODY = 'space-y-4 p-4 sm:p-5';
const CARD_FOOTER = 'flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-b-lg border-t border-default bg-elevated/40 px-4 py-3 sm:px-5';
const INPUT_TEXT_ATTRS = { autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' } as const;
</script>

<template>
  <UModal v-model:open="open" :ui="{ content: 'sm:max-w-4xl modal-sheet' }" :content="dialogContent">
    <template #content>
      <div class="flex min-h-0 flex-1 flex-col sm:h-[min(46rem,calc(100dvh-4rem))] sm:flex-none">
        <header class="flex shrink-0 items-center justify-between gap-3 border-b border-default px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
          <h2 :id="titleId" class="text-base font-semibold text-highlighted">Account settings</h2>
          <UButton size="sm" color="neutral" variant="outline" @click="close">Close</UButton>
        </header>

        <UTabs
          v-model="sectionModel"
          :items="sections"
          :orientation="wide ? 'vertical' : 'horizontal'"
          variant="link"
          color="primary"
          size="md"
          :unmount-on-hide="false"
          :ui="tabsUi"
        >
          <template #content="{ item }">
            <div class="flex min-h-full flex-col">
              <!-- ============ Profile & security ============ -->
              <div v-if="item.value === 'profile'" class="flex-1 space-y-5 pb-6">
                <section :class="CARD" aria-labelledby="account-profile-heading">
                  <form @submit.prevent="handleProfileSave">
                    <div :class="CARD_BODY">
                      <div class="space-y-1">
                        <h3 id="account-profile-heading" class="text-sm font-semibold text-highlighted">Profile</h3>
                        <p class="text-xs text-muted">Your name and email also sign the git commits of your workers. You sign in with your email or your username.</p>
                      </div>
                      <div class="grid gap-4 sm:grid-cols-2">
                        <UFormField label="Name" required>
                          <UInput v-model="profile.name" autocomplete="name" class="w-full" />
                        </UFormField>
                        <UFormField label="Email" required>
                          <UInput
                            v-model="profile.email"
                            type="email"
                            autocomplete="email"
                            autocapitalize="off"
                            autocorrect="off"
                            spellcheck="false"
                            class="w-full"
                          />
                        </UFormField>
                        <UFormField
                          label="Username"
                          required
                          class="sm:col-span-2"
                          hint="Lower case letters, digits, - and _"
                          description="Also the name of your Rex gateway account: changing it changes your Rex SSH address."
                        >
                          <UInput
                            v-model="profile.username"
                            autocomplete="username"
                            autocapitalize="off"
                            autocorrect="off"
                            spellcheck="false"
                            data-testid="account-username"
                            class="w-full"
                          />
                        </UFormField>
                      </div>
                    </div>
                    <div :class="CARD_FOOTER">
                      <p v-if="profileError" role="alert" class="me-auto text-sm text-error">{{ profileError }}</p>
                      <p v-else-if="profileSuccess" role="status" class="me-auto text-sm text-success">{{ profileSuccess }}</p>
                      <UButton type="submit" size="sm" :loading="profileLoading">Save profile</UButton>
                    </div>
                  </form>
                </section>

                <section :class="CARD" aria-labelledby="account-password-heading">
                  <form @submit.prevent="handlePasswordSave">
                    <div :class="CARD_BODY">
                      <div class="flex flex-wrap items-start justify-between gap-2">
                        <div class="min-w-0 space-y-1">
                          <h3 id="account-password-heading" class="text-sm font-semibold text-highlighted">
                            {{ credentials.hasPassword ? 'Change password' : 'Set a password' }}
                          </h3>
                          <p class="text-xs text-muted">
                            {{ credentials.hasPassword ? 'Use at least 8 characters.' : 'You sign in with a passkey only. Add a password as a fallback.' }}
                          </p>
                        </div>
                        <UButton
                          v-if="canRemovePassword"
                          size="xs"
                          color="error"
                          variant="ghost"
                          icon="i-lucide-trash-2"
                          :disabled="passwordLoading"
                          @click="handleRemovePassword"
                        >
                          Remove password
                        </UButton>
                      </div>
                      <UFormField v-if="credentials.hasPassword" label="Current password" required class="sm:max-w-[calc(50%-0.5rem)]">
                        <UInput v-model="password.current" type="password" autocomplete="current-password" class="w-full" />
                      </UFormField>
                      <div class="grid gap-4 sm:grid-cols-2">
                        <UFormField label="New password" required :hint="credentials.hasPassword ? undefined : 'Minimum 8 characters'">
                          <UInput v-model="password.next" type="password" autocomplete="new-password" class="w-full" />
                        </UFormField>
                        <UFormField label="Confirm new password" required>
                          <UInput v-model="password.confirm" type="password" autocomplete="new-password" class="w-full" />
                        </UFormField>
                      </div>
                    </div>
                    <div :class="CARD_FOOTER">
                      <p v-if="passwordError" role="alert" class="me-auto text-sm text-error">{{ passwordError }}</p>
                      <p v-else-if="passwordSuccess" role="status" class="me-auto text-sm text-success">{{ passwordSuccess }}</p>
                      <UButton type="submit" size="sm" :loading="passwordLoading">
                        {{ credentials.hasPassword ? 'Change password' : 'Set password' }}
                      </UButton>
                    </div>
                  </form>
                </section>

                <!-- Only when the server has passkeys enabled (stable HTTPS origin). -->
                <section v-if="passkeysEnabled" :class="CARD" aria-labelledby="account-passkeys-heading">
                  <div :class="CARD_BODY">
                    <div class="space-y-1">
                      <h3 id="account-passkeys-heading" class="text-sm font-semibold text-highlighted">Passkeys</h3>
                      <p class="text-xs text-muted">
                        Use Face ID, Touch ID, Windows Hello, or a hardware key to sign in without a password.
                      </p>
                    </div>
                    <p v-if="passkeys.length === 0" class="text-sm text-muted">No passkeys registered.</p>
                    <ul v-else class="divide-y divide-default overflow-hidden rounded-lg border border-default">
                      <li v-for="p in passkeys" :key="p.id" class="flex items-center gap-3 px-3 py-2.5">
                        <UIcon name="i-lucide-fingerprint" class="size-4 shrink-0 text-muted" />
                        <div class="min-w-0 flex-1">
                          <div class="truncate text-sm font-medium text-highlighted">{{ p.name || 'Unnamed passkey' }}</div>
                          <div v-if="p.createdAt" class="text-xs text-muted">Added {{ new Date(p.createdAt).toLocaleDateString() }}</div>
                        </div>
                        <UButton
                          size="xs"
                          color="error"
                          variant="ghost"
                          :loading="passkeyRemovingId === p.id"
                          :disabled="isLastCredential"
                          :title="isLastCredential ? 'Set a password before removing your last passkey' : undefined"
                          @click="handleDeletePasskey(p)"
                        >
                          Remove
                        </UButton>
                      </li>
                    </ul>
                  </div>
                  <form :class="CARD_FOOTER" @submit.prevent="handleAddPasskey">
                    <p v-if="passkeyError" role="alert" class="basis-full text-sm text-error">{{ passkeyError }}</p>
                    <p v-else-if="passkeySuccess" role="status" class="basis-full text-sm text-success">{{ passkeySuccess }}</p>
                    <UFormField label="Name (optional)" class="min-w-0 flex-1 basis-56">
                      <UInput v-model="passkeyAddName" placeholder="e.g. MacBook Touch ID" class="w-full" />
                    </UFormField>
                    <UButton type="submit" size="sm" :loading="passkeyAddLoading" icon="i-lucide-plus" class="self-end">
                      Add passkey
                    </UButton>
                  </form>
                </section>
              </div>

              <!-- ============ Environment variables ============ -->
              <template v-else-if="item.value === 'env'">
                <div class="flex-1 space-y-5 pb-6">
                  <p class="text-xs text-muted">
                    Injected into every worker you create. Values are only visible to you. New and rebuilt workers get
                    the saved values.
                  </p>

                  <div v-if="envLoadState === 'loading' || envLoadState === 'idle'" class="flex items-center gap-2 text-sm text-muted">
                    <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
                    Loading environment variables…
                  </div>
                  <div
                    v-else-if="envLoadState === 'error'"
                    role="alert"
                    class="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 bg-error/5 p-3 text-sm text-error"
                    data-testid="env-load-error"
                  >
                    <UIcon name="i-lucide-circle-alert" class="size-4 shrink-0" />
                    <span class="min-w-0 flex-1">{{ envLoadError }}</span>
                    <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="loadEnvVars">Retry</UButton>
                  </div>

                  <template v-else>
                    <!-- Well-known slots (agent API/OAuth keys, git provider tokens),
                         labelled by the env var NAME. Extend via PREDEFINED_ENV_VAR_KEYS
                         in shared/types (provider tokens come from /api/git-providers). -->
                    <section :class="CARD" data-testid="account-api-keys" aria-labelledby="account-predefined-heading">
                      <div :class="CARD_BODY">
                        <div class="space-y-1">
                          <h3 id="account-predefined-heading" class="text-sm font-semibold text-highlighted">Predefined environment variables</h3>
                          <p class="text-xs text-muted">Agent API keys and git provider tokens. Leave a field empty to unset it.</p>
                        </div>
                        <div class="grid gap-4 sm:grid-cols-2">
                          <UFormField
                            v-for="key in predefinedKeys"
                            :key="key"
                            :label="key"
                            :hint="predefinedHints[key]"
                            :ui="{ label: 'font-mono text-xs' }"
                          >
                            <div class="flex gap-1.5">
                              <UInput
                                v-model="predefinedEnv[key]"
                                :type="envVisible[key] ? 'text' : 'password'"
                                v-bind="INPUT_TEXT_ATTRS"
                                class="min-w-0 flex-1"
                                :ui="{ base: 'font-mono' }"
                                :data-testid="`env-${key}`"
                              />
                              <UButton
                                size="sm"
                                color="neutral"
                                variant="ghost"
                                :icon="envVisible[key] ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                                :aria-label="`Show ${key}`"
                                :aria-pressed="!!envVisible[key]"
                                @click="toggleVisible(key)"
                              />
                            </div>
                          </UFormField>
                        </div>
                      </div>
                    </section>

                    <section :class="CARD" data-testid="account-custom-env-vars" aria-labelledby="account-custom-env-heading">
                      <div :class="CARD_BODY">
                        <div class="flex flex-wrap items-start justify-between gap-2">
                          <div class="min-w-0 space-y-1">
                            <h3 id="account-custom-env-heading" class="text-sm font-semibold text-highlighted">Custom environment variables</h3>
                            <p class="text-xs text-muted">
                              Any other <code class="font-mono">KEY=value</code> pairs. Keys must match
                              <code class="font-mono">[A-Z_][A-Z0-9_]*</code>.
                            </p>
                          </div>
                          <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-plus" @click="addCustomEnvVar">
                            Add variable
                          </UButton>
                        </div>

                        <p v-if="customEnv.length === 0" class="text-sm text-muted">None configured.</p>
                        <div v-else class="space-y-2">
                          <!-- Phones: KEY full width, value + toggles below it. -->
                          <div
                            v-for="(row, idx) in customEnv"
                            :key="idx"
                            class="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1.5 sm:flex"
                            data-testid="custom-env-row"
                          >
                            <UInput
                              v-model="row.key"
                              placeholder="KEY"
                              autocapitalize="characters"
                              autocorrect="off"
                              spellcheck="false"
                              aria-label="Variable name"
                              class="col-span-3 sm:col-span-1 sm:w-48"
                              :ui="{ base: 'font-mono' }"
                              data-testid="custom-env-key"
                            />
                            <UInput
                              v-model="row.value"
                              :type="envVisible[`custom-${idx}`] ? 'text' : 'password'"
                              placeholder="value"
                              v-bind="INPUT_TEXT_ATTRS"
                              aria-label="Variable value"
                              class="min-w-0 flex-1"
                              :ui="{ base: 'font-mono' }"
                              data-testid="custom-env-value"
                            />
                            <UButton
                              size="sm"
                              color="neutral"
                              variant="ghost"
                              :icon="envVisible[`custom-${idx}`] ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                              aria-label="Show value"
                              :aria-pressed="!!envVisible[`custom-${idx}`]"
                              @click="toggleVisible(`custom-${idx}`)"
                            />
                            <UButton
                              size="sm"
                              color="error"
                              variant="ghost"
                              icon="i-lucide-x"
                              aria-label="Remove variable"
                              @click="removeCustomEnvVar(idx)"
                            />
                          </div>
                        </div>
                      </div>
                    </section>
                  </template>
                </div>

                <!-- One save for both lists; sticky so it stays reachable in long lists. -->
                <div
                  v-if="envLoadState === 'loaded'"
                  class="modal-sheet-footer sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-default bg-default px-4 py-3 sm:-mx-6 sm:px-6"
                >
                  <p v-if="envError" role="alert" class="me-auto text-sm text-error" data-testid="env-error">{{ envError }}</p>
                  <p v-else-if="envSuccess && !envDirty" role="status" class="me-auto text-sm text-success" data-testid="env-success">{{ envSuccess }}</p>
                  <p v-else-if="envDirty" class="me-auto text-sm text-muted">Unsaved changes</p>
                  <UButton size="sm" :loading="envSaving" data-testid="env-save" @click="handleEnvSave">Save env vars</UButton>
                </div>
              </template>

              <!-- ============ SSH ============ -->
              <div v-else-if="item.value === 'ssh'" class="flex-1 space-y-6 pb-6">
                <!-- Inbound: authorized_keys of the SSH app and the Rex gateway. -->
                <section :class="CARD" data-testid="account-ssh" aria-labelledby="account-ssh-inbound-heading">
                  <form @submit.prevent="handleSshSave">
                    <div :class="CARD_BODY">
                      <div class="space-y-1">
                        <h3 id="account-ssh-inbound-heading" class="text-sm font-semibold text-highlighted">Your public key (inbound)</h3>
                        <p class="text-xs text-muted">
                          Lets you connect to your workers: it is the <code class="font-mono">authorized_keys</code> of the
                          SSH app (Apps pane) and of the Rex gateway. Updates reach running workers immediately.
                        </p>
                      </div>
                      <UFormField label="Public key" hint="ssh-ed25519 / ssh-rsa / ecdsa-sha2-*">
                        <UTextarea
                          v-model="sshKey"
                          :rows="3"
                          placeholder="ssh-ed25519 AAAA… you@laptop"
                          v-bind="INPUT_TEXT_ATTRS"
                          class="w-full"
                          :ui="{ base: 'w-full font-mono text-xs' }"
                          data-testid="env-sshPublicKey"
                        />
                      </UFormField>
                    </div>
                    <div :class="CARD_FOOTER">
                      <p v-if="sshError" role="alert" class="me-auto text-sm text-error" data-testid="ssh-error">{{ sshError }}</p>
                      <p v-else-if="sshSuccess" role="status" class="me-auto text-sm text-success" data-testid="ssh-success">{{ sshSuccess }}</p>
                      <p v-else-if="sshKey !== sshSavedKey" class="me-auto text-sm text-muted">Unsaved changes</p>
                      <UButton type="submit" size="sm" :loading="sshLoading" data-testid="env-save-ssh">Save SSH key</UButton>
                    </div>
                  </form>
                </section>

                <SshKeysSection :active="sshActive" />
              </div>

              <!-- ============ Agent logins ============ -->
              <div v-else-if="item.value === 'agents'" class="flex-1 space-y-4 pb-6" data-testid="account-agent-credentials">
                <div class="space-y-1">
                  <h3 class="text-sm font-semibold text-highlighted">Agent logins</h3>
                  <p class="text-xs text-muted">
                    Log in once by running an agent CLI inside any of your workers. The login is stored for your account
                    and shared by all of your workers.
                  </p>
                </div>
                <div v-if="credsLoadState === 'loading' && agentCreds.length === 0" class="flex items-center gap-2 text-sm text-muted">
                  <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
                  Loading agent logins…
                </div>
                <div
                  v-else-if="credsLoadState === 'error'"
                  role="alert"
                  class="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 bg-error/5 p-3 text-sm text-error"
                >
                  <UIcon name="i-lucide-circle-alert" class="size-4 shrink-0" />
                  <span class="min-w-0 flex-1">{{ credsLoadError }}</span>
                  <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="loadCredentials">Retry</UButton>
                </div>
                <p v-else-if="agentCreds.length === 0" class="text-sm text-muted">No agents configured.</p>
                <ul v-else class="divide-y divide-default overflow-hidden rounded-lg border border-default">
                  <li
                    v-for="c in agentCreds"
                    :key="c.agentId"
                    class="flex items-center gap-3 px-3 py-2.5"
                    :data-testid="`agent-cred-${c.agentId}`"
                  >
                    <UIcon name="i-lucide-bot" class="size-4 shrink-0 text-muted" />
                    <div class="min-w-0 flex-1">
                      <div class="text-sm font-medium text-highlighted">{{ agentLabel(c.agentId) }}</div>
                      <div class="truncate font-mono text-xs text-muted">{{ c.fileName }}</div>
                    </div>
                    <UBadge :color="c.configured ? 'success' : 'neutral'" variant="subtle" class="shrink-0">
                      {{ c.configured ? 'Logged in' : 'Not logged in' }}
                    </UBadge>
                    <UButton
                      size="xs"
                      color="error"
                      variant="ghost"
                      :disabled="!c.configured"
                      :loading="credResetId === c.agentId"
                      :aria-label="`Reset ${agentLabel(c.agentId)} login`"
                      @click="handleResetCredential(c.agentId)"
                    >
                      Reset
                    </UButton>
                  </li>
                </ul>
                <p v-if="credResetError" role="alert" class="text-sm text-error">{{ credResetError }}</p>
                <p v-if="credResetSuccess" role="status" class="text-sm text-success">{{ credResetSuccess }}</p>
              </div>

              <!-- ============ Rex ============ -->
              <div v-else-if="item.value === 'rex'" class="flex-1 pb-6">
                <RexAccessSection :active="rexActive" @navigate="section = $event" />
              </div>

              <!-- ============ MCP access ============ -->
              <div v-else-if="item.value === 'mcp' && mcpUrl" class="flex-1 pb-6">
                <McpAccessSection :active="mcpActive" :mcp-url="mcpUrl" />
              </div>
            </div>
          </template>
        </UTabs>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
/* The header above already clears the notch: the scrolling panel only needs
   its normal top padding (overrides the phone sheet's safe-area top inset). */
@media (max-width: 639px) {
  :deep(.account-panel.modal-sheet-body) {
    padding-top: 1rem;
  }
}
</style>
