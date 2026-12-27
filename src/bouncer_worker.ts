import { randomUUID } from "node:crypto";
import type { MessageEvent } from "bun";

import { LRUCache } from "lru-cache";
import {
  type Event,
  type Filter,
  getFilterLimit,
  matchFilters,
  mergeFilters,
  validateEvent,
  verifyEvent,
} from "nostr-tools";
import config from "./config";
import { eoseThresholdMet } from "./eose";
import nip42 from "./lib/nip42auth";
import type { ClientConfig, MainToWorkerMessage, RelayStat } from "./types";
import { EMPTY_STAT } from "./types";
import { decodenpubKeysFromRecord } from "./util/decodeKeys";
import {
  clearBackoffTimer,
  computeNextRetryDelay,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_RECONNECT_TIME_MS,
  extractErrorMessage,
  formatDelay,
  getOrCreateBackoffState,
  isPermanentHandshakeError,
  isReconnectPending,
  type RelayBackoffState,
  resetBackoffState,
  shouldLogRelayError,
} from "./util/relay_backoff";
import { fetchLoadBalancerRelays, isPlainObject, isRelayAllowedForAuth } from "./util/security";

declare var self: Worker;

const PUBLISH_OK_TIMEOUT_MS = 10000;
const DEFAULT_MAX_KNOWN_EVENTS = 5000;

// Client sessions: maps client ID to their data
const csess = new Map<string, ClientSession>();

// Statistics
const stats = new Map<string, RelayStat>([["_global", { raw_rx: 0, rx: 0, tx: 0, f: 0 }]]);

function getOrCreateStat(key: string): RelayStat {
  let stat = stats.get(key);
  if (!stat) {
    stat = { ...EMPTY_STAT };
    stats.set(key, stat);
  }
  return stat;
}

function getGlobalStat(): RelayStat {
  return getOrCreateStat("_global");
}

// Relay connection pool (global mode)
const relayPool = new Map<string, RelayConnection>();
const globalBackoff = new Map<string, RelayBackoffState>();

// Per-client relay pool (used when connection_model === "per_client")
const perClientRelayPool = new Map<string, Map<string, RelayConnection>>();
const perClientBackoff = new Map<string, Map<string, RelayBackoffState>>();

function getBackoffMap(clientId?: string): Map<string, RelayBackoffState> {
  if (!clientId) return globalBackoff;
  let map = perClientBackoff.get(clientId);
  if (!map) {
    map = new Map();
    perClientBackoff.set(clientId, map);
  }
  return map;
}

function getClientRelayPool(clientId: string): Map<string, RelayConnection> | undefined {
  if (workerConfig.connection_model === "per_client") {
    return perClientRelayPool.get(clientId);
  }
  return relayPool;
}

// Map to track fake subscription IDs to client IDs and original subscription IDs
const fakeSubRegistry = new Map<string, { clientId: string; origSubId: string }>();

// Pending upstream OK tracking for client-published events: eventId -> (clientId -> PendingPublish)
interface PendingPublish {
  clientId: string;
  remainingRelays: number;
  accepted: boolean;
  lastMessage: string;
  timer: ReturnType<typeof setTimeout>;
}

const pendingPublishes = new Map<string, Map<string, PendingPublish>>();

// Load balancer upstream links
let loadbalancerUpstreamLinks: string[] = [];

// Config from main thread
let workerConfig = {
  ...config,
  private_keys: decodenpubKeysFromRecord(config.private_keys),
};

// Bounded dedup cache per subscription (never unbounded)
function newEventCache(): LRUCache<string, boolean> {
  const max =
    workerConfig.max_known_events > 0 ? workerConfig.max_known_events : DEFAULT_MAX_KNOWN_EVENTS;
  return new LRUCache<string, boolean>({ max });
}

interface ClientSession {
  id: string;
  subs: Map<string, Filter[]>;
  events: Map<string, LRUCache<string, boolean>>;
  pendingEOSE: Map<string, Set<string>>;
  pendingEOSECount: Map<string, number>;
  pause_subs: Set<string>;
  fakesubalias: Map<string, string>;
  subalias: Map<string, string>;
  mergedFilters: Map<string, Filter>;
  acceptKinds?: number[];
  rejectKinds?: number[];
  forcedLimit?: number;
  accurateMode?: boolean;
  saveMode?: boolean;
  pubkey?: string;
  authorized: boolean;
}

