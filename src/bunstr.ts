import type { ServerWebSocket } from "bun";
import querystring from "querystring";
import bouncer from "./bouncer";
import config from "./config";
import type { WSData } from "./lib/bunstrtype";

const pkg = require("../package.json");
const version = pkg.version;

const useSSL = config.https?.privKey && config.https?.certificate;
const favicon = config.favicon ? Bun.file(config.favicon) : null;
const blockedIP = new Set(config.blocked_hosts);
const wsUrlRegex = /(?:^- )(wss?:\/\/[^\s]+)/gm;

let fetchedInfo: string = "";
let relayList: Set<string> = new Set();

// Initialize relay list
async function initRelayList() {
  if (config.relays.length) {
    fetchedInfo += "Relays:\n";
    config.relays.forEach((r) => {
      fetchedInfo += `  ${r}\n`;
      relayList.add(r);
    });
    fetchedInfo += "\n";
  }

  if (config.loadbalancer.length) {
    fetchedInfo += "Load Balancer:\n";
    config.loadbalancer.forEach((r) => {
      fetchedInfo += `  ${r}\n`;
    });
    fetchedInfo += "\n";

    for (const loadbalancerUrl of config.loadbalancer) {
      try {
        const res = await fetch(loadbalancerUrl.replace(/^ws/, "http"), {
          headers: {
            "User-Agent": config.user_agent || "bunstr-bouncer/1.0"
          }
        });
        const resText = await res.text();
        const matches = [...resText.matchAll(wsUrlRegex)];
        matches.forEach((m) => relayList.add(m[1]));
      } catch (err) {
        console.error(`Error fetching relays from ${loadbalancerUrl}: ${err}`);
      }
    }

    if (relayList.size) {
      fetchedInfo += "Load balance connected to Relays:\n";
      relayList.forEach((r) => {
        fetchedInfo += `  ${r}\n`;
      });
      fetchedInfo += "\n";
    }
  }

  // Set limitation in config
  config.server_meta.limitation = {
    auth_required: (config.loadbalancer?.length || config.authorized_keys?.length) ? true : false,
    max_subscription: config.max_client_subs || Infinity
  };
  if (config.server_meta) {
    (config.server_meta as any).version = version;
  }
}

// Initialize relay list on startup
await initRelayList();

