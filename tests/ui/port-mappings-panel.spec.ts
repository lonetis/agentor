import { test, expect, type Page, type Locator } from '@playwright/test';
import { goToDashboard, openSidebarTab, sidebarTab } from '../helpers/ui-helpers';
import { createWorker, cleanupWorker, uniquePort } from '../helpers/worker-lifecycle';
import { ApiClient } from '../helpers/api-client';

/** The Port mappings section of the Mappings tab. */
function portSection(page: Page): Locator {
  return page.locator('aside section[aria-labelledby="port-mappings-heading"]');
}

/** Open the "New port mapping" form and return it. */
async function openPortForm(page: Page): Promise<Locator> {
  const section = portSection(page);
  await section.getByRole('button', { name: 'Add port mapping' }).click();
  const form = section.getByRole('form', { name: 'New port mapping' });
  await expect(form).toBeVisible({ timeout: 10_000 });
  return form;
}

async function openMappingsTab(page: Page) {
  await goToDashboard(page);
  await openSidebarTab(page, 'mappings');
  await expect(portSection(page)).toBeVisible({ timeout: 10_000 });
}

test.describe('Port Mappings Panel', () => {
  test.describe('Without workers', () => {
    test('the Mappings tab is visible in the sidebar', async ({ page }) => {
      await goToDashboard(page);
      await expect(sidebarTab(page, 'mappings')).toBeVisible();
    });

    test('shows the Add port mapping button', async ({ page }) => {
      await openMappingsTab(page);
      const add = portSection(page).getByRole('button', { name: 'Add port mapping' });
      await expect(add).toBeVisible();
      await expect(add).toHaveText('Add');
    });

    test('shows an empty state when there are no port mappings', async ({ page }) => {
      await page.route((url) => url.pathname === '/api/port-mappings', (route) =>
        route.request().method() === 'GET'
          ? route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
          : route.continue());
      await openMappingsTab(page);
      await expect(portSection(page).getByText(/No port mappings\./)).toBeVisible();
    });

    test('the form has the type select, worker select and both port fields', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      await expect(form.getByRole('combobox', { name: 'Mapping type' })).toBeVisible();
      await expect(form.getByRole('combobox', { name: 'Worker' })).toBeVisible();
      await expect(form.getByLabel('External port')).toBeVisible();
      await expect(form.getByLabel('Internal port')).toBeVisible();
      await expect(form.getByLabel('External port')).toHaveAttribute('inputmode', 'numeric');
      await expect(form.getByRole('button', { name: 'Add mapping' })).toBeVisible();
      await expect(form.getByRole('button', { name: 'Cancel' })).toBeVisible();
      // The Add button gives way to the form.
      await expect(portSection(page).getByRole('button', { name: 'Add port mapping' })).toHaveCount(0);
    });

    test('the type select offers internal and external, internal by default', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      const type = form.getByRole('combobox', { name: 'Mapping type' });
      await expect(type).toContainText('internal');
      await type.click();
      const listbox = page.getByRole('listbox');
      await expect(listbox.getByRole('option')).toHaveCount(2);
      await expect(listbox.getByRole('option', { name: /^internal/ })).toBeVisible();
      await expect(listbox.getByRole('option', { name: /^external/ })).toBeVisible();
      await listbox.getByRole('option', { name: /^external/ }).click();
      await expect(type).toContainText('external');
    });

    test('Cancel closes the form', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      await form.getByRole('button', { name: 'Cancel' }).click();
      await expect(form).toHaveCount(0);
      await expect(portSection(page).getByRole('button', { name: 'Add port mapping' })).toBeVisible();
    });

    test('submitting without a worker or ports shows an error', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      await form.getByRole('button', { name: 'Add mapping' }).click();
      await expect(form.getByRole('alert')).toContainText('Choose a running worker and enter both ports.');
    });
  });

  test.describe('With a worker', () => {
    let containerId: string;
    let containerDockerName: string;
    let displayName: string;

    test.beforeEach(async ({ request }) => {
      displayName = `PortRow-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
      containerDockerName = container.containerName as string;
    });

    test.afterEach(async ({ request }) => {
      // Only clean up mappings for our worker (not all mappings globally).
      const api = new ApiClient(request);
      const { body: mappings } = await api.listPortMappings();
      for (const m of mappings) {
        if (m.containerName === containerDockerName) {
          try { await api.deletePortMapping(m.externalPort); } catch { /* ignore */ }
        }
      }
      await cleanupWorker(request, containerId);
    });

    /** The row of a mapping (by external port). */
    function mappingRow(page: Page, port: number): Locator {
      return portSection(page).locator('li').filter({ hasText: `:${port}` });
    }

    test('shows an API-created internal mapping with its type label and ports', async ({ page, request }) => {
      const port = uniquePort();
      await new ApiClient(request).createPortMapping({ externalPort: port, type: 'localhost', workerId: containerId, internalPort: 3000 });

      await openMappingsTab(page);
      const row = mappingRow(page, port);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row.getByText('internal', { exact: true })).toBeVisible();
      await expect(row.getByText(':3000', { exact: true })).toBeVisible();
      // The worker label is in the group header, not repeated on the row.
      await expect(row).not.toContainText(displayName);
    });

    test('shows the external type label for an external mapping', async ({ page, request }) => {
      const port = uniquePort();
      await new ApiClient(request).createPortMapping({ externalPort: port, type: 'external', workerId: containerId, internalPort: 3000 });

      await openMappingsTab(page);
      const row = mappingRow(page, port);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row.getByText('external', { exact: true })).toBeVisible();
    });

    test('the Remove mapping button deletes the mapping', async ({ page, request }) => {
      const port = uniquePort();
      const api = new ApiClient(request);
      await api.createPortMapping({ externalPort: port, type: 'localhost', workerId: containerId, internalPort: 3000 });

      await openMappingsTab(page);
      const row = mappingRow(page, port);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.getByRole('button', { name: 'Remove mapping' }).click();
      await expect(row).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(async () => {
        const { body } = await api.listPortMappings();
        return (body as { externalPort: number }[]).some((m) => m.externalPort === port);
      }).toBe(false);
    });

    test('the worker select lists the running worker', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      await form.getByRole('combobox', { name: 'Worker' }).click();
      await expect(page.getByRole('listbox').getByRole('option', { name: displayName, exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
    });
  });

  test.describe.serial('Create via UI form submission', () => {
    let containerId: string;
    let displayName: string;
    const externalPort = uniquePort();
    const internalPort = 8080;

    test.beforeAll(async ({ request }) => {
      displayName = `PortMapTest-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
    });

    test.afterAll(async ({ request }) => {
      const api = new ApiClient(request);
      try { await api.deletePortMapping(externalPort); } catch { /* ignore */ }
      await cleanupWorker(request, containerId);
    });

    test('filling the form and clicking Add mapping creates a mapping', async ({ page, request }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);

      await form.getByRole('combobox', { name: 'Worker' }).click();
      await page.getByRole('listbox').getByRole('option', { name: displayName, exact: true }).click();
      await form.getByLabel('External port').fill(String(externalPort));
      await form.getByLabel('Internal port').fill(String(internalPort));
      await form.getByRole('button', { name: 'Add mapping' }).click();

      // The form closes and the mapping is listed.
      await expect(form).toHaveCount(0, { timeout: 30_000 });
      await expect(portSection(page).locator('li').filter({ hasText: `:${externalPort}` })).toBeVisible({ timeout: 15_000 });
      const { body } = await new ApiClient(request).listPortMappings();
      const created = (body as { externalPort: number; workerId: string; type: string; internalPort: number }[])
        .find((m) => m.externalPort === externalPort);
      expect(created).toMatchObject({ workerId: containerId, type: 'localhost', internalPort });
    });

    test('the created mapping shows its type badge and ports under the worker group', async ({ page }) => {
      await openMappingsTab(page);
      const section = portSection(page);
      const header = section.getByRole('button', { name: new RegExp(displayName) });
      await expect(header).toBeVisible({ timeout: 15_000 });
      const row = section.locator('li').filter({ hasText: `:${externalPort}` });
      await expect(row.getByText('internal', { exact: true })).toBeVisible();
      await expect(row.getByText(`:${internalPort}`, { exact: true })).toBeVisible();
    });

    test('a port already in use keeps the form open with the error', async ({ page }) => {
      await openMappingsTab(page);
      const form = await openPortForm(page);
      await form.getByRole('combobox', { name: 'Worker' }).click();
      await page.getByRole('listbox').getByRole('option', { name: displayName, exact: true }).click();
      await form.getByLabel('External port').fill(String(externalPort));
      await form.getByLabel('Internal port').fill('9090');
      await form.getByRole('button', { name: 'Add mapping' }).click();
      await expect(form.getByRole('alert')).toBeVisible({ timeout: 15_000 });
      // The entered values stay for correction.
      await expect(form.getByLabel('External port')).toHaveValue(String(externalPort));
    });
  });

  test.describe.serial('Grouped by worker', () => {
    let containerId: string;
    let displayName: string;
    const ports = [uniquePort(), uniquePort()];

    test.beforeAll(async ({ request }) => {
      displayName = `PortGroup-${Date.now()}`;
      const container = await createWorker(request, { displayName });
      containerId = container.id;
      const api = new ApiClient(request);
      for (const p of ports) {
        await api.createPortMapping({ externalPort: p, type: 'localhost', workerId: containerId, internalPort: 3000 });
      }
    });

    test.afterAll(async ({ request }) => {
      const api = new ApiClient(request);
      for (const p of ports) {
        try { await api.deletePortMapping(p); } catch { /* ignore */ }
      }
      await cleanupWorker(request, containerId);
    });

    test('mappings render under a collapsible worker group header with a count', async ({ page }) => {
      await openMappingsTab(page);
      const section = portSection(page);

      // The group header is a button labelled with the worker's display name.
      const header = section.getByRole('button', { name: new RegExp(displayName) });
      await expect(header).toBeVisible({ timeout: 15_000 });
      await expect(header).toHaveAttribute('aria-expanded', 'true');
      await expect(header.getByText(String(ports.length), { exact: true })).toBeVisible();

      await expect(section.getByText(`:${ports[0]}`, { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(section.getByText(`:${ports[1]}`, { exact: true })).toBeVisible();

      // Collapsing the group hides its rows; the header stays.
      await header.click();
      await expect(header).toHaveAttribute('aria-expanded', 'false');
      await expect(section.getByText(`:${ports[0]}`, { exact: true })).toBeHidden({ timeout: 10_000 });
      await expect(header).toBeVisible();

      // Expanding again brings the rows back.
      await header.click();
      await expect(section.getByText(`:${ports[0]}`, { exact: true })).toBeVisible({ timeout: 10_000 });
    });
  });
});
