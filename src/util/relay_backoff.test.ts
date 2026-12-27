import { describe, expect, test } from "bun:test";

import { defaultConfig } from "../config";
import {
  computeNextRetryDelay,
  extractErrorMessage,
  formatDelay,
  getOrCreateBackoffState,
  isPermanentHandshakeError,
  isReconnectPending,
  MAX_RECONNECT_DELAY_MS,
  type RelayBackoffState,
  resetBackoffState,
  shouldLogRelayError,
} from "./relay_backoff";

describe("config relay & timeout defaults", () => {
  test("sets connect_timeout to 10000ms and excludes known broken default relays", () => {
    expect(defaultConfig.connect_timeout).toBe(10000);
    expect(defaultConfig.relays).toEqual([
      "wss://purplepag.es",
      "wss://nostr.bitcoiner.social",
      "wss://relay.snort.social",
      "wss://eden.nostr.land",
      "wss://relay.agilesolutionlabs.com",
      "wss://nos.lol",
    ]);
  });
});

describe("extractErrorMessage", () => {
  test("extracts concise message from ErrorEvent-shaped objects and Errors", () => {
    expect(
      extractErrorMessage({
        type: "error",
        message:
          "WebSocket connection to 'wss://relay.mostr.pub/' failed: Expected 101 status code: 301",
      }),
    ).toBe(
      "WebSocket connection to 'wss://relay.mostr.pub/' failed: Expected 101 status code: 301",
    );
    expect(extractErrorMessage(new Error("boom"))).toBe("boom");
    expect(extractErrorMessage("raw message")).toBe("raw message");
  });
});

describe("isPermanentHandshakeError", () => {
  test("classifies 3xx/404/410 HTTP upgrades and TLS/URL errors as permanent", () => {
    expect(
      isPermanentHandshakeError(
        "WebSocket connection to 'wss://relay.mostr.pub/' failed: Expected 101 status code: 301",
      ),
    ).toBe(true);
    expect(
      isPermanentHandshakeError("WebSocket connection failed: Expected 101 status code: 404"),
    ).toBe(true);
    expect(
      isPermanentHandshakeError(
        "TLS handshake failed: error:10000438:SSL routines:OPENSSL_internal:TLSV1_ALERT_INTERNAL_ERROR",
      ),
    ).toBe(true);
    expect(isPermanentHandshakeError("Invalid URL: bad://relay")).toBe(true);
  });

  test("treats 503, timeouts, and generic network errors as transient", () => {
    expect(
      isPermanentHandshakeError(
        "WebSocket connection to 'wss://relay.damus.io/' failed: Expected 101 status code: 503",
      ),
    ).toBe(false);
    expect(isPermanentHandshakeError("Connection timed out after 10000ms")).toBe(false);
    expect(isPermanentHandshakeError("ECONNREFUSED")).toBe(false);
  });
});

describe("computeNextRetryDelay & persistent backoff state", () => {
  test("doubles backoff with ±20% jitter up to 1h cap and persists across reconnects", () => {
    const map = new Map<string, RelayBackoffState>();
    const url = "wss://relay.damus.io";

    const s1 = getOrCreateBackoffState(map, url, 5000);
    const r1 = computeNextRetryDelay(s1.retryDelay, 5000, false, () => 0.5); // 0% jitter
    expect(r1.scheduledDelay).toBe(5000);
    expect(r1.nextDelay).toBe(10000);
    s1.retryDelay = r1.nextDelay;

    const s2 = getOrCreateBackoffState(map, url, 5000);
    const r2 = computeNextRetryDelay(s2.retryDelay, 5000, false, () => 0); // -20% jitter
    expect(r2.scheduledDelay).toBe(8000);
    expect(r2.nextDelay).toBe(20000);
    s2.retryDelay = r2.nextDelay;

    const rMax = computeNextRetryDelay(MAX_RECONNECT_DELAY_MS, 5000, false, () => 1); // +20% clamped
    expect(rMax.scheduledDelay).toBe(MAX_RECONNECT_DELAY_MS);
    expect(rMax.nextDelay).toBe(MAX_RECONNECT_DELAY_MS);
  });

  test("jumps straight to 1h cooldown for permanent failures and resets on open", () => {
    const map = new Map<string, RelayBackoffState>();
    const url = "wss://relay.mostr.pub";
    const state = getOrCreateBackoffState(map, url, 5000);

    const rPerm = computeNextRetryDelay(state.retryDelay, 5000, true, () => 0.5);
    expect(rPerm.scheduledDelay).toBe(MAX_RECONNECT_DELAY_MS);
    expect(rPerm.nextDelay).toBe(MAX_RECONNECT_DELAY_MS);

    state.retryDelay = rPerm.nextDelay;
    state.inErrorState = true;
    state.lastError = "Expected 101 status code: 301";
    state.nextAttemptAt = Date.now() + 60000;
    expect(isReconnectPending(map, url)).toBe(true);

    resetBackoffState(map, url, 5000);
    expect(state.retryDelay).toBe(5000);
    expect(state.inErrorState).toBe(false);
    expect(state.lastError).toBeUndefined();
    expect(isReconnectPending(map, url)).toBe(false);
  });
});

describe("shouldLogRelayError & formatDelay", () => {
  test("throttles identical repeated errors when log_about_relays is false", () => {
    const state: RelayBackoffState = {
      retryDelay: 5000,
      inErrorState: false,
      nextAttemptAt: 0,
    };

    expect(shouldLogRelayError(false, state, "503")).toBe(true);
    state.inErrorState = true;
    state.lastError = "503";

    expect(shouldLogRelayError(false, state, "503")).toBe(false);
    expect(shouldLogRelayError(false, state, "Connection timed out")).toBe(true);
    expect(shouldLogRelayError(true, state, "503")).toBe(true);
  });

  test("formats delays cleanly", () => {
    expect(formatDelay(5000)).toBe("5s");
    expect(formatDelay(4800)).toBe("4.8s");
    expect(formatDelay(3600000)).toBe("60m");
  });
});
