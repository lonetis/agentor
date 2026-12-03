import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard, openSidebarTab, sidebarTab } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

/** The Domain mappings section of the Mappings tab. */
function domainSection(page: Page): Locator {
  return page.locator('aside section[aria-labelledby="domain-mappings-heading"]');
}

/** Open the Mappings tab, then the "New domain mapping" form, and return the form. */
async function openDmForm(page: Page): Promise<Locator> {
  await goToDashboard(page);
  await openSidebarTab(page, 'mappings');
  const section = domainSection(page);
  const add = section.getByRole('button', { name: 'Add domain mapping' });
  await expect(add).toBeVisible({ timeout: 15_000 });
  await add.click();
  const form = section.getByRole('form', { name: 'New domain mapping' });
  await expect(form).toBeVisible({ timeout: 10_000 });
  return form;
}

/** A protocol toggle of the form ("http" / "https" / "tcp"). */
function protocolButton(form: Locator, protocol: 'http' | 'https' | 'tcp'): Locator {
  return form.getByRole('group', { name: 'Protocol' }).getByRole('button', { name: protocol, exact: true });
}

/** The row of a mapping whose host contains `host`. */
function mappingRow(page: Page, host: string): Locator {
  return domainSection(page).locator('li').filter({ hasText: host });
}

