import { useDockerService, useContainerManager, usePortMappingStore, useDomainMappingStore, useTraefikManager, useEnvironmentStore, useWorkerStore, useUpdateChecker, useUsageChecker, useResourceMonitor, useUserCredentialManager, useUserEnvStore, useOrphanSweeper, useStorageManager, useSshKeyStore, useLogStore, useLogger, useLogCollector, useRexStore, useRexGatewayManager } from '../utils/services';
import { loadBuiltInEnvironments } from '../utils/built-in-content';
import { migrateAuth, getAuthDb, backfillUsernames } from '../utils/auth';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Files of the removed capability / instruction / init-script stores. */
const LEGACY_STORE_FILES = ['capabilities.json', 'instructions.json', 'init-scripts.json'];

/** One-shot cleanup after the removal of capabilities, instructions and
 * init-script presets: the platform-seeded copies under `<DATA_DIR>/defaults/`
 * are deleted (pure copies of files that no longer ship). Users' own entries
 * under `<DATA_DIR>/users/<id>/` are left on disk — they may hold text the user
 * wants to copy into a worker's setup/init script — and only reported. */
async function cleanupLegacyStoreFiles(dataDir: string): Promise<void> {
  for (const file of LEGACY_STORE_FILES) {
    await rm(join(dataDir, 'defaults', file), { force: true }).catch(() => {});
  }
  let userDirs: string[] = [];
  try {
    userDirs = await readdir(join(dataDir, 'users'));
  } catch {
    return;
  }
  let leftover = 0;
  for (const userId of userDirs) {
    const files = await readdir(join(dataDir, 'users', userId)).catch(() => [] as string[]);
    leftover += files.filter((f) => LEGACY_STORE_FILES.includes(f)).length;
  }
  if (leftover > 0) {
    useLogger().info(`[agentor] ${leftover} per-user capabilities/instructions/init-scripts file(s) are no longer used (features removed); kept under users/<id>/ for reference`);
  }
}

