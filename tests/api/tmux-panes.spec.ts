import { test, expect } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import {
  createWorker, cleanupWorker, createTestEnvironment, cleanupEnvironment, waitForWorkerBooted,
} from '../helpers/worker-lifecycle';

test.describe.serial('Tmux Panes API', () => {
  let containerId: string;
  let envId: string | undefined;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000);
    envId = (await createTestEnvironment(request)).id;
    const container = await createWorker(request, { environmentId: envId });
    containerId = container.id;
    // The boot creates session `main` with window 0 and finally starts the init window.
    await waitForWorkerBooted(request, containerId);
    // Wait for tmux to be fully ready — verify we can actually CREATE a window (not just list)
    const api = new ApiClient(request);
    const start = Date.now();
    while (Date.now() - start < 60_000) {
      const { status } = await api.listPanes(containerId);
      if (status !== 200) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      // Try creating a probe window to verify tmux is fully functional
      const { status: createStatus, body } = await api.createPane(containerId, 'readiness-probe');
      if (createStatus === 201) {
        await api.deletePane(containerId, body.index);
        break;
      }
      await new Promise(r => setTimeout(r, 2000));
    }
  });

  test.afterAll(async ({ request }) => {
    if (containerId) await cleanupWorker(request, containerId);
    await cleanupEnvironment(request, envId);
  });

  test.describe('GET /api/containers/:id/panes', () => {
    test('lists tmux windows', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.listPanes(containerId);
      expect(status).toBe(200);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBeGreaterThan(0);
      // Should always have a main window
      const mainWindow = body.find((w: { name: string }) => w.name === 'main');
      expect(mainWindow).toBeTruthy();
    });

    test('each window has required fields', async ({ request }) => {
      const api = new ApiClient(request);
      const { body } = await api.listPanes(containerId);
      for (const window of body) {
        // `id` is tmux's window id (@N) — stable for the window's whole life.
        expect(window.id).toMatch(/^@\d+$/);
        expect(typeof window.index).toBe('number');
        expect(typeof window.name).toBe('string');
        expect(typeof window.active).toBe('boolean');
      }
      expect(new Set(body.map((w: { id: string }) => w.id)).size).toBe(body.length);
      // Window 0 is the main window.
      expect(body.find((w: { index: number }) => w.index === 0)?.name).toBe('main');
    });
  });

  test.describe('POST /api/containers/:id/panes', () => {
    test('creates a new tmux window with a name', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId, 'test-window');
      expect(status).toBe(201);
      expect(body.name).toBe('test-window');
      expect(typeof body.index).toBe('number');

      // Verify it exists
      const { body: panes } = await api.listPanes(containerId);
      expect(panes.some((w: { name: string }) => w.name === 'test-window')).toBe(true);

      // Cleanup
      await api.deletePane(containerId, body.index);
    });

    test('creates a window without a name (auto-generated)', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId);
      expect(status).toBe(201);
      expect(body.name).toBeTruthy();
      expect(typeof body.index).toBe('number');

      // Cleanup
      await api.deletePane(containerId, body.index);
    });

    test('rejects invalid window name with special chars', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.createPane(containerId, 'invalid name!');
      expect(status).toBe(400);
    });

    test('rejects window name with spaces', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.createPane(containerId, 'has spaces');
      expect(status).toBe(400);
    });

    test('rejects window name with dots', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.createPane(containerId, 'has.dot');
      expect(status).toBe(400);
    });

    test('accepts alphanumeric window name', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId, 'test123');
      expect(status).toBe(201);
      await api.deletePane(containerId, body.index);
    });

    test('accepts window name with dashes', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId, 'my-window');
      expect(status).toBe(201);
      await api.deletePane(containerId, body.index);
    });

    test('accepts window name with underscores', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId, 'my_window');
      expect(status).toBe(201);
      await api.deletePane(containerId, body.index);
    });

    test('handles duplicate window name gracefully', async ({ request }) => {
      const api = new ApiClient(request);
      const windowName = `dup-${Date.now()}`;
      const { status: firstStatus, body: first } = await api.createPane(containerId, windowName);
      expect(firstStatus).toBe(201);

      try {
        // Second creation with same name succeeds (tmux allows duplicate names)
        const { status: secondStatus, body: second } = await api.createPane(containerId, windowName);
        expect(secondStatus).toBe(201);
        expect(second.name).toBe(windowName);
        // Indices must differ
        expect(second.index).not.toBe(first.index);
        await api.deletePane(containerId, second.index);
      } finally {
        await api.deletePane(containerId, first.index);
      }
    });
  });

  test.describe('PUT /api/containers/:id/panes/:windowIndex', () => {
    test('renames a tmux window', async ({ request }) => {
      const api = new ApiClient(request);
      // Create a window to rename
      const { body: created } = await api.createPane(containerId, 'rename-me');

      const { status, body } = await api.renamePane(containerId, created.index, 'renamed');
      expect(status).toBe(200);
      expect(body.windowName).toBe('renamed');

      // Cleanup
      await api.deletePane(containerId, created.index);
    });

    test('rejects empty newName', async ({ request }) => {
      const api = new ApiClient(request);
      const { body: created } = await api.createPane(containerId, 'rename-test');

      const { status } = await api.renamePane(containerId, created.index, '');
      expect(status).toBe(400);

      await api.deletePane(containerId, created.index);
    });

    test('rejects invalid newName', async ({ request }) => {
      const api = new ApiClient(request);
      const { body: created } = await api.createPane(containerId, 'rename-test2');

      const { status } = await api.renamePane(containerId, created.index, 'bad name!');
      expect(status).toBe(400);

      await api.deletePane(containerId, created.index);
    });

    test('rename preserves window in list', async ({ request }) => {
      const api = new ApiClient(request);
      const { body: created } = await api.createPane(containerId, 'rename-verify');
      await api.renamePane(containerId, created.index, 'renamed-verified');

      const { body: panes } = await api.listPanes(containerId);
      expect(panes.some((w: { name: string }) => w.name === 'renamed-verified')).toBe(true);
      expect(panes.some((w: { name: string }) => w.name === 'rename-verify')).toBe(false);

      await api.deletePane(containerId, created.index);
    });
  });

  test.describe('DELETE /api/containers/:id/panes/:windowIndex', () => {
    test('closes a tmux window', async ({ request }) => {
      const api = new ApiClient(request);
      const { body: created } = await api.createPane(containerId, 'close-me');

      const { status, body } = await api.deletePane(containerId, created.index);
      expect(status).toBe(200);
      expect(body.ok).toBe(true);

      // Verify it's gone
      const { body: panes } = await api.listPanes(containerId);
      expect(panes.some((w: { name: string }) => w.name === 'close-me')).toBe(false);
    });

    test('cannot close the main window (index 0)', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.deletePane(containerId, 0);
      expect(status).toBe(403);
    });

    test('rejects negative window index', async ({ request }) => {
      const api = new ApiClient(request);
      const res = await api.request.delete(`${api.baseUrl}/api/containers/${containerId}/panes/-1`);
      expect(res.status()).toBe(400);
    });
  });

  test.describe('Edge cases', () => {
    test('creating pane with whitespace-only name auto-generates', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body } = await api.createPane(containerId, '   ');
      expect(status).toBe(201);
      expect(body.name).toBeTruthy();
      await api.deletePane(containerId, body.index);
    });

    test('listing panes on non-existent container fails', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.listPanes('non-existent-id');
      expect(status).toBeGreaterThanOrEqual(400);
    });

    test('creating pane on non-existent container fails', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.createPane('non-existent-id', 'test');
      expect(status).toBeGreaterThanOrEqual(400);
    });

    test('auto-generated name follows shell-XXXX pattern', async ({ request }) => {
      const api = new ApiClient(request);
      const { body } = await api.createPane(containerId);
      expect(body.name).toMatch(/^shell-[a-zA-Z0-9_-]{4}$/);
      await api.deletePane(containerId, body.index);
    });

    test('rename non-existent window index is idempotent', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.renamePane(containerId, 9999, 'new-name');
      // tmux rename on non-existent window returns 200 (silent no-op)
      expect(status).toBe(200);
    });

    test('delete non-existent window index is idempotent', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.deletePane(containerId, 9999);
      // tmux kill-window on non-existent window returns 200 (silent no-op)
      expect(status).toBe(200);
    });

    test('main window always present in list', async ({ request }) => {
      const api = new ApiClient(request);
      const { body } = await api.listPanes(containerId);
      const mainWindow = body.find((w: { name: string }) => w.name === 'main');
      expect(mainWindow).toBeTruthy();
      expect(typeof mainWindow.index).toBe('number');
    });

    test('rename second window to same name as first (tmux allows duplicates)', async ({ request }) => {
      const api = new ApiClient(request);
      const firstName = `dup-src-${Date.now()}`;
      const secondName = `dup-tgt-${Date.now()}`;

      const { status: s1, body: first } = await api.createPane(containerId, firstName);
      expect(s1).toBe(201);
      const { status: s2, body: second } = await api.createPane(containerId, secondName);
      expect(s2).toBe(201);

      try {
        // Rename second window to first's name — tmux allows duplicate names
        const { status } = await api.renamePane(containerId, second.index, firstName);
        expect(status).toBe(200);

        // Verify both windows exist with the same name
        const { body: panes } = await api.listPanes(containerId);
        const matching = panes.filter((w: { name: string }) => w.name === firstName);
        expect(matching.length).toBe(2);
      } finally {
        // Cleanup — delete by index (unambiguous)
        try { await api.deletePane(containerId, second.index); } catch { /* ignore */ }
        try { await api.deletePane(containerId, first.index); } catch { /* ignore */ }
      }
    });

    test('create window with 50-char valid name', async ({ request }) => {
      const api = new ApiClient(request);
      const longName = 'a'.repeat(50);
      const { status, body } = await api.createPane(containerId, longName);
      expect(status).toBe(201);
      expect(body.name).toBe(longName);

      await api.deletePane(containerId, body.index);
    });

    test('rejects rename with missing newName in body', async ({ request }) => {
      const api = new ApiClient(request);
      const windowName = `no-newname-${Date.now()}`;
      const { body: created } = await api.createPane(containerId, windowName);

      try {
        // Send body without newName — handler coerces missing to ''
        const res = await request.put(
          `${api.baseUrl}/api/containers/${containerId}/panes/${created.index}`,
          { data: {} },
        );
        expect(res.status()).toBe(400);
      } finally {
        await api.deletePane(containerId, created.index);
      }
    });

    test('the main window (index 0) cannot be renamed', async ({ request }) => {
      const api = new ApiClient(request);
      const { status } = await api.renamePane(containerId, 0, `main-renamed-${Date.now()}`);
      expect(status).toBe(403);
      const { body } = await api.listPanes(containerId);
      expect(body.find((w: { index: number }) => w.index === 0)?.name).toBe('main');
    });

    test('created windows keep their id across a rename; ids are not reused', async ({ request }) => {
      const api = new ApiClient(request);
      const { status, body: created } = await api.createPane(containerId, `id-check-${Date.now()}`);
      expect(status).toBe(201);
      expect(created.id).toMatch(/^@\d+$/);
      try {
        await api.renamePane(containerId, created.index, 'id-check-renamed');
        const { body: panes } = await api.listPanes(containerId);
        const renamed = panes.find((w: { id: string }) => w.id === created.id);
        expect(renamed).toMatchObject({ index: created.index, name: 'id-check-renamed' });
      } finally {
        await api.deletePane(containerId, created.index);
      }
      // A new window gets a fresh id even if it reuses the index.
      const { body: next } = await api.createPane(containerId, `id-next-${Date.now()}`);
      expect(next.id).not.toBe(created.id);
      await api.deletePane(containerId, next.index);
    });

    test('window indexes must be non-negative integers', async ({ request }) => {
      const api = new ApiClient(request);
      for (const index of ['1abc', '1.5', '@1']) {
        const del = await api.request.delete(`${api.baseUrl}/api/containers/${containerId}/panes/${encodeURIComponent(index)}`);
        expect(del.status(), index).toBe(400);
        const put = await api.request.put(`${api.baseUrl}/api/containers/${containerId}/panes/${encodeURIComponent(index)}`, { data: { newName: 'x' } });
        expect(put.status(), index).toBe(400);
      }
    });
  });
});
