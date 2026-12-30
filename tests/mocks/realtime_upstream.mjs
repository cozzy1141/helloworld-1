// newapi · D1 realtime prep · reusable mock realtime upstream.
//
// The relay only needs the WebSocket surface it uses in production:
// accept / addEventListener / removeEventListener / send / close. This module
// provides that surface plus a connect() function the relay can inject as
// `deps.connectUpstream`, so a test can assert the exact dial contract
// (URL, Authorization, beta marker, subprotocols) without a real provider.

export const REALTIME_UPSTREAM_CONTRACT = Object.freeze({
  openaiPath: '/v1/realtime',
  azurePath: '/openai/realtime',
  // D1-impl: upstream @185e1e5 defaults AZURE_DEFAULT_API_VERSION to
  // 2025-04-01-preview (common/init.go); a channel's own api_version wins.
  azureApiVersion: '2025-04-01-preview',
  authHeader: 'authorization',
  betaHeader: 'openai-beta',
  betaValue: 'realtime=v1',
  // Models ending in -realtime-preview keep the legacy beta marker; GA models
  // must not receive it.
  betaModelMarker: '-realtime-preview',
  requiredClientEvents: [
    'session.update', 'conversation.item.create', 'input_audio_buffer.append',
    'input_audio_buffer.commit', 'response.create', 'response.cancel',
  ],
  requiredServerEvents: [
    'session.created', 'session.updated', 'response.created', 'response.done',
    'response.audio.delta', 'response.audio_transcript.delta', 'error',
  ],
});

function makeSocket(name) {
  const listeners = new Map();
  const state = {
    name,
    accepted: false,
    sent: [],
    closed: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    accept() { state.accepted = true; },
    send(value) { state.sent.push(String(value)); },
    close(code = 1000, reason = '') {
      if (state.closed) return;
      state.closed = { code, reason };
      state.emit('close', { code, reason });
    },
    emit(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    frame(value) {
      state.emit('message', { data: typeof value === 'string' ? value : JSON.stringify(value) });
    },
  };
  return state;
}

/**
 * Returns { dials, socket, connect, frames, clientFrames, serverFrame }.
 * `connect` can be passed as deps.connectUpstream.
 */
export function createMockRealtimeUpstream() {
  const dials = [];
  const socket = makeSocket('upstream');
  return {
    dials,
    socket,
    async connect(url, headers, info) {
      dials.push({ url, headers, info });
      return socket;
    },
    frames() { return socket.sent.map((s) => JSON.parse(s)); },
    serverFrame(event) { socket.frame(event); },
    close(code = 1000, reason = '') { socket.close(code, reason); },
  };
}
