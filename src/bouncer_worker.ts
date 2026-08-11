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
import { decodenpubKeysFromRecord } from "./util/decodeKeys";

declare var self: Worker;

// Client sessions: maps client ID to their data
const csess: Record<string, ClientSession> = {};

// User relays: maps client ID to Set of WebSocket connections to upstream relays
const userRelays: Record<string, Set<WebSocket>> = {};

// Statistics
const stats: Record<string, { raw_rx: number; rx: number; tx: number; f: number }> = {
  _global: { raw_rx: 0, rx: 0, tx: 0, f: 0 },
};

// Relay connection pool (global mode)
const relayPool: Map<string, RelayConnection> = new Map();

// Per-client relay pool (used when connection_model === "per_client")
const perClientRelayPool: Map<string, Map<string, RelayConnection>> = new Map();

function getClientRelayPool(clientId: string): Map<string, RelayConnection> | undefined {
  if (workerConfig.connection_model === "per_client") {
    return perClientRelayPool.get(clientId);
  }
  return relayPool;
}

// Map to track fake subscription IDs to client IDs and original subscription IDs
const fakeSubRegistry: Map<string, { clientId: string; origSubId: string }> = new Map();

// Load balancer upstream links
let loadbalancerUpstreamLinks: string[] = [];

// Config from main thread
let workerConfig = {
  ...config,
  private_keys: decodenpubKeysFromRecord(config.private_keys),
};

// Bounded dedup cache per subscription
function newEventCache(): LRUCache<string, boolean> {
  return new LRUCache<string, boolean>({
    max: workerConfig.max_known_events || Number.MAX_SAFE_INTEGER, // 0/undefined = unbounded
  });
}

interface ClientConfig {
  acceptKinds?: number[];
  rejectKinds?: number[];
  forcedLimit?: number;
  accurateMode?: boolean;
  saveMode?: boolean;
  authorized?: boolean;
}

interface ClientSession {
  id: string;
  subs: Record<string, Filter[]>;
  events: Record<string, LRUCache<string, boolean>>;
  pendingEOSE: Record<string, Set<string>>;
  pendingEOSECount: Record<string, number>;
  pause_subs: Set<string>;
  fakesubalias: Record<string, string>;
  subalias: Record<string, string>;
  mergedFilters: Record<string, Filter>;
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
  reconnectTimeout?: ReturnType<typeof setTimeout>;
  lastActivity: number;
  retryDelay: number;
}