export default defineNitroPlugin(async (nitroApp) => {
  // Initialize logging infrastructure first
  const logStore = useLogStore();
  await logStore.init();
  const logger = useLogger();

  // Surface stray promise rejections / uncaught exceptions in the centralized
  // log instead of relying on the stdout self-capture (which may not flush in
  // time, e.g. if the process is exiting). Registered once, guarded so the
  // dev-mode hot reload doesn't stack duplicate listeners.
  if (!(globalThis as any).__agentorProcessHandlers) {
    (globalThis as any).__agentorProcessHandlers = true;
    process.on('unhandledRejection', (reason: unknown) => {
      const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
      try { useLogger().error(`[process] unhandledRejection: ${msg}`); } catch {}
    });
    process.on('uncaughtException', (err: Error) => {
      try { useLogger().error(`[process] uncaughtException: ${err.stack || err.message}`); } catch {}
    });
  }

  // Attach the log collector to our own container as early as possible so
  // framework/runtime stdout (Nuxt, Nitro, Vite, console.warn outside
  // useLogger, unhandled errors) is captured into orchestrator.log.
  // Intentional useLogger() output buffers in-memory until setReady() below
  // and is written to the same file directly — no duplication because
  // useLogger never prints to stdout.
  const logCollector = useLogCollector();
  await logCollector.attachSelf();

  // Auth DB + Docker network are independent of each other. `migrateAuth()`
  // builds (and memoizes) the auth instance internally, so no standalone
  // `useAuth()` is needed here.
  const dockerService = useDockerService();
  await Promise.all([migrateAuth(), dockerService.ensureNetwork()]);
  logger.info('[agentor] auth initialized');

  // Storage manager must finish before any store init — stores resolve paths
  // via `<DATA_DIR>/...` and seedBuiltIns writes into `<DATA_DIR>/defaults/`.
  const storageManager = useStorageManager();
  await storageManager.init();
  await storageManager.ensureDefaultsDir();

  // Usernames (sign-in handle, Rex gateway account name): users created before
  // they existed get one — their Rex gateway account's name when they have
  // one, so an existing Rex host entry keeps working, else the email's local
  // part. The Rex store only reads `<DATA_DIR>/users/*/rex.json`.
  const rexStore = useRexStore();
  await rexStore.init();
  try {
    const preferred = new Map(rexStore.listUserIds().map((id) => [id, rexStore.get(id)?.username ?? '']));
    const filled = backfillUsernames(preferred);
    if (filled > 0) logger.info(`[agentor] gave ${filled} existing user(s) a username`);
  } catch (err) {
    logger.error(`[agentor] could not fill in missing usernames: ${err instanceof Error ? err.message : err}`);
  }

  const userEnvStore = useUserEnvStore();
  const userCredentialManager = useUserCredentialManager();
  const containerManager = useContainerManager();
  containerManager.setStorageManager(storageManager);
  containerManager.setUserEnvStore(userEnvStore);
  containerManager.setUserCredentialManager(userCredentialManager);

  // All stores load independently; built-in seeding also writes to a separate
  // defaults/ file per store, so we fan them out. `containerManager.sync()`
  // runs AFTER them: it resolves each running container's owner from the
  // worker store, and without a loaded store every worker came back with an
  // empty userId — which `reconcileWorkers()` then persisted to
  // `users/workers.json` (ENOTDIR in the usage checker, an orphan-sweeper
  // removal on every start), and which made worker-self API calls attribute
  // new mappings to no user until the dashboard's next list re-synced.
  const environmentStore = useEnvironmentStore();
  const workerStore = useWorkerStore();
  const portMappingStore = usePortMappingStore();
  const domainMappingStore = useDomainMappingStore();

  await Promise.all([
    userEnvStore.init(),
    (async () => {
      await environmentStore.init();
      // Seeds the built-in default only when it is missing — admins may have
      // edited it, so an existing one is never overwritten.
      await environmentStore.seedBuiltIns(await loadBuiltInEnvironments());
    })(),
    cleanupLegacyStoreFiles(storageManager.dataDir),
    workerStore.init(),
    portMappingStore.init(),
    domainMappingStore.init(),
    // Per-user SSH keys — loaded before any worker sync so key lookups for
    // worker settings / worker-self key delivery work from the first request.
    useSshKeyStore().init(),
  ]);

  containerManager.setEnvironmentStore(environmentStore);
  containerManager.setWorkerStore(workerStore);
  await containerManager.sync();
  await containerManager.reconcileWorkers();

  // Mappings survive stop/archive/unarchive/rebuild, so the cleanup set
  // includes BOTH active containers and archived workers (matched by containerName).
  const knownContainerNames = new Set<string>();
  for (const c of containerManager.list()) knownContainerNames.add(c.containerName);
  // Archived workers have no live container — derive their stable name from the id.
  for (const w of workerStore.list()) knownContainerNames.add(containerManager.buildContainerName(w.id));

  const [staleCount, staleDomainCount] = await Promise.all([
    portMappingStore.cleanupStaleContainers(knownContainerNames),
    domainMappingStore.cleanupStaleContainers(knownContainerNames),
  ]);
  if (staleCount > 0) logger.info(`[agentor] cleaned up ${staleCount} stale port mapping(s)`);
  if (staleDomainCount > 0) logger.info(`[agentor] cleaned up ${staleDomainCount} stale domain mapping(s)`);

  // Traefik reads the mapping stores; init it once they are clean.
  const traefikManager = useTraefikManager();
  await traefikManager.init();

  const updateChecker = useUpdateChecker();
  const usageChecker = useUsageChecker();
  usageChecker.setUserEnvStore(userEnvStore);
  usageChecker.setCredentialManager(userCredentialManager);
  // ResourceMonitor enumerates running workers, so init it after reconcile.
  const resourceMonitor = useResourceMonitor();
  await Promise.all([updateChecker.init(), usageChecker.init(), resourceMonitor.init()]);

  // Rex terminal gateway: needs the synced worker list (sessions mirror
  // workers) and must be loaded before the orphan sweeper reads its user ids.
  // `start()` returns at once; the container is brought up in the background.
  useRexGatewayManager().start();

  // Start the orphan sweeper — on a 10-minute interval, prunes per-user
  // data for users that no longer exist in the auth DB. Uses a timer rather
  // than a middleware to avoid ever touching better-auth's request pipeline.
  useOrphanSweeper().start();

  logger.info(`[agentor] Synced ${containerManager.list().length} containers, ${workerStore.listArchived().length} archived, ${environmentStore.list().length} environments, ${portMappingStore.list().length} port mappings, ${domainMappingStore.list().length} domain mappings`);

  // Mark logger as ready (flushes buffered entries) and start collecting
  // logs from worker + traefik containers. Self-attach already ran at the
  // top of this plugin so orchestrator stdout is being captured.
  logger.setReady();
  await logCollector.init();

  // Graceful shutdown: on a normal container stop / redeploy (the update
  // mechanism stops the orchestrator container), tear down long-lived
  // resources so the SQLite WAL isn't left mid-write and the in-flight log
  // write-queue flushes its last buffered lines. Nitro fires `close` on
  // SIGTERM/SIGINT.
  nitroApp.hooks.hook('close', async () => {
    try { useOrphanSweeper().stop(); } catch {}
    try { useUpdateChecker().stop?.(); } catch {}
    try { useUsageChecker().stop?.(); } catch {}
    try { useResourceMonitor().stop?.(); } catch {}
    try { await useRexGatewayManager().stop(); } catch {}
    try { useLogCollector().detachAll(); } catch {}
    try { await useLogStore().destroy(); } catch {}
    try { getAuthDb().close(); } catch {}
  });
});
