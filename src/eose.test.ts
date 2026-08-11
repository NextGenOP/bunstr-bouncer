import { describe, expect, test } from "bun:test";

import { eoseThresholdMet } from "./eose";

describe("eoseThresholdMet", () => {
  test("threshold 0 waits for all relays", () => {
    expect(eoseThresholdMet(0, 2, 1)).toBe(false);
    expect(eoseThresholdMet(0, 0, 2)).toBe(true);
  });

  test("sends EOSE once the configured percentage of relays has responded", () => {
    // 4 relays, 50% threshold → 2 responses trigger
    expect(eoseThresholdMet(50, 4, 0)).toBe(false);
    expect(eoseThresholdMet(50, 3, 1)).toBe(false);
    expect(eoseThresholdMet(50, 2, 2)).toBe(true);
  });

  test("100% threshold behaves like waiting for all", () => {
    expect(eoseThresholdMet(100, 1, 1)).toBe(false);
    expect(eoseThresholdMet(100, 0, 2)).toBe(true);
  });
});
