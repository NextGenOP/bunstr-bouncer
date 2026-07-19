import { validateEvent, verifyEvent, matchFilters, mergeFilters, getFilterLimit } from "nostr-tools";
import config from "./config";
import type { WSData } from "./lib/bunstrtype";

declare var self: Worker;

// Client sessions: maps client ID to their data
const csess: Record<string, ClientSession> = {};

// User relays: maps client ID to Set of WebSocket connections to upstream relays
const userRelays: Record<string, Set<WebSocket>> = {};

// Idle sessions pool
const idleSess: Set<WebSocket> = new Set();

// Statistics
let stats: Record<string, { raw_rx: number; rx: number; tx: number; f: number }> = {
    _global: { raw_rx: 0, rx: 0, tx: 0, f: 0 }
};

// Relay connection pool
const relayPool: Map<string, RelayConnection> = new Map();

// Load balancer upstream links
let loadbalancerUpstreamLinks: string[] = [];

// Config from main thread
let workerConfig = { ...config };

interface ClientSession {
    id: string;
    ws: any;
    subs: Record<string, any[]>;
    events: Record<string, Set<string>>;
    pendingEOSE: Record<string, Set<string>>;
    pause_subs: Set<string>;
    fakesubalias: Record<string, string>;
    subalias: Record<string, string>;
    mergedFilters: Record<string, any>;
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
}

