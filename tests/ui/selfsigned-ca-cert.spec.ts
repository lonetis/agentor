import { test, expect, type Page, type Locator } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { goToDashboard, openSidebarTab } from '../helpers/ui-helpers';
import { ApiClient } from '../helpers/api-client';

/** The Domain mappings section of the Mappings tab (its header holds "CA cert"). */
function domainSection(page: Page): Locator {
  return page.locator('aside section[aria-labelledby="domain-mappings-heading"]');
}

async function openMappings(page: Page) {
  await goToDashboard(page);
  await openSidebarTab(page, 'mappings');
  await expect(domainSection(page)).toBeVisible({ timeout: 10_000 });
}

test.describe('Self-Signed CA Certificate UI', () => {
  test('CA cert button sits in the domain section header when selfsigned domains are configured', async ({ page, request }) => {
    const { body: mapperStatus } = await new ApiClient(request).getDomainMapperStatus();
    const hasSelfSigned = mapperStatus.baseDomainConfigs?.some((c: { challengeType: string }) => c.challengeType === 'selfsigned');
    test.skip(!mapperStatus.enabled || !hasSelfSigned, 'needs a selfsigned base domain');

    await openMappings(page);
    const caCertBtn = domainSection(page).getByRole('button', { name: 'CA cert' });
    await expect(caCertBtn).toBeVisible({ timeout: 10_000 });
    // Next to the section heading, not inside a form.
    await expect(caCertBtn).toHaveAttribute('title', /CA certificate/);
  });

  test('CA cert button downloads agentor-ca.crt in place without a popup', async ({ page, request }) => {
    const { body: mapperStatus } = await new ApiClient(request).getDomainMapperStatus();
    const hasSelfSigned = mapperStatus.baseDomainConfigs?.some((c: { challengeType: string }) => c.challengeType === 'selfsigned');
    test.skip(!mapperStatus.enabled || !hasSelfSigned, 'needs a selfsigned base domain');

    await openMappings(page);
    const caCertBtn = domainSection(page).getByRole('button', { name: 'CA cert' });
    await expect(caCertBtn).toBeVisible({ timeout: 10_000 });

    // An installed PWA would open window.open targets in an in-app browser.
    const popups: string[] = [];
    page.on('popup', (popup) => popups.push(popup.url()));
    const [download] = await Promise.all([page.waitForEvent('download'), caCertBtn.click()]);

    expect(download.suggestedFilename()).toBe('agentor-ca.crt');
    expect(await readFile((await download.path())!, 'utf8')).toContain('-----BEGIN CERTIFICATE-----');
    expect(popups).toEqual([]);
    expect(page.context().pages()).toHaveLength(1);
  });

  test('CA cert button hidden when no selfsigned domains', async ({ page, request }) => {
    const { body: mapperStatus } = await new ApiClient(request).getDomainMapperStatus();
    const hasSelfSigned = mapperStatus.baseDomainConfigs?.some((c: { challengeType: string }) => c.challengeType === 'selfsigned');
    test.skip(!mapperStatus.enabled || hasSelfSigned, 'only covers a stack without selfsigned base domains');

    await openMappings(page);
    await expect(domainSection(page).getByRole('button', { name: 'CA cert' })).toHaveCount(0);
  });

  test('selfsigned base domains are labelled with their TLS challenge in the form', async ({ page, request }) => {
    const { body: mapperStatus } = await new ApiClient(request).getDomainMapperStatus();
    const selfSigned = (mapperStatus.baseDomainConfigs ?? [])
      .filter((c: { challengeType: string }) => c.challengeType === 'selfsigned')
      .map((c: { domain: string }) => c.domain);
    test.skip(!mapperStatus.enabled || selfSigned.length === 0, 'needs a selfsigned base domain');
    test.skip(mapperStatus.baseDomains.length < 2, 'the base domain toggles only show with several base domains');

    await openMappings(page);
    await domainSection(page).getByRole('button', { name: 'Add domain mapping' }).click();
    const group = domainSection(page).getByRole('group', { name: 'Base domains' });
    for (const domain of selfSigned) {
      await expect(group.getByRole('button', { name: `.${domain}`, exact: true })).toHaveAttribute('title', 'TLS: selfsigned');
    }
  });
});
