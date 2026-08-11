import type { ParsedUrlQuery } from "node:querystring";

export interface WSData {
  query: ParsedUrlQuery;
  reject?: number[];
  accept?: number[];
  limit?: number;
  accurate?: boolean;
  saveData?: boolean;
  id?: string;
  authorized?: boolean;
  pubkey?: string;
  host?: string;
  ip?: string;
}
