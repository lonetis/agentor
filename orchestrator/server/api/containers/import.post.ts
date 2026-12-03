defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Import a worker',
    description:
      'Restores a worker from an export bundle as a brand-new worker (fresh UUID). The request body is the raw `.tar` bundle produced by the export endpoint (Content-Type `application/x-tar`). The bundle is validated like the create / environment routes before anything is created: an invalid manifest, environment, mount or script rejects it with 400; repositories on git providers this installation does not have are dropped. Reuses or recreates the environment, restores the workspace + agent-data volumes, imports any captured filesystem into a per-worker image, and recreates port/domain mappings with the mapping routes\' checks (invalid, conflicting or unbindable ones are skipped). If restoring fails, everything created for it is removed again. Pass `?displayName=` to override the restored worker\'s label.',
    operationId: 'importWorker',
    // Multi-GB binary bundles do not fit through MCP tool arguments.
    'x-mcp': false,
    parameters: [
      { name: 'displayName', in: 'query', required: false, schema: { type: 'string' }, description: 'Display name for the restored worker' },
    ],
    requestBody: {
      required: true,
      content: { 'application/x-tar': { schema: { type: 'string', format: 'binary' } } },
    },
    responses: {
      201: { description: 'Imported worker', content: { 'application/json': { schema: { $ref: '#/components/schemas/ContainerInfo' } } } },
      400: { description: 'Invalid bundle (malformed archive or manifest, invalid environment, mounts or scripts)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      401: { description: 'Unauthorized' },
      500: { description: 'Restoring failed on the server (disk space, Docker); nothing was left behind', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { useContainerManager, useStorageManager } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';
import { rethrowAsHttpError } from '../../utils/http-errors';

export default defineEventHandler(async (event) => {
  const { user } = requireAuth(event);
  const q = getQuery(event);
  const displayName = typeof q.displayName === 'string' ? q.displayName : undefined;

  // `<DATA_DIR>/tmp` is emptied at startup, so an upload interrupted by a
  // restart does not stay behind.
  const tmpDir = join(useStorageManager().getTempDir(), `import-upload-${randomUUID()}`);
  await mkdir(tmpDir, { recursive: true });
  const bundlePath = join(tmpDir, 'bundle.tar');

  try {
    // Stream the upload straight to disk — bundles can be multi-GB (rootfs).
    await pipeline(event.node.req, createWriteStream(bundlePath));
    const info = await useContainerManager().importWorker(user.id, bundlePath, { displayName });
    setResponseStatus(event, 201);
    return info;
  } catch (err) {
    // Bundle problems are 400s from importWorker; everything else (disk full,
    // Docker errors, a failed store write) keeps its status or becomes a 500.
    rethrowAsHttpError(err, 'Worker import failed');
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
