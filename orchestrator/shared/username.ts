/**
 * Agentor usernames — one per user (better-auth `username` plugin, column
 * `user.username`). A username is the user's handle: it signs in like the
 * email does, and it names the user's Unix account on the Rex gateway
 * (`ssh://<username>@<host>:<port>`), so it follows Unix account rules:
 * lower case, 2-31 characters, starting with a letter, then letters, digits,
 * `-` and `_`. Names of system accounts are reserved.
 *
 * Users can change their username (Account → Profile, `PATCH
 * /api/account/profile`); admins can change anyone's (`PATCH /api/users/:id`).
 */

export const USERNAME_MIN_LENGTH = 2;
export const USERNAME_MAX_LENGTH = 31;
export const USERNAME_RE = /^[a-z][a-z0-9_-]{1,30}$/;

/** Accounts and groups of the worker image (Ubuntu base + what the image
 * adds) and Agentor's own names: a username becomes a Unix account on the Rex
 * gateway, which runs the worker image. The gateway also refuses any name that
 * already exists in its /etc/passwd, so this list only has to cover the
 * common cases. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy',
  'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'nogroup', 'systemd-network',
  'systemd-resolve', 'systemd-timesync', 'systemd-journal', 'messagebus', 'syslog', 'uuidd',
  'tcpdump', 'tss', 'sshd', 'polkitd', 'dnsmasq', 'ubuntu', 'agent', 'docker', 'node', 'adm',
  'sudo', 'wheel', 'staff', 'users', 'operator', 'shadow', 'utmp', 'tty', 'disk', 'kmem',
  'dialout', 'cdrom', 'floppy', 'audio', 'video', 'plugdev', 'netdev', 'input', 'kvm', 'render',
  'crontab', 'ssh', 'rex', 'agentor', 'agentor-rex', 'agentor-rex-ssh',
]);

/** Trimmed and lower-cased (usernames are case-insensitive). */
export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

/** Why `value` (already normalized) is not a valid username, or null. ASCII
 * only: the message ends up in an HTTP status line. */
export function usernameProblem(value: string): string | null {
  if (value.length < USERNAME_MIN_LENGTH) return `Username must be at least ${USERNAME_MIN_LENGTH} characters`;
  if (value.length > USERNAME_MAX_LENGTH) return `Username must be at most ${USERNAME_MAX_LENGTH} characters`;
  if (!USERNAME_RE.test(value)) {
    return 'Username must start with a letter and contain only lower-case letters, digits, "-" and "_"';
  }
  if (RESERVED_USERNAMES.has(value)) return `"${value}" is reserved for a system account - choose another username`;
  return null;
}

export function isValidUsername(value: string): boolean {
  return usernameProblem(value) === null;
}

/** A username candidate from an email address: its local part, lower-cased,
 * other characters folded to `-`, starting with a letter, at most 31 chars
 * (padded to the minimum length). */
export function usernameBaseFromEmail(email: string): string {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  let name = local
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/[-_]+$/, '');
  if (!name) name = 'user';
  name = name.slice(0, USERNAME_MAX_LENGTH);
  while (name.length < USERNAME_MIN_LENGTH) name += '1';
  return name;
}

/** `base` if it is valid and free, else `base` with the smallest number
 * appended that makes it so (the base shortened to keep within the limit). */
export function pickFreeUsername(base: string, isTaken: (name: string) => boolean): string {
  const free = (name: string) => isValidUsername(name) && !isTaken(name);
  const start = isValidUsername(base) ? base : usernameBaseFromEmail(base);
  if (free(start)) return start;
  for (let n = 2; n < 100_000; n++) {
    const suffix = String(n);
    const candidate = `${start.slice(0, USERNAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (free(candidate)) return candidate;
  }
  // Practically unreachable; a random name is still a valid one.
  return `u${Math.random().toString(36).slice(2, 12)}`;
}

/** The username a create request asks for: `requested` normalized and
 * validated, or — when none was sent — one derived from `email`. Returns the
 * problem instead when the requested name is invalid. Uniqueness is the
 * caller's (or better-auth's) check. */
export function requestedUsername(requested: unknown, email: string): { username: string } | { problem: string } {
  if (requested === undefined || requested === null || (typeof requested === 'string' && !requested.trim())) {
    // A derived name may be reserved (root@…): take its first free variant.
    return { username: pickFreeUsername(usernameBaseFromEmail(email), () => false) };
  }
  if (typeof requested !== 'string') return { problem: 'username must be a string' };
  const username = normalizeUsername(requested);
  const problem = usernameProblem(username);
  return problem ? { problem } : { username };
}

/** The username suggested for an email address (client hint; the server picks
 * a free variant when it is taken). */
export function suggestUsername(email: string): string {
  return pickFreeUsername(usernameBaseFromEmail(email), () => false);
}
