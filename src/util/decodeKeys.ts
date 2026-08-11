import { nip19 } from "nostr-tools";
/**
 * Decodes nostr public keys from an array of strings
 *
 * @param {string[]} keys - Array of public keys
 * @returns {string[]} Decoded public keys
 */
export function decodenpubKeysFromArray(keys: string[]): string[] {
  return keys?.map((key) => (key.startsWith("npub") ? decodenpubKey(key) : key));
}
/**
 * Decodes nostr public keys from a record of strings
 *
 * @param {Record<string, string>} dict - Record of public keys
 * @returns {Record<string, string>} Decoded record of public keys
 */

export function decodenpubKeysFromRecord(dict: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key in dict) {
    const decodedKey = key.startsWith("npub") ? decodenpubKey(key) : key;
    result[decodedKey] = dict[key].startsWith("nsec") ? decodensecKey(dict[key]) : dict[key];
  }
  return result;
}
/**
 * Decode nostr private key from string
 * @param {string} nsec
 * @returns {string}
 */
export function decodensecKey(nsec: string): string {
  const decoded = nip19.decode(nsec);
  if (decoded.type !== "nsec") throw new Error(`Expected nsec, got ${decoded.type}`);
  return Buffer.from(decoded.data).toString("hex");
}
/**
 * Decode nostr public key from string
 * @param {string} npub
 * @returns {string}
 */
export function decodenpubKey(npub: string): string {
  const decoded = nip19.decode(npub);
  if (decoded.type !== "npub") throw new Error(`Expected npub, got ${decoded.type}`);
  return decoded.data;
}