interface RelayConnection {
  ws: WebSocket;
  url: string;
  connected: boolean;
  connectTimeout?: ReturnType<typeof setTimeout>;
  lastActivity: number;
}

// Startup summary tracking (global mode)
let startupPendingRelays = new Set<string>();
let startupTotalRelays = 0;
let startupSummaryEmitted = false;
let startupSummaryTimer: ReturnType<typeof setTimeout> | undefined;

function emitStartupSummary(): void {
  if (startupSummaryEmitted || startupTotalRelays === 0) return;
  startupSummaryEmitted = true;
  if (startupSummaryTimer) {
    clearTimeout(startupSummaryTimer);
    startupSummaryTimer = undefined;
  }
  let connectedCount = 0;
  for (const conn of relayPool.values()) {
    if (conn.connected) connectedCount++;
  }
  console.log(`Upstream relays: ${connectedCount}/${startupTotalRelays} connected`);
}

function markStartupRelayResolved(url: string): void {
  if (startupSummaryEmitted || !startupPendingRelays.has(url)) return;
  startupPendingRelays.delete(url);
  if (startupPendingRelays.size === 0) {
    emitStartupSummary();
  }
}

// Initialize load balancer links
async function initLoadBalancer() {
  if (workerConfig.loadbalancer?.length) {
    loadbalancerUpstreamLinks = await fetchLoadBalancerRelays(workerConfig.loadbalancer, {
      userAgent: workerConfig.user_agent || "bunstr-bouncer/1.0",
      allowLocalRelays: workerConfig.allow_local_relays,
    });
    console.log("Load balancer upstream links:", loadbalancerUpstreamLinks);
  }
}

// Get relays to connect to
function getRelays(): string[] {
  if (loadbalancerUpstreamLinks.length) {
    return loadbalancerUpstreamLinks;
  }
  return workerConfig.relays || [];
}

function forwardSubscriptionsOnOpen(ws: WebSocket, url: string, clientId?: string): void {
  if (clientId) {
    const session = csess.get(clientId);
    if (!session) return;
    for (const [origID, processedFilters] of session.subs) {
      const faked = session.fakesubalias.get(origID);
      if (faked && processedFilters) {
        broadcastToRelay(ws, ["REQ", faked, ...processedFilters]);
        session.pendingEOSE.get(origID)?.add(url);
      }
    }
    return;
  }

  for (const session of csess.values()) {
    for (const [origID, processedFilters] of session.subs) {
      const faked = session.fakesubalias.get(origID);
      if (faked && processedFilters) {
        broadcastToRelay(ws, ["REQ", faked, ...processedFilters]);
        session.pendingEOSE.get(origID)?.add(url);
      }
    }
  }
  broadcastToRelay(ws, ["REQ", "idle", { limit: 1 }]);
}

function logRelayError(
  url: string,
  state: RelayBackoffState,
  errorMessage: string,
  clientId?: string,
): void {
  if (!shouldLogRelayError(workerConfig.log_about_relays, state, errorMessage)) return;
  const prefix = clientId ? `Per-client (${clientId}) relay error` : "Relay error";
  console.error(`${prefix} for ${url}: ${errorMessage}`);
}

