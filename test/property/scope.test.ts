import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { authorize, isSubset, joinForHumanGrant, meet, normalize, scopeHash } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";

import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

describe("scope narrowing", () => {
  it("meet permits exactly what every input permits", async () => {
    await fc.assert(
      fc.property(scope, scope, call, (a, b, c) => yes(c, meet(a, b)) === (yes(c, a) && yes(c, b))),
      { numRuns: 30_000 },
    );
  });
  it("a chain of children never regains anything", async () => {
    await fc.assert(
      fc.property(fc.array(scope, { minLength: 2, maxLength: 5 }), fc.array(call, { maxLength: 8 }), (chain, calls) => {
        let current = chain[0] as Scope;
        for (const next of chain.slice(1)) {
          const child = meet(current, next);
          expect(isSubset(child, current)).toBe(true);
          for (const c of calls) if (yes(c, child)) expect(yes(c, current)).toBe(true);
          current = child;
        }
      }),
      { numRuns: 5_000 },
    );
  });
  it("isSubset is never wrongly true", async () => {
    await fc.assert(
      fc.property(scope, scope, call, (a, b, c) => !isSubset(a, b) || !yes(c, a) || yes(c, b)),
      { numRuns: 30_000 },
    );
  });
  it("normalising keeps meaning and hashes are order-independent", async () => {
    await fc.assert(
      fc.property(scope, call, (s, c) => yes(c, s) === yes(c, normalize(s))),
      { numRuns: 10_000 },
    );
    await fc.assert(
      fc.property(scope, scope, (a, b) => scopeHash(meet(a, b)) === scopeHash(meet(b, a))),
      { numRuns: 5_000 },
    );
  });
  it("a human grant permits exactly the union", async () => {
    await fc.assert(
      fc.property(scope, scope, call, (a, b, c) => yes(c, joinForHumanGrant(a, b)) === (yes(c, a) || yes(c, b))),
      { numRuns: 10_000 },
    );
  });
});
