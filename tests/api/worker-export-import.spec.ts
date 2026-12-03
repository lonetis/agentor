import { test, expect, request as playwrightRequest } from '@playwright/test';
import zlib from 'node:zlib';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerRunning, uniquePort,
} from '../helpers/worker-lifecycle';
import { makeTar } from '../helpers/tar';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const UNAUTH_OPTS = {
  baseURL: BASE_URL,
  extraHTTPHeaders: { Origin: BASE_URL },
  storageState: { cookies: [], origins: [] },
};

/** Reads one entry of an uncompressed tar (512-byte headers, octal sizes). */
function tarEntry(tar: Buffer, name: string): Buffer | undefined {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const entryName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    if (!entryName) return undefined;
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8);
    if (entryName.replace(/^\.\//, '') === name) return tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

test.describe('Worker export', () => {
  // One worker for the describe: run in order in one Playwright worker.
  test.describe.configure({ mode: 'default' });

  let workerId: string;
  let envId: string | undefined;
  const envName = `export-env-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request, { name: envName, initScript: 'echo env-init', platformAccess: 'self' })).id;
    workerId = (await createWorker(request, {
      environmentId: envId,
      setupScript: 'echo export-setup',
      initScript: 'echo export-init',
    })).id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await cleanupEnvironment(request, envId);
  });

  test('the manifest carries the worker\'s scripts and the embedded environment', async ({ request }) => {
    const { status, body } = await new ApiClient(request).exportWorker(workerId, false);
    expect(status).toBe(200);
    const raw = tarEntry(Buffer.from(body), 'manifest.json');
    expect(raw, 'manifest.json entry').toBeTruthy();
    const manifest = JSON.parse(raw!.toString('utf8'));
    expect(manifest.worker).toMatchObject({ setupScript: 'echo export-setup', initScript: 'echo export-init' });
    // SSH key attachments and the list position are per install — not exported.
    expect(manifest.worker.sshKeyIds).toBeUndefined();
    expect(manifest.worker.sortOrder).toBeUndefined();
    expect(manifest.environment).toMatchObject({ id: envId, name: envName, initScript: 'echo env-init', platformAccess: 'self', dockerEnabled: false });
    expect(manifest.environment.enabledCapabilityIds).toBeUndefined();
    expect(manifest.contents).toMatchObject({ rootfs: false, workspace: true, agents: true });
  });

  test('streams a tar bundle with manifest + volume tars (no rootfs)', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, headers, body } = await api.exportWorker(workerId, false);
    expect(status).toBe(200);
    expect(headers['content-type']).toContain('application/x-tar');
    expect(headers['content-disposition']).toContain('worker-export.tar');
    expect(body.length).toBeGreaterThan(0);

    // The outer bundle is an uncompressed tar — entry names appear verbatim in
    // the 512-byte headers, so we can assert layout without a tar parser.
    const text = Buffer.from(body).toString('latin1');
    expect(text).toContain('manifest.json');
    expect(text).toContain('workspace.tar.gz');
    expect(text).toContain('agents.tar.gz');
    // includeRootfs=false omits the filesystem snapshot.
    expect(text).not.toContain('rootfs.tar.gz');
  });

  test('export 404 for an unknown worker', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.exportWorker('00000000-0000-0000-0000-000000000000', false);
    expect(status).toBe(404);
  });

  test('export of a stopped worker still succeeds (running or stopped)', async ({ request }) => {
    const api = new ApiClient(request);
    const worker = await createWorker(request, { environmentId: envId });
    try {
      await api.stopContainer(worker.id);
      const { status } = await api.exportWorker(worker.id, false);
      expect(status).toBe(200);
    } finally {
      await cleanupWorker(request, worker.id);
    }
  });

  test('export of an archived worker is a client error (never a 500)', async ({ request }) => {
    const api = new ApiClient(request);
    const worker = await createWorker(request, { environmentId: envId });
    await api.archiveContainer(worker.id);
    try {
      // An archived worker has no live container — the export endpoint must
      // reject it with a 4xx, not surface a raw 500.
      const { status } = await api.exportWorker(worker.id, false);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    } finally {
      await api.deleteArchivedWorker(worker.id);
    }
  });

  test('export requires auth', async () => {
    const ctx = await playwrightRequest.newContext(UNAUTH_OPTS);
    try {
      const api = new ApiClient(ctx);
      const { status } = await api.exportWorker(workerId, false);
      expect(status).toBe(401);
    } finally {
      await ctx.dispose();
    }
  });
});

test.describe('Worker import', () => {
  test('rejects an invalid bundle with 400', async ({ request }) => {
    const api = new ApiClient(request);
    const { status } = await api.importWorker(Buffer.from('this is not a tar bundle'));
    expect(status).toBe(400);
  });

  test('requires auth', async () => {
    const ctx = await playwrightRequest.newContext(UNAUTH_OPTS);
    try {
      const api = new ApiClient(ctx);
      const { status } = await api.importWorker(Buffer.from('x'.repeat(64)));
      expect(status).toBe(401);
    } finally {
      await ctx.dispose();
    }
  });
});

test.describe.serial('Worker export/import round-trip', () => {
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    envId = (await createTestEnvironment(request, { initScript: 'echo roundtrip-env-init' })).id;
  });

  test.afterAll(async ({ request }) => {
    await cleanupEnvironment(request, envId);
  });

  test('restores the workspace, settings, and a fresh identity', async ({ request }) => {
    test.setTimeout(300_000);
    const api = new ApiClient(request);
    const { body: key } = await api.createAccountSshKey({ name: `export-key-${Date.now()}` });
    const src = await createWorker(request, {
      environmentId: envId,
      setupScript: 'echo roundtrip-setup',
      initScript: 'echo roundtrip-init',
      sshKeyIds: [key.id],
    });
    const marker = `AGENTOR_IMPORT_MARKER_${Date.now()}.txt`;
    let importedId: string | undefined;

    try {
      // Put a uniquely-named file in the source workspace.
      const up = await api.uploadToWorkspace(src.id, [{ name: marker, content: Buffer.from('round-trip-payload') }]);
      expect(up.status).toBe(200);

      // Export (no rootfs — fast) then import as a new worker.
      const exported = await api.exportWorker(src.id, false);
      expect(exported.status).toBe(200);

      const imported = await api.importWorker(Buffer.from(exported.body), 'imported-roundtrip');
      expect(imported.status).toBe(201);
      expect(imported.body.id).toBeTruthy();
      // Fresh identity — never the source id.
      expect(imported.body.id).not.toBe(src.id);
      expect(imported.body.containerName).toBe(`agentor-worker-${imported.body.id}`);
      expect(imported.body.displayName).toBe('imported-roundtrip');
      importedId = imported.body.id;
      // The worker's scripts come along; the environment with the same name is
      // reused; SSH key attachments (per install) do not.
      expect(imported.body).toMatchObject({ setupScript: 'echo roundtrip-setup', initScript: 'echo roundtrip-init', environmentId: envId });
      expect(imported.body.sshKeyIds ?? []).toEqual([]);
      expect(imported.body.sortOrder).toBeGreaterThan(src.sortOrder as number);

      await waitForWorkerRunning(request, importedId!, 90_000);

      // The restored workspace must contain the marker file.
      const dl = await api.downloadWorkspace(importedId!);
      expect(dl.status).toBe(200);
      const tar = zlib.gunzipSync(Buffer.from(dl.body)).toString('latin1');
      expect(tar).toContain(marker);
    } finally {
      if (importedId) await cleanupWorker(request, importedId);
      await cleanupWorker(request, src.id);
      await api.deleteAccountSshKey(key.id).catch(() => {});
    }
  });

  test('recreates port mappings for the imported worker', async ({ request }) => {
    test.setTimeout(300_000);
    const api = new ApiClient(request);
    const src = await createWorker(request, { environmentId: envId });
    let importedId: string | undefined;
    let mappedPort: number | undefined;

    try {
      // Add a port mapping, then export.
      const ext = 40000 + Math.floor(Math.random() * 20000);
      const pm = await api.createPortMapping({ externalPort: ext, internalPort: 8080, type: 'localhost', workerId: src.id });
      expect(pm.status).toBe(201);

      const exported = await api.exportWorker(src.id, false);
      expect(exported.status).toBe(200);

      // Remove the source so its external port frees up, then import.
      await cleanupWorker(request, src.id);

      const imported = await api.importWorker(Buffer.from(exported.body), 'imported-with-mapping');
      expect(imported.status).toBe(201);
      importedId = imported.body.id;
      mappedPort = ext;

      await waitForWorkerRunning(request, importedId!, 90_000);

      // The exported mapping is recreated for the new worker (same external port).
      const { body: mappings } = await api.listPortMappings();
      const recreated = mappings.find((m: { externalPort: number; containerName: string }) =>
        m.externalPort === ext && m.containerName === `agentor-worker-${importedId}`);
      expect(recreated).toBeTruthy();
    } finally {
      if (mappedPort) await api.deletePortMapping(mappedPort).catch(() => {});
      if (importedId) await cleanupWorker(request, importedId);
      await cleanupWorker(request, src.id);
    }
  });
});

/** A bundle holding nothing but a manifest (no volumes, no rootfs). */
function manifestBundle(overrides: { worker?: Record<string, unknown>; environment?: Record<string, unknown>; portMappings?: unknown[]; domainMappings?: unknown[] }): Buffer {
  const manifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    source: { id: 'src', displayName: 'src', containerName: 'agentor-worker-src', imageName: 'agentor-worker:latest' },
    worker: { displayName: 'bundle-worker', repos: [], mounts: [], setupScript: '', initScript: '', ...overrides.worker },
    environment: {
      id: '11111111-2222-4333-8444-555555555555',
      builtIn: false,
      userId: 'someone-else',
      name: `import-env-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      cpuLimit: 0,
      memoryLimit: '',
      networkMode: 'full',
      allowedDomains: [],
      includePackageManagerDomains: false,
      dockerEnabled: false,
      envVars: '',
      setupScript: '',
      initScript: '',
      exposeApis: { portMappings: true, domainMappings: true, usage: true },
      platformAccess: 'self',
      enabledGitProviderIds: null,
      ...overrides.environment,
    },
    portMappings: overrides.portMappings ?? [],
    domainMappings: overrides.domainMappings ?? [],
    contents: { rootfs: false, workspace: false, agents: false },
  };
  return makeTar([{ name: 'manifest.json', content: JSON.stringify(manifest) }]);
}

async function environmentNamed(request: import('@playwright/test').APIRequestContext, name: string) {
  const { body } = await new ApiClient(request).listEnvironments();
  return (body as Array<{ id: string; name: string }>).find((e) => e.name === name);
}

test.describe('Worker import validation', () => {
  test('an invalid embedded environment rejects the bundle before anything is created', async ({ request }) => {
    const api = new ApiClient(request);
    for (const environment of [
      { name: `bad-mem-${Date.now()}`, memoryLimit: '4 gigs' },
      // `#` would match every domain in the worker's dnsmasq allow-list.
      { name: `bad-domain-${Date.now()}`, networkMode: 'custom', allowedDomains: ['#'] },
    ]) {
      const res = await api.importWorker(manifestBundle({ environment }));
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(JSON.stringify(res.body)).toContain('Invalid worker export bundle');
      expect(await environmentNamed(request, environment.name)).toBeUndefined();
    }
  });

  test('unsafe mounts and oversized scripts are 400s and leave no environment behind', async ({ request }) => {
    const api = new ApiClient(request);
    const mountsEnv = `mounts-env-${Date.now()}`;
    const mounts = await api.importWorker(manifestBundle({
      environment: { name: mountsEnv },
      worker: { mounts: [{ source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] },
    }));
    expect(mounts.status, JSON.stringify(mounts.body)).toBe(400);
    expect(JSON.stringify(mounts.body)).toContain('mounts');
    expect(await environmentNamed(request, mountsEnv)).toBeUndefined();

    const scriptEnv = `script-env-${Date.now()}`;
    const script = await api.importWorker(manifestBundle({
      environment: { name: scriptEnv },
      worker: { setupScript: 'x'.repeat(70 * 1024) },
    }));
    expect(script.status, JSON.stringify(script.body)).toBe(400);
    expect(JSON.stringify(script.body)).toContain('setupScript');
    expect(await environmentNamed(request, scriptEnv)).toBeUndefined();
  });

  test('invalid or unbindable mappings and unknown git providers are skipped; Traefik keeps working', async ({ request }) => {
    test.setTimeout(240_000);
    const api = new ApiClient(request);
    const status = (await api.getDomainMapperStatus()).body as { dashboardUrl?: string | null; baseDomains?: string[] };
    const valid = uniquePort();
    const badInternal = uniquePort();
    const badType = uniquePort();
    const portMappings: unknown[] = [
      { externalPort: 70000, internalPort: 80, type: 'localhost' },
      { externalPort: valid, internalPort: 8080, type: 'localhost' },
      { externalPort: badInternal, internalPort: 0, type: 'localhost' },
      { externalPort: badType, internalPort: 8080, type: 'bogus' },
    ];
    // 443 is reserved for Traefik's websecure entrypoint while the dashboard
    // (or domain routing) is served through Traefik.
    if (status.dashboardUrl) portMappings.push({ externalPort: 443, internalPort: 8443, type: 'external' });
    const envName = `import-mappings-${Date.now()}`;
    const res = await api.importWorker(manifestBundle({
      environment: { name: envName },
      worker: { repos: [{ provider: 'gitlab-not-configured-here', url: 'group/project' }] },
      portMappings,
      domainMappings: [
        { subdomain: 'not a label!', baseDomain: status.baseDomains?.[0] ?? 'example.invalid', path: '', protocol: 'http', wildcard: false, internalPort: 8080 },
      ],
    }), 'import-validation');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.id as string;
    const envId = res.body.environmentId as string;
    let probePort: number | undefined;
    try {
      // The repo on a provider this installation lacks was dropped.
      expect(res.body.repos ?? []).toEqual([]);
      const { body: ports } = await api.listPortMappings();
      const mine = (ports as Array<{ externalPort: number; containerName: string }>)
        .filter((m) => m.containerName === `agentor-worker-${id}`)
        .map((m) => m.externalPort);
      expect(mine).toEqual([valid]);
      const { body: domains } = await api.listDomainMappings();
      expect((domains as Array<{ containerName: string }>).filter((m) => m.containerName === `agentor-worker-${id}`)).toEqual([]);

      // Nothing unbindable was left in the store: a new mapping still applies.
      await waitForWorkerRunning(request, id, 90_000);
      probePort = uniquePort();
      const probe = await api.createPortMapping({ externalPort: probePort, internalPort: 8080, type: 'localhost', workerId: id });
      expect(probe.status, JSON.stringify(probe.body)).toBe(201);
    } finally {
      if (probePort) await api.deletePortMapping(probePort).catch(() => {});
      await api.deletePortMapping(valid).catch(() => {});
      await cleanupWorker(request, id);
      await cleanupEnvironment(request, envId);
    }
  });
});
