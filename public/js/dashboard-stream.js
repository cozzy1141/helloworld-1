/* GAP-055 follow-up · dashboard live-update adapter.
 *
 * 轮询等价实现、非流式 (poll-equivalent, NOT streaming): upstream 185e1e5
 * has no dashboard SSE endpoint — its dashboard reads /api/data* with react-query.
 * We keep those exact endpoints and re-fetch on a timer. The `event:`/`data:`
 * helpers below only normalise the local callback payload into an SSE-shaped
 * string for compatibility; no EventSource is opened, no text/event-stream
 * response is consumed, and no server-side stream route was invented.
 * On failure consumers get `status: degraded`, keep the last good data and can
 * call refresh() manually. Consumers never reload the whole page.
 */
(function () {
    'use strict';

    const SCOPE = typeof window !== 'undefined' ? window : globalThis;
    const POLL_INTERVAL_MS = 10000;
    const MAX_BACKOFF_MS = 60000;
    // Explicit transport markers: the frame helpers are format-compatible only.
    const TRANSPORT = 'polling';
    const STREAM_MODE = 'poll-equivalent-not-sse';
    const EVENT_TYPES = ['snapshot', 'status', 'hello', 'heartbeat'];
    const streams = new Set();

    function nowSeconds() {
        return Math.floor(Date.now() / 1000);
    }

    function num(value) {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    }

    function rows(response) {
        if (!response || response.success === false) return [];
        return Array.isArray(response.data) ? response.data : [];
    }

    /** Normalise the existing backend envelopes into one snapshot event. */
    function buildSnapshot(raw, options) {
        const o = options || {};
        const ts = o.now || nowSeconds();
        const perUsd = num(o.perUsd) > 0 ? num(o.perUsd) : 500000;
        const usageRows = rows(raw && raw.usage);
        const usage = usageRows.reduce(function (acc, item) {
            acc.requests += num(item.count);
            acc.tokens += num(item.token_used);
            acc.quota += num(item.quota);
            return acc;
        }, { requests: 0, tokens: 0, quota: 0 });
        usage.rows = usageRows.length;
        usage.usd = usage.quota / perUsd;

        const me = raw && raw.balance && raw.balance.data ? raw.balance.data : {};
        const balance = {
            quota: num(me.quota),
            usd: num(me.quota) / perUsd,
        };

        const enabled = raw && raw.channels && raw.channels.enabled;
        const disabled = raw && raw.channels && raw.channels.disabled;
        const channels = {
            enabled: num(enabled && enabled.data ? enabled.data.total : 0),
            disabled: num(disabled && disabled.data ? disabled.data.total : 0),
        };
        channels.total = channels.enabled + channels.disabled;

        return {
            type: 'snapshot',
            ts: ts,
            data: { usage: usage, balance: balance, channels: channels },
        };
    }

    /** Parse an SSE-shaped frame; polled snapshots use the identical payload shape. */
    function parseFrame(frame) {
        if (typeof frame !== 'string' || !frame.trim()) return null;
        let event = '';
        const dataLines = [];
        frame.split(/\r?\n/).forEach(function (line) {
            if (!line || line.charAt(0) === ':') return;
            if (line.indexOf('event:') === 0) event = line.slice(6).trim();
            else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).trim());
        });
        if (!dataLines.length) return null;
        let payload;
        try { payload = JSON.parse(dataLines.join('\n')); }
        catch (e) { return null; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
        if (!payload.type && event) payload.type = event;
        if (EVENT_TYPES.indexOf(payload.type) < 0) return null;
        return payload;
    }

    function toFrame(event) {
        return 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
    }

    /**
     * @param {object} opts
     *   request(path) -> Promise<envelope>  (admin auth is handled by caller)
     *   onEvent(event), onStatus(state), intervalMs, perUsd, now, timer, clearTimer
     */
    function createStream(opts) {
        const o = opts || {};
        const request = typeof o.request === 'function' ? o.request : null;
        if (!request) throw new TypeError('dashboard stream requires request()');
        const interval = num(o.intervalMs) > 0 ? num(o.intervalMs) : POLL_INTERVAL_MS;
        const setTimer = typeof o.timer === 'function' ? o.timer
            : (fn, ms) => setTimeout(fn, ms);
        const clear = typeof o.clearTimer === 'function' ? o.clearTimer
            : (id) => clearTimeout(id);

        const state = {
            status: 'connecting',
            failures: 0,
            lastUpdated: null,
            lastError: '',
            retryInMs: interval,
        };
        let timer = null;
        let stopped = false;
        let lastSnapshot = null;
        let generation = 0;

        function emitStatus(patch) {
            Object.assign(state, patch || {});
            if (typeof o.onStatus === 'function') o.onStatus(Object.assign({}, state));
            if (typeof o.onEvent === 'function') {
                o.onEvent({
                    type: 'status',
                    status: state.status,
                    message: state.lastError,
                    retryInMs: state.retryInMs,
                    lastUpdated: state.lastUpdated,
                    ts: typeof o.now === 'function' ? o.now() : nowSeconds(),
                });
            }
        }

        function schedule(delay) {
            if (stopped) return;
            if (timer !== null) clear(timer);
            timer = setTimer(function () { timer = null; tick(); }, delay);
        }

        async function tick() {
            if (stopped) return;
            const mine = ++generation;
            let usage, balance, enabled, disabled;
            try {
                [usage, balance, enabled, disabled] = await Promise.all([
                    request('/api/data'),
                    request('/api/user/self'),
                    request('/api/channel/?page=1&page_size=1&status=1'),
                    request('/api/channel/?page=1&page_size=1&status=2'),
                ]);
            } catch (error) {
                if (stopped || mine !== generation) return;
                state.failures += 1;
                state.lastError = (error && error.message) || 'Network error';
                state.retryInMs = Math.min(interval * Math.pow(2, state.failures), MAX_BACKOFF_MS);
                emitStatus({ status: 'degraded' });
                schedule(state.retryInMs);
                return;
            }
            if (stopped || mine !== generation) return;
            const failed = [usage, balance, enabled, disabled].filter(function (res) {
                return !res || res.success === false;
            });
            if (failed.length) {
                state.failures += 1;
                state.lastError = failed.map(function (res) { return res && res.message; })
                    .filter(Boolean).join('; ') || 'Stream unavailable';
                state.retryInMs = Math.min(interval * Math.pow(2, state.failures), MAX_BACKOFF_MS);
                emitStatus({ status: 'degraded' });
                schedule(state.retryInMs);
                return;
            }
            state.failures = 0;
            state.lastError = '';
            state.retryInMs = interval;
            state.lastUpdated = typeof o.now === 'function' ? o.now() : nowSeconds();
            lastSnapshot = buildSnapshot({
                usage: usage,
                balance: balance,
                channels: { enabled: enabled, disabled: disabled },
            }, { now: state.lastUpdated, perUsd: o.perUsd });
            emitStatus({ status: 'live' });
            if (typeof o.onEvent === 'function') o.onEvent(lastSnapshot);
            schedule(interval);
        }

        function stop() {
            stopped = true;
            generation += 1;
            if (timer !== null) { clear(timer); timer = null; }
            streams.delete(api);
            emitStatus({ status: 'stopped', retryInMs: 0 });
        }

        function refresh() {
            stopped = false;
            if (timer !== null) { clear(timer); timer = null; }
            return tick();
        }

        const api = {
            transport: TRANSPORT,
            mode: STREAM_MODE,
            start: function () { stopped = false; return refresh(); },
            refresh: refresh,
            stop: stop,
            state: state,
            get lastSnapshot() { return lastSnapshot; },
        };
        streams.add(api);
        return api;
    }

    function stopAll() {
        streams.forEach(function (stream) { stream.stop(); });
        streams.clear();
    }

    SCOPE.DashboardStream = {
        POLL_INTERVAL_MS: POLL_INTERVAL_MS,
        MAX_BACKOFF_MS: MAX_BACKOFF_MS,
        TRANSPORT: TRANSPORT,
        STREAM_MODE: STREAM_MODE,
        EVENT_TYPES: EVENT_TYPES,
        buildSnapshot: buildSnapshot,
        parseFrame: parseFrame,
        toFrame: toFrame,
        createStream: createStream,
        stopAll: stopAll,
    };
})();