const server = Bun.serve({
  hostname: config.address,
  port: config.port,
  fetch(req, server): Response | Promise<Response> | undefined {
    const url = new URL(req.url);
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0] || req.headers.get("x-real-ip") || server.requestIP(req);
    const hostHeader = req.headers.get("host") || req.headers.get("x-forwarded-host") || url.host;
    const serverAddr: string = `${
      req.headers.get("x-forwarded-proto")?.replace(/http/i, "ws") ??
      url.protocol.replace(/http/i, "ws").slice(0, -1)
    }://${hostHeader}`;

    // Log request
    console.log(`${ip} - ${req.method} ${req.url} [${req.headers.get("user-agent") || ""}]`);

    // Nostr+JSON metadata endpoint
    if (req.headers.get("accept") === "application/nostr+json") {
      return new Response(JSON.stringify(config.server_meta), {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    // Root page - info
    if (url.pathname === "/") {
      const globalStat = bouncer.getStat("_global");

      let info: string = "Welcome to Bunstr. A fast Nostr bouncer written in Bun.\n\n";
      info += "This nostr bouncer is bouncing the following relays:\n\n";

      if (relayList.size) {
        relayList.forEach((r) => {
          const stat = bouncer.getStat(r);
          info += `  - ${r} (raw_rx: ${stat.raw_rx}; rx: ${stat.rx}; tx: ${stat.tx}; fail: ${stat.f})\n`;
        });
      } else if (config.relays.length) {
        config.relays.forEach((r) => {
          const stat = bouncer.getStat(r);
          info += `  - ${r} (raw_rx: ${stat.raw_rx}; rx: ${stat.rx}; tx: ${stat.tx}; fail: ${stat.f})\n`;
        });
      } else {
        info += "  No relays configured.\n";
      }

      info += `\nI have ${Object.keys((bouncer as any).csess || {}).length} clients currently connected to this bouncer.\n`;
      info += `\nAll bouncer activities in total:\n`;
      info += `  - raw_rx: ${globalStat.raw_rx}\n`;
      info += `  - rx: ${globalStat.rx}\n`;
      info += `  - tx: ${globalStat.tx}\n`;
      info += `  - fail: ${globalStat.f}\n`;

      info += `\nStatistics legends:\n`;
      info += `  - raw_rx: received events from upstream relays\n`;
      info += `  - rx: received events from upstream relays that has been forwarded to clients\n`;
      info += `  - tx: successfully transmitted events that has been forwarded to upstream relays\n`;
      info += `  - fail: failed transmissions or upstream errors\n`;

      if (config.authorized_keys?.length) {
        info += "\nNOTE: This relay has configured for personal use only. Only authorized users could use this bunstr relay.\n";
      }

      info += `\nConnect to this bouncer with nostr client: ${serverAddr}\n`;
      info += `\n- To make connection that only send whitelisted kind of events, Connect:\n`;
      info += `  ${serverAddr}?accept=0,1\n`;
      info += `  (Will only send events with kind 0, and 1)\n`;
      info += `\n- To make connection that do not send blacklisted kind of events, Connect:\n`;
      info += `  ${serverAddr}?reject=3,6,7\n`;
      info += `  (Will not send events with kind 3, 6, and 7)\n`;
      info += `\n- To make connection that override client's REQ limit, Connect:\n`;
      info += `  ${serverAddr}?limit=50 or ${serverAddr}?accurate=1&limit=50\n`;
      info += `  (Will override REQ limit from client to 50 if exceeds)\n`;
      info += `\n- To connect with accurate bouncing mode${config.pause_on_limit ? "" : " (Default)"}, Connect:\n`;
      info += `  ${serverAddr}?accurate=1\n`;
      info += `  (May consume lot of bandwidths)\n`;
      info += `\n- To connect with save mode${config.pause_on_limit ? " (Default)" : ""}, Connect:\n`;
      info += `  ${serverAddr}?save=1\n`;
      info += `  (Saves bandwidth usage)\n`;
      info += `\nAdministrator Contact: ${config.server_meta.contact}\n`;
      info += `\n---\nPowered by Bunstr (${version}) - Open source Nostr bouncer\nhttps://github.com/NextGenOP/bunstr-bouncer`;

      return new Response(info, { headers: { "Content-Type": "text/plain" } });
    }

    // Favicon
    if (url.pathname.includes("favicon") && favicon) {
      return new Response(favicon, {
        headers: {
          "Content-Type": "image/" + (config.favicon?.split(".").pop() || "ico"),
        },
      });
    }

    // WebSocket upgrade
    const query = querystring.parse(url.search.slice(1));
    const host = req.headers.get("host") || "";
    if (
      server.upgrade(req, {
        data: { query: query, host: host },
      })
    ) {
      return;
    }

    // 404
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    open(ws: ServerWebSocket<WSData>) {
      if (blockedIP.has(ws.remoteAddress)) {
        ws.close(1008, "Blocked IP");
        return;
      }
      bouncer.handleOpen(ws);
    },
    message(ws: ServerWebSocket<WSData>, message: string) {
      bouncer.handleMessage(ws, message);
    },
    close(ws: ServerWebSocket<WSData>, code, message: string) {
      bouncer.handleClose(ws, code, message);
    },
    drain(ws: ServerWebSocket<WSData>) {
      // Optional: handle backpressure
    },
  },
  ...(useSSL
    ? {
        tls: {
          cert: Bun.file(config.https?.certificate ?? ""),
          key: Bun.file(config.https?.privKey ?? ""),
          passphrase: config.https?.passphrase,
          dhParamsFile: config.https?.dhParams,
        },
      }
    : {}),
});

console.log(`Bunstr is now listening on ${server.hostname}:${server.port}`);
console.log(`Bouncer Info:\n${fetchedInfo}`);

export default server;
