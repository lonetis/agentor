import Docker from 'dockerode';
import { orchestratorImageRef, type Config } from './config';
import { basicAuthHeader, pullOptionsFor, registryCredential, type RegistryCredential } from './registry-auth';
import { REX_NETWORK } from './rex-gateway';
import type { ImageUpdateInfo, UpdateStatus, ApplyResult, UpdatableImage, PruneResult } from '../../shared/types';

interface ImageRef {
  registry: string;
  repo: string;
  tag: string;
}

/** Timeout for every outbound registry call (token + manifest fetch). A hung
 * registry socket must never pin a poll/check promise forever. */
const FETCH_TIMEOUT_MS = 30_000;

export class UpdateChecker {
  private docker: Docker;
  private config: Config;
  private status: UpdateStatus;
  private pollInterval: ReturnType<typeof setInterval> | null = null;

  constructor(config: Config) {
    this.docker = new Docker({ socketPath: '/var/run/docker.sock' });
    this.config = config;
    this.status = {
      orchestrator: null,
      worker: null,
      traefik: null,
      isProductionMode: !!config.workerImagePrefix || config.baseDomains.length > 0,
    };
  }

  async init(): Promise<void> {
    // Always populate local digests so the UI can show image versions
    await this.getLocalImages();

    // In production mode, also check remote digests and start polling. The
    // first remote check must NOT block startup — a slow/hung registry would
    // otherwise delay the orchestrator coming up. Kick it off detached; the UI
    // already has the local digests.
    if (this.config.workerImagePrefix || this.config.baseDomains.length > 0) {
      void this.check().catch((err) => {
        useLogger().error(`[update-checker] initial check error: ${err instanceof Error ? err.message : err}`);
      });
      this.pollInterval = setInterval(() => {
        this.check().catch((err) => {
          useLogger().error(`[update-checker] poll error: ${err instanceof Error ? err.message : err}`);
        });
      }, 5 * 60 * 1000);
      // Don't keep the event loop alive solely for update polling (matches
      // ResourceMonitor / OrphanSweeper).
      if (typeof this.pollInterval.unref === 'function') this.pollInterval.unref();
    }
  }