function dialRelay(url: string, clientId?: string): void {
  let pool: Map<string, RelayConnection>;
  if (clientId) {
    if (!csess.has(clientId)) return;
    let clientPool = perClientRelayPool.get(clientId);
    if (!clientPool) {
      clientPool = new Map();
      perClientRelayPool.set(clientId, clientPool);
    }
    pool = clientPool;
  } else {
    pool = relayPool;
  }

  if (pool.has(url)) return;

  const backoffMap = getBackoffMap(clientId);
  if (isReconnectPending(backoffMap, url)) return;

  const baseDelay = workerConfig.reconnect_time || DEFAULT_RECONNECT_TIME_MS;
  const connectTimeoutMs =
    workerConfig.connect_timeout > 0 ? workerConfig.connect_timeout : DEFAULT_CONNECT_TIMEOUT_MS;
  const state = getOrCreateBackoffState(backoffMap, url, baseDelay);
  clearBackoffTimer(state);

  const scopeLabel = clientId ? `per-client (${clientId}) ` : "";
  if (workerConfig.log_about_relays) {
    console.log(`Connecting ${scopeLabel}to relay: ${url}`);
  }

  try {
    const ws = new WebSocket(url, {
      perMessageDeflate: workerConfig.perMessageDeflate || false,
    });

    const connection: RelayConnection = {
      ws,
      url,
      connected: false,
      lastActivity: Date.now(),
    };

    pool.set(url, connection);

    let hasOpened = false;
    let attemptSettled = false;

    const clearConnectTimer = () => {
      if (connection.connectTimeout) {
        clearTimeout(connection.connectTimeout);
        connection.connectTimeout = undefined;
      }
    };

    const handleHandshakeFailure = (errorMessage: string, permanent: boolean) => {
      if (attemptSettled) return;
      attemptSettled = true;
      clearConnectTimer();
      connection.connected = false;

      logRelayError(url, state, errorMessage, clientId);
      state.inErrorState = true;
      state.lastError = errorMessage;

      if (!clientId) markStartupRelayResolved(url);
      schedulePoolReconnect(url, permanent, clientId);
    };

    connection.connectTimeout = setTimeout(() => {
      if (hasOpened || attemptSettled) return;
      handleHandshakeFailure(`Connection timed out after ${connectTimeoutMs}ms`, false);
      try {
        ws.close();
      } catch {}
    }, connectTimeoutMs);

    ws.onopen = () => {
      if (attemptSettled) {
        try {
          ws.close();
        } catch {}
        return;
      }
      hasOpened = true;
      clearConnectTimer();
      connection.connected = true;
      connection.lastActivity = Date.now();
      resetBackoffState(backoffMap, url, baseDelay);

      if (workerConfig.log_about_relays) {
        console.log(`Connected ${scopeLabel}to relay: ${url}`);
      }
      if (!clientId) markStartupRelayResolved(url);

      forwardSubscriptionsOnOpen(ws, url, clientId);
    };

    ws.onmessage = (event) => {
      connection.lastActivity = Date.now();
      handleRelayMessage(url, event.data as string, clientId);
    };

    ws.onclose = () => {
      clearConnectTimer();
      connection.connected = false;

      if (hasOpened) {
        if (workerConfig.log_about_relays) {
          console.log(`Disconnected ${scopeLabel}from relay: ${url}`);
        }
        attemptSettled = true;
        schedulePoolReconnect(url, false, clientId);
      } else if (!attemptSettled) {
        handleHandshakeFailure("Connection closed before handshake completed", false);
      }
    };

    ws.onerror = (err) => {
      const errorMessage = extractErrorMessage(err);
      if (hasOpened) {
        logRelayError(url, state, errorMessage, clientId);
        state.inErrorState = true;
        state.lastError = errorMessage;
        connection.connected = false;
        schedulePoolReconnect(url, false, clientId);
      } else {
        handleHandshakeFailure(errorMessage, isPermanentHandshakeError(errorMessage));
      }
    };
  } catch (err) {
    const errorMessage = extractErrorMessage(err);
    logRelayError(url, state, errorMessage, clientId);
    state.inErrorState = true;
    state.lastError = errorMessage;
    if (!clientId) markStartupRelayResolved(url);
    schedulePoolReconnect(url, isPermanentHandshakeError(errorMessage), clientId);
  }
}

function schedulePoolReconnect(url: string, permanent: boolean, clientId?: string): void {
  if (clientId && (!perClientRelayPool.has(clientId) || !csess.has(clientId))) return;

  const backoffMap = getBackoffMap(clientId);
  const baseDelay = workerConfig.reconnect_time || DEFAULT_RECONNECT_TIME_MS;
  const state = getOrCreateBackoffState(backoffMap, url, baseDelay);
  if (state.reconnectTimeout) return;

  const { scheduledDelay, nextDelay } = computeNextRetryDelay(
    state.retryDelay,
    baseDelay,
    permanent,
  );
  state.retryDelay = nextDelay;
  state.nextAttemptAt = Date.now() + scheduledDelay;

  if (workerConfig.log_about_relays) {
    const scopeLabel = clientId ? `per-client (${clientId}) ` : "";
    console.log(`Scheduling ${scopeLabel}reconnect to ${url} in ${formatDelay(scheduledDelay)}`);
  }

  state.reconnectTimeout = setTimeout(() => {
    state.reconnectTimeout = undefined;
    state.nextAttemptAt = 0;
    const pool = clientId ? perClientRelayPool.get(clientId) : relayPool;
    pool?.delete(url);
    if (clientId && !csess.has(clientId)) return;
    dialRelay(url, clientId);
  }, scheduledDelay);
}

