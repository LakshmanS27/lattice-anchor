import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Holds keys, logs and permissions for every project. No agent may read any of it. */
export const stateBase = (): string => {
  const set = process.env.XDG_STATE_HOME;
  // A relative value would put history somewhere different for each folder.
  return join(set && isAbsolute(set) ? set : join(homedir(), ".local", "state"), "lattice-anchor");
};

/** Wall-clock time that never runs slower than real time, so setting the clock back cannot extend a grant. */
export function steadyClock(wall: () => number = Date.now, elapsed: () => number = () => performance.now()): () => number {
  const start = wall();
  const from = elapsed();
  return () => Math.max(wall(), Math.floor(start + elapsed() - from));
}
