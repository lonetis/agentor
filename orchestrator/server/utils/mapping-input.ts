import type { BaseDomainConfig } from './config';

/**
 * Field validation for port and domain mappings that do not come in through a
 * create route — today the mappings of an imported worker bundle, which is
 * user-supplied data and gets the same checks as `POST /api/port-mappings` and
 * `POST /api/domain-mappings`. A mapping that would fail them must never reach
 * the stores: an unbindable or malformed mapping breaks every later Traefik
 * reconcile, for all users (see docs/networking.md -> Reconcile Robustness).
 *
 * Messages match the create routes' 400s. Duplicate / conflict checks stay in
 * the stores and the host-port checks in `TraefikManager`.
 */

export type CheckResult<T> = { ok: T } | { error: string };

const SUBDOMAIN_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;
const PATH_RE = /^\/[a-zA-Z0-9/_.-]+$/;

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export interface CheckedPortMapping {
  externalPort: number;
  internalPort: number;
  type: 'localhost' | 'external';
  appType?: string;
  instanceId?: string;
}

export function checkPortMappingFields(m: Record<string, unknown>): CheckResult<CheckedPortMapping> {
  if (!isPort(m.externalPort) || !isPort(m.internalPort)) {
    return { error: 'externalPort and internalPort must be integers between 1 and 65535' };
  }
  if (m.type !== 'localhost' && m.type !== 'external') return { error: 'type must be "localhost" or "external"' };
  if ((m.appType !== undefined && typeof m.appType !== 'string') || (m.instanceId !== undefined && typeof m.instanceId !== 'string')) {
    return { error: 'appType and instanceId must be strings' };
  }
  return {
    ok: {
      externalPort: m.externalPort,
      internalPort: m.internalPort,
      type: m.type,
      ...(m.appType ? { appType: m.appType as string } : {}),
      ...(m.instanceId ? { instanceId: m.instanceId as string } : {}),
    },
  };
}

export interface CheckedDomainMapping {
  subdomain: string;
  baseDomain: string;
  path: string;
  protocol: 'http' | 'https' | 'tcp';
  wildcard: boolean;
  internalPort: number;
  basicAuth?: { username: string; password: string };
}

export function checkDomainMappingFields(
  m: Record<string, unknown>,
  baseDomainConfigs: readonly BaseDomainConfig[],
): CheckResult<CheckedDomainMapping> {
  const baseDomain = typeof m.baseDomain === 'string' ? m.baseDomain : '';
  const domainConfig = baseDomainConfigs.find((c) => c.domain === baseDomain);
  if (!domainConfig) {
    return { error: `baseDomain must be one of: ${baseDomainConfigs.map((c) => c.domain).join(', ') || '(none configured)'}` };
  }
  const protocol = m.protocol;
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'tcp') {
    return { error: 'protocol must be "http", "https", or "tcp"' };
  }
  if ((protocol === 'https' || protocol === 'tcp') && domainConfig.challengeType === 'none') {
    return { error: `${protocol.toUpperCase()} requires TLS but '${baseDomain}' has no TLS configured` };
  }
  const wildcard = m.wildcard === true;
  if (wildcard && domainConfig.challengeType === 'http') {
    return { error: `wildcard routing is not supported on '${baseDomain}' (HTTP-01 ACME cannot issue wildcard certificates)` };
  }
  const subdomain = m.subdomain === undefined || m.subdomain === null ? '' : m.subdomain;
  if (typeof subdomain !== 'string' || (subdomain && !SUBDOMAIN_RE.test(subdomain))) {
    return { error: 'subdomain must be a valid DNS label (alphanumeric and hyphens, no consecutive dots)' };
  }
  const rawPath = m.path === undefined || m.path === null || m.path === '/' ? '' : m.path;
  if (typeof rawPath !== 'string') return { error: 'path must be a string' };
  let path: string = rawPath;
  if (path) {
    if (protocol === 'tcp') return { error: 'path is not supported for TCP protocol' };
    if (!PATH_RE.test(path)) {
      return { error: 'path must start with / and contain only alphanumeric characters, hyphens, underscores, dots, and slashes' };
    }
    path = path.replace(/\/+$/, '');
  }
  if (!isPort(m.internalPort)) return { error: 'internalPort must be an integer between 1 and 65535' };
  const auth = m.basicAuth as { username?: unknown; password?: unknown } | undefined;
  const hasUser = typeof auth?.username === 'string' && auth.username !== '';
  const hasPass = typeof auth?.password === 'string' && auth.password !== '';
  if (hasUser !== hasPass) return { error: 'basicAuth requires both username and password' };
  return {
    ok: {
      subdomain,
      baseDomain,
      path,
      protocol,
      wildcard,
      internalPort: m.internalPort,
      ...(hasUser && hasPass ? { basicAuth: { username: auth!.username as string, password: auth!.password as string } } : {}),
    },
  };
}
