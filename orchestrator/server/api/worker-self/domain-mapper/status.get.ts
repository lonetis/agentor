defineRouteMeta({
  openAPI: {
    tags: ['Worker Self'],
    summary: 'Domain mapper status (worker-self view)',
    description: 'Returns whether domain mapping is enabled, which base domains are configured with which TLS challenge type (which decides HTTPS / TCP / wildcard support), and how many domain mappings target the calling worker (`totalMappings`). Caller is identified by source IP.',
    operationId: 'workerSelfDomainMapperStatus',
    responses: {
      200: { description: 'Domain mapper status' },
      401: { description: 'Caller IP did not resolve to a managed worker' },
    },
  },
});

import { useDomainMappingStore, useConfig } from '../../../utils/services';
import { requireWorkerSelf } from '../../../utils/worker-auth';

export default defineEventHandler(async (event) => {
  const ctx = await requireWorkerSelf(event);

  const config = useConfig();
  // Only the caller's own mappings — a global count would leak other users' activity.
  const mappings = useDomainMappingStore().list().filter((m) => m.containerName === ctx.containerName);

  const dashboardDomainConfig = config.baseDomainConfigs.find((c) => c.domain === config.dashboardBaseDomain);
  const dashboardHasTls = dashboardDomainConfig ? dashboardDomainConfig.challengeType !== 'none' : false;
  const dashboardScheme = dashboardHasTls ? 'https' : 'http';

  const hasSelfSigned = config.baseDomainConfigs.some((c) => c.challengeType === 'selfsigned');

  return {
    enabled: config.baseDomains.length > 0,
    baseDomains: config.baseDomains,
    baseDomainConfigs: config.baseDomainConfigs.map((c) => ({
      domain: c.domain,
      challengeType: c.challengeType,
      ...(c.dnsProvider ? { dnsProvider: c.dnsProvider } : {}),
    })),
    totalMappings: mappings.length,
    ...(hasSelfSigned ? { hasSelfSignedCa: true } : {}),
    ...(config.dashboardSubdomain && config.dashboardBaseDomain
      ? { dashboardUrl: `${dashboardScheme}://${config.dashboardSubdomain}.${config.dashboardBaseDomain}` }
      : {}),
  };
});
