defineRouteMeta({
  openAPI: {
    tags: ['Containers'],
    summary: 'Reorder workers',
    description: 'Sets the order of workers in the list (as shown in the dashboard and returned by list_containers). `ids` are active worker ids in the desired order. Positions are global across users: the listed workers trade their current positions among themselves, taking them in the requested order, and every worker not listed keeps its position — so send the ids of the list you show (all your workers, or a filtered view), not a single id. Admins may include any user\'s workers; an admin\'s merged list and each user\'s own list stay consistent. New workers are appended at the end. Archived workers cannot be reordered. Returns the caller\'s worker list (admins: every worker) in the new order.',
    operationId: 'reorderContainers',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['ids'],
            properties: {
              ids: { type: 'array', items: { type: 'string' }, description: 'Worker ids (UUIDs) in the desired order, first = top' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The worker list in the new order', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/ContainerInfo' } } } } },
      400: { description: 'Invalid body, duplicate or unknown worker id', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      403: { description: 'A worker belongs to another user', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useContainerManager } from '../../utils/services';
import { requireAuth } from '../../utils/auth-helpers';

const MAX_REORDER_IDS = 1000;

export default defineEventHandler(async (event) => {
  const auth = requireAuth(event);
  const body = await readBody(event);
  const ids: unknown = body && typeof body === 'object' ? (body as Record<string, unknown>).ids : undefined;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
    throw createError({ statusCode: 400, statusMessage: 'ids must be an array of worker ids' });
  }
  if (ids.length > MAX_REORDER_IDS) {
    throw createError({ statusCode: 400, statusMessage: `ids may hold at most ${MAX_REORDER_IDS} entries` });
  }
  return useContainerManager().reorder(auth, ids as string[]);
});
