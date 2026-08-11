import type { ParsedUrlQuery } from "node:querystring";

import type { Event, Filter } from "nostr-tools";
import type { Config } from "./config";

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

export interface RelayStat {
  raw_rx: number;
  rx: number;
  tx: number;
  f: number;
}

export const EMPTY_STAT: RelayStat = { raw_rx: 0, rx: 0, tx: 0, f: 0 };

export interface ClientConfig {
  acceptKinds?: number[];
  rejectKinds?: number[];
  forcedLimit?: number;
  accurateMode?: boolean;
  saveMode?: boolean;
  authorized?: boolean;
}

// Messages sent from the relay worker back to the main thread.
export type WorkerToMainMessage =
  | { type: "toWSClient"; id: string; data: string }
  | { type: "stat"; id: string; data: RelayStat };

// Messages sent from the main thread to the relay worker.
export type MainToWorkerMessage =
  | { type: "newclient"; id: string; config: ClientConfig }
  | { type: "clientclose"; id: string }
  | { type: "req"; id: string; sid: string; filters: Filter[] }
  | { type: "close"; id: string; sid: string }
  | { type: "event"; id: string; event: Event }
  | { type: "auth"; id: string; pubkey: string }
  | { type: "getStat"; id: string }
  | { type: "config"; config: Partial<Config> };
