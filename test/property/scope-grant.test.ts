import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { authorize, isSubset, joinForHumanGrant, meet, normalize, scopeHash } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";

import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

describe("scope narrowing", () => {
  it("a human grant permits exactly the union", async () => {
    await fc.assert(
      fc.property(scope, scope, call, (a, b, c) => yes(c, joinForHumanGrant(a, b)) === (yes(c, a) || yes(c, b))),
      { numRuns: 10_000 },
    );
  });
});
