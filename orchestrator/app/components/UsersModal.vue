<script setup lang="ts">
import { suggestUsername } from '~~/shared/username';
import { useDialogLabel } from '~/composables/useDialogLabel';

/** Admin user management through the `/api/users` REST API (the same routes as
 * the MCP user tools). */
const open = defineModel<boolean>('open', { default: false });

const { titleId, content: dialogContent } = useDialogLabel();
const { user: currentUser } = useAuth();
const { confirm } = useConfirm();

interface UserRow {
  id: string;
  email: string;
  name: string;
  username?: string | null;
  role?: string | null;
  banned?: boolean | null;
  createdAt?: string;
}

const users = ref<UserRow[]>([]);
const loading = ref(false);
const loaded = ref(false);
const error = ref('');
const notice = ref('');
/** Id of the row whose action is in flight (role change / delete). */
const busyId = ref<string | null>(null);

const currentUserId = computed(() => (currentUser.value as { id?: string } | undefined)?.id);

/** Runs a `/api/users` call, surfacing its error in the modal. Returns false on failure. */
async function run(action: () => Promise<unknown>, fallback: string): Promise<boolean> {
  error.value = '';
  notice.value = '';
  try {
    await action();
    return true;
  } catch (e) {
    error.value = fetchErrorMessage(e, fallback);
    return false;
  }
}

async function refresh() {
  loading.value = true;
  const ok = await run(async () => {
    // Newest first, so a freshly created user is always at the top.
    const list = await $fetch<UserRow[]>('/api/users');
    users.value = [...list].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    loaded.value = true;
  }, 'Failed to load users');
  if (!ok && !loaded.value) users.value = [];
  loading.value = false;
}

watch(open, (v) => {
  if (!v) return;
  creating.value = false;
  resettingId.value = null;
  notice.value = '';
  refresh();
});

function close() {
  open.value = false;
}

// --- Create -------------------------------------------------------------------

const creating = ref(false);
const createLoading = ref(false);
const createError = ref('');
const newUser = reactive({ name: '', email: '', username: '', password: '', role: 'user' as 'user' | 'admin' });
const ROLE_ITEMS = [
  { label: 'User', value: 'user' },
  { label: 'Admin', value: 'admin' },
];

function startCreate() {
  creating.value = true;
  createError.value = '';
  newUser.name = '';
  newUser.email = '';
  newUser.username = '';
  newUser.password = '';
  newUser.role = 'user';
}

function cancelCreate() {
  creating.value = false;
  createError.value = '';
}

async function handleCreate() {
  createError.value = '';
  if (!newUser.name.trim() || !newUser.email.trim() || !newUser.password) {
    createError.value = 'Name, email and password are required';
    return;
  }
  if (newUser.password.length < 8) {
    createError.value = 'The password must be at least 8 characters';
    return;
  }
  createLoading.value = true;
  try {
    await $fetch('/api/users', {
      method: 'POST',
      body: {
        ...newUser,
        name: newUser.name.trim(),
        email: newUser.email.trim(),
        // Empty: the server derives one from the email (a free variant of its local part).
        username: newUser.username.trim() || undefined,
      },
    });
    const email = newUser.email.trim();
    creating.value = false;
    await refresh();
    notice.value = `Created ${email}`;
  } catch (e) {
    createError.value = fetchErrorMessage(e, 'Failed to create user');
  } finally {
    createLoading.value = false;
  }
}

// --- Row actions --------------------------------------------------------------

async function handleSetRole(u: UserRow, role: 'admin' | 'user') {
  busyId.value = u.id;
  const ok = await run(() => $fetch(`/api/users/${encodeURIComponent(u.id)}`, { method: 'PATCH', body: { role } }), 'Failed to update role');
  if (ok) await refresh();
  busyId.value = null;
}