interface UpstreamMessage {
    type: string;
    id?: string;
    data?: any;
    sid?: string;
    filters?: any[];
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
                        "User-Agent": workerConfig.user_agent || "bunstr-bouncer/1.0"
                    }
                });
                const resText = await res.text();
                const matches = [...resText.matchAll(wsUrlRegex)];
                matches.forEach((m) => relayList.add(m[1]));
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
    if (relayPool.has(url)) {
        const conn = relayPool.get(url)!;
        if (conn.connected) return;
        // Already connecting or reconnecting
        return;
    }

    console.log(`Connecting to relay: ${url}`);
    
    try {
        const ws = new WebSocket(url, {
            perMessageDeflate: workerConfig.perMessageDeflate || false
        });

        const connection: RelayConnection = {
            ws,
            url,
            connected: false,
            lastActivity: Date.now()
        };

        relayPool.set(url, connection);

        ws.onopen = () => {
            connection.connected = true;
            connection.lastActivity = Date.now();
            console.log(`Connected to relay: ${url}`);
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
    if (conn?.reconnectTimeout) {
        clearTimeout(conn.reconnectTimeout);
    }

    const timeout = setTimeout(() => {
        relayPool.delete(url);
        connectToRelay(url);
    }, workerConfig.reconnect_time || 5000);

    if (conn) {
        conn.reconnectTimeout = timeout;
    }
}

// Handle messages from upstream relays
function handleRelayMessage(relayUrl: string, message: string): void {
    try {
        const data = JSON.parse(message);
        if (!Array.isArray(data)) return;

        const [type, ...rest] = data;

        switch (type) {
            case "EVENT":
                handleRelayEvent(relayUrl, rest[0]);
                break;
            case "EOSE":
                handleRelayEOSE(relayUrl, rest[0]);
                break;
            case "NOTICE":
                console.log(`Relay ${relayUrl} notice:`, rest[0]);
                break;
            case "OK":
            case "CLOSED":
                // Handle OK/CLOSED from relay
                break;
        }
    } catch (err) {
        console.error(`Error parsing relay message from ${relayUrl}:`, err);
    }
}

// Handle EVENT from relay
function handleRelayEvent(relayUrl: string, event: any): void {
    stats._global.raw_rx++;

    // Validate event
    if (!validateEvent(event)) {
        stats._global.f++;
        return;
    }

    // Forward to all connected clients that are subscribed
    for (const clientId in csess) {
        const session = csess[clientId];
        
        // Check if client is authorized
        if (!session.authorized) continue;

        // Check if event matches any subscription
        let shouldForward = false;
        
        for (const subId in session.subs) {
            const filters = session.subs[subId];
            const mergedFilter = session.mergedFilters[subId];
            
            // Check if event matches filters
            if (matchFilters(filters, event)) {
                // Check accept/reject kinds
                if (session.acceptKinds && !session.acceptKinds.includes(event.kind)) {
                    continue;
                }
                if (session.rejectKinds && session.rejectKinds.includes(event.kind)) {
                    continue;
                }

                // Check if event already sent to this client
                if (session.events[subId]?.has(event.id)) {
                    continue;
                }

                // Check max_known_events limit
                if (workerConfig.max_known_events && 
                    session.events[subId] && 
                    session.events[subId].size >= workerConfig.max_known_events) {
                    // Remove oldest event
                    const first = session.events[subId].values().next().value;
                    if (first) session.events[subId].delete(first);
                }

                // Add to known events
                if (!session.events[subId]) {
                    session.events[subId] = new Set();
                }
                session.events[subId].add(event.id);
                
                shouldForward = true;
                
                // Check pause_on_limit
                if (workerConfig.pause_on_limit && mergedFilter?.limit) {
                    const filterLimit = getFilterLimit(mergedFilter);
                    if (session.events[subId].size >= filterLimit) {
                        session.pause_subs.add(subId);
                    }
                }
                
                break;
            }
        }

        if (shouldForward) {
            stats._global.rx++;
            // Forward event to client
            self.postMessage({
                type: "toWSClient",
                id: clientId,
                data: JSON.stringify(["EVENT", relayUrl, event])
            });
        }
    }
}

// Handle EOSE from relay
function handleRelayEOSE(relayUrl: string, subId: string): void {
    // Track EOSE for subscriptions
    for (const clientId in csess) {
        const session = csess[clientId];
        
        for (const origSubId in session.pendingEOSE) {
            if (session.pendingEOSE[origSubId]?.has(relayUrl)) {
                session.pendingEOSE[origSubId].delete(relayUrl);
                
                // Check if we have enough EOSE responses
                if (workerConfig.max_eose_score === 0 || 
                    session.pendingEOSE[origSubId].size === 0) {
                    // Send EOSE to client
                    const faked = session.fakesubalias[origSubId];
                    if (faked) {
                        self.postMessage({
                            type: "toWSClient",
                            id: clientId,
                            data: JSON.stringify(["EOSE", faked])
                        });
                    }
                }
            }
        }
    }
}

// Broadcast message to a specific relay
function broadcastToRelay(ws: WebSocket, message: any): void {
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
function broadcastToClientRelays(clientId: string, message: any): void {
    const relays = userRelays[clientId];
    if (!relays) return;

    for (const relay of relays) {
        if (relay.readyState === WebSocket.OPEN) {
            relay.send(JSON.stringify(message));
            stats._global.tx++;
        }
    }
}

// Get or create idle session
function getIdleSess(clientId: string): WebSocket | null {
    if (idleSess.size === 0) {
        // Create new connection to first relay
        const relays = getRelays();
        if (relays.length === 0) return null;
        
        const url = relays[0];
        if (!relayPool.has(url)) {
            connectToRelay(url);
        }
        
        const conn = relayPool.get(url);
        if (conn?.connected && conn.ws.readyState === WebSocket.OPEN) {
            idleSess.add(conn.ws);
            return conn.ws;
        }
        return null;
    }

    const ws = idleSess.values().next().value as WebSocket | undefined;
    if (ws) {
        idleSess.delete(ws);
        return ws;
    }
    return null;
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
        case "getStat":
            handleGetStat(data.id);
            break;
        case "config":
            workerConfig = { ...workerConfig, ...data.config };
            break;
    }
};

// Handle new client connection
function handleNewClient(clientId: string, clientConfig?: any): void {
    const session: ClientSession = {
        id: clientId,
        ws: null,
        subs: {},
        events: {},
        pendingEOSE: {},
        pause_subs: new Set(),
        fakesubalias: {},
        subalias: {},
        mergedFilters: {},
        authorized: true,
        acceptKinds: clientConfig?.acceptKinds,
        rejectKinds: clientConfig?.rejectKinds,
        forcedLimit: clientConfig?.forcedLimit,
        accurateMode: clientConfig?.accurateMode,
        saveMode: clientConfig?.saveMode
    };
    
    csess[clientId] = session;
    userRelays[clientId] = new Set();
    
    // Connect to relays if not already connected
    const relays = getRelays();
    for (const url of relays) {
        if (!relayPool.has(url)) {
            connectToRelay(url);
        }
    }
    
    console.log(`Worker: Client connected: ${clientId}`);
}

// Handle client disconnection
function handleClientClose(clientId: string): void {
    if (!csess[clientId]) return;
    
    // Close all relay connections for this client
    const relays = userRelays[clientId];
    if (relays) {
        for (const relay of relays) {
            try {
                relay.close();
            } catch (e) {
                // Ignore
            }
        }
    }
    
    // Clean up
    delete csess[clientId];
    delete userRelays[clientId];
    
    console.log(`Worker: Client disconnected: ${clientId}`);
}

// Handle REQ from client
function handleClientREQ(clientId: string, subId: string, filters: any[]): void {
    const session = csess[clientId];
    if (!session) return;

    // Check max_client_subs
    if (workerConfig.max_client_subs !== -1 && 
        Object.keys(session.subs).length >= workerConfig.max_client_subs) {
        self.postMessage({
            type: "toWSClient",
            id: clientId,
            data: JSON.stringify(["CLOSED", subId, "rate-limited: too many subscriptions."])
        });
        return;
    }

    // Handle fakesubalias if needed
    const origID = subId;
    if (session.fakesubalias.hasOwnProperty(origID)) {
        const faked = session.fakesubalias[origID];
        delete session.subs[origID];
        delete session.events[origID];
        delete session.pendingEOSE[origID];
        session.pause_subs.delete(origID);
        delete session.fakesubalias[origID];
        delete session.subalias[faked];
        delete session.mergedFilters[origID];
        broadcastToClientRelays(clientId, ["CLOSE", faked]);
    }

    // Generate fake subscription ID
    const faked = Date.now() + Math.random().toString(36);
    
    // Process filters
    let processedFilters = filters;
    
    for (const filter of processedFilters) {
        if (!Array.isArray(filter.kinds)) {
            filter.kinds = session.acceptKinds;
            continue;
        } else {
            filter.kinds = filter.kinds?.filter((kind: number) => {
                if (session.rejectKinds && session.rejectKinds.includes(kind)) return false;
                if (session.acceptKinds && !session.acceptKinds.includes(kind)) return false;
                return true;
            });
        }

        if (filter.limit > (session.forcedLimit || Infinity)) {
            filter.limit = session.forcedLimit;
        }
    }

    // Merge filters
    const mergedFilter = mergeFilters(...processedFilters);
    
    // Apply max_known_events limit
    if (workerConfig.max_known_events && getFilterLimit(mergedFilter) > workerConfig.max_known_events) {
        mergedFilter.limit = workerConfig.max_known_events;
    }

    // Set since if not present
    if (!mergedFilter.since) {
        mergedFilter.since = Math.floor(Date.now() / 1000);
    }

    // Store subscription
    session.subs[origID] = processedFilters;
    session.events[origID] = new Set();
    session.pause_subs.delete(origID);
    session.subalias[faked] = origID;
    session.fakesubalias[origID] = faked;
    session.mergedFilters[origID] = mergedFilter;

    // Track pending EOSE
    const relays = getRelays();
    session.pendingEOSE[origID] = new Set(relays);

    // Send REQ to all relays
    const message = ["REQ", faked, ...processedFilters];
    broadcastToClientRelays(clientId, message);
    
    // Also send to all connected relays
    for (const [url, conn] of relayPool) {
        if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
            broadcastToRelay(conn.ws, message);
        }
    }

    // If filter.limit < 1, send EOSE immediately
    if (mergedFilter.limit !== undefined && mergedFilter.limit < 1) {
        self.postMessage({
            type: "toWSClient",
            id: clientId,
            data: JSON.stringify(["EOSE", faked])
        });
    }
}

