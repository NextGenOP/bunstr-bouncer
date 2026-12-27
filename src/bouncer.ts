import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";

import { validateEvent } from "nostr-tools";
import config from "./config";
import type { RelayStat, WorkerToMainMessage, WSData } from "./types";
import auth from "./util/auth";
import { decodenpubKeysFromArray, decodenpubKeysFromRecord } from "./util/decodeKeys";
import {
  checkMessageRateLimit,
  isPlainObject,
  parseKindQueryParam,
  parseLimitQueryParam,
  type RateLimitState,
} from "./util/security";

const authorized_keys: string[] = decodenpubKeysFromArray(config.authorized_keys);
const allowed_publishers: string[] = decodenpubKeysFromArray(config.allowed_publishers);
const blocked_publishers: string[] = decodenpubKeysFromArray(config.blocked_publishers);
const private_keys: Record<string, string> = decodenpubKeysFromRecord(config.private_keys);

// Use smol worker for Bun's efficient worker threads
const worker = new Worker(`${__dirname}/bouncer_worker.ts`, {
  name: "Bunstr (worker)",
  smol: true,
});

// Client sessions
const csess = new Map<string, ServerWebSocket<WSData>>();

// Per-client rate limit states
const rateLimits = new Map<string, RateLimitState>();

// Statistics
const stats = new Map<string, RelayStat>();

worker.onmessage = (event) => {
  const data = event.data as WorkerToMainMessage;
  switch (data.type) {
    case "toWSClient": {
      const client = csess.get(data.id);
      if (!client) return;
      try {
        client.send(data.data);
      } catch (e) {
        console.error(`Error sending to client ${data.id}:`, e);
      }
      break;
    }
    case "stat":
      stats.set(data.id, data.data);
      break;
  }
};

