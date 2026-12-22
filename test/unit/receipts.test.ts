import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { checkpointValid, makeCheckpoint, openKeys, type ReceiptKeys, ReceiptLog, verifyLog } from "../../src/receipts/log.js";

let dir: string;
let keys: ReceiptKeys;
let file: string;
let lines: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lattice-"));
  keys = openKeys(dir);
  file = join(dir, "log.jsonl");
  const log = new ReceiptLog(file, keys, "policy");
  for (let i = 0; i < 8; i++) log.append({ kind: "decision", tool: `t${i}`, decision: i % 2 ? "allow" : "deny", args_mac: log.mac({ i }) });
  log.close();
  lines = readFileSync(file, "utf8").trimEnd().split("\n");
});
const check = (l: string[]) => {
  writeFileSync(file, `${l.join("\n")}\n`);
  return verifyLog(file, keys.publicPem);
};

describe("receipts", () => {
  it("verifies an untouched log", () => expect(verifyLog(file, keys.publicPem)).toEqual({ ok: true, records: 10, closed: true }));
  it("detects every single-field edit", () => {
    for (let i = 0; i < lines.length; i++) {
      const rec = JSON.parse(lines[i] as string);
      for (const k of Object.keys(rec)) {
        const edited = { ...rec, [k]: typeof rec[k] === "number" ? rec[k] + 1 : `${rec[k]}x` };
        expect(check(lines.with(i, JSON.stringify(edited))).ok, `${i}.${k}`).toBe(false);
      }
      expect(check(lines.with(i, JSON.stringify({ ...rec, extra: 1 }))).ok).toBe(false);
    }
  });
  it("detects every removal before the end and every swap", () => {
    for (let i = 0; i < lines.length - 1; i++) expect(check(lines.toSpliced(i, 1)).ok).toBe(false);
    for (let i = 0; i < lines.length; i++)
      for (let j = i + 1; j < lines.length; j++) expect(check(lines.with(i, lines[j] as string).with(j, lines[i] as string)).ok).toBe(false);
  });
  it("detects a cut-off end only with a checkpoint, and says a log is unclosed", () => {
    const cp = makeCheckpoint(file, keys);
    expect(checkpointValid(cp, keys.publicPem)).toBe(true);
    expect(checkpointValid({ ...cp, seq: 2 }, keys.publicPem)).toBe(false);
    expect(check(lines.slice(0, 5))).toEqual({ ok: true, records: 5, closed: false });
    expect(verifyLog(file, keys.publicPem, cp).ok).toBe(false);
  });
  it("rejects a log signed by another key", () => {
    const other = openKeys(mkdtempSync(join(tmpdir(), "lattice-")));
    expect(verifyLog(file, other.publicPem).ok).toBe(false);
  });
});
