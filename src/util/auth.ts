import { timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";

import type { Event } from "nostr-tools";
import { validateEvent, verifyEvent } from "nostr-tools";
import config from "../config";
import type { WSData } from "../types";
import { decodenpubKeysFromArray, decodenpubKeysFromRecord } from "./decodeKeys";

const AUTH_TIME_WINDOW_SEC = 600; // ±10 minutes
const defaultAuthorizedKeys = decodenpubKeysFromArray(config.authorized_keys);
const defaultPrivateKeys = decodenpubKeysFromRecord(config.private_keys);

export interface AuthOptions {
  authorizedKeys?: string[];
  privateKeys?: Record<string, string>;
  noscraper?: boolean;
  nowSec?: number;
}

function getSingleTagValue(tags: string[][], name: string): string | null {
  const values: string[] = [];
  for (const tag of tags) {
    if (Array.isArray(tag) && tag[0] === name) {
      if (typeof tag[1] !== "string") return null;
      values.push(tag[1]);
    }
  }
  if (values.length !== 1) return null;
  return values[0];
}

function matchesExpectedRelayHost(relayTag: string, expectedHost: string | undefined): boolean {
  if (!expectedHost?.trim()) return false;

  let parsedRelay: URL;
  try {
    parsedRelay = new URL(relayTag);
  } catch {
    return false;
  }

  if (parsedRelay.protocol !== "ws:" && parsedRelay.protocol !== "wss:") return false;

  let parsedExpected: URL;
  try {
    parsedExpected = new URL(`ws://${expectedHost.trim()}`);
  } catch {
    return false;
  }

  if (parsedRelay.hostname.toLowerCase() !== parsedExpected.hostname.toLowerCase()) {
    return false;
  }

  // If the expected Host header includes an explicit port, require that port to match too.
  if (parsedExpected.port && parsedRelay.port !== parsedExpected.port) {
    return false;
  }

  return true;
}

function safeEqualString(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Authenticates the incoming request.
 * @param {string} authKey - The authentication challenge key.
 * @param {Event} data - The NIP-42 AUTH event received from the client.
 * @param {ServerWebSocket<WSData>} ws - The ServerWebSocket object.
 * @param {AuthOptions} options - Optional overrides for testing.
 * @returns {boolean} Returns true if authentication succeeds, otherwise false.
 */
export function auth(
  authKey: string,
  data: Event,
  ws: ServerWebSocket<WSData>,
  options?: AuthOptions,
): boolean {
  try {
    const authorizedKeys = options?.authorizedKeys
      ? decodenpubKeysFromArray(options.authorizedKeys)
      : defaultAuthorizedKeys;
    const privateKeys = options?.privateKeys
      ? decodenpubKeysFromRecord(options.privateKeys)
      : defaultPrivateKeys;
    const noscraper = options?.noscraper ?? config.noscraper;
    const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);

    const hasAllowlist = authorizedKeys.length > 0 || Object.keys(privateKeys).length > 0;
    if (!hasAllowlist && !noscraper) return false;

    // Validate and verify event data
    if (!validateEvent(data) || !verifyEvent(data)) {
      throw new Error("Invalid challenge response.");
    }

    // Check if data.kind is 22242
    if (data.kind !== 22242) {
      throw new Error("Not kind 22242.");
    }

    // Reject stale or far-future AUTH events
    if (Math.abs(nowSec - data.created_at) > AUTH_TIME_WINDOW_SEC) {
      throw new Error("Expired or future AUTH event.");
    }

    // Check allowlist strictly when configured, even if noscraper is also true.
    if (
      hasAllowlist &&
      !authorizedKeys.includes(data.pubkey) &&
      !Object.hasOwn(privateKeys, data.pubkey)
    ) {
      throw new Error("Unauthorized.");
    }

    // Require exactly one relay tag and one challenge tag
    const relayTag = getSingleTagValue(data.tags, "relay");
    if (!relayTag || !matchesExpectedRelayHost(relayTag, ws.data?.host)) {
      throw new Error("Unmatched relay url.");
    }

    const challengeTag = getSingleTagValue(data.tags, "challenge");
    if (!challengeTag || !safeEqualString(challengeTag, authKey)) {
      throw new Error("Unmatched challenge string.");
    }

    // Send success message
    ws.send(JSON.stringify(["OK", data.id, true, `Hello ${data.pubkey}`]));
    return true;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Authentication failed.";
    ws.send(JSON.stringify(["OK", data?.id || "", false, message]));
    return false;
  }
}

export default auth;
