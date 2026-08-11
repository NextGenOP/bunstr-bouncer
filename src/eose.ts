// Pure EOSE threshold logic, isolated so it can be unit-tested.

/**
 * Whether EOSE should be sent for a subscription.
 *
 * @param maxScore - configured max_eose_score (0-100; 0 = wait for all relays)
 * @param pendingCount - relays still pending (not yet responded with EOSE)
 * @param respondedCount - relays that have responded with EOSE
 */
export function eoseThresholdMet(
  maxScore: number,
  pendingCount: number,
  respondedCount: number,
): boolean {
  // Backward compat: 0 means wait for all relays
  if (maxScore === 0) return pendingCount === 0;
  // Natural completion: all relays responded, always send
  if (pendingCount === 0) return true;
  const total = pendingCount + respondedCount;
  if (total === 0) return true;
  return (respondedCount / total) * 100 >= maxScore;
}