// Connect to a relay (global mode)
function connectToRelay(url: string): void {
  dialRelay(url);
}

// Connect to a relay dedicated to a single client (per_client mode)
function connectPerClientRelay(clientId: string, url: string): void {
  dialRelay(url, clientId);
}

// Pick the upstream NIP-42 key only for explicitly allowed auth_relays.
// In per_client mode, never fall back to the owner's first key for unmapped clients.
function getUpstreamKey(relayUrl: string, clientId?: string): string | undefined {
  if (!isRelayAllowedForAuth(relayUrl, workerConfig.auth_relays || [])) {
    return undefined;
  }

  const keys = workerConfig.private_keys || {};
  if (workerConfig.connection_model === "per_client") {
    if (!clientId) return undefined;
    const pubkey = csess.get(clientId)?.pubkey;
    if (pubkey && Object.hasOwn(keys, pubkey)) {
      return keys[pubkey];
    }
    return undefined;
  }

  return Object.values(keys)[0];
}

function resolvePendingPublish(
  eventId: string,
  ok: boolean,
  message: string,
  targetClientId?: string,
): void {
  const byClient = pendingPublishes.get(eventId);
  if (!byClient) return;

  const entries = targetClientId
    ? (() => {
        const entry = byClient.get(targetClientId);
        return entry ? [entry] : [];
      })()
    : Array.from(byClient.values());

  for (const entry of entries) {
    if (entry.accepted) continue;

    if (ok) {
      entry.accepted = true;
      clearTimeout(entry.timer);
      byClient.delete(entry.clientId);
      self.postMessage({
        type: "toWSClient",
        id: entry.clientId,
        data: JSON.stringify(["OK", eventId, true, message]),
      });
    } else {
      entry.remainingRelays -= 1;
      entry.lastMessage = message || entry.lastMessage;
      if (entry.remainingRelays <= 0) {
        clearTimeout(entry.timer);
        byClient.delete(entry.clientId);
        self.postMessage({
          type: "toWSClient",
          id: entry.clientId,
          data: JSON.stringify(["OK", eventId, false, entry.lastMessage]),
        });
      }
    }
  }

  if (byClient.size === 0) {
    pendingPublishes.delete(eventId);
  }
}

function clearPendingPublishesForClient(clientId: string): void {
  for (const [eventId, byClient] of pendingPublishes) {
    const entry = byClient.get(clientId);
    if (entry) {
      clearTimeout(entry.timer);
      byClient.delete(clientId);
    }
    if (byClient.size === 0) {
      pendingPublishes.delete(eventId);
    }
  }
}

// Handle messages from upstream relays
function handleRelayMessage(relayUrl: string, message: string, clientId?: string): void {
  try {
    const data = JSON.parse(message);
    if (!Array.isArray(data)) return;

    const [type, ...rest] = data;

    switch (type) {
      case "EVENT":
        handleRelayEvent(relayUrl, rest[0], rest[1]);
        break;
      case "EOSE":
        if (typeof rest[0] === "string") {
          handleRelayEOSE(relayUrl, rest[0]);
        }
        break;
      case "AUTH":
        // NIP-42: only answer if the relay is explicitly allowlisted in auth_relays
        if (typeof rest[0] === "string") {
          const nsec = getUpstreamKey(relayUrl, clientId);
          const pool = clientId ? perClientRelayPool.get(clientId) : relayPool;
          const conn = pool?.get(relayUrl);
          if (nsec && conn) nip42(conn.ws, nsec, rest[0]);
        }
        break;
      case "NOTICE":
        if (typeof rest[0] === "string") {
          console.log(`Relay ${relayUrl} notice:`, rest[0]);
        }
        getGlobalStat().f++;
        getOrCreateStat(relayUrl).f++;
        break;
      case "OK":
        if (typeof rest[0] === "string" && typeof rest[1] === "boolean") {
          const relayStat = getOrCreateStat(relayUrl);
          if (rest[1]) {
            getGlobalStat().tx++;
            relayStat.tx++;
          } else {
            getGlobalStat().f++;
            relayStat.f++;
          }
          resolvePendingPublish(
            rest[0],
            rest[1],
            typeof rest[2] === "string" ? rest[2] : "",
            clientId,
          );
        }
        break;
      case "CLOSED":
        if (typeof rest[0] === "string" && typeof rest[1] === "string") {
          if (rest[1].length) {
            getGlobalStat().f++;
            getOrCreateStat(relayUrl).f++;
          }
        }
        break;
    }
  } catch (err) {
    console.error(`Error parsing relay message from ${relayUrl}:`, err);
  }
}

