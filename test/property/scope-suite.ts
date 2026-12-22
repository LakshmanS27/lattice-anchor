import * as fc from "fast-check";
import { describe, it } from "vitest";
import { authorize, isSubset, meet } from "../../src/scope/ops.js";
import type { Scope, ToolCall } from "../../src/scope/types.js";
import { call, scope } from "./arbitraries.js";

const yes = (c: ToolCall, s: Scope) => authorize(c, s).allow;

/** 30,000 random cases of each rule, split across three files so they run side by side. */
export function scopeSuite(): void {
  describe("scope narrowing", () => {
    it("meet permits exactly what every input permits", async () => {
      await fc.assert(
        fc.property(scope, scope, call, (a, b, c) => yes(c, meet(a, b)) === (yes(c, a) && yes(c, b))),
        { numRuns: 10_000 },
      );
    });
    it("isSubset is never wrongly true", async () => {
      await fc.assert(
        fc.property(scope, scope, call, (a, b, c) => !isSubset(a, b) || !yes(c, a) || yes(c, b)),
        { numRuns: 10_000 },
      );
    });
  });
}
