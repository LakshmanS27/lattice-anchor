import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../scope/ops.js";

export const POLICY_FILE = "lattice.yaml";

export function findPolicy(from = process.cwd()): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const p = join(dir, POLICY_FILE);
    if (existsSync(p)) return p;
    if (dirname(dir) === dir) return undefined;
  }
}

export function stateDirFor(projectRoot: string): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const dir = join(base, "lattice-anchor", sha256(projectRoot).slice(0, 16));
  mkdirSync(join(dir, "brokers"), { recursive: true, mode: 0o700 });
  return dir;
}

export interface BrokerInfo {
  pid: number;
  url: string;
  admin: string;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function announce(stateDir: string, info: BrokerInfo): () => void {
  const file = join(stateDir, "brokers", `${info.pid}.json`);
  writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
  return () => rmSync(file, { force: true });
}

export function runningBrokers(stateDir: string): BrokerInfo[] {
  return readdirSync(join(stateDir, "brokers")).flatMap((f) => {
    const file = join(stateDir, "brokers", f);
    try {
      const info: BrokerInfo = JSON.parse(readFileSync(file, "utf8"));
      if (alive(info.pid)) return [info];
    } catch {
      /* unreadable: treat as gone */
    }
    rmSync(file, { force: true });
    return [];
  });
}
