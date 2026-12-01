import { describe, it, expect } from "@jest/globals";
import {
  Serializer,
  SymbolPolicy,
  SymbolPolicyErrorMessage,
} from "../../serializer/index";
import { SpecialTypeId } from "../../serializer/special-values";
import { SymbolPayloadKind } from "../../serializer/builtins";

describe("Serializer Symbol Policy", () => {
  it("fails fast for unsupported symbol policies", () => {
    // Forced cast to simulate invalid runtime input.
    const invalidPolicy = "invalid" as unknown as SymbolPolicy;

    expect(() => new Serializer({ symbolPolicy: invalidPolicy })).toThrow(
      SymbolPolicyErrorMessage.UnsupportedSymbolPolicy,
    );
  });

  it("rejects global symbols by default", () => {
    const serializer = new Serializer();
    const payload = JSON.stringify({
      __type: SpecialTypeId.Symbol,
      value: { kind: SymbolPayloadKind.For, key: "deny" },
    });

    expect(() => serializer.deserialize(payload)).toThrow(
      SymbolPolicyErrorMessage.GlobalSymbolsNotAllowed,
    );
  });

  it("round-trips existing global symbols with the trusted opt-in", () => {
    const serializer = new Serializer({ symbolPolicy: SymbolPolicy.AllowAll });
    const globalSymbol = Symbol.for("existing-graph-key");
    const input = {
      symbol: globalSymbol,
      values: [globalSymbol, Symbol.iterator],
    };

    const graph = serializer.serialize(input);
    expect(serializer.deserialize(graph)).toEqual(input);
    expect(serializer.parse(serializer.stringify(globalSymbol))).toBe(
      globalSymbol,
    );
    expect(() => new Serializer().deserialize(graph)).toThrow(
      SymbolPolicyErrorMessage.GlobalSymbolsNotAllowed,
    );
  });

  it("allows well-known symbols by default", () => {
    const serializer = new Serializer();
    const payload = JSON.stringify({
      __type: SpecialTypeId.Symbol,
      value: { kind: SymbolPayloadKind.WellKnown, key: "iterator" },
    });

    expect(serializer.deserialize(payload)).toBe(Symbol.iterator);
  });

  it("rejects all symbols when policy is disabled", () => {
    const serializer = new Serializer({
      symbolPolicy: "disabled",
    });
    const payload = JSON.stringify({
      __type: SpecialTypeId.Symbol,
      value: { kind: SymbolPayloadKind.WellKnown, key: "iterator" },
    });

    expect(() => serializer.deserialize(payload)).toThrow(
      SymbolPolicyErrorMessage.SymbolsNotAllowed,
    );
  });
});