// Handle EVENT from relay
function handleRelayEvent(relayUrl: string, fakedSubId: unknown, event: Event): void {
  const globalStat = getGlobalStat();
  const relayStat = getOrCreateStat(relayUrl);
  globalStat.raw_rx++;
  relayStat.raw_rx++;

  if (typeof fakedSubId !== "string") return;

  // Validate shape AND cryptographically verify ID + signature from upstream relays
  if (!validateEvent(event) || !verifyEvent(event)) {
    globalStat.f++;
    relayStat.f++;
    return;
  }

  const mapping = fakeSubRegistry.get(fakedSubId);
  if (!mapping) return;

  const { clientId, origSubId } = mapping;
  const session = csess.get(clientId);
  if (!session?.authorized) return;

  const filters = session.subs.get(origSubId);
  const mergedFilter = session.mergedFilters.get(origSubId);
  if (!filters || !mergedFilter) return;

  // Check if event already sent to this client
  let seen = session.events.get(origSubId);
  if (seen?.has(event.id)) {
    return;
  }

  // Check accept/reject kinds
  if (session.acceptKinds && !session.acceptKinds.includes(event.kind)) {
    return;
  }
  if (session.rejectKinds?.includes(event.kind)) {
    return;
  }

  // Check if event matches filters
  try {
    if (!matchFilters(filters, event)) return;
  } catch {
    return;
  }

  // Check search query (if present in filter)
  if (
    mergedFilter.search &&
    !event?.content?.toLowerCase().includes(mergedFilter.search.toLowerCase())
  ) {
    return;
  }

  // Check pause_on_limit
  if (
    session.pause_subs.has(origSubId) &&
    mergedFilter.since &&
    mergedFilter.since > event.created_at
  ) {
    return;
  }

  // Add to known events
  if (!seen) {
    seen = newEventCache();
    session.events.set(origSubId, seen);
  }
  seen.set(event.id, true);

  globalStat.rx++;
  relayStat.rx++;

  // Forward event to client using original subscription ID
  self.postMessage({
    type: "toWSClient",
    id: clientId,
    data: JSON.stringify(["EVENT", origSubId, event]),
  });

  // Safety valve: too many events before EOSE threshold met
  if (
    session.pendingEOSE.has(origSubId) &&
    workerConfig.eose_event_limit > 0 &&
    seen.size >= workerConfig.eose_event_limit
  ) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origSubId]),
    });
    session.pendingEOSE.delete(origSubId);
    session.pendingEOSECount.delete(origSubId);
    return;
  }

  // Handle limit check
  const limit = getFilterLimit(mergedFilter);
  if (limit !== Infinity && seen.size >= limit) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origSubId]),
    });

    if (!session.accurateMode && (session.saveMode || workerConfig.pause_on_limit)) {
      session.pause_subs.add(origSubId);
    } else {
      session.pendingEOSE.delete(origSubId);
      session.pendingEOSECount.delete(origSubId);
    }
  }
}

