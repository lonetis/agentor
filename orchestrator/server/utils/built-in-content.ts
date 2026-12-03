import { createHash } from 'node:crypto';
import type { NetworkMode, ExposeApis, PlatformAccess } from '../../shared/types';

/** Fixed namespace UUID for Agentor built-in resource ids.
 *
 * The built-in default environment's id must be STABLE across restarts and
 * installs — every worker's stored `environmentId` and every export bundle
 * points at it. A deterministic RFC 4122 v5 uuid derived from the resource type +
 * slug keeps the id constant while still being a real UUID. */
const BUILTIN_NAMESPACE = '6f3b9e8a-7c41-4d2e-9a1b-2c5d6e7f8a90';

function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const bytes = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Stable UUID for a built-in resource, derived from its type + slug (filename). */
export function builtInId(type: string, slug: string): string {
  return uuidv5(`${type}:${slug}`, BUILTIN_NAMESPACE);
}

/** Source definition of a built-in environment (`server/built-in/environments/<slug>.json`). */
export interface BuiltInEnvironment {
  id: string;
  name: string;
  cpuLimit: number;
  memoryLimit: string;
  networkMode: NetworkMode;
  allowedDomains: string[];
  includePackageManagerDomains: boolean;
  dockerEnabled: boolean;
  envVars: string;
  setupScript: string;
  initScript: string;
  exposeApis: ExposeApis;
  platformAccess: PlatformAccess;
  enabledGitProviderIds: string[] | null;
}

/** Decode a server asset (string, bytes or anything else) to text. */
export function toText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  return String(raw);
}

/**
 * Load the built-in environment definitions from server assets
 * (`server/built-in/environments/*.json`). The filename (without extension) is
 * the name; the id is a stable UUID derived from it via `builtInId()`.
 */
export async function loadBuiltInEnvironments(): Promise<BuiltInEnvironment[]> {
  const storage = useStorage('assets:builtin-environments');
  const keys = await storage.getKeys();
  const environments: BuiltInEnvironment[] = [];
  for (const key of keys) {
    if (!key.endsWith('.json')) continue;
    const raw = await storage.getItem(key);
    if (!raw) continue;
    const slug = key.replace(/\.json$/, '');
    const data = typeof raw === 'object' && !(raw instanceof Uint8Array) ? raw : JSON.parse(toText(raw));
    // Spread the file data FIRST so a stray `id`/`name` key in the JSON can never
    // override the derived stable id / slug name.
    environments.push({ ...data, id: builtInId('environment', slug), name: slug });
  }
  return environments;
}
