const KEY_TYPE_LABELS: Record<string, string> = {
  'ssh-ed25519': 'Ed25519',
  'ssh-rsa': 'RSA',
  'ecdsa-sha2-nistp256': 'ECDSA P-256',
  'ecdsa-sha2-nistp384': 'ECDSA P-384',
  'ecdsa-sha2-nistp521': 'ECDSA P-521',
  'sk-ssh-ed25519@openssh.com': 'Ed25519-SK',
  'sk-ecdsa-sha2-nistp256@openssh.com': 'ECDSA-SK',
};

/** Display name of an OpenSSH key type (`ssh-ed25519` → `Ed25519`); unknown types are shown as they are. */
export function sshKeyTypeLabel(keyType: string): string {
  return KEY_TYPE_LABELS[keyType] ?? keyType;
}