// Initialize load balancer links
async function initLoadBalancer() {
  if (workerConfig.loadbalancer?.length) {
    const wsUrlRegex = /(?:^- )(wss?:\/\/[^\s]+)/gm;
    const relayList = new Set<string>();

    for (const lbUrl of workerConfig.loadbalancer) {
      try {
        const res = await fetch(lbUrl.replace(/^ws/, "http"), {
          headers: {
            "User-Agent": workerConfig.user_agent || "bunstr-bouncer/1.0",
          },
        });
        const resText = await res.text();
        const matches = [...resText.matchAll(wsUrlRegex)];
        matches.forEach((m) => {
          relayList.add(m[1]);
        });
      } catch (err) {
        console.error(`Error fetching relays from ${lbUrl}: ${err}`);
      }
    }
    loadbalancerUpstreamLinks = Array.from(relayList);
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

// Connect to a relay
function connectToRelay(url: string): void {
  const existing = relayPool.get(url);
  if (existing) {
    if (existing.connected) return;
    // Already connecting or reconnecting
    return;
  }

  console.log(`Connecting to relay: ${url}`);

  try {
    const ws = new WebSocket(url, {
      perMessageDeflate: workerConfig.perMessageDeflate || false,
    });

    const connection: RelayConnection = {
      ws,
      url,
      connected: false,
      lastActivity: Date.now(),
      retryDelay: workerConfig.reconnect_time || 5000,
    };

    relayPool.set(url, connection);

    ws.onopen = () => {
      connection.connected = true;
      connection.lastActivity = Date.now();
      connection.retryDelay = workerConfig.reconnect_time || 5000; // reset on success
      console.log(`Connected to relay: ${url}`);

      // Forward all active client subscriptions to this newly connected relay
      for (const clientId in csess) {
        const session = csess[clientId];
        for (const origID in session.subs) {
          const faked = session.fakesubalias[origID];
          const processedFilters = session.subs[origID];
          if (faked && processedFilters) {
            const message = ["REQ", faked, ...processedFilters];
            broadcastToRelay(ws, message);

            // If client is still waiting for EOSE, track this relay
            if (session.pendingEOSE[origID]) {
              session.pendingEOSE[origID].add(url);
            }
          }
        }
      }

      // Send idle sessions to this relay
      broadcastToRelay(ws, ["REQ", "idle", { limit: 1 }]);
    };

    ws.onmessage = (event) => {
      connection.lastActivity = Date.now();
      handleRelayMessage(url, event.data as string);
    };

    ws.onclose = () => {
      connection.connected = false;
      console.log(`Disconnected from relay: ${url}`);
      // Schedule reconnection
      scheduleReconnect(url);
    };

    ws.onerror = (err) => {
      console.error(`Relay error for ${url}:`, err);
      connection.connected = false;
      scheduleReconnect(url);
    };
  } catch (err) {
    console.error(`Failed to connect to ${url}:`, err);
    scheduleReconnect(url);
  }
}

// Schedule reconnection to a relay
function scheduleReconnect(url: string): void {
  const conn = relayPool.get(url);
  if (!conn) return;

  if (conn.reconnectTimeout) {
    clearTimeout(conn.reconnectTimeout);
  }

  console.log(`Scheduling reconnect to ${url} in ${conn.retryDelay / 1000}s`);

  const timeout = setTimeout(() => {
    relayPool.delete(url);
    connectToRelay(url);
  }, conn.retryDelay);

  // Exponential backoff with 1 hour cap
  conn.retryDelay = Math.min(conn.retryDelay * 2, 3600000);
  conn.reconnectTimeout = timeout;
}

// Connect to a relay dedicated to a single client (per_client mode)
function connectPerClientRelay(clientId: string, url: string): void {
  let clientPool = perClientRelayPool.get(clientId);
  if (!clientPool) {
    clientPool = new Map();
    perClientRelayPool.set(clientId, clientPool);
  }

  const existing = clientPool.get(url);
  if (existing) {
    if (existing.connected) return;
    return;
  }

  console.log(`Connecting per-client (${clientId}) to relay: ${url}`);

  try {
    const ws = new WebSocket(url, {
      perMessageDeflate: workerConfig.perMessageDeflate || false,
    });

    const connection: RelayConnection = {
      ws,
      url,
      connected: false,
      lastActivity: Date.now(),
      retryDelay: workerConfig.reconnect_time || 5000,
    };

    clientPool.set(url, connection);

    ws.onopen = () => {
      connection.connected = true;
      connection.lastActivity = Date.now();
      connection.retryDelay = workerConfig.reconnect_time || 5000;
      console.log(`Connected per-client (${clientId}) to relay: ${url}`);

      const session = csess[clientId];
      if (session) {
        for (const origID in session.subs) {
          const faked = session.fakesubalias[origID];
          const processedFilters = session.subs[origID];
          if (faked && processedFilters) {
            const message = ["REQ", faked, ...processedFilters];
            broadcastToRelay(ws, message);

            if (session.pendingEOSE[origID]) {
              session.pendingEOSE[origID].add(url);
            }
          }
        }
      }
    };

    ws.onmessage = (event) => {
      connection.lastActivity = Date.now();
      handleRelayMessage(url, event.data as string, clientId);
    };

    ws.onclose = () => {
      connection.connected = false;
      console.log(`Disconnected per-client (${clientId}) from relay: ${url}`);
      schedulePerClientReconnect(clientId, url);
    };

    ws.onerror = (err) => {
      console.error(`Per-client (${clientId}) relay error for ${url}:`, err);
      connection.connected = false;
      schedulePerClientReconnect(clientId, url);
    };
  } catch (err) {
    console.error(`Failed to connect per-client (${clientId}) to ${url}:`, err);
    schedulePerClientReconnect(clientId, url);
  }
}

function schedulePerClientReconnect(clientId: string, url: string): void {
  const clientPool = perClientRelayPool.get(clientId);
  if (!clientPool) return;
  const conn = clientPool.get(url);
  if (!conn) return;

  if (conn.reconnectTimeout) {
    clearTimeout(conn.reconnectTimeout);
  }

  const timeout = setTimeout(() => {
    if (perClientRelayPool.has(clientId)) {
      clientPool.delete(url);
      connectPerClientRelay(clientId, url);
    }
  }, conn.retryDelay);

  conn.retryDelay = Math.min(conn.retryDelay * 2, 3600000);
  conn.reconnectTimeout = timeout;
}

// Pick the upstream NIP-42 key for a client. Per-client mode looks up the
// client's pubkey in private_keys (falling back to the first key); global
// mode always uses the first key.
function getUpstreamKey(clientId?: string): string | undefined {
  const keys = workerConfig.private_keys || {};
  const first = Object.values(keys)[0];
  if (!first) return undefined;
  if (workerConfig.connection_model === "per_client" && clientId) {
    const pubkey = csess[clientId]?.pubkey;
    if (pubkey && keys[pubkey]) return keys[pubkey];
  }
  return first;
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
        console.log(`[RELAY EOSE] from ${relayUrl}, subId=${rest[0]}`);
        handleRelayEOSE(relayUrl, rest[0]);
        break;
      case "AUTH":
        // NIP-42: upstream relay demands auth → answer with the bouncer's identity key.
        if (typeof rest[0] === "string") {
          const nsec = getUpstreamKey(clientId);
          const pool = clientId ? perClientRelayPool.get(clientId) : relayPool;
          const conn = pool?.get(relayUrl);
          if (nsec && conn) nip42(conn.ws, nsec, rest[0]);
        }
        break;
      case "NOTICE":
        if (typeof rest[0] === "string") {
          console.log(`Relay ${relayUrl} notice:`, rest[0]);
        }
        stats._global.f++;
        if (!stats[relayUrl]) stats[relayUrl] = { raw_rx: 0, rx: 0, tx: 0, f: 0 };
        stats[relayUrl].f++;
        break;
      case "OK":
        if (typeof rest[0] === "string" && typeof rest[1] === "boolean") {
          if (!stats[relayUrl]) stats[relayUrl] = { raw_rx: 0, rx: 0, tx: 0, f: 0 };
          if (rest[1]) {
            stats._global.tx++;
            stats[relayUrl].tx++;
          } else {
            stats._global.f++;
            stats[relayUrl].f++;
          }
        }
        break;
      case "CLOSED":
        if (typeof rest[0] === "string" && typeof rest[1] === "string") {
          if (rest[1].length) {
            stats._global.f++;
            if (!stats[relayUrl]) stats[relayUrl] = { raw_rx: 0, rx: 0, tx: 0, f: 0 };
            stats[relayUrl].f++;
          }
        }
        break;
    }
  } catch (err) {
    console.error(`Error parsing relay message from ${relayUrl}:`, err);
  }
}

