import Docker from 'dockerode';
import { loadConfig } from './config';
import { DockerService } from './docker';
import { ContainerManager } from './container';
import { PortMappingStore } from './port-mapping-store';
import { DomainMappingStore } from './domain-mapping-store';
import { TraefikManager } from './traefik-manager';
import { EnvironmentStore } from './environments';
import { WorkerStore } from './worker-store';
import { UpdateChecker } from './update-checker';
import { UsageChecker } from './usage-checker';
import { ResourceMonitor } from './resource-monitor';
import { UserCredentialManager } from './user-credentials';
import { UserEnvVarStore } from './user-env-store';
import { OrphanSweeper } from './orphan-sweeper';
import { StorageManager } from './storage';
import { SelfSignedCertManager } from './selfsigned-certs';
import { LogStore } from './log-store';
import { LogBroadcaster } from './log-broadcaster';
import { Logger } from './logger';
import { LogCollector } from './log-collector';
import { SshKeyStore } from './ssh-key-store';
import { RexStore } from './rex-store';
import { RexGatewayManager } from './rex-gateway';

function singleton<T>(factory: () => T): () => T {
  let instance: T | undefined;
  return () => {
    if (!instance) instance = factory();
    return instance;
  };
}

export const useConfig = singleton(() => loadConfig());
export const useDockerService = singleton(() => new DockerService(useConfig()));
export const useStorageManager = singleton(
  () => new StorageManager(new Docker({ socketPath: '/var/run/docker.sock' }), useConfig())
);
export const useContainerManager = singleton(() => new ContainerManager(useDockerService(), useConfig()));
export const usePortMappingStore = singleton(() => new PortMappingStore(useConfig().dataDir));
export const useDomainMappingStore = singleton(() => new DomainMappingStore(useConfig().dataDir));
export const useSelfSignedCertManager = singleton(() => new SelfSignedCertManager(useConfig().dataDir));
export const useTraefikManager = singleton(() => new TraefikManager(
  useConfig(),
  useDomainMappingStore(),
  usePortMappingStore(),
  useStorageManager(),
  useSelfSignedCertManager(),
));
export const useEnvironmentStore = singleton(() => new EnvironmentStore(useConfig().dataDir));
export const useWorkerStore = singleton(() => new WorkerStore(useConfig().dataDir));
export const useUpdateChecker = singleton(() => new UpdateChecker(useConfig()));
export const useUsageChecker = singleton(() => new UsageChecker(useConfig()));
export const useResourceMonitor = singleton(
  () => new ResourceMonitor(useDockerService(), useContainerManager())
);
export const useUserCredentialManager = singleton(
  () => new UserCredentialManager(useStorageManager())
);
export const useUserEnvStore = singleton(() => new UserEnvVarStore(useConfig().dataDir));
/** Per-user SSH key pairs (outbound ssh / git signing keys attached to workers). */
export const useSshKeyStore = singleton(() => new SshKeyStore(useConfig().dataDir));
export const useOrphanSweeper = singleton(
  () => new OrphanSweeper(
    useUserEnvStore(),
    useUserCredentialManager(),
    useUsageChecker(),
    useWorkerStore(),
    usePortMappingStore(),
    useDomainMappingStore(),
    useEnvironmentStore(),
  ),
);
export const useLogStore = singleton(() => new LogStore(useConfig()));
export const useLogBroadcaster = singleton(() => new LogBroadcaster());
export const useLogger = singleton(() => new Logger(useConfig(), useLogStore(), useLogBroadcaster()));
export const useLogCollector = singleton(() => new LogCollector(useConfig(), useLogStore(), useLogBroadcaster()));
/** Per-user Rex gateway access (`users/<id>/rex.json`). */
export const useRexStore = singleton(() => new RexStore(useConfig().dataDir));
/** The Rex terminal gateway container + per-user session sync. */
export const useRexGatewayManager = singleton(() => new RexGatewayManager(
  useConfig(),
  useRexStore(),
  useDockerService(),
  useContainerManager(),
  useStorageManager(),
));

/**
 * Removes all port and domain mappings for a worker (keyed by its globally
 * unique Docker container name) and reconciles Traefik if any were removed.
 * Called when a worker is permanently deleted — mappings are preserved across
 * stop, archive, unarchive, and rebuild because the container name is stable.
 */
export async function cleanupWorkerMappings(containerName: string): Promise<void> {
  const portRemoved = await usePortMappingStore().removeForContainerName(containerName);
  const domainRemoved = await useDomainMappingStore().removeForContainerName(containerName);
  if (portRemoved > 0 || domainRemoved > 0) await useTraefikManager().reconcile();
}

/**
 * Reconcile Traefik after a worker rebuild/unarchive. Traefik routes to workers
 * by name via Docker DNS so a fresh lookup automatically picks up the new
 * container — this just ensures Traefik is running and its config is current
 * (idempotent when nothing changed).
 */
export async function reassignWorkerMappings(containerName: string): Promise<void> {
  const hasPort = usePortMappingStore().list().some((m) => m.containerName === containerName);
  const hasDomain = useDomainMappingStore().list().some((m) => m.containerName === containerName);
  if (hasPort || hasDomain) await useTraefikManager().reconcile();
}
