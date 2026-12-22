import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { authorize, meet } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";
import { TokenAuthority } from "../../src/token/biscuit.js";
import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

export function tokenSuite(): void {
  describe("tokens agree with scopes", () => {
    let tokens: TokenAuthority;
    beforeAll(async () => {
      tokens = await TokenAuthority.open(join(mkdtempSync(join(tmpdir(), "lattice-")), "k"));
    });
    const later = Date.now() + 3_600_000;
    it("10,000 random cases, split across eight files", async () => {
      await fc.assert(
        fc.property(scope, scope, fc.array(call, { minLength: 10, maxLength: 10 }), (a, b, calls) => {
          const child = meet(a, b);
          const token = tokens.attenuate(tokens.mint(a, later), child, later);
          for (const c of calls) expect(tokens.authorize(token, child, c).allow).toBe(yes(c, child));
        }),
        { numRuns: 125 },
      );
    }, 60_000);
    it("rejects a stored scope that was widened, a changed token and an expired one", () => {
      const narrow: Scope = { tools: { "t.one": [{ p: { kind: "oneOf", values: ["x"] } }] } };
      const wide: Scope = { tools: { "t.one": [{}] } };
      const token = tokens.mint(narrow, later);
      const c = { tool: "t.one", args: { p: "y" } };
      expect(tokens.authorize(token, wide, c).allow).toBe(false);
      expect(tokens.authorize(`${token.slice(0, 40)}AAAA${token.slice(44)}`, narrow, { tool: "t.one", args: { p: "x" } }).allow).toBe(false);
      expect(tokens.authorize(token, narrow, { tool: "t.one", args: { p: "x" } }, later + 1000).allow).toBe(false);
      // Appending a wider block does not help: the first block still applies.
      expect(tokens.authorize(tokens.attenuate(token, wide, later), wide, c).allow).toBe(false);
    });
  });
}