// Handle EVENT from relay
function handleRelayEvent(relayUrl: string, fakedSubId: string, event: Event): void {
  stats._global.raw_rx++;
  if (!stats[relayUrl]) stats[relayUrl] = { raw_rx: 0, rx: 0, tx: 0, f: 0 };
  stats[relayUrl].raw_rx++;

  // Validate event
  if (!validateEvent(event)) {
    stats._global.f++;
    stats[relayUrl].f++;
    return;
  }

  const mapping = fakeSubRegistry.get(fakedSubId);
  if (!mapping) return;

  const { clientId, origSubId } = mapping;
  const session = csess[clientId];
  if (!session?.authorized) return;

  const filters = session.subs[origSubId];
  const mergedFilter = session.mergedFilters[origSubId];
  if (!filters || !mergedFilter) return;

  // Check if event already sent to this client
  if (session.events[origSubId]?.has(event.id)) {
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
  if (!session.events[origSubId]) {
    session.events[origSubId] = newEventCache();
  }
  session.events[origSubId].set(event.id, true);

  stats._global.rx++;
  stats[relayUrl].rx++;

  // Forward event to client using original subscription ID
  self.postMessage({
    type: "toWSClient",
    id: clientId,
    data: JSON.stringify(["EVENT", origSubId, event]),
  });

  // Safety valve: too many events before EOSE threshold met
  if (
    session.pendingEOSE[origSubId] &&
    workerConfig.eose_event_limit > 0 &&
    session.events[origSubId].size >= workerConfig.eose_event_limit
  ) {
    console.log(`[EOSE] EVENT LIMIT reached for ${origSubId}, sending EOSE early`);
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origSubId]),
    });
    delete session.pendingEOSE[origSubId];
    delete session.pendingEOSECount[origSubId];
    return;
  }

  // Handle limit check
  const limit = getFilterLimit(mergedFilter);
  if (limit !== Infinity && session.events[origSubId].size >= limit) {
    // Send EOSE to client
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origSubId]),
    });

    if (!session.accurateMode && (session.saveMode || workerConfig.pause_on_limit)) {
      session.pause_subs.add(origSubId);
    } else {
      delete session.pendingEOSE[origSubId];
      delete session.pendingEOSECount[origSubId];
    }
  }
}

