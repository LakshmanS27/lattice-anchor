import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { authorize, isSubset, joinForHumanGrant, meet, normalize, scopeHash } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";

import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

describe("scope narrowing", () => {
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
});
