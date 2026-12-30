> **NOTICE**
>
> This project was written by an LLM (a Large Language Model). The developer will not say which one.
>
> The developer is not sponsored by any AI company, and this project is not affiliated with or endorsed by any of them.

# Bunstr

A fast Nostr bouncer written in Bun.

Bunstr is a fork and Bun port of the bostr Nostr bouncer. It proxies Nostr
clients to upstream relays, so you connect once to Bunstr and it does the
heavy lifting: fan-out, filtering, deduplication, rate limiting, and
bandwidth control.

License: GNU AGPL v3

Repository: https://github.com/NextGenOP/bunstr-bouncer

---

## Table of Contents

1.  Tutorials (learn by doing)
    - Install and run Bunstr for the first time
    - Make your own config file
    - Connect a Nostr client to your bouncer
2.  How-to guides (get a task done)
    - Run with a custom config
    - Validate your config
    - Convert npub/nsec to hex
    - Use per-client upstream connections
    - Secure your bouncer (NIP-42 auth, IP blocking, whitelists)
    - Enable HTTPS/TLS
    - Control what your clients receive with query params
3.  Reference (look it up)
    - CLI commands
    - Config options
    - Query parameters
    - NIP-11 server metadata
    - Statistics
4.  Explanation (understand the design)
    - What a Nostr bouncer does
    - Connection models: global vs per_client
    - The worker architecture
    - Why use a bouncer at all

---

# 1. Tutorials

## 1.1 Install and run Bunstr for the first time

What you need:

- Bun (>= 1.x). Install it from https://bun.sh
- A machine with network access to the upstream relays

Steps:

1.  Get the code.

        git clone https://github.com/NextGenOP/bunstr-bouncer.git
        cd bunstr

2.  Install dependencies.

        bun install

3.  Start the bouncer with the built-in defaults.

        bun run start

    Or, using the CLI:

        bun run bostr_cli.ts start

4.  You should see output like:

        Bunstr is now listening on 0.0.0.0:8080
        Bouncer Info:
        Relays:
          wss://purplepag.es
          wss://nostr.bitcoiner.social
          ...

5.  Open the root page in a browser or curl it.

        curl http://localhost:8080

    You get a plain-text status page listing the bounced relays, per-relay
    statistics, and the number of connected clients.

6.  Connect a Nostr client to `ws://localhost:8080` and you are done.
    See Tutorial 1.3 for details.

The default config already contains a list of public relays, so the first
run works out of the box. For anything real, make your own config
(Tutorial 1.2).

## 1.2 Make your own config file

1.  Create a config from the master template.

        bun run makeconf src/config.ts

    Or with the CLI:

        bun run bostr_cli.ts makeconf myconfig.ts

    This copies the master config (src/config.ts) to the target file.
    It refuses to overwrite an existing file.

2.  Open the file and edit the settings you care about. At minimum,
    change `server_meta.contact` and `server_meta.pubkey`, and set your
    own `relays` list.

        address: "0.0.0.0",
        port: 8080,
        relays: [
          "wss://relay.damus.io",
          "wss://nos.lol",
        ],

3.  Validate your config before running it.

        bun run checkconf myconfig.ts

    It prints any unknown or missing fields. Fix the missing ones and
    re-run until it says "No config changes needed."

4.  Start with your config.

        bun run start:config myconfig.ts

    Or:

        bun run bostr_cli.ts start myconfig.ts

## 1.3 Connect a Nostr client to your bouncer

Any standard Nostr client that lets you set a custom relay URL works.

