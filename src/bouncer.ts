import type { ServerWebSocket } from "bun";

import { validateEvent } from "nostr-tools";
import config from "./config";
import type { RelayStat, WorkerToMainMessage, WSData } from "./types";
import auth from "./util/auth";
import { decodenpubKeysFromArray, decodenpubKeysFromRecord } from "./util/decodeKeys";

const authorized_keys: string[] = decodenpubKeysFromArray(config.authorized_keys);
const allowed_publishers: string[] = decodenpubKeysFromArray(config.allowed_publishers);
const blocked_publishers: string[] = decodenpubKeysFromArray(config.blocked_publishers);
const private_keys: Record<string, string> = decodenpubKeysFromRecord(config.private_keys);

// Use smol worker for Bun's efficient worker threads
const worker = new Worker(__dirname + "/bouncer_worker.ts", {
  name: "Bunstr (worker)",
  smol: true,
});

// Client sessions
const csess: Record<string, ServerWebSocket<WSData>> = {};

// Statistics
const stats: Record<string, RelayStat> = {};

worker.onmessage = (event) => {
  const data = event.data as WorkerToMainMessage;
  switch (data.type) {
    case "toWSClient":
      if (!Object.hasOwn(csess, data.id)) return;
      try {
        csess[data.id].send(data.data);
      } catch (e) {
        console.error(`Error sending to client ${data.id}:`, e);
      }
      break;
    case "stat":
      stats[data.id] = data.data;
      break;
  }
};

function getLastArray(arr: string | string[] | undefined): string | undefined {
  return typeof arr === "string" ? arr : arr?.[arr.length - 1];
}

function parseQuerytoArray(query: string | string[] | undefined): number[] | undefined {
  return Array.isArray(query)
    ? query.map((item: string) => parseInt(item))
    : query?.split(",").map((item: string) => parseInt(item));
}

const bouncer = {
  getIPConnectionCount: (ip: string): number => {
    return Object.values(csess).filter((ws) => (ws.data?.ip || ws.remoteAddress) === ip).length;
  },

  handleOpen: (ws: ServerWebSocket<WSData>) => {
    const clientIp = ws.data?.ip || ws.remoteAddress;
    const maxConn = config.max_conn_per_ip;

    if (typeof maxConn === "number" && maxConn > 0 && maxConn !== Infinity && maxConn !== -1) {
      const currentConns = bouncer.getIPConnectionCount(clientIp);
      if (currentConns >= maxConn) {
        console.log(
          `Connection from ${clientIp} rejected: max_conn_per_ip limit reached (${currentConns}/${maxConn})`,
        );
        ws.close(1008, "Max connection limit per IP reached");
        return;
      }
    }

    // Parse query parameters
    ws.data.reject = parseQuerytoArray(ws.data?.query.reject);
    ws.data.accept = parseQuerytoArray(ws.data?.query.accept);
    ws.data.limit = parseInt(getLastArray(ws.data?.query.limit) ?? "");
    ws.data.accurate = ws.data?.query.accurate === "1" ? true : undefined;
    ws.data.saveData = ws.data?.query.save === "1" ? true : undefined;
    ws.data.id = Date.now() + Math.random().toString(36);
    ws.data.authorized = true;
    ws.data.pubkey = "";

    // Determine initial authorization status
    if (config.noscraper || authorized_keys?.length || Object.keys(private_keys).length) {
      ws.data.authorized = false;
    }

    console.log(`${ws.remoteAddress} connected [${ws.data.host}]`);
    csess[ws.data.id] = ws;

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
    try {
      const message = JSON.parse(message_json);
      if (!Array.isArray(message)) {
        throw new Error("Message must be an array");
      }

      const [type, ...rest] = message;

      switch (type) {
        case "EVENT": {
          if (!ws.data.authorized)
            return ws.send(
              JSON.stringify([
                "OK",
                rest[0]?.id || "",
                false,
                "auth-required: authentication is required to perform this action.",
              ]),
            );

          const event = rest[0];

          // Reject kind 22242 (this is for auth, handled separately)
          if (event.kind === 22242) {
            return ws.send(JSON.stringify(["OK", event.id, false, "rejected: kind 22242"]));
          }

          // Check blocked publishers
          if (blocked_publishers?.includes(event.pubkey))
            return ws.send(
              JSON.stringify(["OK", event.id, false, "blocked: this event author is blacklisted."]),
            );

          // Check allowed publishers
          if (allowed_publishers.length && !allowed_publishers?.includes(event.pubkey))
            return ws.send(
              JSON.stringify(["OK", event?.id, false, "rejected: unauthorized publisher"]),
            );

          // Validate event
          if (!validateEvent(event))
            return ws.send(JSON.stringify(["NOTICE", "rejected: invalid event"]));

          // Forward to worker for processing
          worker.postMessage({
            type: "event",
            id: ws.data.id,
            event: event,
          });

          break;
        }

        case "REQ": {
          if (!ws.data.authorized)
            return ws.send(JSON.stringify(["NOTICE", "auth-required: authentication is required"]));

          if (typeof rest[0] !== "string")
            return ws.send(JSON.stringify(["NOTICE", "error: expected a subID string"]));

          const filters = Array.isArray(rest[1]) ? rest[1] : rest.slice(1);
          if (!Array.isArray(filters) || filters.length === 0)
            return ws.send(JSON.stringify(["CLOSED", rest[0], "error: expected filters"]));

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
          if (typeof rest[0] !== "string")
            return ws.send(JSON.stringify(["NOTICE", "error: bad request."]));

          // Forward to worker
          worker.postMessage({
            type: "close",
            id: ws.data.id,
            sid: rest[0],
          });

          break;

        case "AUTH": {
          const authEvent = rest[0];
          if (ws.data.id && authEvent && auth(ws.data.id, authEvent, ws)) {
            ws.data.pubkey = authEvent.pubkey;
            console.log(
              `${ws.remoteAddress} is authorized as ${ws.data.pubkey} ${
                ws.data.pubkey && private_keys[ws.data.pubkey] ? "(admin)" : "(user)"
              }`,
            );
            if (ws.data.authorized) return;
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
          ws.send(JSON.stringify(["NOTICE", `error: unrecognized command: ${type}`]));
          break;
      }
    } catch (err) {
      const errorInvalid = JSON.stringify(["NOTICE", `ERROR: Invalid JSON, ${err}`]);
      console.log(`${ws.remoteAddress}: ${errorInvalid}`);
      ws.send(errorInvalid);
    }
  },

  handleClose: (ws: ServerWebSocket<WSData>, code: number, reason: string) => {
    console.log(`${ws.remoteAddress} disconnected (${code}), ${reason}`);

    // Notify worker
    worker.postMessage({
      type: "clientclose",
      id: ws.data.id,
    });

    if (ws.data.id) {
      delete csess[ws.data.id];
    }
  },

  getStat: (relayUrl: string) => {
    return stats[relayUrl] || stats._global || ({ raw_rx: 0, rx: 0, tx: 0, f: 0 } as RelayStat);
  },

  getClientCount: (): number => Object.keys(csess).length,
};

export default bouncer;
