import { isObjectRecord } from "../tools/typeChecks";
import { validationError } from "./errors";

const hasOwn = Object.prototype.hasOwnProperty;

export const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_PAYLOAD_ENTRIES = 1_000_000;
export const DEFAULT_MAX_BIGINT_DIGITS = 16_384;

/** Compatibility mode for an aggregate snapshot from trusted local storage. */
export const trustedSnapshotRead = Symbol("trustedSnapshotRead");

export const normalizeDeserializationLimit = (
  value: number | undefined,
  option: string,
): number | undefined => {
  if (
    value === undefined ||
    value === Infinity ||
    (Number.isSafeInteger(value) && value >= 0)
  ) {
    return value;
  }
  throw validationError(`Invalid serializer limit "${option}"`);
};

function assertPayloadSize(payload: string, limit: number): void {
  // Every UTF-16 code unit contributes one to three UTF-8 bytes.
  if (payload.length > limit) {
    throw validationError("Serializer payload byte limit exceeded");
  }
  if (payload.length * 3 <= limit) return;

  let bytes = payload.length;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (code <= 0x7f) continue;
    bytes += code <= 0x7ff ? 1 : 2;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = payload.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    if (bytes > limit) {
      throw validationError("Serializer payload byte limit exceeded");
    }
  }
}

function assertPayloadStructure(payload: string, remaining: number): void {
  if (payload.length <= remaining) return;

  let inString = false;
  for (let index = 0; index < payload.length; index += 1) {
    const character = payload[index];
    if (character === '"') {
      inString = !inString;
    } else if (inString) {
      if (character === "\\") index += 1;
    } else if (
      character === "{" ||
      character === "[" ||
      character === "," ||
      character === ":"
    ) {
      if (--remaining < 0) {
        throw validationError("Serializer payload entry limit exceeded");
      }
    }
  }
}

export function assertJsonPayloadLimits(
  payload: string,
  bytes: number,
  entries: number,
): void {
  assertPayloadSize(payload, bytes);
  // Bound collection allocation before JSON.parse, including unreachable graph nodes.
  assertPayloadStructure(payload, entries);
}

export class TypedPayloadBudget {
  constructor(
    private remaining: number,
    private readonly maxBigIntDigits: number,
  ) {}

  charge(amount: number): void {
    this.remaining -= amount;
    if (this.remaining < 0) {
      throw validationError("Serializer typed payload entry limit exceeded");
    }
  }

  chargeValue(value: unknown): void {
    if (typeof value === "string" || Array.isArray(value)) {
      this.charge(value.length);
    } else if (isObjectRecord(value)) {
      for (const key in value) {
        if (hasOwn.call(value, key)) this.charge(1);
      }
    }
  }

  assertBigIntDigits(value: string): void {
    const trimmed = value.trim();
    const signed = trimmed.startsWith("+") || trimmed.startsWith("-");
    if (trimmed.length - Number(signed) > this.maxBigIntDigits) {
      throw validationError("Serializer bigint digit limit exceeded");
    }
  }
}
