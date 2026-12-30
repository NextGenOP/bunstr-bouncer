// ============================================================================
// Type Definitions
// ============================================================================

export interface HTTPSOptions {
  privKey: string;
  certificate: string;
  ticketKey: string;
  passphrase: string;
  dhParams: string;
}

export interface ServerMeta {
  contact: string;
  pubkey: string;
  description: string;
  name: string;
  software: string;
  supported_nips: number[];
  limitation?: {
    auth_required: boolean;
    max_subscription: number;
  };
  version?: string;
}

export interface Config {
  // --------------------------------------------------------------------------
  // 1. Server & Network Settings
  // --------------------------------------------------------------------------
  /** IP address to bind server */
  address: string;
  /** Port to listen on */
  port: number;
  /** Trust reverse proxy headers (X-Forwarded-For, X-Real-IP, X-Forwarded-Proto, X-Forwarded-Host) */
  trust_proxy: boolean;
  /** Expose the plain-text status page on "/" */
  enable_status_page: boolean;
  /** Log client IP addresses and full request metadata to stdout */
  log_client_ips: boolean;
  /** HTTPS / TLS options */
  https?: HTTPSOptions;
  /** Number of worker cluster threads */
  clusters: number;
  /** Maximum idle sessions */
  idle_sessions: number;

  /** Upstream connection model: "global" (shared pool) or "per_client" (dedicated per client) */
  connection_model: "global" | "per_client";

  // --------------------------------------------------------------------------
  // 2. Upstream Relays & Load Balancing
  // --------------------------------------------------------------------------
  /** Primary upstream Nostr relays */
  relays: string[];
  /** Cache relays for faster queries */
  cache_relays: string[];
  /** Remote load-balancer endpoints */
  loadbalancer: string[];
  /** Allow ws:// and local/private relay URLs returned from remote load balancers */
  allow_local_relays: boolean;
  /** Log verbose details about upstream relay connections */
  log_about_relays: boolean;
  /** Custom HTTP User-Agent for upstream requests */
  user_agent?: string;

  // --------------------------------------------------------------------------
  // 3. Performance & Session Tuning
  // --------------------------------------------------------------------------
  /** Enable WebSocket per-message compression */
  perMessageDeflate: boolean;
  /** Delay in milliseconds before attempting upstream reconnect */
  reconnect_time: number;
  /** Timeout in milliseconds for upstream WebSocket handshakes */
  connect_timeout: number;
  /** Expiration window for rate-limiting upstream errors (ms) */
  upstream_ratelimit_expiration: number;
  /** Maximum incoming connections per IP (Infinity or -1 for unlimited) */
  max_conn_per_ip: number;
  /** Maximum total concurrent clients in per_client mode (-1 for unlimited) */
  max_total_clients: number;
  /** Maximum subscriptions per client session (-1 for unlimited) */
  max_client_subs: number;
  /** Maximum filters allowed in a single REQ message */
  max_filters_per_req: number;
  /** Maximum incoming WebSocket message size in bytes */
  max_payload_bytes: number;
  /** Maximum incoming WebSocket messages per second per client */
  max_messages_per_sec: number;
  /** Maximum event IDs stored in deduplication cache */
  max_known_events: number;
  /** Wait for EOSE signal from upstream before streaming */
  wait_eose: boolean;
  /** Pause subscription streaming on rate limits */
  pause_on_limit: boolean;
  /** Percentage of relays (0-100) that must respond before EOSE is sent. 0 means wait for all relays. */
  max_eose_score: number;
  /** Max events received before sending EOSE early (safety valve when slow relays hold back threshold) */
  eose_event_limit: number;

  // --------------------------------------------------------------------------
  // 4. Access Control & Security
  // --------------------------------------------------------------------------
  /** Require client authentication (disallows unknown scrapers) */
  noscraper: boolean;
  /** Whitelisted public keys (npub / hex) allowed to use the bouncer */
  authorized_keys: string[];
  /** Whitelisted publisher pubkeys allowed to publish through bouncer */
  allowed_publishers: string[];
  /** Blacklisted publisher pubkeys blocked from publishing */
  blocked_publishers: string[];
  /** Blacklisted IP addresses or hostnames */
  blocked_hosts: string[];
  /** Private keys map for server authentication (NIP-42). Prefer BUNSTR_PRIVATE_KEYS env var. */
  private_keys: Record<string, string>;
  /** Upstream relay URLs explicitly allowed to receive NIP-42 AUTH signatures */
  auth_relays: string[];

  // --------------------------------------------------------------------------
  // 5. NIP-11 Metadata & Branding
  // --------------------------------------------------------------------------
  /** Nostr relay information document (NIP-11) */
  server_meta: ServerMeta;
  /** Path to custom favicon asset */
  favicon: string;
}

// ============================================================================
// Config Initialization & Defaults
// ============================================================================