  /** Stop the polling interval (graceful shutdown / dev hot-reload cleanup). */
  stop(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private async getLocalImages(): Promise<void> {
    const prefix = this.config.workerImagePrefix;
    const images: { key: keyof Pick<UpdateStatus, 'orchestrator' | 'worker' | 'traefik'>; name: string }[] = [
      { key: 'orchestrator', name: orchestratorImageRef(this.config) },
      { key: 'worker', name: (prefix || '') + this.config.workerImage },
      // External mode: Traefik is not ours, so there is nothing to show or update.
      ...(this.config.traefikMode === 'managed'
        ? [{ key: 'traefik' as const, name: this.config.traefikImage }]
        : []),
    ];

    const now = new Date().toISOString();
    for (const { key, name } of images) {
      const localDigest = await this.getLocalDigest(name);
      this.status[key] = {
        name,
        localDigest,
        remoteDigest: '',
        updateAvailable: false,
        lastChecked: now,
      };
    }
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  async check(): Promise<UpdateStatus> {
    const prefix = this.config.workerImagePrefix;
    const hasPrefix = !!prefix;
    // Traefik is only ours to update when the orchestrator runs it (managed mode).
    const hasBaseDomains = this.config.baseDomains.length > 0 && this.config.traefikMode === 'managed';

    if (!hasPrefix && !hasBaseDomains) return this.status;

    const checks: Promise<ImageUpdateInfo | null>[] = [];

    if (hasPrefix) {
      checks.push(
        this.checkImage(orchestratorImageRef(this.config)),
        this.checkImage(prefix + this.config.workerImage),
      );
    } else {
      checks.push(
        Promise.resolve(null),
        Promise.resolve(null),
      );
    }

    if (hasBaseDomains) {
      checks.push(this.checkImage(this.config.traefikImage));
    } else {
      checks.push(Promise.resolve(null));
    }

    const results = await Promise.all(checks);

    // Preserve existing local-only entries for images not checked remotely
    this.status = {
      orchestrator: results[0] ?? this.status.orchestrator,
      worker: results[1] ?? this.status.worker,
      traefik: this.config.traefikMode === 'managed' ? (results[2] ?? this.status.traefik) : null,
      isProductionMode: hasPrefix || hasBaseDomains,
    };

    const updates = results.filter((i) => i?.updateAvailable);
    if (updates.length > 0) {
      useLogger().info(`[update-checker] ${updates.length} update(s) available: ${updates.map((u) => u!.name).join(', ')}`);
    }

    return this.status;
  }

  private async checkImage(fullImageName: string): Promise<ImageUpdateInfo> {
    const now = new Date().toISOString();
    // Resolve the local digest first and outside the remote try/catch so a
    // registry failure (now thrown by getRemoteDigest) still preserves the real
    // local digest in the status — the UI shows "check failed" rather than
    // both losing the version AND falsely showing the image as current.
    const localDigest = await this.getLocalDigest(fullImageName);
    try {
      const remoteDigest = await this.getRemoteDigest(fullImageName);

      return {
        name: fullImageName,
        localDigest,
        remoteDigest,
        updateAvailable: !!localDigest && !!remoteDigest && localDigest !== remoteDigest,
        lastChecked: now,
      };
    } catch (err: unknown) {
      return {
        name: fullImageName,
        localDigest,
        remoteDigest: '',
        updateAvailable: false,
        lastChecked: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private parseImageRef(fullImageName: string): ImageRef {
    // Precedence: ghcr → explicit-registry (host contains a dot) → Docker Hub
    // user/repo → official (bare name) → bare name without tag. This is only
    // ever fed the three known images (orchestrator/worker = GHCR-prefixed,
    // traefik = official), so the rare edge of a dotted Docker Hub username
    // (`user.name/repo`) being misrouted to the explicit-registry branch does
    // not occur in practice.
    // ghcr.io/org/repo:tag
    const ghcrMatch = fullImageName.match(/^(ghcr\.io)\/(.+):(.+)$/);
    if (ghcrMatch) {
      return { registry: ghcrMatch[1]!, repo: ghcrMatch[2]!, tag: ghcrMatch[3]! };
    }

    // registry.host/path:tag (any explicit registry)
    const explicitMatch = fullImageName.match(/^([^/]+\.[^/]+)\/(.+):(.+)$/);
    if (explicitMatch) {
      return { registry: explicitMatch[1]!, repo: explicitMatch[2]!, tag: explicitMatch[3]! };
    }

    // user/repo:tag (Docker Hub)
    const userMatch = fullImageName.match(/^([^/]+\/[^/]+):(.+)$/);
    if (userMatch) {
      return { registry: 'registry-1.docker.io', repo: userMatch[1]!, tag: userMatch[2]! };
    }

    // official image: traefik:v3 -> library/traefik:v3
    const officialMatch = fullImageName.match(/^([^/:]+):(.+)$/);
    if (officialMatch) {
      return { registry: 'registry-1.docker.io', repo: `library/${officialMatch[1]}`, tag: officialMatch[2]! };
    }

    // Bare name without tag
    return { registry: 'registry-1.docker.io', repo: fullImageName.includes('/') ? fullImageName : `library/${fullImageName}`, tag: 'latest' };
  }

  private async getRegistryToken(ref: ImageRef, cred?: RegistryCredential): Promise<string> {
    // Anonymous tokens cover public images; with a credential from the host's
    // `docker login` (registry-auth.ts) private ones work too.
    const tokenUrl = ref.registry === 'ghcr.io'
      ? `https://ghcr.io/token?scope=repository:${ref.repo}:pull`
      : `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${ref.repo}:pull`;
    return this.fetchBearerToken(tokenUrl, cred);
  }

  private async fetchBearerToken(tokenUrl: string, cred?: RegistryCredential): Promise<string> {
    try {
      const resp = await fetch(tokenUrl, {
        ...(cred ? { headers: { Authorization: basicAuthHeader(cred) } } : {}),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (resp.ok) {
        // Docker Hub/GHCR/GitLab return `token`; the OAuth2 variant `access_token`.
        const data = await resp.json() as { token?: string; access_token?: string };
        return data.token || data.access_token || '';
      }
    } catch {
      // Fall through — an anonymous token may not be required, and the
      // manifest fetch will surface any real auth failure.
    }
    return '';
  }

  private async getLocalDigest(imageName: string): Promise<string> {
    try {
      const image = this.docker.getImage(imageName);
      const info = await image.inspect();
      const repoDigests: string[] = info.RepoDigests || [];
      const repoName = imageName.split(':')[0] ?? '';

      // Try exact prefix match first (works for GHCR: ghcr.io/org/repo@sha256:...)
      const matching = repoDigests.find((d: string) => d.startsWith(repoName + '@'));
      if (matching) return matching.split('@')[1] || '';

      // Fallback: Docker Hub images may have fully-qualified RepoDigests
      // e.g. imageName="traefik:v3" but RepoDigest="docker.io/library/traefik@sha256:..."
      const ref = this.parseImageRef(imageName);
      const qualifiedPrefix = ref.registry === 'registry-1.docker.io'
        ? `docker.io/${ref.repo}@`
        : `${ref.registry}/${ref.repo}@`;
      const qualifiedMatch = repoDigests.find((d: string) => d.startsWith(qualifiedPrefix));
      if (qualifiedMatch) return qualifiedMatch.split('@')[1] || '';

      // Last resort: use first digest entry
      const firstDigest = repoDigests.find((d: string) => d.includes('@'));
      if (firstDigest) return firstDigest.split('@')[1] || '';

      // Locally-built images have no RepoDigests — use the image ID
      return info.Id || '';
    } catch {
      return '';
    }
  }

  /** Token for a registry that is neither GHCR nor Docker Hub, obtained the
   * standard way: the registry answers an unauthenticated request with 401 and
   * a `WWW-Authenticate: Bearer realm=...,service=...,scope=...` challenge
   * naming its own token server (GitLab, Harbor, Gitea, registry:2, ...).
   * Returns the Authorization header value, or '' when none is needed/possible. */
  private async getChallengeAuth(ref: ImageRef, manifestUrl: string, headers: Record<string, string>, cred?: RegistryCredential): Promise<string> {
    const probe = await fetch(manifestUrl, { method: 'HEAD', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (probe.status !== 401) return '';
    const challenge = probe.headers.get('www-authenticate') || '';
    // Plain registry:2 behind basic auth: no token server, send the credential.
    if (/^basic\s/i.test(challenge)) return cred ? basicAuthHeader(cred) : '';
    if (!/^bearer\s/i.test(challenge)) return '';
    const params: Record<string, string> = {};
    for (const m of challenge.matchAll(/(\w+)="([^"]*)"/g)) params[m[1]!.toLowerCase()] = m[2]!;
    if (!params.realm) return '';
    const tokenUrl = new URL(params.realm);
    if (params.service) tokenUrl.searchParams.set('service', params.service);
    tokenUrl.searchParams.set('scope', params.scope || `repository:${ref.repo}:pull`);
    const token = await this.fetchBearerToken(tokenUrl.toString(), cred);
    return token ? `Bearer ${token}` : '';
  }

  private async getRemoteDigest(fullImageName: string): Promise<string> {
    const ref = this.parseImageRef(fullImageName);
    const url = `https://${ref.registry}/v2/${ref.repo}/manifests/${ref.tag}`;
    const headers: Record<string, string> = {
      'Accept': [
        'application/vnd.docker.distribution.manifest.v2+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.oci.image.manifest.v1+json',
      ].join(', '),
    };

    // GHCR and Docker Hub have well-known token endpoints. Any other registry
    // names its token server in a 401 challenge; asking Docker Hub's auth
    // server for it (the previous behaviour) always ended in a 401.
    const knownRegistry = ref.registry === 'ghcr.io' || ref.registry === 'registry-1.docker.io';
    const cred = registryCredential(ref.registry);
    let authorization = '';
    if (knownRegistry) {
      const token = await this.getRegistryToken(ref, cred);
      if (token) authorization = `Bearer ${token}`;
    } else {
      authorization = await this.getChallengeAuth(ref, url, headers, cred);
    }

    if (authorization) {
      headers['Authorization'] = authorization;
    }

    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    // Throw on a registry error (outage, rate limit, private/unknown image) so
    // `checkImage`'s catch records it as an `error`. Returning '' here would be
    // indistinguishable from "no update" and silently show the image as
    // current during a transient registry hiccup.
    if (!resp.ok) throw new Error(`registry manifest fetch failed: HTTP ${resp.status}`);

    const digest = resp.headers.get('docker-content-digest');
    if (!digest) throw new Error('registry response missing docker-content-digest header');
    return digest;
  }

  async pullImage(imageName: string): Promise<void> {
    // Agent credentials are per-user and not available at infrastructure scope;
    // private registries use the host's `docker login` (see registry-auth.ts).
    await new Promise<void>((resolve, reject) => {
      this.docker.pull(imageName, pullOptionsFor(imageName), (err: Error | null, stream: NodeJS.ReadableStream | undefined) => {
        if (err || !stream) return reject(err || new Error('No stream returned'));
        this.docker.modem.followProgress(stream, (err2: Error | null) => {
          if (err2) reject(err2);
          else resolve();
        });
      });
    });
  }

  async applyUpdates(images?: UpdatableImage[]): Promise<ApplyResult> {
    const result: ApplyResult = {
      orchestratorPulled: false,
      workerPulled: false,
      traefikPulled: false,
      orchestratorRestarting: false,
      errors: [],
    };

    const hasPrefix = !!this.config.workerImagePrefix;
    // Traefik is only ours to update when the orchestrator runs it (managed mode).
    const hasBaseDomains = this.config.baseDomains.length > 0 && this.config.traefikMode === 'managed';

    if (!hasPrefix && !hasBaseDomains) {
      result.errors.push('Not in production mode');
      return result;
    }

    const shouldUpdate = (key: UpdatableImage) => !images || images.includes(key);
    const prefix = this.config.workerImagePrefix;

    // Pull worker image if update available
    if (hasPrefix && shouldUpdate('worker') && this.status.worker?.updateAvailable) {
      try {
        await this.pullImage(prefix + this.config.workerImage);
        result.workerPulled = true;
      } catch (err: unknown) {
        result.errors.push(`Worker pull failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Pull Traefik image if update available
    if (hasBaseDomains && shouldUpdate('traefik') && this.status.traefik?.updateAvailable) {
      try {
        await this.pullImage(this.config.traefikImage);
        result.traefikPulled = true;
      } catch (err: unknown) {
        result.errors.push(`Traefik pull failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Pull orchestrator image if update available
    if (hasPrefix && shouldUpdate('orchestrator') && this.status.orchestrator?.updateAvailable) {
      try {
        await this.pullImage(orchestratorImageRef(this.config));
        result.orchestratorPulled = true;
      } catch (err: unknown) {
        result.errors.push(`Orchestrator pull failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return result;
  }

  async recreateOrchestrator(): Promise<void> {
    const hostname = process.env.HOSTNAME;
    if (!hostname) throw new Error('HOSTNAME not set — cannot identify orchestrator container');

    const container = this.docker.getContainer(hostname);
    const info = await container.inspect();
    const newImage = orchestratorImageRef(this.config);
    const containerName = info.Name.replace(/^\//, '');
    const tempName = `${containerName}-next`;
    const swapperName = `${containerName}-swapper`;

    // Build config for the replacement container (temp name — ports would conflict)
    const createOpts: Docker.ContainerCreateOptions = {
      Image: newImage,
      name: tempName,
      Env: info.Config.Env,
      Labels: info.Config.Labels,
      ExposedPorts: info.Config.ExposedPorts,
      HostConfig: info.HostConfig,
    };

    // Reconstruct network config. Docker before 25 (API < 1.44) refuses a
    // create with more than one endpoint, and the orchestrator can be on
    // several networks (e.g. agentor-rex-net, joined at runtime for the Rex
    // gateway). So the replacement is created on its primary network only and
    // joined to the others before the swapper starts it.
    const networks = Object.entries(info.NetworkSettings?.Networks ?? {});
    // Docker < 26 lists the container's own short id among its aliases; it
    // would point at the old container.
    const ownAliases = new Set([info.Id.slice(0, 12), info.Config.Hostname].filter(Boolean));
    const aliasesOf = (netConfig: unknown) => {
      const aliases = ((netConfig as { Aliases?: string[] | null }).Aliases ?? []).filter((a) => !ownAliases.has(a));
      return aliases.length > 0 ? aliases : undefined;
    };
    const mode = info.HostConfig.NetworkMode === 'default' ? 'bridge' : (info.HostConfig.NetworkMode ?? '');
    // `host` / `none` / `container:<id>` take no other networks: keep as is.
    const sharedStack = mode === 'host' || mode === 'none' || mode.startsWith('container:');
    const primaryName = networks.some(([name]) => name === mode)
      ? mode
      : networks.find(([name]) => name !== REX_NETWORK)?.[0] ?? networks[0]?.[0];
    const primary = sharedStack ? undefined : networks.find(([name]) => name === primaryName);
    const extraNetworks = primary ? networks.filter(([name]) => name !== primaryName) : [];
    if (primary) {
      createOpts.HostConfig = { ...info.HostConfig, NetworkMode: primary[0] };
      createOpts.NetworkingConfig = { EndpointsConfig: { [primary[0]]: { Aliases: aliasesOf(primary[1]) } } };
    }

    useLogger().info(`[update-checker] recreating orchestrator: ${containerName} with image ${newImage}`);

    // Clean up leftover containers from a previous failed attempt
    await this.removeContainerIfExists(tempName);
    await this.removeContainerIfExists(swapperName);

    // Create replacement container (not started — host port bindings would conflict)
    const newContainer = await this.docker.createContainer(createOpts);
    try {
      // A created (not yet started) container can be connected; the endpoints
      // come up when the swapper starts it.
      for (const [netName, netConfig] of extraNetworks) {
        await this.docker.getNetwork(netName).connect({
          Container: newContainer.id,
          EndpointConfig: { Aliases: aliasesOf(netConfig) },
        });
      }
    } catch (err) {
      await newContainer.remove({ force: true }).catch(() => {});
      throw new Error(`could not attach the new orchestrator container to its networks: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Delegate the stop→remove→rename→start sequence to a one-shot swapper container.
    // We can't do this in-process because stopping our own container kills this process.
    const swapScript = [
      'const http = require("http");',
      'function api(method, path) {',
      '  return new Promise((resolve, reject) => {',
      '    const req = http.request({ socketPath: "/var/run/docker.sock", method, path }, (res) => {',
      '      let d = ""; res.on("data", c => d += c);',
      '      res.on("end", () => resolve({ status: res.statusCode, data: d }));',
      '    });',
      '    req.on("error", reject);',
      '    req.end();',
      '  });',
      '}',
      '(async () => {',
      `  console.log("[swapper] stopping ${containerName}...");`,
      `  await api("POST", "/containers/${containerName}/stop?t=30");`,
      `  await api("POST", "/containers/${containerName}/wait");`,
      `  console.log("[swapper] removing old container...");`,
      `  await api("DELETE", "/containers/${containerName}");`,
      `  console.log("[swapper] renaming ${tempName} -> ${containerName}...");`,
      `  await api("POST", "/containers/${newContainer.id}/rename?name=${containerName}");`,
      `  console.log("[swapper] starting new orchestrator...");`,
      `  const r = await api("POST", "/containers/${newContainer.id}/start");`,
      '  if (r.status < 300) console.log("[swapper] orchestrator replaced successfully");',
      '  else { console.error("[swapper] start failed:", r.status, r.data); process.exit(1); }',
      '})().catch(e => { console.error("[swapper] fatal:", e.message || e); process.exit(1); });',
    ].join('\n');

    const swapper = await this.docker.createContainer({
      Image: newImage,
      name: swapperName,
      Cmd: ['node', '-e', swapScript],
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
        AutoRemove: true,
        NetworkMode: 'none',
      },
    });

    await swapper.start();
    useLogger().info('[update-checker] swapper started — orchestrator will be replaced shortly');
  }

  async pruneImages(): Promise<PruneResult> {
    const res = await this.docker.pruneImages({ filters: { dangling: ['true'] } });
    return {
      imagesDeleted: res.ImagesDeleted?.length ?? 0,
      spaceReclaimed: res.SpaceReclaimed ?? 0,
    };
  }

  private async removeContainerIfExists(name: string): Promise<void> {
    try {
      await this.docker.getContainer(name).remove({ force: true });
    } catch (err: unknown) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404) return; // already gone — nothing to clean up
      // Best-effort cleanup: a transient daemon error or an in-progress removal
      // (409) shouldn't abort the whole self-replace. The subsequent
      // createContainer(tempName) will surface a real name conflict if the
      // leftover is genuinely still present.
      useLogger().warn(`[update-checker] could not remove leftover container ${name}: ${err instanceof Error ? err.message : err}`);
    }
  }

}
