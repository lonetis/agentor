import { test, expect } from '@playwright/test';

/**
 * Paths under /api that no route serves answer 404 with a JSON error — not
 * the dashboard's single-page-app shell with status 200 (which made typos in
 * API paths, and MCP clients probing for documents, look like success).
 * Real routes are unaffected.
 */

test.describe('Unknown API paths', () => {
  for (const [method, path] of [
    ['GET', '/api/definitely-not-a-route'],
    ['POST', '/api/definitely-not-a-route'],
    ['GET', '/api/definitely/not/a/nested/route'],
    ['DELETE', '/api/containers-typo/123'],
    ['PUT', '/api/environmentz'],
  ] as const) {
    test(`${method} ${path} answers 404 JSON`, async ({ request }) => {
      const res = await request.fetch(path, { method, ...(method === 'GET' || method === 'DELETE' ? {} : { data: {} }) });
      expect(res.status()).toBe(404);
      expect(res.headers()['content-type'] ?? '').toContain('application/json');
      const text = await res.text();
      expect(text).not.toContain('<html');
      expect(() => JSON.parse(text)).not.toThrow();
    });
  }

  test('real routes still answer normally next to the catch-all', async ({ request }) => {
    const health = await request.get('/api/health');
    expect(health.status()).toBe(200);
    expect((await health.json()).status).toBe('ok');

    const containers = await request.get('/api/containers');
    expect(containers.status()).toBe(200);
    expect(Array.isArray(await containers.json())).toBe(true);

    const environments = await request.get('/api/environments');
    expect(environments.status()).toBe(200);
    expect((await environments.json()).some((e: { builtIn: boolean }) => e.builtIn)).toBe(true);

    // A route with a parameter still resolves to its handler (404 from the
    // handler itself, for an unknown id).
    const unknownEnv = await request.get('/api/environments/00000000-0000-4000-8000-000000000000');
    expect(unknownEnv.status()).toBe(404);
    expect(await unknownEnv.text()).toContain('Environment not found');

    // The dashboard itself (outside /api) is still the SPA.
    const page = await request.get('/login');
    expect(page.status()).toBe(200);
    expect(page.headers()['content-type'] ?? '').toContain('text/html');
  });

  test('unknown API paths still require a session', async ({ playwright }) => {
    const base = process.env.BASE_URL || 'http://localhost:3000';
    const anon = await playwright.request.newContext({
      baseURL: base,
      extraHTTPHeaders: { Origin: base },
      storageState: { cookies: [], origins: [] },
    });
    try {
      const res = await anon.get('/api/definitely-not-a-route');
      // The auth middleware runs before routing: no hint about which paths exist.
      expect(res.status()).toBe(401);
    } finally {
      await anon.dispose();
    }
  });
});