1.  In your client, add a relay with the address of your bouncer:

        ws://localhost:8080

    Or over the network (replace with your server's address):

        ws://your-server.example.com:8080

2.  If the bouncer is configured as personal-only (authorized_keys set),
    you must authenticate with NIP-42. See How-to 2.5.

3.  Optionally tune the connection with query parameters (see Reference
    section 3.3). For example, only receive kind 0 and kind 1 events:

        ws://localhost:8080?accept=0,1

That's it. The bouncer now relays events between your client and all
configured upstream relays.

---

# 2. How-to guides

## 2.1 Run with a custom config

    bun run bostr_cli.ts start path/to/config.ts

The CLI checks the config first, then boots the server with it.
If you omit the config path, Bunstr runs with the built-in defaults.

You can also set the config path through the environment:

    BUNSTR_CONFIG_PATH=/path/to/config.ts bun run start

## 2.2 Validate your config

    bun run bostr_cli.ts checkconf path/to/config.ts

Prints:

- Unknown Fields: keys in your config that the master config does not have
- Missing Fields: keys the master config has but yours does not

Missing fields are fatal (exit code 1). Unknown fields are reported but
ignored. Success prints "No config changes needed."

## 2.3 Convert npub/nsec to hex

    bun run bostr_cli.ts hexconverter npub1abc... nsec1def...

Prints the hex representation of each NIP-19 string. Useful when you need
a raw hex pubkey for `authorized_keys` or `server_meta.pubkey`.

## 2.4 Use per-client upstream connections

Set the connection model in your config:

    connection_model: "per_client",

In per_client mode, each connected client gets its own dedicated set of
upstream relay connections instead of sharing the global pool. This
isolates clients from each other: one client's heavy traffic or bad
upstream state does not affect others. The cost is more upstream
connections and memory.

Use "global" (the default) for maximum efficiency with many clients, or
"per_client" for isolation.

## 2.5 Secure your bouncer

Require NIP-42 authentication (rejects unknown scrapers):

    noscraper: true,

Restrict the bouncer to specific pubkeys (personal use):

    authorized_keys: [
      "npub1yourkey",
      "<hex-pubkey>",
    ],

Private keys used by the server to sign NIP-42 auth challenges
(one per pubkey/host you want to support):

    private_keys: {
      "<pubkey-or-host>": "nsec1yourkey",
    },

Control who may publish:

    allowed_publishers: ["npub1...", "<hex>"],
    blocked_publishers: ["npub1...", "<hex>"],

Block IPs or hostnames at the socket level:

    blocked_hosts: ["1.2.3.4", "bad.example.com"],

Limit connections per IP (use -1 or Infinity for unlimited):

    max_conn_per_ip: 50,

Notes:

- authorized_keys, allowed_publishers and blocked_publishers accept both
  npub and hex forms; they are normalized internally.
- When authorized_keys or loadbalancer is set, the NIP-11 document reports
  auth_required: true.

## 2.6 Enable HTTPS/TLS

Fill in the https block in your config and restart:

    https: {
      privKey: "/path/to/privkey.pem",
      certificate: "/path/to/cert.pem",
      passphrase: "",
      dhParams: "/path/to/dhparams.pem",
    },

TLS is only enabled when both privKey and certificate are set.
Clients then connect with wss:// instead of ws://.

## 2.7 Control what clients receive with query parameters

Whitelist kinds (only send these):

    wss://host?accept=0,1

Blacklist kinds (send everything except these):

    wss://host?reject=3,6,7

Override a client's REQ limit:

    wss://host?limit=50
    wss://host?accurate=1&limit=50

Accurate bouncing mode (may consume lots of bandwidth):

    wss://host?accurate=1

Save mode (saves bandwidth):

    wss://host?save=1

The accept/reject kind filters are evaluated per connection, so different
clients can have different views of the same bouncer.

---

# 3. Reference

## 3.1 CLI commands

Usage: bun run bostr_cli.ts [command] (argv)

    start [conffile]     Start the bouncer. With conffile, checks the
                         config first, then boots with it. Without it,
                         uses built-in defaults.
    makeconf [conffile]  Copy the master config template to conffile.
                         Refuses to overwrite existing files.
    checkconf [conffile] Validate conffile against the master config.
                         Exits 1 if required fields are missing.
    hexconverter [nip19] Decode npub/nsec/other NIP-19 strings to hex.
    help                 Show help text.

npm script equivalents:

    bun run start            -> bostr_cli.ts start
    bun run start:config     -> bostr_cli.ts start src/config.ts
    bun run makeconf         -> bostr_cli.ts makeconf
    bun run checkconf        -> bostr_cli.ts checkconf
    bun run hexconverter     -> bostr_cli.ts hexconverter

There is also a bin alias: `bostr` -> bostr_cli.ts.

## 3.2 Config options

The config is a TypeScript module with a default export. The master
template lives in src/config.ts. Fields are grouped below.

### 1. Server and network

    address                 IP address to bind. Default "0.0.0.0".
    port                    Listen port. Default 8080 (or $PORT).
    https                   TLS options: privKey, certificate,
                            ticketKey, passphrase, dhParams.
                            TLS is active only when privKey AND
                            certificate are both set.
    clusters                Number of worker cluster threads. Default 1.
    idle_sessions           Maximum idle sessions. Default 1.
    connection_model        "global" (shared pool) or
                            "per_client" (dedicated per client).
                            Default "global".

### 2. Upstream relays and load balancing

    relays                  Primary upstream Nostr relays (ws/wss URLs).
    cache_relays            Cache relays for faster queries.
    loadbalancer            Remote load-balancer endpoints (http URLs).
                            Relay lists are fetched from them on startup
                            and merged into the relay list.
    log_about_relays        Log verbose details about upstream
                            connections. Default false.
    user_agent              Custom HTTP User-Agent for upstream requests.

### 3. Performance and session tuning

    perMessageDeflate               WebSocket per-message compression.
                                    Default true.
    reconnect_time                  Milliseconds before upstream
                                    reconnect. Default 5000.
    upstream_ratelimit_expiration   Rate-limit expiration window for
                                    upstream errors (ms). Default 10000.
    max_conn_per_ip                 Max connections per IP.
                                    Default 50; -1/Infinity = unlimited.
    max_client_subs                 Max subscriptions per client.
                                    Default -1 (unlimited).
    max_known_events                Max event IDs in dedup cache.
                                    Default 5000.
    wait_eose                       Wait for EOSE before streaming.
                                    Default true.
    pause_on_limit                  Pause subscription streaming on rate
                                    limits. Default false.
    max_eose_score                  Score threshold for EOSE scoring.
                                    Default 0.

### 4. Access control and security

    noscraper           Require client auth (NIP-42). Default false.
    authorized_keys     Pubkeys allowed to use the bouncer (npub/hex).
    allowed_publishers  Pubkeys allowed to publish.
    blocked_publishers  Pubkeys blocked from publishing.
    blocked_hosts       IPs or hostnames blocked at the socket level.
    private_keys        Server private keys (nsec/hex) for NIP-42 auth,
                        keyed by pubkey or host.

### 5. NIP-11 metadata and branding

    server_meta   NIP-11 relay information document. Fields:
                  contact, pubkey, description, name, software,
                  supported_nips, limitation (computed at boot).
    favicon       Path to a custom favicon asset.

Defaults for supported_nips: [1, 2, 9, 11, 12, 15, 16, 20, 22, 33,
40, 42, 50].

## 3.3 Query parameters (per client connection)

    accept=1,2,...    Only forward events with these kinds.
    reject=3,6,7,...  Forward all events except these kinds.
    limit=N           Override the client's REQ limit to N.
    accurate=1        Accurate bouncing mode (more bandwidth).
    save=1            Save mode (less bandwidth).

accept and reject can be combined (comma separated or repeated).

## 3.4 NIP-11 server metadata

Request the relay information document:

    curl -H "Accept: application/nostr+json" http://localhost:8080

Returns JSON: contact, pubkey, description, name, software, version,
supported_nips, and limitation. limitation is computed at boot:

    auth_required     true if loadbalancer or authorized_keys is set.
    max_subscription  max_client_subs, or Infinity if unlimited.

## 3.5 Statistics

The root page and per-relay stats track four counters:

    raw_rx  events received from upstream relays
    rx      events received upstream AND forwarded to clients
    tx      events successfully transmitted to upstream relays
    f       failed transmissions or upstream errors

    _global  totals across all relays
    per-relay counters, keyed by relay URL

---

# 4. Explanation

## 4.1 What a Nostr bouncer does

A Nostr client normally opens one WebSocket connection per relay. A
bouncer sits in between: the client connects once to the bouncer, and
the bouncer maintains connections to many upstream relays on the
client's behalf. The bouncer fans out subscriptions, merges and
deduplicates event streams, filters events by kind, and enforces limits.
The client sees one relay that behaves like many.

## 4.2 Connection models: global vs per_client

Global mode keeps a single pool of upstream connections shared by all
clients (one connection per relay). It is the most efficient: fewer
sockets, less memory, and events are deduplicated once for everyone.
Its weakness is that all clients share fate - a problematic upstream
affects everyone.

Per-client mode gives every client its own set of upstream connections.
Isolation is better (one client cannot disturb another), but it uses
more connections and memory, and each client's dedup caches are
separate.

Choose global for public, high-traffic deployments; choose per_client
for privacy, isolation, or when clients need independent state.

## 4.3 The worker architecture

The bouncer runs heavy WebSocket traffic in a Bun Worker thread
(src/bouncer_worker.ts, created with the `smol: true` option for
low-overhead worker threads). The main thread (src/bouncer.ts) handles
the HTTP server and client sockets, while the worker manages upstream
relay connections, subscriptions, dedup, and per-client state.

Messages flow between the two:

- worker -> main: "toWSClient" (send data to a client), "stat" (stats)
- main -> worker: client events, subscription requests, connection
  lifecycle

Stats are accumulated in the worker and reported back on the main
thread, so the status page stays live without blocking the event loop.

## 4.4 Why use a bouncer at all

- One URL instead of many relays for your client.
- Central place to enforce kind whitelists/blacklists per client
  (?accept / ?reject), REQ limits, and bandwidth modes.
- Bandwidth control: save mode and accurate mode trade fidelity
  against traffic.
- Access control: NIP-42 auth, pubkey whitelists, publisher allow/
  blocklists, and IP blocking all enforced in one place.
- Scale: clients share upstream connections (global mode) or get
  isolated ones (per_client mode) as your use case demands.

---

## Further reading

- NIP-42 (client authentication): https://github.com/nostr-protocol/nips/blob/master/42.md
- NIP-11 (relay information document): https://github.com/nostr-protocol/nips/blob/master/11.md
- The original bostr bouncer this project is based on.
- Upstream relays list: edit `relays` in your config.
