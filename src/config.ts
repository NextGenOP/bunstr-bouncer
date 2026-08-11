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
  /** Expiration window for rate-limiting upstream errors (ms) */
  upstream_ratelimit_expiration: number;
  /** Maximum incoming connections per IP (Infinity or -1 for unlimited) */
  max_conn_per_ip: number;
  /** Maximum subscriptions per client session (-1 for unlimited) */
  max_client_subs: number;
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
  /** Private keys map for server authentication (NIP-42) */
  private_keys: Record<string, string>;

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

// CLI `start` can inject a custom config file path via process.env.BUNSTR_CONFIG_PATH.
const injectedConfigPath = process.env.BUNSTR_CONFIG_PATH;
const injected = injectedConfigPath ? (await import(injectedConfigPath)).default : undefined;

const defaultConfig: Config = {
  // 1. Server & Network
  address: "0.0.0.0",
  port: process.env.PORT ? parseInt(process.env.PORT, 10) : 8080,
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
    "wss://relay.mostr.pub",
    "wss://purplepag.es",
    "wss://nostr.bitcoiner.social",
    "wss://no.str.cr",
    "wss://cfrelay.haorendashutest.workers.dev",
    "wss://relay.agilesolutionlabs.com",
    "wss://nos.lol",
    "wss://relay.damus.io",
    "wss://relay.snort.social",
    "wss://eden.nostr.land",
    "wss://nostr.oxtr.dev",
    "wss://nostr.mom",
    "wss://relay.nostr.wirednet.jp",
    "wss://search.nos.today",
    "wss://search.nostrarchives.com",
    "wss://relay.nostr.band",
  ],
  cache_relays: [],
  loadbalancer: [],
  log_about_relays: false,
  user_agent: "bunstr-bouncer/1.0",

  // 3. Performance & Session Tuning
  perMessageDeflate: true,
  reconnect_time: 5000,
  upstream_ratelimit_expiration: 10000,
  max_conn_per_ip: 50,
  max_client_subs: -1,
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

const config: Config = injected ?? defaultConfig;

// Compute dynamic NIP-11 server limitation values
config.server_meta.limitation = {
  auth_required: Boolean(config.loadbalancer?.length || config.authorized_keys?.length),
  max_subscription: config.max_client_subs || Infinity,
};

export { defaultConfig };
export default config;