async function handleDelete(u: UserRow) {
  const ok = await confirm({
    title: `Delete ${u.email}?`,
    description: 'Deletes the account, signs it out everywhere, and permanently removes all of its workers, environments, keys and settings. This cannot be undone.',
    confirmLabel: 'Delete',
    icon: 'i-lucide-user-x',
  });
  if (!ok) return;
  busyId.value = u.id;
  if (await run(() => $fetch(`/api/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' }), 'Failed to delete user')) {
    await refresh();
    notice.value = `Deleted ${u.email}`;
  }
  busyId.value = null;
}

// Inline "set a new password" form, one row at a time.
const resettingId = ref<string | null>(null);
const resetPassword = ref('');
const resetError = ref('');
const resetLoading = ref(false);

function startReset(u: UserRow) {
  resettingId.value = u.id;
  resetPassword.value = '';
  resetError.value = '';
  notice.value = '';
  nextTick(() => {
    document.querySelector<HTMLInputElement>(`[data-user-row="${CSS.escape(u.email)}"] input[type="password"]`)?.focus();
  });
}

function cancelReset() {
  resettingId.value = null;
  resetPassword.value = '';
  resetError.value = '';
}

async function submitReset(u: UserRow) {
  resetError.value = '';
  if (resetPassword.value.length < 8) {
    resetError.value = 'The password must be at least 8 characters';
    return;
  }
  resetLoading.value = true;
  try {
    await $fetch(`/api/users/${encodeURIComponent(u.id)}/password`, { method: 'PUT', body: { newPassword: resetPassword.value } });
    cancelReset();
    notice.value = `Password updated for ${u.email}`;
  } catch (e) {
    resetError.value = fetchErrorMessage(e, 'Failed to reset password');
  } finally {
    resetLoading.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :ui="{ content: 'sm:max-w-3xl modal-sheet' }" :content="dialogContent">
    <template #content>
      <div class="flex min-h-0 flex-1 flex-col">
        <header class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-default px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
          <div class="flex min-w-0 items-center gap-2">
            <h2 :id="titleId" class="text-base font-semibold text-highlighted">Users</h2>
            <UBadge v-if="loaded" color="neutral" variant="subtle">{{ users.length }}</UBadge>
          </div>
          <div class="flex gap-2">
            <UButton v-if="!creating" size="sm" icon="i-lucide-user-plus" @click="startCreate">New user</UButton>
            <UButton size="sm" color="neutral" variant="outline" @click="close">Close</UButton>
          </div>
        </header>

        <div class="modal-sheet-body users-body min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
          <p v-if="notice" role="status" class="text-sm text-success">{{ notice }}</p>

          <!-- Create form -->
          <form
            v-if="creating"
            class="rounded-lg border border-default"
            aria-labelledby="users-create-heading"
            @submit.prevent="handleCreate"
          >
            <div class="space-y-4 p-4 sm:p-5">
              <h3 id="users-create-heading" class="text-sm font-semibold text-highlighted">New user</h3>
              <div class="grid gap-4 sm:grid-cols-2">
                <UFormField label="Name" required>
                  <UInput v-model="newUser.name" autocomplete="off" class="w-full" />
                </UFormField>
                <UFormField label="Email" required>
                  <UInput
                    v-model="newUser.email"
                    type="email"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                    class="w-full"
                  />
                </UFormField>
                <UFormField label="Username" hint="Optional - from the email if empty">
                  <UInput
                    v-model="newUser.username"
                    :placeholder="newUser.email.includes('@') ? suggestUsername(newUser.email) : 'username'"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck="false"
                    data-testid="new-user-username"
                    class="w-full"
                  />
                </UFormField>
                <UFormField label="Password" required hint="Minimum 8 characters">
                  <UInput v-model="newUser.password" type="password" autocomplete="new-password" class="w-full" />
                </UFormField>
                <UFormField label="Role">
                  <USelect v-model="newUser.role" :items="ROLE_ITEMS" class="w-full" />
                </UFormField>
              </div>
            </div>
            <div class="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-b-lg border-t border-default bg-elevated/40 px-4 py-3 sm:px-5">
              <p v-if="createError" role="alert" class="me-auto text-sm text-error">{{ createError }}</p>
              <UButton size="sm" color="neutral" variant="ghost" @click="cancelCreate">Cancel</UButton>
              <UButton type="submit" size="sm" :loading="createLoading">Create</UButton>
            </div>
          </form>

          <!-- User list -->
          <div v-if="loading && !loaded" class="flex items-center gap-2 text-sm text-muted">
            <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin motion-reduce:animate-none" />
            Loading users…
          </div>
          <div v-else-if="loaded && users.length === 0" class="rounded-lg border border-dashed border-default p-6 text-center text-sm text-muted">
            No users
          </div>
          <ul v-else-if="users.length > 0" class="divide-y divide-default overflow-hidden rounded-lg border border-default">
            <li
              v-for="u in users"
              :key="u.id"
              :data-user-row="u.email"
              class="space-y-3 px-3 py-3 sm:px-4"
            >
              <div class="flex flex-wrap items-center gap-3">
                <UAvatar :alt="u.name || u.email" size="sm" class="shrink-0" />
                <div class="min-w-0 flex-1 basis-48">
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="truncate text-sm font-medium text-highlighted" :title="u.name">{{ u.name }}</span>
                    <UBadge :color="u.role === 'admin' ? 'primary' : 'neutral'" variant="subtle" class="shrink-0">
                      {{ u.role === 'admin' ? 'admin' : 'user' }}
                    </UBadge>
                    <UBadge v-if="u.banned" color="error" variant="subtle" class="shrink-0">banned</UBadge>
                    <UBadge v-if="u.id === currentUserId" color="neutral" variant="outline" class="shrink-0">you</UBadge>
                  </div>
                  <div class="truncate text-xs text-muted" :title="u.email">
                    <span v-if="u.username" class="font-mono" data-testid="user-username">@{{ u.username }}</span>
                    <span v-if="u.username" aria-hidden="true"> · </span>{{ u.email }}
                  </div>
                </div>
                <!-- Phones: actions wrap onto their own right-aligned line. -->
                <div v-if="u.id !== currentUserId" class="flex w-full justify-end gap-1 sm:w-auto">
                  <UButton
                    v-if="u.role !== 'admin'"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    icon="i-lucide-shield-check"
                    :loading="busyId === u.id"
                    @click="handleSetRole(u, 'admin')"
                  >
                    Make admin
                  </UButton>
                  <UButton
                    v-else
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    icon="i-lucide-shield"
                    :loading="busyId === u.id"
                    @click="handleSetRole(u, 'user')"
                  >
                    Demote
                  </UButton>
                  <UButton
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    icon="i-lucide-key-round"
                    title="Set a new password for this user"
                    :aria-expanded="resettingId === u.id"
                    @click="resettingId === u.id ? cancelReset() : startReset(u)"
                  >
                    Reset password
                  </UButton>
                  <UButton
                    size="xs"
                    color="error"
                    variant="ghost"
                    icon="i-lucide-trash-2"
                    :disabled="busyId === u.id"
                    @click="handleDelete(u)"
                  >
                    Delete
                  </UButton>
                </div>
              </div>

              <!-- Inline password reset -->
              <form
                v-if="resettingId === u.id"
                class="flex flex-wrap items-end gap-2 rounded-md bg-elevated/50 p-3"
                @submit.prevent="submitReset(u)"
              >
                <UFormField label="New password" hint="Minimum 8 characters" class="min-w-0 flex-1 basis-56">
                  <UInput v-model="resetPassword" type="password" autocomplete="new-password" class="w-full" />
                </UFormField>
                <div class="flex gap-2">
                  <UButton size="sm" color="neutral" variant="ghost" @click="cancelReset">Cancel</UButton>
                  <UButton type="submit" size="sm" :loading="resetLoading">Set password</UButton>
                </div>
                <p v-if="resetError" role="alert" class="basis-full text-sm text-error">{{ resetError }}</p>
              </form>
            </li>
          </ul>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
/* The header already clears the notch (phone sheet). */
@media (max-width: 639px) {
  .users-body.modal-sheet-body {
    padding-top: 1rem;
  }
}
</style>
