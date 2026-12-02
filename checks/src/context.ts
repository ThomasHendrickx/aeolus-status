import { fileMemory, type Memory } from './memory.ts';
import { fleetFetch } from './network.ts';

/** What a check may use: the secrets it names in the environment, the network, and what the run before left. Tests hand in fakes. */
export interface Context {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now(): number;
  fleetFetch?: typeof fetch;
  /** Absent: no run before left anything. */
  memory?: Memory;
}

/** The memory folder is STATUS_MEMORY_DIR, `../.status-memory` (the repository root's) when unset. */
export function realContext(): Context {
  return { env: process.env, fetch, fleetFetch, now: () => Date.now(), memory: fileMemory(process.env.STATUS_MEMORY_DIR ?? '../.status-memory') };
}