// WARNING: Config files are TypeScript modules loaded with dynamic import(), so
// they execute arbitrary code. Only run config files you wrote or fully trust.
// CLI `start` can inject a custom config file path via process.env.BUNSTR_CONFIG_PATH.
const injectedConfigPath = process.env.BUNSTR_CONFIG_PATH;
const injected = injectedConfigPath ? (await import(injectedConfigPath)).default : undefined;

export const DEFAULT_MAX_KNOWN_EVENTS = 5000;

const defaultConfig: Config = {
  // 1. Server & Network
  address: "127.0.0.1",
  port: process.env.PORT ? parseInt(process.env.PORT, 10) : 8080,
  trust_proxy: false,
  enable_status_page: false,
  log_client_ips: false,
  https: {
    privKey: "",
    certificate: "",
    ticketKey: "",
    passphrase: "",
    dhParams: "",
  },
  clusters: 1,
  idle_sessions: 1,
  connection_model: "global",

  // 2. Upstream Relays & Load Balancing
  relays: [
    "wss://purplepag.es",
    "wss://nostr.bitcoiner.social",
    "wss://relay.snort.social",
    "wss://eden.nostr.land",
    "wss://relay.agilesolutionlabs.com",
    "wss://nos.lol",
  ],
  cache_relays: [],
  loadbalancer: [],
  allow_local_relays: false,
  log_about_relays: false,
  user_agent: "bunstr-bouncer/1.0",

  // 3. Performance & Session Tuning
  perMessageDeflate: true,
  reconnect_time: 5000,
  connect_timeout: 10000,
  upstream_ratelimit_expiration: 10000,
  max_conn_per_ip: 50,
  max_total_clients: 100,
  max_client_subs: 20,
  max_filters_per_req: 10,
  max_payload_bytes: 262144,
  max_messages_per_sec: 30,
  max_known_events: 5000,
  wait_eose: true,
  pause_on_limit: false,
  max_eose_score: 0,
  eose_event_limit: 500,

  // 4. Access Control & Security
  noscraper: false,
  authorized_keys: [],
  allowed_publishers: [],
  blocked_publishers: [],
  blocked_hosts: [],
  private_keys: {},
  auth_relays: [],

  // 5. NIP-11 Metadata & Branding
  server_meta: {
    contact: "unset",
    pubkey: "0000000000000000000000000000000000000000000000000000000000000000",
    description: "A fast Nostr bouncer written in Bun.",
    name: "bunstr",
    software: "git+https://github.com/NextGenOP/bunstr-bouncer",
    supported_nips: [1, 2, 9, 11, 12, 15, 16, 20, 22, 33, 40, 42, 50],
  },
  favicon: "",
};

export function parsePrivateKeysEnv(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("BUNSTR_PRIVATE_KEYS must be a JSON object");
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        result[k] = v;
      }
    }
    return result;
  } catch (err) {
    console.error("Invalid BUNSTR_PRIVATE_KEYS environment variable:", err);
    return {};
  }
}

export function computeLimitation(cfg: Config): NonNullable<ServerMeta["limitation"]> {
  return {
    auth_required: Boolean(
      cfg.noscraper ||
        cfg.loadbalancer?.length ||
        cfg.authorized_keys?.length ||
        Object.keys(cfg.private_keys || {}).length,
    ),
    max_subscription: cfg.max_client_subs > 0 ? cfg.max_client_subs : Infinity,
  };
}

export function mergeConfig(userConfig?: Partial<Config>, envPrivateKeys?: string): Config {
  const envKeys = parsePrivateKeysEnv(envPrivateKeys);
  const baseHttps: HTTPSOptions = {
    privKey: "",
    certificate: "",
    ticketKey: "",
    passphrase: "",
    dhParams: "",
    ...defaultConfig.https,
  };
  const merged: Config = {
    ...defaultConfig,
    ...userConfig,
    https: userConfig?.https ? { ...baseHttps, ...userConfig.https } : baseHttps,
    server_meta: {
      ...defaultConfig.server_meta,
      ...userConfig?.server_meta,
    },
    private_keys: {
      ...defaultConfig.private_keys,
      ...userConfig?.private_keys,
      ...envKeys,
    },
  };
  const effectiveMaxKnownEvents =
    merged.max_known_events > 0 ? merged.max_known_events : DEFAULT_MAX_KNOWN_EVENTS;
  if (merged.eose_event_limit > effectiveMaxKnownEvents) {
    console.warn(
      `eose_event_limit (${merged.eose_event_limit}) exceeds the event cache size (${effectiveMaxKnownEvents}); clamping to ${effectiveMaxKnownEvents}`,
    );
    merged.eose_event_limit = effectiveMaxKnownEvents;
  }
  merged.server_meta.limitation = computeLimitation(merged);
  return merged;
}

const config: Config = mergeConfig(injected, process.env.BUNSTR_PRIVATE_KEYS);

export { defaultConfig };
export default config;
