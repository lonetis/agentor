defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Rebuild container',
    description: 'Destroys and recreates a worker\'s container with the current worker image and its environment as it is now, preserving /workspace, agent data, Docker-in-Docker data and port/domain mappings. Applies pending settings edits (environment, repos, mounts) and recreates a container that was removed outside Agentor (status `error`). A restored worker whose captured-filesystem image cannot be prepared is left unchanged (500) instead of losing that filesystem. Everything outside /workspace and the agent data is reset — the setup script reinstalls what the project needs. Waits for the new container by default; with `async=true` it answers 202 immediately and rebuilds in the background (poll list_containers). A rebuild that is already running answers 409.',
    operationId: 'rebuildContainer',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Worker id (UUID)' },
      { name: 'async', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Return 202 at once and rebuild in the background' },
    ],
    responses: {
      200: { description: 'Container rebuilt', content: { 'application/json': { schema: { $ref: '#/components/schemas/ContainerInfo' } } } },
      202: {
        description: 'Rebuild started in the background (async=true)',
        content: { 'application/json': { schema: { type: 'object', properties: { accepted: { type: 'boolean' }, id: { type: 'string' } } } } },
      },
      404: { description: 'Container not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      409: { description: 'A rebuild of this worker is already in progress', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../../utils/services';
import { requireContainerAccess } from '../../../utils/auth-helpers';
import { rethrowAsHttpError } from '../../../utils/http-errors';

function wantsAsync(query: unknown, body: unknown): boolean {
  const flag = (v: unknown) => v === true || v === 'true' || v === '1';
  const q = (query ?? {}) as Record<string, unknown>;
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  return flag(q.async) || flag(b.async);
}

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!;
  const cm = useContainerManager();
  requireContainerAccess(event, cm.get(id));

  // A body is optional (`{ async: true }`); a bodyless POST must not fail.
  const body = await readBody(event).catch(() => undefined);
  if (wantsAsync(getQuery(event), body)) {
    if (cm.isRebuilding(id)) {
      throw createError({ statusCode: 409, statusMessage: 'A rebuild of this worker is already in progress' });
    }
    // Answer first: a worker rebuilding itself (through the platform proxy or
    // its MCP endpoint) is removed mid-request otherwise.
    setImmediate(() => {
      cm.rebuild(id).catch((err) => {
        useLogger().error(`[container] background rebuild of ${id} failed: ${err instanceof Error ? err.message : err}`);
      });
    });
    setResponseStatus(event, 202);
    return { accepted: true, id };
  }

  try {
    return await cm.rebuild(id);
  } catch (err) {
    rethrowAsHttpError(err);
  }
});