// Handle EOSE from relay
function handleRelayEOSE(relayUrl: string, fakedSubId: string): void {
  const mapping = fakeSubRegistry.get(fakedSubId);
  if (!mapping) return;

  const { clientId, origSubId } = mapping;
  const session = csess[clientId];
  if (!session) return;

  const pendingSet = session.pendingEOSE[origSubId];
  if (pendingSet?.has(relayUrl)) {
    pendingSet.delete(relayUrl);
    session.pendingEOSECount[origSubId] = (session.pendingEOSECount[origSubId] || 0) + 1;

    console.log(
      `[EOSE] MATCH! client=${clientId}, sub=${origSubId}, remaining pending relays count=${pendingSet.size}`,
    );

    const thresholdMet = eoseThresholdMet(
      workerConfig.max_eose_score,
      pendingSet.size,
      session.pendingEOSECount[origSubId],
    );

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
      delete session.pendingEOSE[origSubId];
      delete session.pendingEOSECount[origSubId];
    }
  }
}

type NostrMessage = unknown[];

// Broadcast message to a specific relay
function broadcastToRelay(ws: WebSocket, message: NostrMessage): void {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
      stats._global.tx++;
    }
  } catch (err) {
    stats._global.f++;
    console.error("Error sending to relay:", err);
  }
}

// Broadcast message to all connected relays for a client
function broadcastToClientRelays(clientId: string, message: NostrMessage): void {
  const relays = userRelays[clientId];
  if (!relays) return;

  for (const relay of relays) {
    if (relay.readyState === WebSocket.OPEN) {
      relay.send(JSON.stringify(message));
      stats._global.tx++;
    }
  }
}

