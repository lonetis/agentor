import { APIRequestContext } from '@playwright/test';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

/**
 * Typed API client wrapper for Agentor orchestrator API.
 * Provides typed methods for all API endpoints with proper error handling.
 */
export class ApiClient {
  readonly baseUrl = BASE_URL;
  constructor(public readonly request: APIRequestContext) {}

  // ─── Auth ─────────────────────────────────────────────────────
  async signInEmail(email: string, password: string) {
    const res = await this.request.post(`${BASE_URL}/api/auth/sign-in/email`, {
      data: { email, password },
    });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async signOut() {
    const res = await this.request.post(`${BASE_URL}/api/auth/sign-out`, {
      headers: { 'Content-Type': 'application/json' },
      data: {},
    });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async getAuthSession() {
    const res = await this.request.get(`${BASE_URL}/api/auth/get-session`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Users (admin) ────────────────────────────────────────────
  async listUsers() {
    const res = await this.request.get(`${BASE_URL}/api/users`);
    return { status: res.status(), body: await res.json() };
  }

  async createUser(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/users`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async updateUser(id: string, data: Record<string, unknown>) {
    const res = await this.request.patch(`${BASE_URL}/api/users/${id}`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async setUserPassword(id: string, newPassword: unknown) {
    const res = await this.request.put(`${BASE_URL}/api/users/${id}/password`, { data: { newPassword } });
    return { status: res.status(), body: await res.json() };
  }

  async deleteUser(id: string) {
    const res = await this.request.delete(`${BASE_URL}/api/users/${id}`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Account: profile + authorized OAuth apps ─────────────────
  async getCurrentUser() {
    const res = await this.request.get(`${BASE_URL}/api/account/me`);
    return { status: res.status(), body: await res.json() };
  }

  async updateAccountProfile(data: Record<string, unknown>) {
    const res = await this.request.patch(`${BASE_URL}/api/account/profile`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async listAuthorizedApps() {
    const res = await this.request.get(`${BASE_URL}/api/account/oauth-apps`);
    return { status: res.status(), body: await res.json() };
  }

  async revokeAuthorizedApp(clientId: string) {
    const res = await this.request.delete(`${BASE_URL}/api/account/oauth-apps/${encodeURIComponent(clientId)}`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Setup ────────────────────────────────────────────────────
  async getSetupStatus() {
    const res = await this.request.get(`${BASE_URL}/api/setup/status`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async createAdmin(data: { email: string; password: string; name: string }) {
    const res = await this.request.post(`${BASE_URL}/api/setup/create-admin`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Health ───────────────────────────────────────────────────
  async health() {
    const res = await this.request.get(`${BASE_URL}/api/health`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Containers ───────────────────────────────────────────────
  async listContainers() {
    const res = await this.request.get(`${BASE_URL}/api/containers`);
    return { status: res.status(), body: await res.json() };
  }

  async createContainer(data: Record<string, unknown> = {}) {
    const res = await this.request.post(`${BASE_URL}/api/containers`, { data });
    return { status: res.status(), body: await res.json() };
  }

  // Returns a display-name suggestion. Body is now `{ displayName }`.
  async generateName() {
    const res = await this.request.get(`${BASE_URL}/api/containers/generate-name`);
    return { status: res.status(), body: await res.json() };
  }

  async stopContainer(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/stop`);
    return { status: res.status(), body: await res.json() };
  }

  async restartContainer(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/restart`);
    return { status: res.status(), body: await res.json() };
  }

  async removeContainer(id: string) {
    const res = await this.request.delete(`${BASE_URL}/api/containers/${id}`);
    return { status: res.status(), body: await res.json() };
  }

  async rebuildContainer(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/rebuild`);
    return { status: res.status(), body: await res.json() };
  }

  /** `POST /api/containers/:id/rebuild?async=true` — answers 202 `{ accepted, id }`
   * at once and rebuilds in the background (poll the list until running). */
  async rebuildContainerAsync(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/rebuild?async=true`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  /** `PUT /api/containers/order` — set the caller's worker order. Returns the
   * worker list in the new order. */
  async reorderContainers(ids: unknown) {
    const res = await this.request.put(`${BASE_URL}/api/containers/order`, { data: { ids } });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async archiveContainer(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/archive`);
    return { status: res.status(), body: await res.json() };
  }

  async renameContainer(id: string, displayName: string) {
    const res = await this.request.patch(`${BASE_URL}/api/containers/${id}`, {
      data: { displayName },
    });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  /**
   * Partial worker-settings update via `PATCH /api/containers/:id`. Accepts any
   * subset of `{ displayName, environmentId, setupScript, initScript, repos,
   * mounts, sshKeyIds, gitSigningKeyId }`. Tiers: displayName / sshKeyIds /
   * gitSigningKeyId live; setupScript / initScript on the next start;
   * environmentId / repos / mounts set `pendingRebuild`.
   */
  async updateContainerSettings(id: string, patch: Record<string, unknown>) {
    const res = await this.request.patch(`${BASE_URL}/api/containers/${id}`, {
      data: patch,
    });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async getContainerLogs(id: string, tail?: number) {
    const url = tail
      ? `${BASE_URL}/api/containers/${id}/logs?tail=${tail}`
      : `${BASE_URL}/api/containers/${id}/logs`;
    const res = await this.request.get(url);
    return { status: res.status(), body: await res.json() };
  }

  async downloadWorkspace(id: string, path?: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${id}/workspace`, {
      params: path !== undefined ? { path } : undefined,
    });
    return { status: res.status(), headers: res.headers(), body: await res.body() };
  }

  async uploadWorkspaceJson(id: string, files: { path: string; content: string; encoding?: 'utf8' | 'base64' }[]) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/workspace`, { data: { files } });
    return { status: res.status(), body: await res.json() };
  }

  // ─── Exec / terminal / desktop control ────────────────────────
  async execCommand(id: string, data: { command?: unknown; cwd?: unknown; timeoutSeconds?: unknown }) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/exec`, { data });
    return { status: res.status(), body: await res.json() };
  }

  /**
   * Calls a worker-self route FROM INSIDE the worker (curl via `exec`, so the
   * request comes from the worker's source IP, like the worker's own CLI).
   * `path` is relative to `/api/worker-self` (e.g. `/settings`). Returns the
   * HTTP status and the parsed JSON body (raw text when it is not JSON).
   * `headers` adds request headers (e.g. `Origin` to exercise the browser check).
   */
  async workerSelfRequest(
    workerId: string,
    method: string,
    path: string,
    data?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: any; raw: string }> {
    const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
    const url = `"$ORCHESTRATOR_URL"/api/worker-self${sq(path.startsWith('/') ? path : `/${path}`)}`;
    // The worker token is read inside the worker (worker-self routes require it).
    const headerArgs = [...Object.entries(headers).map(([k, v]) => `-H ${sq(`${k}: ${v}`)}`), '-H "X-Agentor-Worker-Token: $AGENTOR_WORKER_TOKEN"'].join(' ');
    const bodyArgs = data === undefined
      ? ''
      : `-H 'Content-Type: application/json' --data-binary @- `;
    const curl = `curl -sS -X ${sq(method.toUpperCase())} ${headerArgs} ${bodyArgs}-o "$out" -w '%{http_code}' ${url}`;
    const feed = data === undefined
      ? `${curl} </dev/null`
      : `printf %s ${sq(Buffer.from(JSON.stringify(data)).toString('base64'))} | base64 -d | ${curl}`;
    const command = `out=$(mktemp); code=$(${feed}); printf '%s\\n' "$code"; cat "$out"; rm -f "$out"`;
    const res = await this.execCommand(workerId, { command, timeoutSeconds: 120 });
    if (res.status !== 200) {
      throw new Error(`exec in worker ${workerId} failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    const stdout = String(res.body.stdout ?? '');
    const nl = stdout.indexOf('\n');
    const status = Number(nl >= 0 ? stdout.slice(0, nl) : stdout) || 0;
    const raw = nl >= 0 ? stdout.slice(nl + 1) : '';
    let body: any = raw;
    try { body = JSON.parse(raw); } catch { /* not JSON */ }
    return { status, body, raw };
  }

  async sendTmuxKeys(id: string, windowIndex: number | string, data: { keys?: unknown; text?: unknown; enter?: unknown }) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/panes/${windowIndex}/keys`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async captureTmuxWindow(id: string, windowIndex: number | string, history?: number | string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${id}/panes/${windowIndex}/capture`, {
      params: history !== undefined ? { history: String(history) } : undefined,
    });
    return { status: res.status(), body: await res.json() };
  }

  async getDesktopScreenshot(id: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${id}/desktop/screenshot`);
    return { status: res.status(), headers: res.headers(), body: await res.body() };
  }

  async sendDesktopInput(id: string, data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/desktop/input`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async uploadToWorkspace(id: string, files: { name: string; content: Buffer; mimeType?: string }[]) {
    // Use FormData (the recommended way in Playwright for file uploads)
    const form = new FormData();
    for (const f of files) {
      const blob = new Blob([new Uint8Array(f.content)], { type: f.mimeType || 'application/octet-stream' });
      const file = new File([blob], f.name, { type: f.mimeType || 'application/octet-stream' });
      form.append('files', file, f.name);
    }
    const res = await this.request.post(`${BASE_URL}/api/containers/${id}/workspace`, {
      multipart: form,
    });
    return { status: res.status(), body: await res.json() };
  }

  // ─── Tmux Panes ───────────────────────────────────────────────
  async listPanes(containerId: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${containerId}/panes`);
    return { status: res.status(), body: await res.json() };
  }

  async createPane(containerId: string, name?: string) {
    const data = name ? { name } : {};
    const res = await this.request.post(`${BASE_URL}/api/containers/${containerId}/panes`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async renamePane(containerId: string, windowIndex: number | string, newName: string) {
    const res = await this.request.put(`${BASE_URL}/api/containers/${containerId}/panes/${windowIndex}`, {
      data: { newName },
    });
    return { status: res.status(), body: await res.json() };
  }

  async deletePane(containerId: string, windowIndex: number | string) {
    const res = await this.request.delete(`${BASE_URL}/api/containers/${containerId}/panes/${windowIndex}`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Service Status ───────────────────────────────────────────
  async getDesktopStatus(containerId: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${containerId}/desktop/status`);
    return { status: res.status(), body: await res.json() };
  }

  async getEditorStatus(containerId: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${containerId}/editor/status`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Apps ─────────────────────────────────────────────────────
  async listApps(containerId: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${containerId}/apps`);
    return { status: res.status(), body: await res.json() };
  }

  async listAppsByType(containerId: string, appType: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${containerId}/apps/${appType}`);
    return { status: res.status(), body: await res.json() };
  }

  async startApp(containerId: string, appType: string) {
    const res = await this.request.post(`${BASE_URL}/api/containers/${containerId}/apps/${appType}`);
    return { status: res.status(), body: await res.json() };
  }

  async stopApp(containerId: string, appType: string, instanceId: string) {
    const res = await this.request.delete(`${BASE_URL}/api/containers/${containerId}/apps/${appType}/${instanceId}`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── App Types ────────────────────────────────────────────────
  async listAppTypes() {
    const res = await this.request.get(`${BASE_URL}/api/app-types`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Port Mappings ────────────────────────────────────────────
  async listPortMappings() {
    const res = await this.request.get(`${BASE_URL}/api/port-mappings`);
    return { status: res.status(), body: await res.json() };
  }

  async createPortMapping(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/port-mappings`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async deletePortMapping(port: number) {
    const res = await this.request.delete(`${BASE_URL}/api/port-mappings/${port}`);
    return { status: res.status(), body: await res.json() };
  }

  async getPortMapperStatus() {
    const res = await this.request.get(`${BASE_URL}/api/port-mapper/status`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Domain Mappings ──────────────────────────────────────────
  async listDomainMappings() {
    const res = await this.request.get(`${BASE_URL}/api/domain-mappings`);
    return { status: res.status(), body: await res.json() };
  }

  async createDomainMapping(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/domain-mappings`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async deleteDomainMapping(id: string) {
    const res = await this.request.delete(`${BASE_URL}/api/domain-mappings/${id}`);
    return { status: res.status(), body: await res.json() };
  }

  async getDomainMapperStatus() {
    const res = await this.request.get(`${BASE_URL}/api/domain-mapper/status`);
    return { status: res.status(), body: await res.json() };
  }

  async getCaCert() {
    const res = await this.request.get(`${BASE_URL}/api/domain-mapper/ca-cert`);
    return { status: res.status(), body: await res.text(), headers: res.headers() };
  }

  // ─── Environments ─────────────────────────────────────────────
  async listEnvironments() {
    const res = await this.request.get(`${BASE_URL}/api/environments`);
    return { status: res.status(), body: await res.json() };
  }

  async createEnvironment(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/environments`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async getEnvironment(id: string) {
    const res = await this.request.get(`${BASE_URL}/api/environments/${id}`);
    return { status: res.status(), body: await res.json() };
  }

  async updateEnvironment(id: string, data: Record<string, unknown>) {
    const res = await this.request.put(`${BASE_URL}/api/environments/${id}`, { data });
    return { status: res.status(), body: await res.json() };
  }

  /** `force` deletes an environment that workers still use, moving them to the
   * default environment (pendingRebuild); without it that is a 409. */
  async deleteEnvironment(id: string, force = false) {
    const res = await this.request.delete(`${BASE_URL}/api/environments/${id}${force ? '?force=true' : ''}`);
    return { status: res.status(), body: await res.json() };
  }

  /** Admin only: restore the built-in default environment's shipped values. */
  async resetEnvironment(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/environments/${id}/reset`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Archived Workers ─────────────────────────────────────────
  async listArchived() {
    const res = await this.request.get(`${BASE_URL}/api/archived`);
    return { status: res.status(), body: await res.json() };
  }

  async unarchiveWorker(id: string) {
    const res = await this.request.post(`${BASE_URL}/api/archived/${id}/unarchive`);
    return { status: res.status(), body: await res.json() };
  }

  async deleteArchivedWorker(id: string) {
    const res = await this.request.delete(`${BASE_URL}/api/archived/${id}`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Git Providers ────────────────────────────────────────────
  async listGitProviders() {
    const res = await this.request.get(`${BASE_URL}/api/git-providers`);
    return { status: res.status(), body: await res.json() };
  }

  async listGitRepos(providerId: string) {
    const res = await this.request.get(`${BASE_URL}/api/git-providers/${encodeURIComponent(providerId)}/repos`);
    return { status: res.status(), body: await res.json() };
  }

  async listGitBranches(providerId: string, repo?: string) {
    const res = await this.request.get(`${BASE_URL}/api/git-providers/${encodeURIComponent(providerId)}/branches`, {
      params: repo === undefined ? {} : { repo },
    });
    return { status: res.status(), body: await res.json() };
  }

  async createGitRepo(providerId: string, data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/git-providers/${encodeURIComponent(providerId)}/repos`, { data });
    return { status: res.status(), body: await res.json() };
  }

  // ─── Worker System Env Vars ───────────────────────────────────
  async listWorkerEnvVars() {
    const res = await this.request.get(`${BASE_URL}/api/worker-env-vars`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Package Manager Domains ──────────────────────────────────
  async listPackageManagerDomains() {
    const res = await this.request.get(`${BASE_URL}/api/package-manager-domains`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Usage ──────────────────────────────────────────────────
  async getUsageStatus() {
    const res = await this.request.get(`${BASE_URL}/api/usage`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Updates ──────────────────────────────────────────────────
  async getUpdateStatus() {
    const res = await this.request.get(`${BASE_URL}/api/updates`);
    return { status: res.status(), body: await res.json() };
  }

  async checkForUpdates() {
    const res = await this.request.post(`${BASE_URL}/api/updates/check`);
    return { status: res.status(), body: await res.json() };
  }

  async applyUpdates(images?: string[]) {
    const data = images ? { images } : {};
    const res = await this.request.post(`${BASE_URL}/api/updates/apply`, { data });
    return { status: res.status(), body: await res.json() };
  }

  async pruneImages() {
    const res = await this.request.post(`${BASE_URL}/api/updates/prune`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Settings ──────────────────────────────────────────────────
  async getSettings() {
    const res = await this.request.get(`${BASE_URL}/api/settings`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Account env vars (per-user) ──────────────────────────────
  async getAccountEnvVars() {
    const res = await this.request.get(`${BASE_URL}/api/account/env-vars`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async putAccountEnvVars(data: Record<string, unknown>) {
    const res = await this.request.put(`${BASE_URL}/api/account/env-vars`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Account SSH key (per-user authorized_keys, NOT an env var) ───
  async getAccountSshKey() {
    const res = await this.request.get(`${BASE_URL}/api/account/ssh-key`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async putAccountSshKey(data: Record<string, unknown>) {
    const res = await this.request.put(`${BASE_URL}/api/account/ssh-key`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Account SSH key pairs (outbound keys attached to workers) ───
  async listAccountSshKeys() {
    const res = await this.request.get(`${BASE_URL}/api/account/ssh-keys`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  /** Without `privateKey` an Ed25519 key is generated; with it the key is imported. */
  async createAccountSshKey(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/account/ssh-keys`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async renameAccountSshKey(id: string, name: unknown) {
    const res = await this.request.patch(`${BASE_URL}/api/account/ssh-keys/${encodeURIComponent(id)}`, { data: { name } });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async deleteAccountSshKey(id: string) {
    const res = await this.request.delete(`${BASE_URL}/api/account/ssh-keys/${encodeURIComponent(id)}`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Account Rex terminal gateway ──────────────────────────────
  async getAccountRex() {
    const res = await this.request.get(`${BASE_URL}/api/account/rex`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async putAccountRex(data: unknown) {
    const res = await this.request.put(`${BASE_URL}/api/account/rex`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Account agent credentials (per-user OAuth file status) ───
  async listAccountAgentCredentials() {
    const res = await this.request.get(`${BASE_URL}/api/account/agent-credentials`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async resetAccountAgentCredential(agentId: string) {
    const res = await this.request.delete(`${BASE_URL}/api/account/agent-credentials/${agentId}`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Agent API Domains ─────────────────────────────────────────
  async listAgentApiDomains() {
    const res = await this.request.get(`${BASE_URL}/api/agent-api-domains`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Usage Refresh ─────────────────────────────────────────────
  async refreshUsage() {
    const res = await this.request.post(`${BASE_URL}/api/usage/refresh`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Logs ────────────────────────────────────────────────────────
  async queryLogs(query?: Record<string, string | number>) {
    const params = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        params.set(k, String(v));
      }
    }
    const qs = params.toString();
    const url = qs ? `${BASE_URL}/api/logs?${qs}` : `${BASE_URL}/api/logs`;
    const res = await this.request.get(url);
    return { status: res.status(), body: await res.json() };
  }

  async clearLogs() {
    const res = await this.request.delete(`${BASE_URL}/api/logs`);
    return { status: res.status(), body: await res.json() };
  }

  async getLogSources() {
    const res = await this.request.get(`${BASE_URL}/api/log-sources`);
    return { status: res.status(), body: await res.json() };
  }

  // ─── Domain Mappings Batch ─────────────────────────────────────
  async createDomainMappingsBatch(data: Record<string, unknown>) {
    const res = await this.request.post(`${BASE_URL}/api/domain-mappings/batch`, { data });
    return { status: res.status(), body: await res.json() };
  }

  // ─── Resource Metrics (per-worker, via the Docker API) ─────────
  async getWorkerMetrics() {
    const res = await this.request.get(`${BASE_URL}/api/worker-metrics`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async refreshWorkerMetrics() {
    const res = await this.request.post(`${BASE_URL}/api/worker-metrics/refresh`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  async getContainerMetrics(id: string) {
    const res = await this.request.get(`${BASE_URL}/api/containers/${id}/metrics`);
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }

  // ─── Worker Export / Import ────────────────────────────────────
  /** Download a worker export bundle. Returns the raw `.tar` body + headers.
   * `includeRootfs` defaults to false in tests to keep bundles small/fast. */
  async exportWorker(id: string, includeRootfs = false) {
    const res = await this.request.get(
      `${BASE_URL}/api/containers/${id}/export?includeRootfs=${includeRootfs ? 'true' : 'false'}`,
    );
    return { status: res.status(), headers: res.headers(), body: await res.body() };
  }

  /** Restore a worker from an export bundle (raw `.tar` body). */
  async importWorker(bundle: Buffer, displayName?: string) {
    const url = displayName
      ? `${BASE_URL}/api/containers/import?displayName=${encodeURIComponent(displayName)}`
      : `${BASE_URL}/api/containers/import`;
    const res = await this.request.post(url, {
      headers: { 'Content-Type': 'application/x-tar' },
      data: bundle,
    });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  }
}
