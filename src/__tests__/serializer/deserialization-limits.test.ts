import { describe, expect, it, jest } from "@jest/globals";
import { Serializer } from "../../serializer";

describe("Serializer deserialization limits", () => {
  it.each(["maxPayloadBytes", "maxPayloadEntries", "maxBigIntDigits"])(
    "rejects a fractional %s",
    (option) => {
      expect(() => new Serializer({ [option]: 1.5 })).toThrow(
        `Invalid serializer limit "${option}"`,
      );
    },
  );

  it.each([
    ["abc", 5],
    ["é", 4],
    ["中", 5],
    ["🙂", 6],
    ['"\ud800"', 5],
    ['"\ud800é"', 7],
  ])("counts UTF-8 bytes before parsing %p", (value, limit) => {
    const serialized = value[0] === '"' ? value : JSON.stringify(value);
    const serializer = new Serializer({ maxPayloadBytes: limit });
    expect(serializer.parse(serialized)).toBe(JSON.parse(serialized));
    const smaller = new Serializer({ maxPayloadBytes: limit - 1 });
    expect(() => smaller.parse(serialized)).toThrow(/payload byte limit/);
  });

  it("counts structural tokens outside strings, including escaped quotes", () => {
    const serializer = new Serializer({ maxPayloadEntries: 4 });
    const fixture = { punctuation: '[{,:\"}\\', nested: 1 };
    expect(serializer.parse(JSON.stringify(fixture))).toEqual(fixture);
    expect(() =>
      serializer.parse(JSON.stringify({ value: [1, 2, 3] })),
    ).toThrow(/payload entry limit/);
  });

  it("enforces the wire ceiling before parsing invalid JSON", () => {
    const serializer = new Serializer({ maxPayloadEntries: 2 });
    expect(() => serializer.parse("[[[")).toThrow(/payload entry limit/);
  });

  it("cumulatively charges typed payloads that share an underlying graph value", () => {
    class Sample {}
    const deserialize = jest.fn(() => new Sample());
    const entries = Array.from({ length: 24 }, (_, index) => index);
    const options = {
      types: [
        {
          id: "Sample",
          is: (value: unknown): value is Sample => value instanceof Sample,
          serialize: () => entries,
          deserialize,
          strategy: "value" as const,
        },
      ],
    };
    const serializer = new Serializer({ ...options, maxPayloadEntries: 70 });
    const fixture = [new Sample(), new Sample(), new Sample()];
    expect(() => serializer.parse(serializer.serialize(fixture))).toThrow(
      /typed payload entry limit/,
    );
    expect(deserialize).toHaveBeenCalledTimes(2);
    expect(serializer.parse(serializer.serialize(fixture.slice(0, 2)))).toEqual(
      fixture.slice(0, 2),
    );
  });

  it("limits the digits of each BigInt before conversion", () => {
    const serializer = new Serializer({ maxBigIntDigits: 3 });
    expect(serializer.parse(serializer.stringify(-123n))).toBe(-123n);
    expect(() => serializer.parse(serializer.stringify(1234n))).toThrow(
      /bigint digit limit/,
    );
  });

  it("allows explicit trusted limits to be disabled", () => {
    const serializer = new Serializer({
      maxPayloadBytes: Infinity,
      maxPayloadEntries: Infinity,
      maxBigIntDigits: Infinity,
    });
    expect(
      serializer.parse(serializer.stringify([-42n, new Set(["ok"])])),
    ).toEqual([-42n, new Set(["ok"])]);
  });

  it.each(["Date", "Map", "Set"])(
    "rejects non-canonical input to the %s constructor",
    (type) => {
      const serializer = new Serializer();
      expect(() =>
        serializer.parse(JSON.stringify({ __type: type, value: {} })),
      ).toThrow(`Invalid ${type} payload`);
    },
  );
});
