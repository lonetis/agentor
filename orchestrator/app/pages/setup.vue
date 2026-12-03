<script setup lang="ts">
import { normalizeUsername, suggestUsername, usernameProblem } from '~~/shared/username';

definePageMeta({ layout: false, auth: false });
useHead({ title: 'Setup — Agentor' });

const { client, signIn } = useAuth();

const mode = ref<'password' | 'passkey'>('password');
const passkeysEnabled = ref(false);
const name = ref('');
const email = ref('');
/** Follows the email's local part until the user edits it. */
const username = ref('');
const usernameEdited = ref(false);
watch(email, (value) => {
  if (!usernameEdited.value) username.value = value.includes('@') ? suggestUsername(value) : '';
});
const usernameHint = computed(() => (username.value ? usernameProblem(normalizeUsername(username.value)) : null));
const password = ref('');
const confirmPassword = ref('');
const error = ref('');
const loading = ref(false);

onMounted(async () => {
  try {
    const status = await $fetch<{ needsSetup: boolean; passkeysEnabled: boolean }>('/api/setup/status');
    if (!status.needsSetup) {
      await navigateTo('/login');
      return;
    }
    passkeysEnabled.value = status.passkeysEnabled;
    // If passkeys aren't available force password mode — the toggle is hidden.
    if (!passkeysEnabled.value) {
      mode.value = 'password';
    }
  } catch {
    // ignore
  }
});

function reload() {
  if (typeof window !== 'undefined') window.location.href = '/';
}

async function handleSubmit() {
  error.value = '';
  if (!name.value || !email.value) {
    error.value = 'Name and email are required';
    return;
  }
  if (usernameHint.value) {
    error.value = usernameHint.value;
    return;
  }

  loading.value = true;
  try {
    if (mode.value === 'password') {
      if (!password.value || password.value.length < 8) {
        error.value = 'Password must be at least 8 characters';
        return;
      }
      if (password.value !== confirmPassword.value) {
        error.value = 'Passwords do not match';
        return;
      }
      await $fetch('/api/setup/create-admin', {
        method: 'POST',
        body: { email: email.value, password: password.value, name: name.value, username: username.value || undefined },
      });
      await signIn(email.value, password.value);
      reload();
      return;
    }

    // Passkey path
    const tokenRes = await $fetch<{ token: string }>('/api/setup/create-admin-passkey-token', {
      method: 'POST',
      body: { email: email.value, name: name.value, username: username.value || undefined },
    });

    const result: any = await client.passkey.addPasskey({
      name: 'Primary passkey',
      context: tokenRes.token,
    });
    if (result?.error) {
      error.value = result.error.message || 'Passkey registration failed';
      return;
    }

    // The user is created but not yet signed in. Trigger a passkey sign-in.
    const signInRes: any = await client.signIn.passkey();
    if (signInRes?.error) {
      error.value = signInRes.error.message || 'Sign-in after registration failed';
      return;
    }
    reload();
  } catch (err: any) {
    error.value = fetchErrorMessage(err, 'Setup failed');
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <main class="min-h-dvh flex items-center justify-center bg-gray-50 dark:bg-gray-950 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
    <div class="w-full max-w-md">
      <div class="text-center mb-8">
        <AppLogo class="block h-16 mx-auto mb-4" />
        <h1 class="text-2xl font-semibold tracking-tight text-highlighted">Welcome to Agentor</h1>
        <p class="mt-1 text-sm text-muted">Create the first admin account to get started</p>
      </div>

      <div class="rounded-xl border border-default bg-default p-6 shadow-sm">
        <h2 class="mb-4 text-base font-semibold text-highlighted">Initial setup</h2>

        <!-- Method toggle — only shown when passkeys are enabled -->
        <div v-if="passkeysEnabled" class="mb-4 flex rounded-lg bg-elevated p-1 text-sm" role="group" aria-label="Sign-in method">
          <button
            type="button"
            class="flex-1 rounded-md px-3 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            :class="mode === 'password' ? 'bg-default font-medium text-highlighted shadow-xs' : 'text-muted hover:text-default'"
            :aria-pressed="mode === 'password'"
            @click="mode = 'password'"
          >
            Password
          </button>
          <button
            type="button"
            class="flex-1 rounded-md px-3 py-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            :class="mode === 'passkey' ? 'bg-default font-medium text-highlighted shadow-xs' : 'text-muted hover:text-default'"
            :aria-pressed="mode === 'passkey'"
            @click="mode = 'passkey'"
          >
            Passkey
          </button>
        </div>

        <form @submit.prevent="handleSubmit" class="space-y-4">
          <UFormField label="Name" required>
            <UInput v-model="name" placeholder="Admin" autocomplete="name" autofocus class="w-full" />
          </UFormField>

          <UFormField label="Email" required>
            <UInput
              v-model="email"
              type="email"
              placeholder="admin@example.com"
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
            :hint="usernameHint ? undefined : 'Lower case; signs in and names your Rex account'"
            :error="usernameHint ?? undefined"
          >
            <UInput
              v-model="username"
              placeholder="admin"
              autocomplete="username"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              data-testid="setup-username"
              class="w-full"
              @update:model-value="usernameEdited = true"
            />
          </UFormField>

          <template v-if="mode === 'password'">
            <UFormField label="Password" required hint="Minimum 8 characters">
              <UInput v-model="password" type="password" autocomplete="new-password" class="w-full" />
            </UFormField>

            <UFormField label="Confirm password" required>
              <UInput v-model="confirmPassword" type="password" autocomplete="new-password" class="w-full" />
            </UFormField>
          </template>

          <p v-if="mode === 'passkey'" class="text-sm text-muted">
            Your browser will prompt you to register a passkey on this device. You won't need a password.
          </p>

          <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>

          <UButton type="submit" :loading="loading" block color="primary">
            {{ mode === 'passkey' ? 'Create admin with passkey' : 'Create admin & sign in' }}
          </UButton>
        </form>
      </div>
    </div>
  </main>
</template>