// Handle EOSE from relay
function handleRelayEOSE(relayUrl: string, fakedSubId: string): void {
  const mapping = fakeSubRegistry.get(fakedSubId);
  if (!mapping) return;

  const { clientId, origSubId } = mapping;
  const session = csess.get(clientId);
  if (!session) return;

  const pendingSet = session.pendingEOSE.get(origSubId);
  if (pendingSet?.has(relayUrl)) {
    pendingSet.delete(relayUrl);
    const nextCount = (session.pendingEOSECount.get(origSubId) || 0) + 1;
    session.pendingEOSECount.set(origSubId, nextCount);

    const thresholdMet = eoseThresholdMet(workerConfig.max_eose_score, pendingSet.size, nextCount);

    if (thresholdMet) {
      if (session.pause_subs.has(origSubId)) {
        session.pause_subs.delete(origSubId);
      } else {
        self.postMessage({
          type: "toWSClient",
          id: clientId,
          data: JSON.stringify(["EOSE", origSubId]),
        });
      }
      session.pendingEOSE.delete(origSubId);
      session.pendingEOSECount.delete(origSubId);
    }
  }
}

type NostrMessage = unknown[];

// Broadcast message to a specific relay
function broadcastToRelay(ws: WebSocket, message: NostrMessage): boolean {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
      return true;
    }
  } catch (err) {
    getGlobalStat().f++;
    console.error("Error sending to relay:", err);
  }
  return false;
}

// Handle messages from main thread
self.onmessage = (event: MessageEvent<MainToWorkerMessage>) => {
  const data = event.data;

  switch (data.type) {
    case "newclient":
      handleNewClient(data.id, data.config);
      break;
    case "clientclose":
      handleClientClose(data.id);
      break;
    case "req":
      handleClientREQ(data.id, data.sid, data.filters);
      break;
    case "close":
      handleClientCLOSE(data.id, data.sid);
      break;
    case "event":
      handleClientEVENT(data.id, data.event);
      break;
    case "auth": {
      const session = csess.get(data.id);
      if (session) {
        session.authorized = true;
        if (data.pubkey) session.pubkey = data.pubkey;
      }
      break;
    }
    case "getStat":
      handleGetStat(data.id);
      break;
    case "config":
      workerConfig = { ...workerConfig, ...data.config };
      if (data.config.private_keys) {
        workerConfig.private_keys = decodenpubKeysFromRecord(data.config.private_keys);
      }
      break;
  }
};

// Handle new client connection
function handleNewClient(clientId: string, clientConfig?: ClientConfig): void {
  const session: ClientSession = {
    id: clientId,
    subs: new Map(),
    events: new Map(),
    pendingEOSE: new Map(),
    pendingEOSECount: new Map(),
    pause_subs: new Set(),
    fakesubalias: new Map(),
    subalias: new Map(),
    mergedFilters: new Map(),
    authorized: clientConfig?.authorized !== undefined ? clientConfig.authorized : true,
    acceptKinds: clientConfig?.acceptKinds,
    rejectKinds: clientConfig?.rejectKinds,
    forcedLimit: clientConfig?.forcedLimit,
    accurateMode: clientConfig?.accurateMode,
    saveMode: clientConfig?.saveMode,
  };

  csess.set(clientId, session);

  if (workerConfig.connection_model === "per_client") {
    perClientRelayPool.set(clientId, new Map());
    const relays = getRelays();
    for (const url of relays) {
      connectPerClientRelay(clientId, url);
    }
  } else {
    // Connect to relays if not already connected or cooling down (global mode)
    const relays = getRelays();
    for (const url of relays) {
      if (!relayPool.has(url) && !isReconnectPending(globalBackoff, url)) {
        connectToRelay(url);
      }
    }
  }

  console.log(
    `Worker: Client connected (${workerConfig.connection_model || "global"} mode): ${clientId}`,
  );
}

// Handle client disconnection
function handleClientClose(clientId: string): void {
  const session = csess.get(clientId);
  if (!session) return;

  const activePool = getClientRelayPool(clientId);

  // Close all active subscriptions for this client on upstream relays
  for (const origID of session.subs.keys()) {
    const faked = session.fakesubalias.get(origID);
    if (faked) {
      fakeSubRegistry.delete(faked);
      const message = ["CLOSE", faked];
      if (activePool) {
        for (const conn of activePool.values()) {
          if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
            broadcastToRelay(conn.ws, message);
          }
        }
      }
    }
  }

  if (workerConfig.connection_model === "per_client") {
    const clientPool = perClientRelayPool.get(clientId);
    if (clientPool) {
      for (const conn of clientPool.values()) {
        if (conn.connectTimeout) clearTimeout(conn.connectTimeout);
        try {
          if (
            conn.ws.readyState === WebSocket.OPEN ||
            conn.ws.readyState === WebSocket.CONNECTING
          ) {
            conn.ws.close();
          }
        } catch {}
      }
      perClientRelayPool.delete(clientId);
    }
    const clientBackoff = perClientBackoff.get(clientId);
    if (clientBackoff) {
      for (const state of clientBackoff.values()) {
        clearBackoffTimer(state);
      }
      perClientBackoff.delete(clientId);
    }
  }

  clearPendingPublishesForClient(clientId);
  csess.delete(clientId);

  console.log(`Worker: Client disconnected: ${clientId}`);
}

