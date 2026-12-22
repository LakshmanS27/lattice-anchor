import * as fc from "fast-check";
import type { Constraint, Params, Scope, ToolCall } from "../../src/scope/types.js";

const seg = fc.constantFrom("a", "ab", "b", "we ird", 'q"uote', "é");
const path = fc.array(seg, { maxLength: 4 }).map((s) => `/${s.join("/")}`);
const scalar = fc.oneof(fc.constantFrom("x", "y", "1", "true", '");allow if true;//'), fc.integer({ min: 0, max: 6 }), fc.boolean(), path);
const constraint: fc.Arbitrary<Constraint> = fc.oneof(
  fc.array(path, { minLength: 1, maxLength: 3 }).map((dirs) => ({ kind: "within" as const, dirs })),
  fc.array(scalar, { minLength: 1, maxLength: 3 }).map((values) => ({ kind: "oneOf" as const, values })),
  fc
    .tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 6 }))
    .map(([a, b]) => ({ kind: "range" as const, min: Math.min(a, b), max: Math.max(a, b) })),
  fc.constant({ kind: "hidden" as const }),
);
const params = fc.dictionary(fc.constantFrom("p", "q"), constraint) as fc.Arbitrary<Params>;
const tool = fc.constantFrom("t.one", "t.two", "constructor", "__proto__x");
export const scope: fc.Arbitrary<Scope> = fc.dictionary(tool, fc.array(params, { minLength: 1, maxLength: 3 })).map((tools) => ({ tools }));
export const call: fc.Arbitrary<ToolCall> = fc.record({ tool, args: fc.dictionary(fc.constantFrom("p", "q", "r"), scalar) });
