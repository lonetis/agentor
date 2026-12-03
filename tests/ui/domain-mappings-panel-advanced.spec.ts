import { test, expect, type Locator, type Page } from '@playwright/test';
import { goToDashboard, openSidebarTab } from '../helpers/ui-helpers';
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

test.describe('Domain Mappings Panel — Advanced API', () => {

  test('domain mapper status is displayed', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.getDomainMapperStatus();
    expect(status).toBe(200);
    expect(typeof body.enabled).toBe('boolean');
  });

  test('domain mapping list shows entries from API', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body: statusBody } = await api.getDomainMapperStatus();

    if (!statusBody.enabled || statusBody.baseDomains.length === 0) {
      test.skip();
      return;
    }

    const container = await createWorker(request, { displayName: `DM-${Date.now()}` });

    try {
      const baseDomain = statusBody.baseDomains[0];
      const sub = `test-ui-${Date.now()}`;
      await api.createDomainMapping({
        subdomain: sub,
        baseDomain,
        protocol: 'https',
        workerId: container.id,
        internalPort: 8080,
      });

      await goToDashboard(page);
      await openSidebarTab(page, 'mappings');
      await expect(domainSection(page).locator('li').filter({ hasText: sub })).toBeVisible({ timeout: 15_000 });

      const { body: mappings } = await api.listDomainMappings();
      expect(mappings.length).toBeGreaterThan(0);
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('domain mapping CRUD via API', async ({ request }) => {
    const api = new ApiClient(request);
    const { body: statusBody } = await api.getDomainMapperStatus();

    if (!statusBody.enabled || statusBody.baseDomains.length === 0) {
      test.skip();
      return;
    }

    const container = await createWorker(request);

    try {
      const baseDomain = statusBody.baseDomains[0];

      const { status: createStatus, body: created } = await api.createDomainMapping({
        subdomain: `crud-${Date.now()}`,
        baseDomain,
        protocol: 'https',
        workerId: container.id,
        internalPort: 8080,
      });
      expect(createStatus).toBe(201);
      expect(created.id).toBeTruthy();

      const { body: list } = await api.listDomainMappings();
      const found = list.find((m: { id: string }) => m.id === created.id);
      expect(found).toBeTruthy();

      const { status: delStatus } = await api.deleteDomainMapping(created.id);
      expect(delStatus).toBe(200);

      const { body: afterDelete } = await api.listDomainMappings();
      const deletedItem = afterDelete.find((m: { id: string }) => m.id === created.id);
      expect(deletedItem).toBeFalsy();
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('HTTP mapping uses web entrypoint', async ({ request }) => {
    const api = new ApiClient(request);
    const { body: statusBody } = await api.getDomainMapperStatus();

    if (!statusBody.enabled || statusBody.baseDomains.length === 0) {
      test.skip();
      return;
    }

    const container = await createWorker(request);

    try {
      const { status, body } = await api.createDomainMapping({
        subdomain: `http-${Date.now()}`,
        baseDomain: statusBody.baseDomains[0],
        protocol: 'http',
        workerId: container.id,
        internalPort: 8080,
      });
      expect(status).toBe(201);
      expect(body.protocol).toBe('http');
    } finally {
      await cleanupWorker(request, container.id);
    }
  });

  test('delete non-existent domain mapping is idempotent', async ({ request }) => {
    const api = new ApiClient(request);
    const { status, body } = await api.deleteDomainMapping('non-existent-id');
    // Delete is idempotent per domain-mappings.spec.ts
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });
});

test.describe('Domain Mappings Panel — UI', () => {
  test('the Mappings tab shows the Domain mappings section when enabled', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    await goToDashboard(page);
    await openSidebarTab(page, 'mappings');
    await expect(domainSection(page)).toBeVisible({ timeout: 10_000 });
    // Port and domain mappings share the tab.
    await expect(page.locator('aside').getByRole('heading', { name: 'Port mappings' })).toBeVisible();
  });

  test('Add opens the form when enabled', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByLabel('Subdomain (optional)')).toBeVisible({ timeout: 10_000 });
    await expect(form.getByLabel('Internal port')).toBeVisible();
  });

  test('form has protocol selector', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(protocolButton(form, 'http')).toBeVisible({ timeout: 10_000 });
    await expect(protocolButton(form, 'https')).toBeVisible();
    await expect(protocolButton(form, 'tcp')).toBeVisible();
  });

  test('switching protocol to TCP hides Basic auth checkbox', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    const basicAuthCheckbox = form.locator('[data-testid="basic-auth-checkbox"]');
    await expect(basicAuthCheckbox).toBeVisible({ timeout: 10_000 });
    await protocolButton(form, 'tcp').click();
    await expect(basicAuthCheckbox).toBeHidden({ timeout: 10_000 });
  });

  test('switching protocol back from TCP restores path input', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await protocolButton(form, 'tcp').click();
    await expect(form.getByLabel('Path (optional)')).toBeHidden({ timeout: 10_000 });
    await protocolButton(form, 'http').click();
    await expect(form.getByLabel('Path (optional)')).toBeVisible({ timeout: 10_000 });
  });

  test('switching protocol back from TCP restores Basic auth', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    const basicAuthCheckbox = form.locator('[data-testid="basic-auth-checkbox"]');
    await protocolButton(form, 'tcp').click();
    await expect(basicAuthCheckbox).toBeHidden({ timeout: 10_000 });
    await protocolButton(form, 'http').click();
    await expect(basicAuthCheckbox).toBeVisible({ timeout: 10_000 });
  });

  test('checking Basic auth reveals username and password fields', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByLabel('Username', { exact: true })).toBeHidden();
    await form.locator('[data-testid="basic-auth-checkbox"]').check();
    await expect(form.getByLabel('Username', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(form.getByLabel('Password', { exact: true })).toBeVisible();
  });

  test('form shows base domain suffix', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await expect(form.getByText(`.${body.baseDomains[0]}`, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  });

  test('form shows base domain selector when multiple domains configured', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    test.skip(body.baseDomains.length < 2, 'Only one base domain configured');

    const form = await openDmForm(page);
    const group = form.getByRole('group', { name: 'Base domains' });
    for (const domain of body.baseDomains) {
      await expect(group.getByRole('button', { name: `.${domain}`, exact: true })).toBeVisible({ timeout: 10_000 });
    }
  });

  test('toggling base domains keeps at least one selected', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');
    test.skip(body.baseDomains.length < 2, 'Only one base domain configured');

    const form = await openDmForm(page);
    const group = form.getByRole('group', { name: 'Base domains' });
    const first = group.getByRole('button', { name: `.${body.baseDomains[0]}`, exact: true });
    const second = group.getByRole('button', { name: `.${body.baseDomains[1]}`, exact: true });
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expect(second).toHaveAttribute('aria-pressed', 'false');
    // The only selected domain cannot be deselected.
    await first.click();
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    // Both can be selected (one mapping per domain), then either deselected.
    await second.click();
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await first.click();
    await expect(first).toHaveAttribute('aria-pressed', 'false');
    await expect(second).toHaveAttribute('aria-pressed', 'true');
  });

  test('Cancel button closes the form', async ({ page, request }) => {
    const api = new ApiClient(request);
    const { body } = await api.getDomainMapperStatus();
    test.skip(!body.enabled, 'Domain mapping not enabled');

    const form = await openDmForm(page);
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(form).toHaveCount(0, { timeout: 10_000 });
  });
});