// Handle messages from main thread
self.onmessage = (event) => {
  const { data } = event;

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
    case "auth":
      if (csess[data.id]) {
        csess[data.id].authorized = true;
        if (data.pubkey) csess[data.id].pubkey = data.pubkey;
      }
      break;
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
    subs: {},
    events: {},
    pendingEOSE: {},
    pendingEOSECount: {},
    pause_subs: new Set(),
    fakesubalias: {},
    subalias: {},
    mergedFilters: {},
    authorized: clientConfig?.authorized !== undefined ? clientConfig.authorized : true,
    acceptKinds: clientConfig?.acceptKinds,
    rejectKinds: clientConfig?.rejectKinds,
    forcedLimit: clientConfig?.forcedLimit,
    accurateMode: clientConfig?.accurateMode,
    saveMode: clientConfig?.saveMode,
  };

  csess[clientId] = session;
  userRelays[clientId] = new Set();

  if (workerConfig.connection_model === "per_client") {
    perClientRelayPool.set(clientId, new Map());
    const relays = getRelays();
    for (const url of relays) {
      connectPerClientRelay(clientId, url);
    }
  } else {
    // Connect to relays if not already connected (global mode)
    const relays = getRelays();
    for (const url of relays) {
      if (!relayPool.has(url)) {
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
  const session = csess[clientId];
  if (!session) return;

  const activePool = getClientRelayPool(clientId);

  // Close all active subscriptions for this client on upstream relays
  for (const origID of Object.keys(session.subs)) {
    const faked = session.fakesubalias[origID];
    if (faked) {
      fakeSubRegistry.delete(faked);
      const message = ["CLOSE", faked];
      if (activePool) {
        for (const [_, conn] of activePool) {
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
      for (const [_, conn] of clientPool) {
        if (conn.reconnectTimeout) clearTimeout(conn.reconnectTimeout);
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
  }

  // Clean up
  delete csess[clientId];
  delete userRelays[clientId];

  console.log(`Worker: Client disconnected: ${clientId}`);
}

// Handle REQ from client
function handleClientREQ(clientId: string, subId: string, filters: Filter[]): void {
  const session = csess[clientId];
  if (!session) return;

  // Check max_client_subs
  if (
    workerConfig.max_client_subs !== -1 &&
    Object.keys(session.subs).length >= workerConfig.max_client_subs
  ) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["CLOSED", subId, "rate-limited: too many subscriptions."]),
    });
    return;
  }

  // Handle fakesubalias if needed
  const origID = subId;
  if (Object.hasOwn(session.fakesubalias, origID)) {
    const faked = session.fakesubalias[origID];
    fakeSubRegistry.delete(faked);
    delete session.subs[origID];
    delete session.events[origID];
    delete session.pendingEOSE[origID];
    delete session.pendingEOSECount[origID];
    session.pause_subs.delete(origID);
    delete session.fakesubalias[origID];
    delete session.subalias[faked];
    delete session.mergedFilters[origID];

    const closeMessage = ["CLOSE", faked];
    const activePool = getClientRelayPool(clientId);
    if (activePool) {
      for (const [_, conn] of activePool) {
        if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
          broadcastToRelay(conn.ws, closeMessage);
        }
      }
    }
  }

  // Generate fake subscription ID
  const faked = Date.now() + Math.random().toString(36);

  // Process filters
  const processedFilters = filters;

  for (const filter of processedFilters) {
    if (!Array.isArray(filter.kinds)) {
      if (session.acceptKinds) {
        filter.kinds = session.acceptKinds;
      }
    } else {
      filter.kinds = filter.kinds?.filter((kind: number) => {
        if (session.rejectKinds?.includes(kind)) return false;
        if (session.acceptKinds && !session.acceptKinds.includes(kind)) return false;
        return true;
      });
    }

    if (session.forcedLimit && filter.limit && filter.limit > session.forcedLimit) {
      filter.limit = session.forcedLimit;
    }
  }

  // Merge filters
  const mergedFilter = mergeFilters(...processedFilters);

  // Apply max_known_events limit
  if (
    workerConfig.max_known_events &&
    getFilterLimit(mergedFilter) > workerConfig.max_known_events
  ) {
    mergedFilter.limit = workerConfig.max_known_events;
  }

  // Set since if not present
  if (!mergedFilter.since) {
    mergedFilter.since = Math.floor(Date.now() / 1000);
  }

  // Store subscription
  session.subs[origID] = processedFilters;
  session.events[origID] = newEventCache();
  session.pause_subs.delete(origID);
  session.subalias[faked] = origID;
  session.fakesubalias[origID] = faked;
  session.mergedFilters[origID] = mergedFilter;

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
  session.pendingEOSE[origID] = connectedRelays;
  session.pendingEOSECount[origID] = 0;

  // Send REQ to all connected relays
  const message = ["REQ", faked, ...processedFilters];
  for (const url of connectedRelays) {
    const conn = activePool?.get(url);
    if (conn) broadcastToRelay(conn.ws, message);
  }

  // If filter.limit < 1 or no relays connected, send EOSE immediately
  if (mergedFilter.limit !== undefined && mergedFilter.limit < 1) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origID]),
    });
    delete session.pendingEOSE[origID];
    delete session.pendingEOSECount[origID];
  } else if (connectedRelays.size === 0) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["EOSE", origID]),
    });
    delete session.pendingEOSE[origID];
    delete session.pendingEOSECount[origID];
  }
}

