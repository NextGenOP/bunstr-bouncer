import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";

import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools";
import { computeLimitation, defaultConfig, mergeConfig, parsePrivateKeysEnv } from "./config";
import type { WSData } from "./types";
import { auth } from "./util/auth";
import {
  checkMessageRateLimit,
  fetchLoadBalancerRelays,
  getClientIP,
  getServerAddr,
  isPlainObject,
  isPrivateOrLocalHost,
  isRelayAllowedForAuth,
  isValidLoadBalancerRelayUrl,
  parseKindQueryParam,
  parseLimitQueryParam,
} from "./util/security";

function makeMockWs(host = "bouncer.example.com:8080") {
  const sent: string[] = [];
  const ws = {
    data: { query: {}, host, ip: "127.0.0.1" },
    remoteAddress: "127.0.0.1",
    send(msg: string) {
      sent.push(msg);
    },
  } as unknown as ServerWebSocket<WSData>;
  return { ws, sent };
}

function makeAuthEvent(
  secretKey: Uint8Array,
  challenge: string,
  relay: string,
  overrides?: { created_at?: number; kind?: number; extraTags?: string[][] },
) {
  return finalizeEvent(
    {
      kind: overrides?.kind ?? 22242,
      created_at: overrides?.created_at ?? Math.floor(Date.now() / 1000),
      tags: [["relay", relay], ["challenge", challenge], ...(overrides?.extraTags ?? [])],
      content: "",
    },
    secretKey,
  );
}

describe("config defaults, merging, env secrets, and NIP-11", () => {
  test("uses safe defaults", () => {
    expect(defaultConfig.address).toBe("127.0.0.1");
    expect(defaultConfig.trust_proxy).toBe(false);
    expect(defaultConfig.enable_status_page).toBe(false);
    expect(defaultConfig.log_client_ips).toBe(false);
    expect(defaultConfig.auth_relays).toEqual([]);
    expect(defaultConfig.allow_local_relays).toBe(false);
    expect(defaultConfig.max_client_subs).toBe(20);
    expect(defaultConfig.max_filters_per_req).toBe(10);
    expect(defaultConfig.max_payload_bytes).toBe(262144);
    expect(defaultConfig.max_messages_per_sec).toBe(30);
    expect(defaultConfig.max_total_clients).toBe(100);
  });

  test("merges partial user configs over safe defaults", () => {
    const merged = mergeConfig({ port: 9090, noscraper: true });
    expect(merged.port).toBe(9090);
    expect(merged.address).toBe("127.0.0.1");
    expect(merged.trust_proxy).toBe(false);
    expect(merged.server_meta.limitation?.auth_required).toBe(true);
    expect(merged.server_meta.limitation?.max_subscription).toBe(20);
  });

  test("reads BUNSTR_PRIVATE_KEYS JSON env var and merges into private_keys", () => {
    const envKeys = parsePrivateKeysEnv('{"pubkey1":"nsec_from_env"}');
    expect(envKeys).toEqual({ pubkey1: "nsec_from_env" });

    const merged = mergeConfig(
      { private_keys: { pubkey2: "hex2" } },
      '{"pubkey1":"nsec_from_env"}',
    );
    expect(merged.private_keys).toEqual({ pubkey2: "hex2", pubkey1: "nsec_from_env" });
    expect(merged.server_meta.limitation?.auth_required).toBe(true);
  });

  test("ignores invalid BUNSTR_PRIVATE_KEYS JSON safely", () => {
    expect(parsePrivateKeysEnv("not-json")).toEqual({});
    expect(parsePrivateKeysEnv('["array"]')).toEqual({});
  });

  test("computeLimitation reports Infinity for max_client_subs <= 0", () => {
    const cfg = mergeConfig({ max_client_subs: -1, noscraper: false });
    expect(computeLimitation(cfg).max_subscription).toBe(Infinity);
  });

  test("clamps eose_event_limit to the dedup cache size", () => {
    const cfg = mergeConfig({ max_known_events: 100, eose_event_limit: 500 });
    expect(cfg.eose_event_limit).toBe(100);
  });

  test("clamps eose_event_limit using the fallback cache size when max_known_events <= 0", () => {
    const cfg = mergeConfig({ max_known_events: 0, eose_event_limit: 6000 });
    expect(cfg.eose_event_limit).toBe(5000);
  });
});