test.describe('Domain Mappings Panel', () => {

  test('domain mapper status endpoint returns enabled flag', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.getDomainMapperStatus();
    expect(status).toBe(200);
    expect(typeof body.enabled).toBe('boolean');
  });

  test('domain mapper status includes baseDomains array', async ({ request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    expect(Array.isArray(body.baseDomains)).toBe(true);
  });

  test('the Domain mappings section shows in the Mappings tab only when enabled', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    await goToDashboard(page);
    await expect(sidebarTab(page, 'mappings')).toBeVisible();
    await openSidebarTab(page, 'mappings');
    if (body.enabled) {
      await expect(page.locator('aside').getByRole('heading', { name: 'Domain mappings' })).toBeVisible({ timeout: 10_000 });
    } else {
      await expect(page.locator('aside').getByRole('heading', { name: 'Domain mappings' })).toHaveCount(0);
    }
  });

  test('domain mappings list endpoint returns array', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.listDomainMappings();
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  test('shows the Add domain mapping button when enabled', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled (BASE_DOMAINS not set)');

    await goToDashboard(page);
    await openSidebarTab(page, 'mappings');
    const add = domainSection(page).getByRole('button', { name: 'Add domain mapping' });
    await expect(add).toBeVisible({ timeout: 10_000 });
    await expect(add).toHaveText('Add');
  });

  test('shows an empty state when there are no domain mappings', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    await page.route((url) => url.pathname === '/api/domain-mappings', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
        : route.continue());

    await goToDashboard(page);
    await openSidebarTab(page, 'mappings');
    await expect(domainSection(page).getByText(/No domain mappings\./)).toBeVisible({ timeout: 10_000 });
  });

  test('Add opens the domain mapping form', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByRole('button', { name: 'Add mapping' })).toBeVisible();
    await expect(form.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(form.getByLabel('Subdomain (optional)')).toBeVisible();
    await expect(form.getByLabel('Internal port')).toBeVisible();
    await expect(form.getByRole('combobox', { name: 'Worker' })).toBeVisible();
  });

  test('the protocol group has http, https and tcp toggles, http selected', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    for (const p of ['http', 'https', 'tcp'] as const) {
      await expect(protocolButton(form, p)).toBeVisible();
    }
    await expect(protocolButton(form, 'http')).toHaveAttribute('aria-pressed', 'true');
    await expect(protocolButton(form, 'tcp')).toHaveAttribute('aria-pressed', 'false');
  });

  test('tcp is exclusive while http and https combine', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    const tlsDomain = body.baseDomainConfigs.some((c: { domain: string; challengeType: string }) =>
      c.domain === body.baseDomains[0] && c.challengeType !== 'none');
    test.skip(!tlsDomain, 'The first base domain has no TLS (https/tcp disabled)');

    const form = await openDmForm(page);
    await protocolButton(form, 'https').click();
    await expect(protocolButton(form, 'http')).toHaveAttribute('aria-pressed', 'true');
    await expect(protocolButton(form, 'https')).toHaveAttribute('aria-pressed', 'true');
    await protocolButton(form, 'tcp').click();
    await expect(protocolButton(form, 'tcp')).toHaveAttribute('aria-pressed', 'true');
    await expect(protocolButton(form, 'http')).toHaveAttribute('aria-pressed', 'false');
    await expect(protocolButton(form, 'https')).toHaveAttribute('aria-pressed', 'false');
  });

  test('domain mapping form shows Basic auth checkbox for http protocol', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.locator('[data-testid="basic-auth-checkbox"]')).toBeVisible({ timeout: 10_000 });
  });

  test('domain mapping form Cancel closes the form', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(form).toHaveCount(0, { timeout: 10_000 });
    await expect(domainSection(page).getByRole('button', { name: 'Add domain mapping' })).toBeVisible();
  });

  test('the form shows the base domains', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    if (body.baseDomains.length > 1) {
      // Several base domains: a "Base domains" toggle group, the first selected.
      const group = form.getByRole('group', { name: 'Base domains' });
      for (const d of body.baseDomains) {
        await expect(group.getByRole('button', { name: `.${d}`, exact: true })).toBeVisible();
      }
      await expect(group.getByRole('button', { name: `.${body.baseDomains[0]}`, exact: true })).toHaveAttribute('aria-pressed', 'true');
    } else {
      await expect(form.getByText(`.${body.baseDomains[0]}`, { exact: true })).toBeVisible();
    }
  });

  test('submitting without a worker shows the validation error', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await form.getByRole('button', { name: 'Add mapping' }).click();
    const error = form.getByTestId('domain-mapping-error');
    await expect(error).toBeVisible();
    await expect(error).toHaveAttribute('role', 'alert');
    await expect(error).toContainText('Select a worker');
  });

  test('API-created domain mapping appears in panel', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: mapperStatus } = await api.getDomainMapperStatus();
    test.skip(!mapperStatus.enabled, 'Domain mapping not enabled');

    const container = await createWorker(request);
    const uniqueSub = `uipanel-${Date.now()}`;

    try {
      const { body: mapping } = await api.createDomainMapping({
        subdomain: uniqueSub,
        baseDomain: mapperStatus.baseDomains[0],
        protocol: 'https',
        workerId: container.id,
        internalPort: 8080,
      });

      try {
        await goToDashboard(page);
        await openSidebarTab(page, 'mappings');
        const row = mappingRow(page, uniqueSub);
        await expect(row).toBeVisible({ timeout: 15_000 });
        await expect(row.getByText('https', { exact: true })).toBeVisible();
        await expect(row.getByText(':8080', { exact: true })).toBeVisible();
        await expect(row.getByRole('button', { name: 'Remove mapping' })).toBeVisible();
      } finally {
        await api.deleteDomainMapping(mapping.id);
      }
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('domain mapping form shows path input for http protocol', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByLabel('Path (optional)')).toBeVisible({ timeout: 10_000 });
  });

  test('switching protocol to TCP hides path input', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByLabel('Path (optional)')).toBeVisible({ timeout: 10_000 });
    await protocolButton(form, 'tcp').click();
    await expect(form.getByLabel('Path (optional)')).toBeHidden({ timeout: 10_000 });
  });

  test('API-created mapping with path shows path in display', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: mapperStatus } = await api.getDomainMapperStatus();
    test.skip(!mapperStatus.enabled, 'Domain mapping not enabled');

    const container = await createWorker(request);
    const uniqueSub = `uipath-${Date.now()}`;

    try {
      const { body: mapping } = await api.createDomainMapping({
        subdomain: uniqueSub,
        baseDomain: mapperStatus.baseDomains[0],
        protocol: 'http',
        workerId: container.id,
        internalPort: 8080,
        path: '/api',
      });

      try {
        await goToDashboard(page);
        await openSidebarTab(page, 'mappings');
        await expect(domainSection(page).getByText(`${uniqueSub}.${mapperStatus.baseDomains[0]}/api`, { exact: true }))
          .toBeVisible({ timeout: 15_000 });
      } finally {
        await api.deleteDomainMapping(mapping.id);
      }
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('switching protocol to TCP hides Basic auth checkbox', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    // Target the checkbox via its testid: the TCP explanation card also says "Basic auth".
    const basicAuthCheckbox = form.locator('[data-testid="basic-auth-checkbox"]');
    await expect(basicAuthCheckbox).toBeVisible({ timeout: 10_000 });
    await protocolButton(form, 'tcp').click();
    await expect(basicAuthCheckbox).toBeHidden({ timeout: 10_000 });
  });

  test('checking Basic auth shows username and password inputs', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByLabel('Username', { exact: true })).toBeHidden();
    await form.locator('[data-testid="basic-auth-checkbox"]').check();
    await expect(form.getByLabel('Username', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(form.getByLabel('Password', { exact: true })).toBeVisible();
    // The browser must not fill the dashboard login in here.
    await expect(form.getByLabel('Username', { exact: true })).toHaveAttribute('autocomplete', 'off');
    await expect(form.getByLabel('Password', { exact: true })).toHaveAttribute('autocomplete', 'new-password');
  });

  test('wildcard checkbox is present in the form', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.locator('[data-testid="wildcard-checkbox"]')).toBeVisible({ timeout: 10_000 });
    await expect(form.getByText('Wildcard subdomain', { exact: true })).toBeVisible();
  });

  test('wildcard checkbox is enabled for wildcard-capable base domains', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    const wildcardable = body.baseDomainConfigs.some((c: { challengeType: string }) => c.challengeType !== 'http');
    test.skip(!wildcardable, 'No wildcard-capable base domain in config');

    const form = await openDmForm(page);
    const checkbox = form.locator('[data-testid="wildcard-checkbox"]');
    await expect(checkbox).toBeVisible({ timeout: 10_000 });
    await expect(checkbox).toBeEnabled();
  });

  test('checking wildcard shows the live match preview', async ({ page, request }) => {
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    const wildcardable = body.baseDomainConfigs.some((c: { challengeType: string }) => c.challengeType !== 'http');
    test.skip(!wildcardable, 'No wildcard-capable base domain in config');

    const form = await openDmForm(page);
    await form.getByLabel('Subdomain (optional)').fill('api');
    await form.locator('[data-testid="wildcard-checkbox"]').check();
    await expect(form.getByText(/matches \*\.api\./)).toBeVisible({ timeout: 10_000 });
  });

  test('TCP form shows an explanation note in place of Basic auth', async ({ page, request }) => {
    // When TCP is selected, Basic auth is hidden (Traefik cannot do HTTP auth on
    // raw TCP routers); an informative hint takes its place.
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    const tlsCapable = body.baseDomainConfigs.some(
      (c: { challengeType: string }) => c.challengeType !== 'http' && c.challengeType !== 'none',
    );
    test.skip(!tlsCapable, 'No TLS-capable base domain');

    const form = await openDmForm(page);
    const basicAuthCheckbox = form.locator('[data-testid="basic-auth-checkbox"]');
    await expect(basicAuthCheckbox).toBeVisible({ timeout: 10_000 });
    await expect(form.locator('[data-testid="tcp-no-auth-hint"]')).toBeHidden();

    await protocolButton(form, 'tcp').click();
    await expect(basicAuthCheckbox).toBeHidden({ timeout: 10_000 });
    const hint = form.locator('[data-testid="tcp-no-auth-hint"]');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText('does not apply to TCP routes');
    await expect(hint).toContainText('Basic auth');
  });

  test('wildcard checkbox remains visible and enabled when TCP protocol is selected', async ({ page, request }) => {
    // TCP supports wildcard via `HostSNI || HostSNIRegexp`, so the checkbox must
    // not be hidden with the http-only fields.
    const { body } = await new ApiClient(request).getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    const tlsCapable = body.baseDomainConfigs.some(
      (c: { challengeType: string }) => c.challengeType !== 'http' && c.challengeType !== 'none',
    );
    test.skip(!tlsCapable, 'No TLS-wildcard-capable base domain (TCP needs TLS)');

    const form = await openDmForm(page);
    await protocolButton(form, 'tcp').click();
    const checkbox = form.locator('[data-testid="wildcard-checkbox"]');
    await expect(checkbox).toBeVisible({ timeout: 10_000 });
    await expect(checkbox).toBeEnabled();
    await checkbox.check();
    await expect(checkbox).toBeChecked();
  });

  test('TCP wildcard mapping appears with wildcard badge and tcp badge', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: mapperStatus } = await api.getDomainMapperStatus();
    test.skip(!mapperStatus.enabled, 'Domain mapping not enabled');

    // TCP wildcard specifically needs TLS (dns or selfsigned)
    const tlsDomain = mapperStatus.baseDomains.find((d: string) => {
      const dc = mapperStatus.baseDomainConfigs.find((c: { domain: string; challengeType: string }) => c.domain === d);
      return dc && (dc.challengeType === 'dns' || dc.challengeType === 'selfsigned');
    });
    test.skip(!tlsDomain, 'No TLS-wildcard-capable base domain');

    const container = await createWorker(request);
    const uniqueSub = `uitcpwc-${Date.now()}`;

    try {
      const { body: mapping } = await api.createDomainMapping({
        subdomain: uniqueSub,
        baseDomain: tlsDomain,
        protocol: 'tcp',
        wildcard: true,
        workerId: container.id,
        internalPort: 5432,
      });

      try {
        await goToDashboard(page);
        await openSidebarTab(page, 'mappings');
        const row = mappingRow(page, `*.${uniqueSub}.${tlsDomain}`);
        await expect(row).toBeVisible({ timeout: 15_000 });
        await expect(row.getByText('tcp', { exact: true })).toBeVisible();
        await expect(row.getByText('wildcard', { exact: true })).toBeVisible();
        // selfsigned base domains show the "self" challenge badge.
        const challenge = mapperStatus.baseDomainConfigs.find((c: { domain: string }) => c.domain === tlsDomain)?.challengeType;
        if (challenge === 'selfsigned') await expect(row.getByText('self', { exact: true })).toBeVisible();
      } finally {
        await api.deleteDomainMapping(mapping.id);
      }
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('wildcard mapping appears with wildcard badge and *.host prefix in list', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: mapperStatus } = await api.getDomainMapperStatus();
    test.skip(!mapperStatus.enabled, 'Domain mapping not enabled');

    const baseDomain = mapperStatus.baseDomains.find((d: string) => {
      const dc = mapperStatus.baseDomainConfigs.find((c: { domain: string; challengeType: string }) => c.domain === d);
      return dc && dc.challengeType !== 'http';
    });
    test.skip(!baseDomain, 'No wildcard-capable base domain');

    const container = await createWorker(request);
    const uniqueSub = `uiwc-${Date.now()}`;

    try {
      const { body: mapping } = await api.createDomainMapping({
        subdomain: uniqueSub,
        baseDomain,
        protocol: 'http',
        wildcard: true,
        workerId: container.id,
        internalPort: 8080,
      });

      try {
        await goToDashboard(page);
        await openSidebarTab(page, 'mappings');
        const row = mappingRow(page, `*.${uniqueSub}.${baseDomain}`);
        await expect(row).toBeVisible({ timeout: 15_000 });
        await expect(row.getByText('wildcard', { exact: true })).toBeVisible();
      } finally {
        await api.deleteDomainMapping(mapping.id);
      }
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('mappings render under a collapsible worker group header', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: mapperStatus } = await api.getDomainMapperStatus();
    test.skip(!mapperStatus.enabled, 'Domain mapping not enabled');

    const displayName = `DomGroup-${Date.now()}`;
    const container = await createWorker(request, { displayName });
    const uniqueSub = `uigroup-${Date.now()}`;

    try {
      const { body: mapping } = await api.createDomainMapping({
        subdomain: uniqueSub,
        baseDomain: mapperStatus.baseDomains[0],
        protocol: 'http',
        workerId: container.id,
        internalPort: 8080,
      });

      try {
        await goToDashboard(page);
        await openSidebarTab(page, 'mappings');
        const section = domainSection(page);

        const header = section.getByRole('button', { name: new RegExp(displayName) });
        await expect(header).toBeVisible({ timeout: 15_000 });
        await expect(header).toHaveAttribute('aria-expanded', 'true');
        await expect(mappingRow(page, uniqueSub)).toBeVisible({ timeout: 15_000 });

        await header.click();
        await expect(header).toHaveAttribute('aria-expanded', 'false');
        await expect(mappingRow(page, uniqueSub)).toHaveCount(0, { timeout: 10_000 });
        await expect(header).toBeVisible();

        await header.click();
        await expect(mappingRow(page, uniqueSub)).toBeVisible({ timeout: 10_000 });
      } finally {
        await api.deleteDomainMapping(mapping.id);
      }
    } finally {
      await cleanupWorker(request, container.id);
    }
  });
});