// Handle CLOSE from client
function handleClientCLOSE(clientId: string, subId: string): void {
  const session = csess[clientId];
  if (!session) return;

  // Find the original subscription ID
  const origID = subId;
  const faked = session.fakesubalias[origID];
  if (!faked) return;

  // Clean up registry
  fakeSubRegistry.delete(faked);

  // Clean up
  delete session.subs[origID];
  delete session.events[origID];
  delete session.pendingEOSE[origID];
  delete session.pendingEOSECount[origID];
  session.pause_subs.delete(origID);
  delete session.fakesubalias[origID];
  delete session.subalias[faked];
  delete session.mergedFilters[origID];

  // Send CLOSE to relays
  const activePool = getClientRelayPool(clientId);
  const message = ["CLOSE", faked];
  if (activePool) {
    for (const [_, conn] of activePool) {
      if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
        broadcastToRelay(conn.ws, message);
      }
    }
  }
}

// Handle EVENT from client
function handleClientEVENT(clientId: string, event: Event): void {
  const session = csess[clientId];
  if (!session) return;

  // Validate event
  if (!validateEvent(event)) {
    self.postMessage({
      type: "toWSClient",
      id: clientId,
      data: JSON.stringify(["NOTICE", "error: invalid event"]),
    });
    return;
  }

  // Verify event if needed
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
    // This is handled by the main thread's auth
    return;
  }

  // Forward to all relays
  const message = ["EVENT", event];
  broadcastToClientRelays(clientId, message);

  const activePool = getClientRelayPool(clientId);
  if (activePool) {
    for (const [_, conn] of activePool) {
      if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
        broadcastToRelay(conn.ws, message);
      }
    }
  }

  // Send OK to client
  self.postMessage({
    type: "toWSClient",
    id: clientId,
    data: JSON.stringify(["OK", event.id, true, ""]),
  });
}

// Handle getStat request
function handleGetStat(relayUrl: string): void {
  const stat = stats[relayUrl] || stats._global;
  self.postMessage({
    type: "stat",
    id: relayUrl,
    data: { ...stat },
  });
}

// Initialize
initLoadBalancer();

// Connect to relays on startup (global pool mode only)
if (workerConfig.connection_model !== "per_client") {
  const relays = getRelays();
  for (const url of relays) {
    connectToRelay(url);
  }
}

// Periodically clean up idle connections
setInterval(() => {
  const now = Date.now();
  for (const [url, conn] of relayPool) {
    if (!conn.connected && !conn.reconnectTimeout && now - conn.lastActivity > 60000) {
      relayPool.delete(url);
    }
  }
}, 30000);

self.onerror = (e) => {
  console.error("(worker has error):", e);
};
