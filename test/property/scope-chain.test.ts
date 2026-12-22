import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { authorize, isSubset, joinForHumanGrant, meet, normalize, scopeHash } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";

import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

describe("scope narrowing", () => {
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
});
