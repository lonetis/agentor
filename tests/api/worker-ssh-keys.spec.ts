import { test, expect, type APIRequestContext } from '@playwright/test';
// `ssh2` ships as CommonJS; destructure from the default import so Playwright's
// ESM loader doesn't trip on named exports.
import ssh2 from 'ssh2';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';
import {
  createLightEnvironment,
  deleteEnvironmentQuietly,
  execInWorker,
  execOk,
  shq,
  waitForWorkerReady,
  workerSelf,
} from '../helpers/worker-exec';

const { utils: sshUtils } = ssh2 as unknown as { utils: typeof import('ssh2').utils };

/**
 * Account SSH keys attached to a worker (`sshKeyIds`, `gitSigningKeyId`): the
 * worker writes them to /run/agentor/ssh/<name> (tmpfs, 0600), lists them in a
 * managed block of ~/.ssh/config and signs git commits with the signing key.
 * Attaching, renaming, detaching and deleting keys sync into the running
 * worker without a rebuild. A dedicated user owns keys and worker.
 */

interface SshKeyInfo {
  id: string;
  name: string;
  publicKey: string;
  fingerprint: string;
}

const KEY_DIR = '/run/agentor/ssh';

test.describe.serial('SSH keys attached to a worker', () => {
  test.describe.configure({ timeout: 180_000 });

  let user: CreatedUser | undefined;
  let ctx: APIRequestContext;
  let envId: string;
  let workerId: string;
  let signing: SshKeyInfo;
  let deploy: SshKeyInfo;
  let unattached: SshKeyInfo;

  async function createKey(data: Record<string, unknown>): Promise<SshKeyInfo> {
    const res = await ctx.post('/api/account/ssh-keys', { data });
    expect(res.status(), await res.text()).toBe(201);
    return res.json();
  }

  async function container(): Promise<Record<string, any> | undefined> {
    const { body } = await new ApiClient(ctx).listContainers();
    return (body as Array<Record<string, any>>).find((c) => c.id === workerId);
  }

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    user = await createTestUser('Worker SSH Keys');
    ctx = await signedInContext(user.email, user.password);
    const stamp = Date.now().toString(36);
    signing = await createKey({ name: `sign-${stamp}` });
    deploy = await createKey({ name: `deploy-${stamp}`, privateKey: sshUtils.generateKeyPairSync('ed25519').private });
    unattached = await createKey({ name: `spare-${stamp}` });
    envId = (await createLightEnvironment(ctx, { name: `ssh-keys-${stamp}` })).id;
    const worker = await createWorker(ctx, {
      environmentId: envId,
      sshKeyIds: [signing.id, deploy.id],
      gitSigningKeyId: signing.id,
    });
    workerId = worker.id;
    await waitForWorkerReady(ctx, workerId);
  });

  test.afterAll(async () => {
    if (workerId) await cleanupWorker(ctx, workerId);
    for (const k of [signing, deploy, unattached]) {
      if (k) await ctx.delete(`/api/account/ssh-keys/${k.id}`).catch(() => undefined);
    }
    await deleteEnvironmentQuietly(ctx, envId);
    await ctx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('attached keys are written to /run/agentor/ssh: 0600, owned by agent, with their public halves', async () => {
    const created = await container();
    expect(created?.sshKeyIds).toEqual([signing.id, deploy.id]);
    expect(created?.gitSigningKeyId).toBe(signing.id);

    expect((await execOk(ctx, workerId, `stat -c '%a %U' ${KEY_DIR}`)).trim()).toBe('700 agent');
    for (const key of [signing, deploy]) {
      expect((await execOk(ctx, workerId, `stat -c '%a %U %G' ${KEY_DIR}/${key.name}`)).trim()).toBe('600 agent agent');
      expect((await execOk(ctx, workerId, `head -n1 ${KEY_DIR}/${key.name}`)).trim()).toBe('-----BEGIN OPENSSH PRIVATE KEY-----');
      expect((await execOk(ctx, workerId, `cat ${KEY_DIR}/${key.name}.pub`)).trim()).toBe(key.publicKey);
      // ssh-keygen in the worker reads the private key file and derives the
      // same fingerprint the orchestrator reported.
      expect(await execOk(ctx, workerId, `ssh-keygen -y -f ${KEY_DIR}/${key.name} | ssh-keygen -lf -`)).toContain(key.fingerprint);
    }
    // Not attached → not there.
    expect((await execInWorker(ctx, workerId, `test -e ${KEY_DIR}/${unattached.name}`)).exitCode).toBe(1);
  });

  test('~/.ssh/config gets a managed block with one IdentityFile per key', async () => {
    const config = await execOk(ctx, workerId, 'cat ~/.ssh/config');
    expect(config).toContain('# >>> agentor ssh-keys');
    expect(config).toContain('# <<< agentor ssh-keys <<<');
    expect(config).toContain(`IdentityFile ${KEY_DIR}/${signing.name}`);
    expect(config).toContain(`IdentityFile ${KEY_DIR}/${deploy.name}`);
    expect(config).toContain('StrictHostKeyChecking accept-new');
    expect((await execOk(ctx, workerId, "stat -c '%a' ~/.ssh/config")).trim()).toBe('600');
  });

  test('a managed block that lost its end marker keeps the user\'s lines after it on the next sync', async () => {
    // A hand edit deleted the END marker and added a Host block below the managed one.
    await execOk(ctx, workerId, [
      "sed -i '/^# <<< agentor ssh-keys <<<$/d' ~/.ssh/config",
      'printf "Host rb-prod\\n    User deploy-%s\\n" "$((6*7))" >> ~/.ssh/config',
    ].join(' && '));
    const sync = await execInWorker(ctx, workerId, 'agentor ssh-keys sync');
    expect(sync.exitCode, sync.stderr).toBe(0);
    expect(sync.stderr).toContain('without its end marker');
    const out = await execOk(ctx, workerId, [
      'echo "USER=$(grep -A1 "^Host rb-prod$" ~/.ssh/config | tail -n 1 | tr -d " ")"',
      'echo "BEGIN=$(grep -c "^# >>> agentor ssh-keys" ~/.ssh/config) END=$(grep -c "^# <<< agentor ssh-keys <<<$" ~/.ssh/config)"',
      // The fresh managed block is the last thing in the file.
      'echo "LAST=$(tail -n 1 ~/.ssh/config)"',
    ].join('; '));
    expect(out.trim().split('\n')).toEqual(['USER=Userdeploy-42', 'BEGIN=1 END=1', 'LAST=# <<< agentor ssh-keys <<<']);

    // Back to a clean file for the tests below (the old managed lines are now
    // ordinary content the sync leaves alone).
    await execOk(ctx, workerId, 'rm -f ~/.ssh/config && agentor ssh-keys sync');
    expect(await execOk(ctx, workerId, 'grep -c IdentityFile ~/.ssh/config')).toBe('2\n');
  });

  test('the key response is staged on the tmpfs, never in /tmp', async () => {
    // Record where ssh_keys_sync receives the response holding the private keys.
    const dir = await execOk(ctx, workerId, `bash -c ${shq([
      '. /opt/agentor/lib/common.sh; . /opt/agentor/lib/ssh-keys.sh',
      'eval "orig_$(declare -f api_get_to)"',
      'api_get_to() { dirname "$2" > /tmp/rb-ssh-resp-dir; orig_api_get_to "$@"; }',
      'ssh_keys_sync > /dev/null && cat /tmp/rb-ssh-resp-dir && rm -f /tmp/rb-ssh-resp-dir',
    ].join('\n'))}`);
    expect(dir.trim()).toBe('/run/agentor');
    // `ssh-keys list` prints names and public keys only and leaves nothing behind.
    const list = await execOk(ctx, workerId, 'agentor ssh-keys list');
    expect(list).toContain(signing.name);
    expect(list).not.toContain('PRIVATE KEY');
    const leftovers = await execOk(ctx, workerId,
      "echo \"TMP=$(grep -rls 'PRIVATE KEY' /tmp 2>/dev/null | wc -l) RUN=$(ls -A /run/agentor | grep -c '^\\.\\(agentor-cli\\|ssh-keys\\)\\.' || true)\"");
    expect(leftovers.trim()).toBe('TMP=0 RUN=0');
  });

  test('the signing key signs git commits and the signatures verify', async () => {
    expect((await execOk(ctx, workerId, 'git config --global --get gpg.format')).trim()).toBe('ssh');
    expect((await execOk(ctx, workerId, 'git config --global --get user.signingkey')).trim()).toBe(`${KEY_DIR}/${signing.name}`);
    expect((await execOk(ctx, workerId, 'git config --global --get commit.gpgsign')).trim()).toBe('true');

    const out = await execOk(ctx, workerId,
      'd=$(mktemp -d) && cd "$d" && git init -q && git commit -q --allow-empty -m t2-signed '
        + '&& git log -1 --format=%G? && git log --show-signature -1 2>&1');
    const [status, ...rest] = out.split('\n');
    expect(status).toBe('G');
    const log = rest.join('\n');
    expect(log).toContain('Good "git" signature');
    expect(log).toContain(user!.email);
    expect(log).toContain(signing.fingerprint);
  });

  test('the worker gets exactly its attached private keys from the worker-self API', async () => {
    const { status, body } = await workerSelf(ctx, workerId, 'GET', '/ssh-keys');
    expect(status).toBe(200);
    expect(body.gitSigningKeyId).toBe(signing.id);
    expect((body.keys as Array<{ id: string }>).map((k) => k.id)).toEqual([signing.id, deploy.id]);
    for (const k of body.keys as Array<{ name: string; publicKey: string; privateKey: string }>) {
      expect(k.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe(true);
      expect(k.publicKey.startsWith('ssh-ed25519 ')).toBe(true);
    }

    const list = await execOk(ctx, workerId, 'agentor ssh-keys list');
    const signingLine = list.split('\n').find((l) => l.startsWith(`${signing.name} `));
    expect(signingLine).toContain('(git signing)');
    expect(signingLine).toContain(signing.fingerprint);
    expect(list).toContain(`${deploy.name} `);
    expect(list).not.toContain('PRIVATE KEY');
  });

  test('only attached keys of the worker\'s owner can be referenced', async ({ request }) => {
    const api = new ApiClient(ctx);
    // The signing key must be one of the attached keys.
    expect((await api.updateContainerSettings(workerId, { gitSigningKeyId: unattached.id })).status).toBe(400);
    // Another user's key ids are unknown to them (the admin creating a worker with one).
    const foreign = await new ApiClient(request).createContainer({ sshKeyIds: [signing.id] });
    expect(foreign.status).toBe(400);
    expect((await container())?.gitSigningKeyId).toBe(signing.id);
  });

  test('renaming an attached key renames its file in the worker', async () => {
    const newName = `deploy-renamed-${Date.now().toString(36)}`;
    const res = await ctx.patch(`/api/account/ssh-keys/${deploy.id}`, { data: { name: newName } });
    expect(res.status()).toBe(200);
    const oldName = deploy.name;
    deploy = await res.json();

    await expect.poll(async () => (await execInWorker(ctx, workerId,
      `test -f ${KEY_DIR}/${newName} && test ! -e ${KEY_DIR}/${oldName} && echo moved`)).stdout.trim(), { timeout: 20_000 })
      .toBe('moved');
    const config = await execOk(ctx, workerId, 'cat ~/.ssh/config');
    expect(config).toContain(`IdentityFile ${KEY_DIR}/${newName}`);
    expect(config).not.toContain(`IdentityFile ${KEY_DIR}/${oldName}`);
  });

  test('detaching keys removes their files, config entries and git signing at once', async () => {
    const patch = await new ApiClient(ctx).updateContainerSettings(workerId, { sshKeyIds: [deploy.id], gitSigningKeyId: null });
    expect(patch.status).toBe(200);
    expect(patch.body.sshKeyIds).toEqual([deploy.id]);
    expect(patch.body.gitSigningKeyId ?? null).toBeNull();
    expect(patch.body.pendingRebuild).toBeFalsy();

    await expect.poll(async () => (await execInWorker(ctx, workerId, `test -e ${KEY_DIR}/${signing.name}`)).exitCode, { timeout: 20_000 })
      .toBe(1);
    expect((await execInWorker(ctx, workerId, 'git config --global --get user.signingkey')).exitCode).toBe(1);
    const config = await execOk(ctx, workerId, 'cat ~/.ssh/config');
    expect(config).not.toContain(`${KEY_DIR}/${signing.name}`);
    expect(config).toContain(`IdentityFile ${KEY_DIR}/${deploy.name}`);

    // Commits are unsigned again — and still work.
    const status = await execOk(ctx, workerId,
      'd=$(mktemp -d) && cd "$d" && git init -q && git commit -q --allow-empty -m t2-unsigned && git log -1 --format=%G?');
    expect(status.trim()).toBe('N');
  });

  test('deleting an account key detaches it from the worker', async () => {
    const del = await ctx.delete(`/api/account/ssh-keys/${deploy.id}`);
    expect(del.status()).toBe(200);

    expect((await container())?.sshKeyIds ?? []).toEqual([]);
    await expect.poll(async () => (await execOk(ctx, workerId, `ls -A ${KEY_DIR} 2>/dev/null | wc -l`)).trim(), { timeout: 20_000 })
      .toBe('0');
    const block = await execOk(ctx, workerId,
      "if grep -q 'agentor ssh-keys' ~/.ssh/config 2>/dev/null; then echo present; else echo absent; fi");
    expect(block.trim()).toBe('absent');
    const keys = await workerSelf(ctx, workerId, 'GET', '/ssh-keys');
    expect(keys.body).toEqual({ keys: [], gitSigningKeyId: null });
  });
});