describe("NIP-42 auth()", () => {
  test("noscraper + authorized_keys still enforces whitelist", () => {
    const ownerSk = generateSecretKey();
    const ownerPk = getPublicKey(ownerSk);
    const strangerSk = generateSecretKey();

    const { ws, sent } = makeMockWs("bouncer.example.com");
    const strangerEvent = makeAuthEvent(strangerSk, "chal-1", "wss://bouncer.example.com");
    expect(
      auth("chal-1", strangerEvent, ws, {
        authorizedKeys: [ownerPk],
        privateKeys: {},
        noscraper: true,
      }),
    ).toBe(false);
    expect(JSON.parse(sent[0])[2]).toBe(false);

    const ownerEvent = makeAuthEvent(ownerSk, "chal-1", "wss://bouncer.example.com");
    expect(
      auth("chal-1", ownerEvent, ws, {
        authorizedKeys: [ownerPk],
        privateKeys: {},
        noscraper: true,
      }),
    ).toBe(true);
  });

  test("noscraper alone allows any valid Nostr key", () => {
    const sk = generateSecretKey();
    const { ws } = makeMockWs("bouncer.example.com");
    const event = makeAuthEvent(sk, "chal-2", "wss://bouncer.example.com");
    expect(
      auth("chal-2", event, ws, {
        authorizedKeys: [],
        privateKeys: {},
        noscraper: true,
      }),
    ).toBe(true);
  });

  test("rejects spoofed relay URL using query param substring", () => {
    const sk = generateSecretKey();
    const { ws } = makeMockWs("bouncer.example.com");
    const spoofed = makeAuthEvent(sk, "chal-3", "wss://evil.example/?x=bouncer.example.com");
    expect(
      auth("chal-3", spoofed, ws, { authorizedKeys: [], privateKeys: {}, noscraper: true }),
    ).toBe(false);
  });

  test("fails closed when Host header is empty", () => {
    const sk = generateSecretKey();
    const { ws } = makeMockWs("");
    const event = makeAuthEvent(sk, "chal-4", "wss://anything.example");
    expect(
      auth("chal-4", event, ws, { authorizedKeys: [], privateKeys: {}, noscraper: true }),
    ).toBe(false);
  });

  test("rejects stale and far-future created_at timestamps", () => {
    const sk = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const { ws } = makeMockWs("bouncer.example.com");

    const oldEv = makeAuthEvent(sk, "chal-5", "wss://bouncer.example.com", {
      created_at: now - 601,
    });
    expect(
      auth("chal-5", oldEv, ws, {
        authorizedKeys: [],
        privateKeys: {},
        noscraper: true,
        nowSec: now,
      }),
    ).toBe(false);

    const futureEv = makeAuthEvent(sk, "chal-5", "wss://bouncer.example.com", {
      created_at: now + 601,
    });
    expect(
      auth("chal-5", futureEv, ws, {
        authorizedKeys: [],
        privateKeys: {},
        noscraper: true,
        nowSec: now,
      }),
    ).toBe(false);
  });

  test("rejects duplicate relay or challenge tags", () => {
    const sk = generateSecretKey();
    const { ws } = makeMockWs("bouncer.example.com");
    const event = makeAuthEvent(sk, "chal-6", "wss://bouncer.example.com", {
      extraTags: [["challenge", "chal-6"]],
    });
    expect(
      auth("chal-6", event, ws, { authorizedKeys: [], privateKeys: {}, noscraper: true }),
    ).toBe(false);
  });

  test("rejects mismatched port when Host header specifies a port", () => {
    const sk = generateSecretKey();
    const { ws } = makeMockWs("localhost:8080");
    const wrongPort = makeAuthEvent(sk, "chal-7", "ws://localhost:9999");
    expect(
      auth("chal-7", wrongPort, ws, { authorizedKeys: [], privateKeys: {}, noscraper: true }),
    ).toBe(false);

    const rightPort = makeAuthEvent(sk, "chal-7", "ws://localhost:8080");
    expect(
      auth("chal-7", rightPort, ws, { authorizedKeys: [], privateKeys: {}, noscraper: true }),
    ).toBe(true);
  });
});