function cleanupSubscription(
  session: ClientSession,
  origID: string,
  clientId: string,
): string | undefined {
  const faked = session.fakesubalias.get(origID);
  if (!faked) return undefined;

  fakeSubRegistry.delete(faked);
  session.subs.delete(origID);
  session.events.delete(origID);
  session.pendingEOSE.delete(origID);
  session.pendingEOSECount.delete(origID);
  session.pause_subs.delete(origID);
  session.fakesubalias.delete(origID);
  session.subalias.delete(faked);
  session.mergedFilters.delete(origID);

  const closeMessage = ["CLOSE", faked];
  const activePool = getClientRelayPool(clientId);
  if (activePool) {
    for (const conn of activePool.values()) {
      if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
        broadcastToRelay(conn.ws, closeMessage);
      }
    }
  }
  return faked;
}

// Handle REQ from client
function handleClientREQ(clientId: string, subId: string, filters: Filter[]): void {
  const session = csess.get(clientId);
  if (!session?.authorized) return;

  if (!Array.isArray(filters) || filters.length === 0 || !filters.every((f) => isPlainObject(f))) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["CLOSED", subId, "error: invalid filters"]),
    });
    return;
  }

  if (workerConfig.max_filters_per_req > 0 && filters.length > workerConfig.max_filters_per_req) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["CLOSED", subId, "rate-limited: too many filters"]),
    });
    return;
  }

  // Replacing an existing subscription ID should not count against max_client_subs
  const origID = subId;
  const isReplacing = session.fakesubalias.has(origID);

  if (
    !isReplacing &&
    workerConfig.max_client_subs > 0 &&
    session.subs.size >= workerConfig.max_client_subs
  ) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["CLOSED", subId, "rate-limited: too many subscriptions."]),
    });
    return;
  }

  if (isReplacing) {
    cleanupSubscription(session, origID, clientId);
  }

  // Generate cryptographically random fake subscription ID
  const faked = randomUUID();

  // Process filters
  const processedFilters = filters;

  for (const filter of processedFilters) {
    if (!Array.isArray(filter.kinds)) {
      if (session.acceptKinds) {
        filter.kinds = session.acceptKinds;
      }
    } else {
      filter.kinds = filter.kinds.filter((kind: number) => {
        if (session.rejectKinds?.includes(kind)) return false;
        if (session.acceptKinds && !session.acceptKinds.includes(kind)) return false;
        return true;
      });
    }

    if (
      session.forcedLimit &&
      session.forcedLimit > 0 &&
      (!filter.limit || filter.limit > session.forcedLimit)
    ) {
      filter.limit = session.forcedLimit;
    }
  }

  // Merge filters
  const mergedFilter = mergeFilters(...processedFilters);

  // Apply max_known_events limit
  const maxEvents =
    workerConfig.max_known_events > 0 ? workerConfig.max_known_events : DEFAULT_MAX_KNOWN_EVENTS;
  if (getFilterLimit(mergedFilter) > maxEvents) {
    mergedFilter.limit = maxEvents;
  }

  // Set since if not present
  if (!mergedFilter.since) {
    mergedFilter.since = Math.floor(Date.now() / 1000);
  }

  // Store subscription
  session.subs.set(origID, processedFilters);
  session.events.set(origID, newEventCache());
  session.pause_subs.delete(origID);
  session.subalias.set(faked, origID);
  session.fakesubalias.set(origID, faked);
  session.mergedFilters.set(origID, mergedFilter);

  // Add to fake subscription registry
  fakeSubRegistry.set(faked, { clientId, origSubId: origID });

  // Track pending EOSE - only connected relays can respond
  const connectedRelays = new Set<string>();
  const activePool = getClientRelayPool(clientId);
  if (activePool) {
    for (const [url, conn] of activePool) {
      if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
        connectedRelays.add(url);
      }
    }
  }
  session.pendingEOSE.set(origID, connectedRelays);
  session.pendingEOSECount.set(origID, 0);

  // Send REQ to all connected relays
  const message = ["REQ", faked, ...processedFilters];
  for (const url of connectedRelays) {
    const conn = activePool?.get(url);
    if (conn) broadcastToRelay(conn.ws, message);
  }

  // If filter.limit < 1 or no relays connected, send EOSE immediately
  if ((mergedFilter.limit !== undefined && mergedFilter.limit < 1) || connectedRelays.size === 0) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origID]),
    });
    session.pendingEOSE.delete(origID);
    session.pendingEOSECount.delete(origID);
  }
}

