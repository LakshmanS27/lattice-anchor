import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalJson, sha256 } from "../scope/ops.js";

export interface ReceiptBody {
  kind: "open" | "decision" | "outcome" | "epoch" | "revoke" | "delegate" | "grant" | "close";
  session?: string;
  agent?: string;
  epoch?: string;
  commit?: string;
  tool?: string;
  handles?: string[];
  args_mac?: string;
  decision?: "allow" | "deny";
  reason?: string;
  ref?: number;
  attribution?: "exact" | "ambiguous";
  policy?: string;
  log?: string;
}
export interface Receipt extends ReceiptBody {
  v: 1;
  seq: number;
  ts: string;
  prev: string;
  sig: string;
}
export interface Checkpoint {
  log: string;
  seq: number;
  hash: string;
  sig: string;
}

const GENESIS = "0".repeat(64);
const hashOf = (r: Receipt) => sha256(canonicalJson(r));
const unsigned = (r: Receipt) => {
  const { sig: _sig, ...rest } = r;
  return Buffer.from(canonicalJson(rest));
};

export interface ReceiptKeys {
  privatePem: string;
  publicPem: string;
  mac: Buffer;
}

export function openKeys(dir: string): ReceiptKeys {
  const priv = join(dir, "receipt.key");
  const pub = join(dir, "receipt.pub");
  const mac = join(dir, "mac.key");
  if (!existsSync(priv)) {
    const k = generateKeyPairSync("ed25519");
    writeFileSync(priv, k.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    writeFileSync(pub, k.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  }
  if (!existsSync(mac)) writeFileSync(mac, randomBytes(32), { mode: 0o600, flag: "wx" });
  return { privatePem: readFileSync(priv, "utf8"), publicPem: readFileSync(pub, "utf8"), mac: readFileSync(mac) };
}

/** Append-only signed hash chain. One file per broker run, so writers never share a chain. */
export class ReceiptLog {
  private seq = 0;
  private prev = GENESIS;
  private readonly fd: number;
  private readonly key;
  readonly id: string;

  constructor(
    readonly file: string,
    private readonly keys: ReceiptKeys,
    policyHash: string,
  ) {
    this.id = basename(file, ".jsonl");
    this.fd = openSync(file, "ax", 0o600);
    this.key = createPrivateKey(keys.privatePem);
    this.append({ kind: "open", policy: policyHash, log: this.id });
  }

  /** Throws if the record cannot be written. Callers must then refuse the action. */
  append(body: ReceiptBody): number {
    const r: Receipt = { v: 1, seq: this.seq, ts: new Date().toISOString(), ...body, prev: this.prev, sig: "" };
    r.sig = sign(null, unsigned(r), this.key).toString("base64url");
    writeSync(this.fd, `${JSON.stringify(r)}\n`);
    this.prev = hashOf(r);
    return this.seq++;
  }

  /** Keyed, so short or predictable values cannot be guessed from the log. */
  mac(value: unknown): string {
    return createHmac("sha256", this.keys.mac).update(canonicalJson(value)).digest("base64url").slice(0, 32);
  }

  close(): void {
    this.append({ kind: "close" });
    closeSync(this.fd);
  }
}

export interface VerifyResult {
  ok: boolean;
  records: number;
  closed: boolean;
  error?: string;
}

export function verifyLog(file: string, publicPem: string, checkpoint?: Checkpoint): VerifyResult {
  const key = createPublicKey(publicPem);
  const lines = readFileSync(file, "utf8").split("\n");
  const fail = (records: number, error: string): VerifyResult => ({ ok: false, records, closed: false, error });
  if (lines.pop() !== "") return fail(0, "last record is incomplete");
  if (!lines.length) return fail(0, "log is empty");
  let prev = GENESIS;
  let closed = false;
  let seen = false;
  for (const [i, line] of lines.entries()) {
    let r: Receipt;
    try {
      r = JSON.parse(line);
    } catch {
      return fail(i, `record ${i} is not valid JSON`);
    }
    if (closed) return fail(i, `record ${i} follows the closing record`);
    if (JSON.stringify(r) !== line) return fail(i, `record ${i} was re-encoded`);
    if (r.seq !== i) return fail(i, `expected record ${i}, found ${r.seq}`);
    if (i === 0 && (r.kind !== "open" || r.log !== basename(file, ".jsonl"))) return fail(i, "log does not start correctly");
    if (r.prev !== prev) return fail(i, `record ${i} does not follow the one before it`);
    if (!verify(null, unsigned(r), key, Buffer.from(String(r.sig), "base64url"))) return fail(i, `record ${i} has a bad signature`);
    prev = hashOf(r);
    closed = r.kind === "close";
    if (checkpoint?.seq === i) {
      if (checkpoint.hash !== prev) return fail(i, `record ${i} does not match the checkpoint`);
      seen = true;
    }
  }
  if (checkpoint && !seen) return fail(lines.length, `log ends before checkpoint record ${checkpoint.seq}`);
  return { ok: true, records: lines.length, closed };
}

const checkpointBytes = (c: Omit<Checkpoint, "sig">) => Buffer.from(canonicalJson({ log: c.log, seq: c.seq, hash: c.hash }));

export function makeCheckpoint(file: string, keys: ReceiptKeys): Checkpoint {
  const result = verifyLog(file, keys.publicPem);
  if (!result.ok) throw new Error(result.error);
  const last: Receipt = JSON.parse(readFileSync(file, "utf8").trimEnd().split("\n").at(-1) as string);
  const c = { log: basename(file, ".jsonl"), seq: last.seq, hash: hashOf(last) };
  return { ...c, sig: sign(null, checkpointBytes(c), createPrivateKey(keys.privatePem)).toString("base64url") };
}

export const checkpointValid = (c: Checkpoint, publicPem: string): boolean =>
  verify(null, checkpointBytes(c), createPublicKey(publicPem), Buffer.from(c.sig, "base64url"));

export const listLogs = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .map((f) => join(dir, f))
    : [];