describe("proxy headers & IP spoofing protection", () => {
  test("ignores forwarded headers when trustProxy is false", () => {
    const req = new Request("http://example.com/", {
      headers: {
        "x-forwarded-for": "1.2.3.4",
        "x-real-ip": "5.6.7.8",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example",
        host: "real.example:8080",
      },
    });
    expect(getClientIP(req, "9.9.9.9", false)).toBe("9.9.9.9");
    expect(getServerAddr(req, new URL(req.url), false)).toBe("ws://real.example:8080");
  });

  test("uses trimmed forwarded headers when trustProxy is true", () => {
    const req = new Request("http://internal:8080/", {
      headers: {
        "x-forwarded-for": " 203.0.113.10 , 10.0.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "public.example",
      },
    });
    expect(getClientIP(req, "127.0.0.1", true)).toBe("203.0.113.10");
    expect(getServerAddr(req, new URL(req.url), true)).toBe("wss://public.example");
  });
});

describe("load balancer & SSRF protection", () => {
  test("detects local and private hosts", () => {
    expect(isPrivateOrLocalHost("localhost")).toBe(true);
    expect(isPrivateOrLocalHost("sub.localhost")).toBe(true);
    expect(isPrivateOrLocalHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLocalHost("10.0.0.5")).toBe(true);
    expect(isPrivateOrLocalHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrLocalHost("192.168.1.10")).toBe(true);
    expect(isPrivateOrLocalHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrLocalHost("::1")).toBe(true);
    expect(isPrivateOrLocalHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isPrivateOrLocalHost("relay.damus.io")).toBe(false);
    expect(isPrivateOrLocalHost("1.1.1.1")).toBe(false);
  });

  test("validates relay URLs according to allowLocal", () => {
    expect(isValidLoadBalancerRelayUrl("wss://relay.damus.io", false)).toBe(true);
    expect(isValidLoadBalancerRelayUrl("ws://relay.damus.io", false)).toBe(false);
    expect(isValidLoadBalancerRelayUrl("wss://127.0.0.1:8080", false)).toBe(false);
    expect(isValidLoadBalancerRelayUrl("ws://127.0.0.1:8080", true)).toBe(true);
    expect(isValidLoadBalancerRelayUrl("http://relay.damus.io", true)).toBe(false);
  });

  test("remote load balancer blocks ws:// and local relays, caps count", async () => {
    const body = [
      "- wss://relay.one.example",
      "- ws://relay.two.example",
      "- wss://127.0.0.1:6379",
      "- wss://relay.three.example",
      "- wss://relay.four.example",
    ].join("\n");

    const relays = await fetchLoadBalancerRelays(["https://lb.public.example/relays"], {
      userAgent: "test",
      allowLocalRelays: false,
      maxRelays: 2,
      fetchFn: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch,
    });
    expect(relays).toEqual(["wss://relay.one.example", "wss://relay.three.example"]);
  });

  test("local load balancer allows ws:// and local relays", async () => {
    const body = "- ws://127.0.0.1:7777\n- ws://localhost:8888\n";
    const relays = await fetchLoadBalancerRelays(["http://127.0.0.1:3000/relays"], {
      userAgent: "test",
      allowLocalRelays: false,
      fetchFn: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch,
    });
    expect(relays).toEqual(["ws://127.0.0.1:7777", "ws://localhost:8888"]);
  });

  test("rejects oversized load balancer responses", async () => {
    const huge = "- wss://a.example\n".repeat(1000);
    const relays = await fetchLoadBalancerRelays(["https://lb.public.example/big"], {
      userAgent: "test",
      allowLocalRelays: false,
      maxBytes: 100,
      fetchFn: (async () => new Response(huge, { status: 200 })) as unknown as typeof fetch,
    });
    expect(relays).toEqual([]);
  });
});