// Handle CLOSE from client
function handleClientCLOSE(clientId: string, subId: string): void {
  const session = csess.get(clientId);
  if (!session?.authorized) return;

  cleanupSubscription(session, subId, clientId);
}

// Handle EVENT from client
function handleClientEVENT(clientId: string, event: Event): void {
  const session = csess.get(clientId);
  if (!session?.authorized) return;

  if (!validateEvent(event)) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["NOTICE", "error: invalid event"]),
    });
    return;
  }

  if (!verifyEvent(event)) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["NOTICE", "error: invalid event signature"]),
    });
    return;
  }

  // Check for kind 22242 (authentication)
  if (event.kind === 22242) {
    return;
  }

  const message = ["EVENT", event];
  let sentCount = 0;

  const activePool = getClientRelayPool(clientId);
  if (activePool) {
    for (const conn of activePool.values()) {
      if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
        if (broadcastToRelay(conn.ws, message)) {
          sentCount += 1;
        }
      }
    }
  }

  if (sentCount === 0) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["OK", event.id, false, "error: no upstream relays connected"]),
    });
    return;
  }

  // Wait for real upstream OK responses (or timeout after 10s)
  let byClient = pendingPublishes.get(event.id);
  if (!byClient) {
    byClient = new Map();
    pendingPublishes.set(event.id, byClient);
  }

  const existing = byClient.get(clientId);
  if (existing) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    const map = pendingPublishes.get(event.id);
    const entry = map?.get(clientId);
    if (!entry || entry.accepted) return;
    map?.delete(clientId);
    if (map && map.size === 0) pendingPublishes.delete(event.id);
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["OK", event.id, false, "error: upstream timeout"]),
    });
  }, PUBLISH_OK_TIMEOUT_MS);

  byClient.set(clientId, {
    clientId,
    remainingRelays: sentCount,
    accepted: false,
    lastMessage: "error: rejected by all upstream relays",
    timer,
  });
}

// Handle getStat request
function handleGetStat(relayUrl: string): void {
  const stat = stats.get(relayUrl) || getGlobalStat();
  self.postMessage({
    type: "stat",
    id: relayUrl,
    data: { ...stat },
  });
}

// Initialize load balancer before connecting upstream relays in global mode
async function init() {
  await initLoadBalancer();

  if (workerConfig.connection_model !== "per_client") {
    const relays = getRelays();
    startupPendingRelays = new Set(relays);
    startupTotalRelays = startupPendingRelays.size;
    startupSummaryEmitted = false;

    if (startupTotalRelays > 0) {
      const connectTimeoutMs =
        workerConfig.connect_timeout > 0
          ? workerConfig.connect_timeout
          : DEFAULT_CONNECT_TIMEOUT_MS;
      startupSummaryTimer = setTimeout(emitStartupSummary, connectTimeoutMs + 250);
    }

    for (const url of relays) {
      connectToRelay(url);
    }
  }
}

init().catch((err) => {
  console.error("Worker initialization error:", err);
});

// Periodically clean up idle connections
setInterval(() => {
  const now = Date.now();
  for (const [url, conn] of relayPool) {
    if (
      !conn.connected &&
      !isReconnectPending(globalBackoff, url, now) &&
      now - conn.lastActivity > 60000
    ) {
      if (conn.connectTimeout) clearTimeout(conn.connectTimeout);
      relayPool.delete(url);
    }
  }
}, 30000);

self.onerror = (e) => {
  console.error("(worker has error):", e);
};