const bouncer = {
  getIPConnectionCount: (ip: string): number => {
    let count = 0;
    for (const ws of csess.values()) {
      if ((ws.data?.ip || ws.remoteAddress) === ip) count += 1;
    }
    return count;
  },

  handleOpen: (ws: ServerWebSocket<WSData>) => {
    const clientIp = ws.data?.ip || ws.remoteAddress;
    const maxConn = config.max_conn_per_ip;

    if (typeof maxConn === "number" && maxConn > 0 && maxConn !== Infinity && maxConn !== -1) {
      const currentConns = bouncer.getIPConnectionCount(clientIp);
      if (currentConns >= maxConn) {
        if (config.log_client_ips) {
          console.log(
            `Connection from ${clientIp} rejected: max_conn_per_ip limit reached (${currentConns}/${maxConn})`,
          );
        }
        ws.close(1008, "Max connection limit per IP reached");
        return;
      }
    }

    if (
      config.connection_model === "per_client" &&
      config.max_total_clients > 0 &&
      csess.size >= config.max_total_clients
    ) {
      ws.close(1008, "Max concurrent client limit reached");
      return;
    }

    // Parse query parameters
    ws.data.reject = parseKindQueryParam(ws.data?.query.reject);
    ws.data.accept = parseKindQueryParam(ws.data?.query.accept);
    ws.data.limit = parseLimitQueryParam(ws.data?.query.limit);
    ws.data.accurate = ws.data?.query.accurate === "1" ? true : undefined;
    ws.data.saveData = ws.data?.query.save === "1" ? true : undefined;
    ws.data.id = randomUUID();
    ws.data.authorized = true;
    ws.data.pubkey = "";

    // Determine initial authorization status
    if (config.noscraper || authorized_keys.length || Object.keys(private_keys).length) {
      ws.data.authorized = false;
    }

    if (config.log_client_ips) {
      console.log(`${clientIp} connected [${ws.data.host}]`);
    } else {
      console.log(`Client connected (${ws.data.id})`);
    }
    csess.set(ws.data.id, ws);
    rateLimits.set(ws.data.id, {
      windowStart: Date.now(),
      count: 0,
      rateLimitedSince: null,
    });

    // Send client config to worker
    worker.postMessage({
      type: "newclient",
      id: ws.data.id,
      config: {
        acceptKinds: ws.data.accept,
        rejectKinds: ws.data.reject,
        forcedLimit: ws.data.limit,
        accurateMode: ws.data.accurate,
        saveMode: ws.data.saveData,
        authorized: ws.data.authorized,
      },
    });

    if (!ws.data.authorized) {
      ws.send(JSON.stringify(["AUTH", ws.data.id]));
    }
  },

  handleMessage: (ws: ServerWebSocket<WSData>, message_json: string) => {
    const clientId = ws.data.id;
    if (clientId) {
      const rlState = rateLimits.get(clientId);
      if (rlState) {
        const result = checkMessageRateLimit(rlState, config.max_messages_per_sec, Date.now());
        if (!result.allowed) {
          if (result.shouldDisconnect) {
            ws.close(1008, "Rate limit exceeded");
            return;
          }
          ws.send(JSON.stringify(["NOTICE", "rate-limited: too many messages"]));
          return;
        }
      }
    }

    try {
      const message = JSON.parse(message_json);
      if (!Array.isArray(message)) {
        ws.send(JSON.stringify(["NOTICE", "error: message must be an array"]));
        return;
      }

      const [type, ...rest] = message;

      switch (type) {
        case "EVENT": {
          const event = rest[0];
          const eventId = isPlainObject(event) && typeof event.id === "string" ? event.id : "";

          if (!ws.data.authorized) {
            return ws.send(
              JSON.stringify([
                "OK",
                eventId,
                false,
                "auth-required: authentication is required to perform this action.",
              ]),
            );
          }

          if (!isPlainObject(event)) {
            return ws.send(JSON.stringify(["NOTICE", "rejected: invalid event"]));
          }

          // Reject kind 22242 (this is for auth, handled separately)
          if (event.kind === 22242) {
            return ws.send(JSON.stringify(["OK", eventId, false, "rejected: kind 22242"]));
          }

          // Check blocked publishers
          if (typeof event.pubkey === "string" && blocked_publishers.includes(event.pubkey)) {
            return ws.send(
              JSON.stringify(["OK", eventId, false, "blocked: this event author is blacklisted."]),
            );
          }

          // Check allowed publishers
          if (
            allowed_publishers.length &&
            (typeof event.pubkey !== "string" || !allowed_publishers.includes(event.pubkey))
          ) {
            return ws.send(
              JSON.stringify(["OK", eventId, false, "rejected: unauthorized publisher"]),
            );
          }

          // Validate event
          if (!validateEvent(event)) {
            return ws.send(JSON.stringify(["NOTICE", "rejected: invalid event"]));
          }

          // Forward to worker for processing
          worker.postMessage({
            type: "event",
            id: ws.data.id,
            event: event,
          });

          break;
        }

        case "REQ": {
          if (!ws.data.authorized) {
            return ws.send(JSON.stringify(["NOTICE", "auth-required: authentication is required"]));
          }

          if (typeof rest[0] !== "string") {
            return ws.send(JSON.stringify(["NOTICE", "error: expected a subID string"]));
          }

          const filters = Array.isArray(rest[1]) ? rest[1] : rest.slice(1);
          if (!Array.isArray(filters) || filters.length === 0) {
            return ws.send(JSON.stringify(["CLOSED", rest[0], "error: expected filters"]));
          }

          if (config.max_filters_per_req > 0 && filters.length > config.max_filters_per_req) {
            return ws.send(JSON.stringify(["CLOSED", rest[0], "rate-limited: too many filters"]));
          }

          if (!filters.every((f) => isPlainObject(f))) {
            return ws.send(JSON.stringify(["CLOSED", rest[0], "error: invalid filter"]));
          }

          // Forward to worker
          worker.postMessage({
            type: "req",
            id: ws.data.id,
            sid: rest[0],
            filters: filters,
          });

          break;
        }

        case "CLOSE":
          if (!ws.data.authorized) return;
          if (typeof rest[0] !== "string") {
            return ws.send(JSON.stringify(["NOTICE", "error: bad request."]));
          }

          // Forward to worker
          worker.postMessage({
            type: "close",
            id: ws.data.id,
            sid: rest[0],
          });

          break;

        case "AUTH": {
          if (ws.data.authorized) {
            return ws.send(JSON.stringify(["NOTICE", "error: already authenticated"]));
          }

          const authEvent = rest[0];
          if (ws.data.id && isPlainObject(authEvent) && auth(ws.data.id, authEvent as never, ws)) {
            ws.data.pubkey = typeof authEvent.pubkey === "string" ? authEvent.pubkey : "";
            const role =
              ws.data.pubkey && Object.hasOwn(private_keys, ws.data.pubkey) ? "(admin)" : "(user)";
            if (config.log_client_ips) {
              console.log(
                `${ws.data?.ip || ws.remoteAddress} is authorized as ${ws.data.pubkey} ${role}`,
              );
            } else {
              console.log(`Client ${ws.data.id} authorized ${role}`);
            }
            ws.data.authorized = true;

            // Notify worker that client is now authorized
            worker.postMessage({
              type: "auth",
              id: ws.data.id,
              pubkey: ws.data.pubkey,
            });
          }
          break;
        }

        default:
          ws.send(JSON.stringify(["NOTICE", "error: unrecognized command"]));
          break;
      }
    } catch {
      ws.send(JSON.stringify(["NOTICE", "error: invalid JSON"]));
    }
  },

  handleClose: (ws: ServerWebSocket<WSData>, code: number, reason: string) => {
    if (config.log_client_ips) {
      console.log(`${ws.data?.ip || ws.remoteAddress} disconnected (${code}), ${reason}`);
    } else {
      console.log(`Client disconnected (${code})`);
    }

    if (ws.data.id) {
      // Notify worker
      worker.postMessage({
        type: "clientclose",
        id: ws.data.id,
      });
      csess.delete(ws.data.id);
      rateLimits.delete(ws.data.id);
    }
  },

  getStat: (relayUrl: string) => {
    return (
      stats.get(relayUrl) ||
      stats.get("_global") ||
      ({ raw_rx: 0, rx: 0, tx: 0, f: 0 } as RelayStat)
    );
  },

  getClientCount: (): number => csess.size,
};

export default bouncer;
