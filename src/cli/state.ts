import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../scope/ops.js";
import { stateBase } from "../state.js";

export const POLICY_FILE = "lattice.yaml";

export function findPolicy(from = process.cwd()): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const p = join(dir, POLICY_FILE);
    if (existsSync(p)) return p;
    if (dirname(dir) === dir) return undefined;
  }
}

export function stateDirFor(projectRoot: string): string {
  const dir = join(stateBase(), sha256(projectRoot).slice(0, 16));
  mkdirSync(join(dir, "brokers"), { recursive: true, mode: 0o700 });
  return dir;
}

export interface BrokerInfo {
  pid: number;
  url: string;
  admin: string;
  /** When the process started, because process IDs are reused. */
  started?: string;
}
/** Start time of a process, or undefined if it is not running. */
function startTime(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ")[19];
  } catch {
    return undefined;
  }
}

export function announce(stateDir: string, info: BrokerInfo): () => void {
  const file = join(stateDir, "brokers", `${info.pid}.json`);
  writeFileSync(file, JSON.stringify({ ...info, started: startTime(info.pid) }), { mode: 0o600 });
  return () => rmSync(file, { force: true });
}

export function runningBrokers(stateDir: string): BrokerInfo[] {
  return readdirSync(join(stateDir, "brokers")).flatMap((f) => {
    const file = join(stateDir, "brokers", f);
    try {
      const info: BrokerInfo = JSON.parse(readFileSync(file, "utf8"));
      if (info.started !== undefined && startTime(info.pid) === info.started) return [info];
    } catch {
      /* unreadable: treat as gone */
    }
    rmSync(file, { force: true });
    return [];
  });
}