// Handle CLOSE from client
function handleClientCLOSE(clientId: string, subId: string): void {
    const session = csess[clientId];
    if (!session) return;

    // Find the original subscription ID
    const origID = session.subalias[subId];
    if (!origID) return;

    // Clean up
    delete session.subs[origID];
    delete session.events[origID];
    delete session.pendingEOSE[origID];
    session.pause_subs.delete(origID);
    delete session.fakesubalias[origID];
    delete session.subalias[subId];
    delete session.mergedFilters[origID];

    // Send CLOSE to relays
    broadcastToClientRelays(clientId, ["CLOSE", subId]);
}

// Handle EVENT from client
function handleClientEVENT(clientId: string, event: any): void {
    const session = csess[clientId];
    if (!session) return;

    // Validate event
    if (!validateEvent(event)) {
        self.postMessage({
            type: "toWSClient",
            id: clientId,
            data: JSON.stringify(["NOTICE", "error: invalid event"])
        });
        return;
    }

    // Verify event if needed
    if (!verifyEvent(event)) {
        self.postMessage({
            type: "toWSClient",
            id: clientId,
            data: JSON.stringify(["NOTICE", "error: invalid event signature"])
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
    
    for (const [url, conn] of relayPool) {
        if (conn.connected && conn.ws.readyState === WebSocket.OPEN) {
            broadcastToRelay(conn.ws, message);
        }
    }

    // Send OK to client
    self.postMessage({
        type: "toWSClient",
        id: clientId,
        data: JSON.stringify(["OK", event.id, true, ""])
    });
}

// Handle getStat request
function handleGetStat(relayUrl: string): void {
    const stat = stats[relayUrl] || stats._global;
    self.postMessage({
        type: "stat",
        id: relayUrl,
        data: { ...stat }
    });
}

// Initialize
initLoadBalancer();

// Connect to relays on startup
const relays = getRelays();
for (const url of relays) {
    connectToRelay(url);
}

// Periodically clean up idle connections
setInterval(() => {
    const now = Date.now();
    for (const [url, conn] of relayPool) {
        if (!conn.connected && !conn.reconnectTimeout && 
            now - conn.lastActivity > 60000) {
            relayPool.delete(url);
        }
    }
}, 30000);

self.onerror = (e) => {
    console.error("(worker has error):", e);
};
