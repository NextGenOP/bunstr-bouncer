const WS_URL_REGEX = /(?:^- )(wss?:\/\/[^\s]+)/gm;

const DEFAULT_LB_TIMEOUT_MS = 5000;
const DEFAULT_LB_MAX_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_LB_MAX_RELAYS = 50;

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isPrivateIPv4Octets(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (host === "localhost" || host.endsWith(".localhost") || host === "ip6-localhost") {
    return true;
  }

  // Standard dotted-decimal IPv4
  const ipv4 = parseIPv4(host);
  if (ipv4) return isPrivateIPv4Octets(ipv4);

  // IPv6 loopback / unspecified / ULA / link-local / IPv4-mapped IPv6
  if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host.startsWith("fc") || host.startsWith("fd")) return true; // fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // fe80::/10

  // IPv4-mapped IPv6 in dotted form (e.g. ::ffff:127.0.0.1) or hex form (e.g. ::ffff:7f00:1)
  if (host.startsWith("::ffff:")) {
    const rest = host.slice(7);
    const mappedV4 = parseIPv4(rest);
    if (mappedV4) return isPrivateIPv4Octets(mappedV4);
    const hexParts = rest.split(":");
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      return isPrivateIPv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    return true;
  }

  return false;
}

export function isValidLoadBalancerRelayUrl(relayUrl: string, allowLocal: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(relayUrl);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) return false;

  if (allowLocal) {
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") return false;
    return true;
  }

  if (parsed.protocol !== "wss:") return false;
  if (isPrivateOrLocalHost(parsed.hostname)) return false;
  return true;
}

async function readResponseTextLimited(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength) {
    const len = Number.parseInt(contentLength, 10);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new Error(`Load balancer response too large (${len} bytes > ${maxBytes})`);
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Load balancer response exceeded ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Load balancer response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

export interface FetchLoadBalancerOptions {
  userAgent: string;
  allowLocalRelays: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRelays?: number;
  fetchFn?: typeof fetch;
}

export async function fetchLoadBalancerRelays(
  lbUrls: string[],
  opts: FetchLoadBalancerOptions,
): Promise<string[]> {
  if (!lbUrls.length) return [];

  const timeoutMs = opts.timeoutMs ?? DEFAULT_LB_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_LB_MAX_BYTES;
  const maxRelays = opts.maxRelays ?? DEFAULT_LB_MAX_RELAYS;
  const fetchFn = opts.fetchFn ?? fetch;

  const relayList = new Set<string>();

  for (const lbUrl of lbUrls) {
    if (relayList.size >= maxRelays) break;

    let httpUrl: URL;
    try {
      httpUrl = new URL(lbUrl.replace(/^ws/i, "http"));
    } catch {
      console.error(`Invalid load balancer URL: ${lbUrl}`);
      continue;
    }

    if (httpUrl.protocol !== "http:" && httpUrl.protocol !== "https:") {
      console.error(`Unsupported load balancer protocol: ${lbUrl}`);
      continue;
    }

    // Allow ws:// and local relay targets only when explicitly enabled or when
    // the configured load balancer itself lives on a local/private host.
    const lbIsLocal = isPrivateOrLocalHost(httpUrl.hostname);
    const allowLocal = opts.allowLocalRelays || lbIsLocal;

    try {
      const res = await fetchFn(httpUrl.toString(), {
        headers: {
          "User-Agent": opts.userAgent || "bunstr-bouncer/1.0",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        console.error(`Load balancer ${lbUrl} returned HTTP ${res.status}`);
        continue;
      }

      const resText = await readResponseTextLimited(res, maxBytes);
      const matches = [...resText.matchAll(WS_URL_REGEX)];
      for (const m of matches) {
        if (relayList.size >= maxRelays) break;
        const candidate = m[1];
        if (isValidLoadBalancerRelayUrl(candidate, allowLocal)) {
          relayList.add(candidate);
        } else {
          console.warn(`Rejected unsafe relay URL from load balancer ${lbUrl}: ${candidate}`);
        }
      }
    } catch (err) {
      console.error(`Error fetching relays from ${lbUrl}: ${err}`);
    }
  }

  return Array.from(relayList);
}

export function getClientIP(req: Request, remoteIP: string, trustProxy: boolean): string {
  if (!trustProxy) return remoteIP;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return remoteIP;
}

export function getServerAddr(req: Request, url: URL, trustProxy: boolean): string {
  const hostHeader =
    (trustProxy ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : undefined) ||
    req.headers.get("host")?.trim() ||
    url.host;

  const protoHeader = trustProxy
    ? req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim()
    : undefined;
  const scheme = protoHeader
    ? protoHeader.replace(/^http/i, "ws").toLowerCase()
    : url.protocol.replace(/^http/i, "ws").slice(0, -1).toLowerCase();

  return `${scheme}://${hostHeader}`;
}

export function normalizeRelayUrl(relayUrl: string): string | null {
  try {
    const parsed = new URL(relayUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

export function isRelayAllowedForAuth(relayUrl: string, authRelays: string[]): boolean {
  if (!authRelays.length) return false;
  const normalizedTarget = normalizeRelayUrl(relayUrl);
  if (!normalizedTarget) return false;
  for (const allowed of authRelays) {
    if (normalizeRelayUrl(allowed) === normalizedTarget) return true;
  }
  return false;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface RateLimitState {
  windowStart: number;
  count: number;
  windowExceeded?: boolean;
  rateLimitedSince: number | null;
}

export interface RateLimitResult {
  allowed: boolean;
  shouldDisconnect: boolean;
}

export function checkMessageRateLimit(
  state: RateLimitState,
  maxPerSec: number,
  nowMs: number,
  disconnectAfterMs = 3000,
): RateLimitResult {
  if (maxPerSec <= 0) return { allowed: true, shouldDisconnect: false };

  if (nowMs - state.windowStart >= 1000) {
    // Only forgive sustained spam after a full window stayed within the limit.
    if (!state.windowExceeded) {
      state.rateLimitedSince = null;
    }
    state.windowStart = nowMs;
    state.count = 0;
    state.windowExceeded = false;
  }

  state.count += 1;

  if (state.count <= maxPerSec) {
    return { allowed: true, shouldDisconnect: false };
  }

  state.windowExceeded = true;

  if (state.rateLimitedSince === null) {
    state.rateLimitedSince = nowMs;
    return { allowed: false, shouldDisconnect: false };
  }

  if (nowMs - state.rateLimitedSince >= disconnectAfterMs) {
    return { allowed: false, shouldDisconnect: true };
  }

  return { allowed: false, shouldDisconnect: false };
}

export function parseKindQueryParam(query: string | string[] | undefined): number[] | undefined {
  if (query === undefined) return undefined;
  const rawItems = Array.isArray(query) ? query : [query];
  const kinds: number[] = [];
  for (const raw of rawItems) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!/^\d+$/.test(trimmed)) continue;
      kinds.push(Number.parseInt(trimmed, 10));
    }
  }
  return kinds.length ? kinds : undefined;
}

export function parseLimitQueryParam(query: string | string[] | undefined): number | undefined {
  const last = typeof query === "string" ? query : query?.[query.length - 1];
  if (!last) return undefined;
  const trimmed = last.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number.parseInt(trimmed, 10);
  return value > 0 ? value : undefined;
}
