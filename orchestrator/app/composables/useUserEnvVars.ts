import type { UserEnvVars, UserEnvVarsInput, CredentialInfo } from '~~/shared/types';

/** Thin wrapper around /api/account/env-vars and /api/account/agent-credentials,
 * used by the Account modal so the component stays focused on presentation.
 *
 * The two resources load independently (`fetchEnvVars` / `fetchCredentials`
 * throw), so a failure in one never blanks the other section. `fetchAll` keeps
 * the old fire-and-forget shape and reports failures through `error`. */
export function useUserEnvVars() {
  const envVars = ref<UserEnvVars | null>(null);
  const credentials = ref<CredentialInfo[]>([]);
  const loading = ref(false);
  const error = ref<string>('');

  async function fetchEnvVars(): Promise<UserEnvVars> {
    const env = await $fetch<UserEnvVars>('/api/account/env-vars');
    envVars.value = env;
    return env;
  }

  async function fetchCredentials(): Promise<CredentialInfo[]> {
    const creds = await $fetch<CredentialInfo[]>('/api/account/agent-credentials');
    credentials.value = creds;
    return creds;
  }

  async function fetchAll() {
    loading.value = true;
    error.value = '';
    try {
      await Promise.all([fetchEnvVars(), fetchCredentials()]);
    } catch (err: unknown) {
      error.value = fetchErrorMessage(err, 'Failed to load env vars');
    } finally {
      loading.value = false;
    }
  }

  async function save(input: UserEnvVarsInput): Promise<UserEnvVars> {
    const updated = await $fetch<UserEnvVars>('/api/account/env-vars', {
      method: 'PUT',
      body: input,
    });
    envVars.value = updated;
    return updated;
  }

  async function resetCredential(agentId: string): Promise<void> {
    await $fetch(`/api/account/agent-credentials/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
    await fetchCredentials();
  }

  return { envVars, credentials, loading, error, fetchEnvVars, fetchCredentials, fetchAll, save, resetCredential };
}
