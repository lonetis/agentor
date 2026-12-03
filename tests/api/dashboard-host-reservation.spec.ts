import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { ApiClient } from '../helpers/api-client';
import { createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, uniquePort } from '../helpers/worker-lifecycle';
import { workerSelf } from '../helpers/worker-exec';

// The dashboard host (DASHBOARD_SUBDOMAIN.DASHBOARD_BASE_DOMAIN) is reserved:
// no domain mapping may claim it, exactly or through a wildcard, on any route
// (dashboard, batch, worker-self). A mapping on it would route dashboard
// traffic (login passwords, session cookies, the app's JS) to a worker. The
// dashboard router also gets an explicit top priority, and Traefik only sees
// its own data directory. Needs a dashboard subdomain (the dockerized stack
// has dash.docker.localhost); skipped otherwise.

interface MapperStatus {
  enabled: boolean;
  baseDomains: string[];
  baseDomainConfigs: { domain: string; challengeType: string }[];
  dashboardUrl?: string;
}

function docker(...args: string[]): string | null {
  try {
    return execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

test.describe.serial('Dashboard host reservation', () => {
  let status: MapperStatus;
  let dashHost = '';
  let dashSub = '';
  let dashBase = '';
  let otherBase = '';
  let envId: string | undefined;
  let workerId = '';

  test.beforeAll(async ({ request }) => {
    status = (await new ApiClient(request).getDomainMapperStatus()).body;
    test.skip(!status.enabled || !status.dashboardUrl, 'needs BASE_DOMAINS with a DASHBOARD_SUBDOMAIN');
    dashHost = new URL(status.dashboardUrl!).hostname;
    dashBase = status.baseDomains.find((d) => dashHost.endsWith(`.${d}`)) ?? '';
    dashSub = dashHost.slice(0, -dashBase.length - 1);
    otherBase = status.baseDomains.find((d) => d !== dashBase) ?? '';
    envId = (await createTestEnvironment(request)).id;
    workerId = (await createWorker(request, { environmentId: envId })).id;
  });

  test.afterAll(async ({ request }) => {
    if (workerId) await cleanupWorker(request, workerId);
    await cleanupEnvironment(request, envId);
  });

  test('the exact dashboard host is refused for every protocol, with or without a path', async ({ request }) => {
    const api = new ApiClient(request);
    for (const item of [
      { protocol: 'https' },
      { protocol: 'http' },
      { protocol: 'tcp' },
      { protocol: 'https', path: '/_nuxt' },
      { protocol: 'https', subdomain: dashSub.toUpperCase() },
    ]) {
      const { status: code, body } = await api.createDomainMapping({
        subdomain: dashSub,
        baseDomain: dashBase,
        internalPort: uniquePort(),
        workerId,
        ...item,
      });
      expect(code, JSON.stringify(item)).toBe(409);
      expect(body.statusMessage).toContain('reserved for the Agentor dashboard');
    }
  });

  test('a wildcard that would match the dashboard host is refused', async ({ request }) => {
    const api = new ApiClient(request);
    // Bare-domain wildcard on the dashboard's base domain: *.docker.localhost.
    const bare = await api.createDomainMapping({
      subdomain: '', baseDomain: dashBase, protocol: 'https', wildcard: true, internalPort: uniquePort(), workerId,
    });
    expect(bare.status).toBe(409);
    expect(bare.body.statusMessage).toContain(`would also match '${dashHost}'`);
    // A TCP wildcard would win over every HTTP router on the same SNI name.
    const tcp = await api.createDomainMapping({
      subdomain: '', baseDomain: dashBase, protocol: 'tcp', wildcard: true, internalPort: uniquePort(), workerId,
    });
    expect(tcp.status).toBe(409);
  });

  test('neighbouring hosts stay available', async ({ request }) => {
    const api = new ApiClient(request);
    const created: string[] = [];
    try {
      // A wildcard one level deeper than the dashboard (*.x.<base>) never matches it.
      const sibling = await api.createDomainMapping({
        subdomain: `rsv-${Date.now().toString(36)}`, baseDomain: dashBase, protocol: 'https', wildcard: true, internalPort: uniquePort(), workerId,
      });
      expect(sibling.status, JSON.stringify(sibling.body)).toBe(201);
      created.push(sibling.body.id);
      // The dashboard name as a deeper subdomain is a different host.
      const deeper = await api.createDomainMapping({
        subdomain: `x${Date.now().toString(36)}.${dashSub}`, baseDomain: dashBase, protocol: 'https', internalPort: uniquePort(), workerId,
      });
      expect(deeper.status, JSON.stringify(deeper.body)).toBe(201);
      created.push(deeper.body.id);
      if (otherBase) {
        // The same subdomain on another base domain is not the dashboard.
        const other = await api.createDomainMapping({
          subdomain: dashSub, baseDomain: otherBase, protocol: 'https', path: `/rsv-${Date.now().toString(36)}`, internalPort: uniquePort(), workerId,
        });
        expect(other.status, JSON.stringify(other.body)).toBe(201);
        created.push(other.body.id);
      }
    } finally {
      for (const id of created) await api.deleteDomainMapping(id);
    }
  });

  test('a batch with one reserved item is rejected as a whole', async ({ request }) => {
    const api = new ApiClient(request);
    const okSub = `rsvb-${Date.now().toString(36)}`;
    const { status: code, body } = await api.createDomainMappingsBatch({
      items: [
        { subdomain: okSub, baseDomain: dashBase, protocol: 'https', internalPort: uniquePort(), workerId },
        { subdomain: dashSub, baseDomain: dashBase, protocol: 'https', internalPort: uniquePort(), workerId },
      ],
    });
    expect(code).toBe(409);
    expect(body.statusMessage).toContain('reserved for the Agentor dashboard');
    const { body: list } = await api.listDomainMappings();
    expect(list.some((m: { subdomain: string }) => m.subdomain === okSub)).toBe(false);
  });

  test('a worker cannot claim the dashboard host through the worker-self API', async ({ request }) => {
    const single = await workerSelf(request, workerId, 'POST', '/domain-mappings', {
      subdomain: dashSub, baseDomain: dashBase, protocol: 'https', path: '/_nuxt', internalPort: 8080,
    });
    expect(single.status, single.text).toBe(409);
    expect(single.text).toContain('reserved for the Agentor dashboard');

    const batch = await workerSelf(request, workerId, 'POST', '/domain-mappings/batch', {
      items: [{ subdomain: '', baseDomain: dashBase, protocol: 'tcp', wildcard: true, internalPort: 8080 }],
    });
    expect(batch.status, batch.text).toBe(409);

    const mine = await workerSelf(request, workerId, 'GET', '/domain-mappings');
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual([]);
  });

  test('the dashboard router outranks every mapping and Traefik only mounts its own data directory', async () => {
    const config = docker('exec', 'agentor-orchestrator', 'cat', '/data/traefik/traefik-config.yml');
    test.skip(config === null, 'needs docker access to the orchestrator container');
    expect(config).toMatch(/dashboard:\n(?:\s+.+\n)*?\s+priority: 1000000\n/);

    const mounts = docker('inspect', '--format', '{{json .Mounts}}', 'agentor-traefik');
    test.skip(mounts === null, 'Traefik is not running');
    const list = JSON.parse(mounts!) as { Destination: string; Source: string }[];
    const data = list.find((m) => m.Destination === '/data');
    expect(data, 'Traefik has a /data mount').toBeTruthy();
    expect(data!.Source).toMatch(/\/traefik$/);
    // Users' secrets, the auth database and its secret are not in Traefik's view.
    const listing = docker('exec', 'agentor-traefik', 'ls', '/data')?.split('\n') ?? [];
    expect(listing).toContain('traefik-config.yml');
    for (const secret of ['auth.db', 'auth.secret', 'users']) expect(listing).not.toContain(secret);
  });
});
