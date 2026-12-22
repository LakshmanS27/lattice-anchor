import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Rig, rig } from "../helpers.js";

const base = "/usr/lib/postgresql";
const version = existsSync(base)
  ? readdirSync(base)
      .filter((v) => existsSync(join(base, v, "bin/initdb")))
      .sort()
      .at(-1)
  : undefined;
const bin = (n: string) => join(base, version ?? "", "bin", n);

/** Uses its own temporary database server, never one that is already running. */
describe.skipIf(!version || process.getuid?.() === 0)("Postgres, through the real server", () => {
  const dir = mkdtempSync(join(tmpdir(), "lattice-pg-"));
  let r: Rig;
  const sql = (port: number, q: string) =>
    execFileSync("psql", ["-h", "127.0.0.1", "-p", String(port), "-U", "owner", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAtc", q], { encoding: "utf8" });
  let port = 0;
  beforeAll(async () => {
    port = await new Promise<number>((ok) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => ok(p));
      });
    });
    execFileSync(bin("initdb"), ["-D", join(dir, "d"), "-U", "owner", "-A", "trust", "--no-sync"], { stdio: "ignore" });
    execFileSync(bin("pg_ctl"), ["-D", join(dir, "d"), "-o", `-p ${port} -k ${dir} -h 127.0.0.1 -F`, "-l", join(dir, "log"), "-w", "start"], {
      stdio: "ignore",
    });
    sql(
      port,
      `CREATE TABLE orders(id int, note text, "Odd" text); INSERT INTO orders SELECT g, 'n' || g, 'x' FROM generate_series(1, 300) g; INSERT INTO orders VALUES (999, 'it''s \\ here', 'y');
      CREATE TABLE salaries(id int, amount int); INSERT INTO salaries VALUES (1, 123456);
      CREATE ROLE agent LOGIN; GRANT SELECT ON orders, salaries TO agent;`,
    );
    r = await rig({
      policy: "version: 1\nsession: { postgres: { tables: [public.orders], max_rows: 50 } }\nagents: { reviewer: { postgres: { max_rows: 5 } } }\n",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: `postgresql://agent@127.0.0.1:${port}/postgres` },
    });
    expect(r.broker.problems).toEqual([]);
    r.start();
  }, 90_000);
  afterAll(async () => {
    await r?.broker.close();
    if (existsSync(join(dir, "d/postmaster.pid"))) execFileSync(bin("pg_ctl"), ["-D", join(dir, "d"), "-m", "immediate", "stop"], { stdio: "ignore" });
  });
  const select = (extra: object, agent?: string) => r.call("postgres_select", { table: r.handles(agent)["public.orders"], ...extra }, agent);

  it("offers only the governed tools, never raw SQL", () => {
    expect(r.broker.listTools({ kind: "session" }).map((t) => t.name)).toEqual(["lattice_delegate", "lattice_scope", "postgres_describe", "postgres_select"]);
  });
  it("describes and reads the granted table", async () => {
    expect((await r.call("postgres_describe", { table: r.handles()["public.orders"] })).text).toContain("note");
    const one = await select({ columns: ["note"], where: [{ column: "id", op: "=", value: 7 }] });
    expect(one).toMatchObject({ ok: true, text: expect.stringContaining("n7") });
    expect((await select({ columns: ["Odd"], where: [{ column: "note", op: "=", value: "it's \\ here" }] })).text).toContain("y");
    expect((await select({ where: [{ column: "note", op: "like", value: "n29%" }], order_by: { column: "id", direction: "desc" }, limit: 1 })).text).toContain(
      "n299",
    );
    expect((await select({ where: [{ column: "note", op: "is_null" }] })).ok).toBe(true);
  });
  it("caps rows at each agent's own limit", async () => {
    const count = (t: string) => (t.match(/n\d+/g) ?? []).length;
    expect(count((await select({ columns: ["note"] })).text)).toBe(50);
    expect((await select({ limit: 51 })).ok).toBe(false);
    r.spawn("reviewer", "kid");
    expect(count((await select({ columns: ["note"] }, "kid")).text)).toBe(5);
    expect((await select({ limit: 6 }, "kid")).ok).toBe(false);
  });
  it("treats injection attempts as data or refuses them", async () => {
    const evil = ["' OR 1=1 --", "'; DROP TABLE orders; --", "\\'; SELECT * FROM salaries --", "$1", "x' UNION SELECT amount::text FROM salaries --"];
    for (const value of evil) {
      const out = await select({ columns: ["note"], where: [{ column: "note", op: "=", value }] });
      expect(out.text).not.toContain("123456");
      expect(out.text).not.toMatch(/\bn\d/);
      for (const bad of [
        { columns: [value] },
        { where: [{ column: value, op: "=", value: 1 }] },
        { where: [{ column: "id", op: value, value: 1 }] },
        { order_by: { column: value } },
        { order_by: { column: "id", direction: value } },
        { limit: value },
        { table: value },
      ])
        expect((await select(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    for (const value of [null, {}, ["a"], "a\0b"]) expect((await select({ where: [{ column: "note", op: "=", value }] })).ok).toBe(false);
    expect(sql(port, "SELECT count(*) FROM orders").trim()).toBe("301");
  });
});
