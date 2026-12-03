defineRouteMeta({
  openAPI: {
    tags: ['Domain Mappings'],
    summary: 'Create multiple domain mappings',
    description: 'Creates multiple Traefik domain mappings in a single batch, reconciling Traefik only once. All or nothing: any invalid or conflicting item rejects the whole batch. The dashboard\'s own host (and the public URL\'s host) is reserved: a mapping on it, or a wildcard that would match it (e.g. a bare-domain wildcard on the dashboard\'s base domain), is refused with 409.',
    operationId: 'createDomainMappingsBatch',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['items'],
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['baseDomain', 'protocol', 'internalPort'],
                  properties: {
                    subdomain: { type: 'string', description: 'Subdomain (empty for bare domain)' },
                    baseDomain: { type: 'string', description: 'Base domain from BASE_DOMAINS' },
                    path: { type: 'string', description: 'URL path prefix for routing (e.g. /api). Prefix is stripped before forwarding. Not supported for TCP.' },
                    protocol: { type: 'string', enum: ['http', 'https', 'tcp'], description: 'Routing protocol' },
                    wildcard: { type: 'boolean', description: 'Also match any single-label prefix of the host. Requires base domain challenge type of none, dns, or selfsigned.' },
                    workerId: { type: 'string', description: 'Target worker container ID' },
                    workerName: { type: 'string', description: 'Target worker container name' },
                    internalPort: { type: 'integer', description: 'Worker internal port' },
                    basicAuth: {
                      type: 'object',
                      properties: {
                        username: { type: 'string' },
                        password: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Created domain mappings',
        content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/DomainMapping' } } } },
      },
      400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      409: { description: 'Route already taken, HTTPS/TCP conflict, a host reserved for the dashboard, or the mapping could not be applied', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
  },
});

import { useDomainMappingStore, useTraefikManager, useContainerManager, useConfig } from '../../utils/services';
import { requireContainerAccess } from '../../utils/auth-helpers';

export default defineEventHandler(async (event) => {
  const body = await readBody(event);
  const config = useConfig();

  if (config.baseDomains.length === 0) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Domain mapping is not enabled (BASE_DOMAINS not set)',
    });
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw createError({
      statusCode: 400,
      statusMessage: 'items must be a non-empty array',
    });
  }

  const containerManager = useContainerManager();
  const store = useDomainMappingStore();

  // Phase 1 — validate + resolve EVERY item up front, building the input list.
  // No `store.add` happens here, so a validation/ownership/not-running failure on
  // any item leaves nothing persisted (atomic: all-or-nothing).
  const inputs = [];
  for (const item of body.items) {
    if (!item.protocol || (!item.workerId && !item.workerName) || !item.internalPort || !item.baseDomain) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Each item requires: baseDomain, protocol, workerId or workerName, internalPort',
      });
    }

    if (item.subdomain === undefined || item.subdomain === null) {
      item.subdomain = '';
    }

    if (!item.path || item.path === '/') {
      item.path = '';
    }

    if (!config.baseDomains.includes(item.baseDomain)) {
      throw createError({
        statusCode: 400,
        statusMessage: `baseDomain must be one of: ${config.baseDomains.join(', ')}`,
      });
    }

    if (!['http', 'https', 'tcp'].includes(item.protocol)) {
      throw createError({
        statusCode: 400,
        statusMessage: 'protocol must be "http", "https", or "tcp"',
      });
    }

    if (item.protocol === 'https' || item.protocol === 'tcp') {
      const domainConfig = config.baseDomainConfigs.find((c) => c.domain === item.baseDomain);
      if (!domainConfig || domainConfig.challengeType === 'none') {
        throw createError({
          statusCode: 400,
          statusMessage: `${item.protocol.toUpperCase()} requires TLS but '${item.baseDomain}' has no TLS configured (use :http, :dns:provider, or :selfsigned in BASE_DOMAINS)`,
        });
      }
    }

    const itemWildcard = item.wildcard === true;
    if (itemWildcard) {
      const domainConfig = config.baseDomainConfigs.find((c) => c.domain === item.baseDomain);
      if (!domainConfig || domainConfig.challengeType === 'http') {
        throw createError({
          statusCode: 400,
          statusMessage: `wildcard routing is not supported on '${item.baseDomain}': HTTP-01 ACME cannot issue wildcard certificates. Configure the base domain as plain (:none), :dns:provider, or :selfsigned to use wildcard.`,
        });
      }
    }

    if (item.subdomain && !/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(item.subdomain)) {
      throw createError({
        statusCode: 400,
        statusMessage: 'subdomain must be a valid DNS label (alphanumeric and hyphens, no consecutive dots)',
      });
    }

    if (item.path) {
      if (item.protocol === 'tcp') {
        throw createError({
          statusCode: 400,
          statusMessage: 'path is not supported for TCP protocol (TCP operates at the transport layer)',
        });
      }
      if (!/^\/[a-zA-Z0-9\/_.-]+$/.test(item.path)) {
        throw createError({
          statusCode: 400,
          statusMessage: 'path must start with / and contain only alphanumeric characters, hyphens, underscores, dots, and slashes',
        });
      }
      item.path = item.path.replace(/\/+$/, '') || '';
    }

    const intPort = Number(item.internalPort);
    if (!Number.isInteger(intPort) || intPort < 1 || intPort > 65535) {
      throw createError({
        statusCode: 400,
        statusMessage: 'internalPort must be an integer between 1 and 65535',
      });
    }

    let containerInfo;
    if (item.workerId) {
      containerInfo = containerManager.get(item.workerId);
    } else if (item.workerName) {
      containerInfo = containerManager.findByContainerName(item.workerName)
        ?? containerManager.get(item.workerName as string);
    }
    if (!containerInfo || containerInfo.status !== 'running') {
      throw createError({
        statusCode: 400,
        statusMessage: 'Worker container is not running',
      });
    }

    requireContainerAccess(event, containerInfo);

    const hasUser = !!item.basicAuth?.username;
    const hasPass = !!item.basicAuth?.password;
    if (hasUser !== hasPass) {
      throw createError({
        statusCode: 400,
        statusMessage: 'basicAuth requires both username and password',
      });
    }

    inputs.push({
      subdomain: item.subdomain,
      baseDomain: item.baseDomain,
      path: item.path || '',
      protocol: item.protocol,
      wildcard: itemWildcard,
      workerId: containerInfo.id,
      containerName: containerInfo.containerName,
      internalPort: intPort,
      userId: containerInfo.userId,
      ...(hasUser && hasPass
        ? { basicAuth: { username: item.basicAuth.username, password: item.basicAuth.password } }
        : {}),
    });
  }

  // Phase 2 — persist all validated inputs. A conflict surfaced by `store.add`
  // (e.g. duplicate route, or two items in the same batch colliding) rolls back
  // every mapping already created in this batch so the operation is atomic.
  const created = [];
  try {
    for (const input of inputs) {
      created.push(await store.add(input));
    }
  } catch (err) {
    await Promise.allSettled(created.map((m) => store.remove(m.id)));
    throw createError({
      statusCode: 409,
      statusMessage: err instanceof Error ? err.message : 'Subdomain conflict',
    });
  }

  // Apply transactionally — if the resulting Traefik config can't be bound
  // (e.g. the batch introduces the first web entrypoints on occupied 80/443),
  // the strict reconcile rolls Traefik back and rejects, and we undo every
  // mapping created in this batch so the operation stays atomic.
  try {
    await useTraefikManager().reconcileStrict();
  } catch (err) {
    await Promise.allSettled(created.map((m) => store.remove(m.id)));
    throw createError({
      statusCode: 409,
      statusMessage: err instanceof Error ? err.message : 'Failed to apply domain mappings',
    });
  }

  setResponseStatus(event, 201);
  return created;
});
