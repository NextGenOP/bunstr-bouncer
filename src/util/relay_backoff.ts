export const DEFAULT_RECONNECT_TIME_MS = 5000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
export const MAX_RECONNECT_DELAY_MS = 3600000; // 1 hour
export const RECONNECT_JITTER_RATIO = 0.2;

export interface RelayBackoffState {
  retryDelay: number;
  inErrorState: boolean;
  lastError?: string;
  nextAttemptAt: number;
  reconnectTimeout?: ReturnType<typeof setTimeout>;
}

const PERMANENT_HTTP_STATUS_RE = /Expected 101 status code:\s*(3\d{2}|404|410)\b/i;
const PERMANENT_TLS_OR_URL_RE =
  /(TLSV1_ALERT_|ERR_TLS_|CERT_|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|EPROTO|invalid url)/i;

/**
 * Extracts a concise single-line message from WebSocket ErrorEvent or Error values.
 */
export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") {
    return err.trim() || "Unknown error";
  }
  if (typeof err === "object" && err !== null) {
    const maybeMessage = (err as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.trim()) {
      return maybeMessage.trim();
    }
    const maybeError = (err as { error?: unknown }).error;
    if (maybeError instanceof Error && maybeError.message.trim()) {
      return maybeError.message.trim();
    }
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return String(err);
}

/**
 * Returns true when a WebSocket handshake error is non-transient (e.g. HTTP 3xx/404/410,
 * TLS alert/certificate error, or invalid URL) and should jump to the max cooldown.
 */
export function isPermanentHandshakeError(message: string): boolean {
  return PERMANENT_HTTP_STATUS_RE.test(message) || PERMANENT_TLS_OR_URL_RE.test(message);
}

/**
 * Computes the jittered delay to schedule now and the unjittered delay for the next attempt.
 */
export function computeNextRetryDelay(
  currentDelay: number,
  baseDelay: number,
  permanent: boolean,
  randomFn: () => number = Math.random,
): { scheduledDelay: number; nextDelay: number } {
  const safeBase = baseDelay > 0 ? baseDelay : DEFAULT_RECONNECT_TIME_MS;
  const target = permanent
    ? MAX_RECONNECT_DELAY_MS
    : Math.min(Math.max(currentDelay, safeBase), MAX_RECONNECT_DELAY_MS);
  const nextDelay = permanent
    ? MAX_RECONNECT_DELAY_MS
    : Math.min(target * 2, MAX_RECONNECT_DELAY_MS);

  const jitterFactor = 1 + (randomFn() * 2 - 1) * RECONNECT_JITTER_RATIO;
  const scheduledDelay = Math.max(
    100,
    Math.min(Math.round(target * jitterFactor), MAX_RECONNECT_DELAY_MS),
  );

  return { scheduledDelay, nextDelay };
}

/**
 * Gets or initializes persistent backoff state for a relay key.
 */
export function getOrCreateBackoffState(
  map: Map<string, RelayBackoffState>,
  key: string,
  baseDelay: number,
): RelayBackoffState {
  const safeBase = baseDelay > 0 ? baseDelay : DEFAULT_RECONNECT_TIME_MS;
  let state = map.get(key);
  if (!state) {
    state = {
      retryDelay: safeBase,
      inErrorState: false,
      nextAttemptAt: 0,
    };
    map.set(key, state);
  }
  return state;
}

/**
 * Resets backoff state after a successful connection open.
 */
export function resetBackoffState(
  map: Map<string, RelayBackoffState>,
  key: string,
  baseDelay: number,
): void {
  const safeBase = baseDelay > 0 ? baseDelay : DEFAULT_RECONNECT_TIME_MS;
  const state = map.get(key);
  if (state) {
    if (state.reconnectTimeout) {
      clearTimeout(state.reconnectTimeout);
      state.reconnectTimeout = undefined;
    }
    state.retryDelay = safeBase;
    state.inErrorState = false;
    state.lastError = undefined;
    state.nextAttemptAt = 0;
  }
}

/**
 * Clears any pending reconnect timer in a backoff map entry.
 */
export function clearBackoffTimer(state: RelayBackoffState | undefined): void {
  if (state?.reconnectTimeout) {
    clearTimeout(state.reconnectTimeout);
    state.reconnectTimeout = undefined;
  }
}

/**
 * Returns true if a relay is currently waiting on a scheduled reconnect/cooldown.
 */
export function isReconnectPending(
  map: Map<string, RelayBackoffState>,
  key: string,
  now: number = Date.now(),
): boolean {
  const state = map.get(key);
  if (!state) return false;
  return Boolean(state.reconnectTimeout) || state.nextAttemptAt > now;
}

/**
 * Determines whether a failure log line should be emitted given log_about_relays and state.
 * When log_about_relays is false, logs only on transition into error or when the message changes.
 */
export function shouldLogRelayError(
  logAboutRelays: boolean,
  state: RelayBackoffState,
  errorMessage: string,
): boolean {
  if (logAboutRelays) return true;
  return !state.inErrorState || state.lastError !== errorMessage;
}

/**
 * Formats a millisecond delay into a compact human-readable duration (e.g. "5s", "4.8s", "60m").
 */
export function formatDelay(ms: number): string {
  if (ms >= 60000 && ms % 60000 === 0) {
    return `${ms / 60000}m`;
  }
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}
