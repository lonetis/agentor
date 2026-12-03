defineRouteMeta({
  openAPI: {
    tags: ['Internal'],
    summary: 'Log stream WebSocket',
    description: 'Live log entry stream. Server sends JSON-encoded LogEntry objects.',
    operationId: 'wsLogs',
    responses: {
      101: { description: 'WebSocket upgrade' },
    },
  },
});

import { authenticateWsPeer } from '../../utils/auth-helpers';
import { isAllowedWsOrigin } from '../../utils/ws-utils';

export default defineWebSocketHandler({
  open(peer) {
    // Same cross-site WebSocket hijacking guard as the terminal / relay sockets:
    // a same-site page must not read the log stream with an admin's cookie.
    isAllowedWsOrigin(peer).then((originOk) => (originOk ? authenticateWsPeer(peer) : null)).then((auth) => {
      if (!auth || auth.user.role !== 'admin') {
        try { peer.close(); } catch {}
        return;
      }
      useLogBroadcaster().addPeer(peer);
    }).catch(() => {
      try { peer.close(); } catch {}
    });
  },
  close(peer) {
    useLogBroadcaster().removePeer(peer);
  },
  error(peer) {
    useLogBroadcaster().removePeer(peer);
  },
  message() {
    // Read-only stream — clients don't send messages
  },
});