describe("upstream auth relay allowlist", () => {
  test("blocks relays not explicitly listed in auth_relays", () => {
    expect(isRelayAllowedForAuth("wss://private.example", [])).toBe(false);
    expect(isRelayAllowedForAuth("wss://other.example", ["wss://private.example"])).toBe(false);
    expect(isRelayAllowedForAuth("wss://PRIVATE.example/", ["wss://private.example"])).toBe(true);
  });
});

describe("rate limiting, input parsing, Map safety, and verifyEvent", () => {
  test("rate limiter throttles then disconnects after 3s sustained spam", () => {
    const state = { windowStart: 1000, count: 0, rateLimitedSince: null };
    expect(checkMessageRateLimit(state, 2, 1000)).toEqual({
      allowed: true,
      shouldDisconnect: false,
    });
    expect(checkMessageRateLimit(state, 2, 1100)).toEqual({
      allowed: true,
      shouldDisconnect: false,
    });
    expect(checkMessageRateLimit(state, 2, 1200)).toEqual({
      allowed: false,
      shouldDisconnect: false,
    });
    // Keep exceeding limit across subsequent 1-second windows for 3s
    for (const base of [2000, 3000]) {
      checkMessageRateLimit(state, 2, base);
      checkMessageRateLimit(state, 2, base + 10);
      expect(checkMessageRateLimit(state, 2, base + 20)).toEqual({
        allowed: false,
        shouldDisconnect: false,
      });
    }
    checkMessageRateLimit(state, 2, 4200);
    checkMessageRateLimit(state, 2, 4210);
    expect(checkMessageRateLimit(state, 2, 4220)).toEqual({
      allowed: false,
      shouldDisconnect: true,
    });
  });

  test("rate limiter forgives after a clean window", () => {
    const state = { windowStart: 1000, count: 0, rateLimitedSince: null };
    checkMessageRateLimit(state, 1, 1000);
    expect(checkMessageRateLimit(state, 1, 1100)).toEqual({
      allowed: false,
      shouldDisconnect: false,
    });
    // One clean window (1 message)
    expect(checkMessageRateLimit(state, 1, 2000)).toEqual({
      allowed: true,
      shouldDisconnect: false,
    });
    // Next window bursts again — should throttle, NOT immediately disconnect
    checkMessageRateLimit(state, 1, 5000);
    expect(checkMessageRateLimit(state, 1, 5100)).toEqual({
      allowed: false,
      shouldDisconnect: false,
    });
  });

  test("parseKindQueryParam and parseLimitQueryParam drop NaN and invalid items", () => {
    expect(parseKindQueryParam(["0,1", "abc", "-3", "7"])).toEqual([0, 1, 7]);
    expect(parseKindQueryParam("bad")).toBeUndefined();
    expect(parseLimitQueryParam("50")).toBe(50);
    expect(parseLimitQueryParam("0")).toBeUndefined();
    expect(parseLimitQueryParam("abc")).toBeUndefined();
  });

  test("isPlainObject rejects null and arrays", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject("str")).toBe(false);
  });

  test("Map safely stores prototype property names as subIds", () => {
    const subs = new Map<string, string>();
    for (const tricky of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(subs.has(tricky)).toBe(false);
      subs.set(tricky, "faked-id");
      expect(subs.get(tricky)).toBe("faked-id");
      subs.delete(tricky);
      expect(subs.has(tricky)).toBe(false);
    }
  });

  test("verifyEvent rejects tampered event content after JSON round-trip", () => {
    const sk = generateSecretKey();
    const real = finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "hello" },
      sk,
    );
    expect(verifyEvent(JSON.parse(JSON.stringify(real)))).toBe(true);
    const tampered = JSON.parse(JSON.stringify({ ...real, content: "forged" }));
    expect(verifyEvent(tampered)).toBe(false);
  });
});
