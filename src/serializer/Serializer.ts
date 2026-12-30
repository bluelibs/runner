/**
 * Graph-aware serializer/deserializer with circular reference
 * handling and pluggable type support.
 *
 * Internal protocol reference: `readmes/SERIALIZER_PROTOCOL.md`.
 */

import type {
  TypeDefinition,
  SerializationContext,
  SerializerOptions,
  SerializerSchemaClass,
  SerializedGraph,
  DeserializationContext,
  SerializerDeserializeOptions,
  SerializerSchemaLike,
  SerializerFieldDecorator,
  SerializerFieldOptions,
} from "./types";
import { SymbolPolicy } from "./types";
import { genericError } from "../errors";
import { validationError } from "./errors";
import { check, Match } from "../tools/check";
import {
  getClassSchemaDefinition,
  hasClassSchemaMetadata,
} from "../tools/check/classSchema";
import { TypeRegistry } from "./type-registry";
import {
  isGraphPayload,
  toNodeRecord,
  isObjectReference,
  DEFAULT_UNSAFE_KEYS,
} from "./validation";
import { serializeValue, type SerializeState } from "./graph-serializer";
import { serializeTreeValue } from "./tree-serializer";
import {
  deserializeValue as deserializeValueFn,
  deserializeLegacy,
} from "./deserializer";
import {
  normalizeMaxDepth,
  normalizeMaxRegExpPatternLength,
} from "./option-normalizers";
import {
  remapObjectForSerialization,
  remapValueForSchemaDeserialize,
  type SerializerClassConstructor,
} from "./field-metadata";
import {
  isStandardSchemaV1,
  toValidationSchemaFromStandard,
} from "../tools/standardSchema";
import type {
  InferStandardSchemaOutput,
  StandardSchemaV1,
} from "../types/standardSchema";
import { isClassConstructor } from "../tools/typeChecks";
import { createEsSerializerFieldDecorator } from "./decorators";
import {
  assertJsonPayloadLimits,
  DEFAULT_MAX_BIGINT_DIGITS,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_MAX_PAYLOAD_ENTRIES,
  normalizeDeserializationLimit,
  trustedSnapshotRead,
  TypedPayloadBudget,
} from "./deserialization-limits";

const GRAPH_VERSION = 1;
const DEFAULT_MAX_DEPTH = 1000;
const DEFAULT_MAX_REGEXP_PATTERN_LENGTH = 1024;

function parseJsonPayload(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    throw genericError.new({ message: "Invalid JSON payload." });
  }
}

function parseWithSchema<TParsed>(
  value: unknown,
  schema?: unknown,
): TParsed | unknown {
  if (schema === undefined) return value;
  const parseFn = (schema as SerializerSchemaLike<TParsed>).parse;
  return parseFn.call(schema, value);
}

function normalizeSchemaOption(schema: unknown): unknown {
  if (schema === undefined) return undefined;

  if (Array.isArray(schema)) {
    if (schema.length !== 1) {
      validationError(
        "Invalid deserialize() schema option: array schemas must contain exactly one element.",
      );
    }

    const elementSchema = normalizeSchemaOption(schema[0]);

    return {
      parse(input: unknown): unknown[] {
        if (!Array.isArray(input)) {
          return check(input, Array);
        }

        return input.map((value) => parseWithSchema(value, elementSchema));
      },
    };
  }

  if (typeof schema === "object" && schema !== null && "parse" in schema) {
    const parse = (schema as { parse?: unknown }).parse;
    if (typeof parse !== "function") {
      validationError(
        "Invalid deserialize() schema option: expected an object with a parse(input) function.",
      );
    }

    return schema;
  }

  if (isStandardSchemaV1(schema)) {
    return toValidationSchemaFromStandard(schema, (message) =>
      genericError.new({ message }),
    );
  }

  if (isClassConstructor(schema)) {
    const schemaCtor = schema as SerializerClassConstructor;
    let schemaPattern: SerializerSchemaLike | undefined;
    return {
      parse(input: unknown): unknown {
        const remapped = remapValueForSchemaDeserialize(input, schemaCtor);

        if (hasClassSchemaMetadata(schema)) {
          return (schemaPattern ??= Match.fromSchema(schemaCtor)).parse(
            remapped,
          );
        }

        return check(remapped, schema as never);
      },
    };
  }

  return Match.compile(schema as never);
}

function cloneSchemaPayload(value: object): Record<string, unknown> {
  const source = remapObjectForSerialization(value);
  const result: Record<string, unknown> = {};

  for (const key in source) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      continue;
    }

    result[key] = source[key];
  }

  return result;
}

function seedSchemaPlaceholder(
  placeholder: object,
  source: unknown,
): Record<string, unknown> | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return undefined;
  }

  const record = source as Record<string, unknown>;

  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      continue;
    }

    (placeholder as Record<string, unknown>)[key] = record[key];
  }

  return record;
}

function toSchemaTypeDefinition<TInstance>(
  schemaClass: SerializerSchemaClass<TInstance>,
): TypeDefinition<TInstance, unknown> {
  if (!hasClassSchemaMetadata(schemaClass)) {
    validationError(
      `Invalid schema registration: ${schemaClass.name || "Anonymous"} must be decorated with Match.Schema().`,
    );
  }

  const schemaDefinition = getClassSchemaDefinition(schemaClass);
  const schemaCtor = schemaClass as SerializerClassConstructor;
  const schemaPattern = Match.fromSchema(schemaCtor);
  const placeholderStack: TInstance[] = [];

  return {
    id: schemaDefinition.schemaId,
    is: (value: unknown): value is TInstance => value instanceof schemaClass,
    serialize: (value: TInstance) => cloneSchemaPayload(value as object),
    deserialize: (value: unknown) => {
      const placeholder = placeholderStack.pop();
      const remapped = remapValueForSchemaDeserialize(value, schemaCtor);

      if (placeholder !== undefined) {
        seedSchemaPlaceholder(placeholder as object, remapped);
        return schemaPattern.parse(placeholder) as TInstance;
      }

      return schemaPattern.parse(remapped) as TInstance;
    },
    create: () => {
      const placeholder = Object.create(schemaClass.prototype) as TInstance;
      placeholderStack.push(placeholder);
      return placeholder;
    },
  };
}

export class Serializer {
  public static Field(
    options: SerializerFieldOptions = {},
  ): SerializerFieldDecorator {
    return createEsSerializerFieldDecorator(options);
  }

  /** Type registry for managing custom types */
  private readonly typeRegistry: TypeRegistry;

  private readonly runtimeOptions: {
    maxDepth: number;
    unsafeKeys: ReadonlySet<string>;
    typeRegistry: TypeRegistry;
    mapObjectForSerialization: (value: object) => Record<string, unknown>;
  };

  /** JSON indentation width when pretty printing is enabled */
  private readonly indent: number | undefined;
  /** Maximum recursion depth allowed */
  private readonly maxDepth: number;
  /** Maximum allowed RegExp pattern length during deserialization */
  private readonly maxRegExpPatternLength: number;
  /** Allow RegExp patterns that fail the safety heuristic */
  private readonly allowUnsafeRegExp: boolean;
  /** Disallowed keys that can lead to prototype pollution */
  private readonly unsafeKeys: ReadonlySet<string>;
  private readonly maxPayloadBytes: number | undefined;
  private readonly maxPayloadEntries: number | undefined;
  private readonly maxBigIntDigits: number;

  constructor(options: SerializerOptions = {}) {
    this.indent = options.pretty ? 2 : undefined;
    this.maxDepth = normalizeMaxDepth(options.maxDepth, DEFAULT_MAX_DEPTH);
    this.maxRegExpPatternLength = normalizeMaxRegExpPatternLength(
      options.maxRegExpPatternLength,
      DEFAULT_MAX_REGEXP_PATTERN_LENGTH,
    );
    this.allowUnsafeRegExp = options.allowUnsafeRegExp ?? false;
    this.unsafeKeys = DEFAULT_UNSAFE_KEYS;
    this.maxPayloadBytes = normalizeDeserializationLimit(
      options.maxPayloadBytes,
      "maxPayloadBytes",
    );
    this.maxPayloadEntries = normalizeDeserializationLimit(
      options.maxPayloadEntries,
      "maxPayloadEntries",
    );
    this.maxBigIntDigits =
      normalizeDeserializationLimit(
        options.maxBigIntDigits,
        "maxBigIntDigits",
      ) ?? DEFAULT_MAX_BIGINT_DIGITS;

    this.typeRegistry = new TypeRegistry({
      allowedTypes: options.allowedTypes ? new Set(options.allowedTypes) : null,
      regExpValidator: {
        maxPatternLength: this.maxRegExpPatternLength,
        allowUnsafe: this.allowUnsafeRegExp,
      },
      symbolPolicy: options.symbolPolicy ?? SymbolPolicy.WellKnownOnly,
    });

    this.runtimeOptions = {
      maxDepth: this.maxDepth,
      unsafeKeys: this.unsafeKeys,
      typeRegistry: this.typeRegistry,
      mapObjectForSerialization: remapObjectForSerialization,
    };

    for (const typeDef of options.types ?? []) {
      this.addType(typeDef);
    }

    for (const schemaClass of options.schemas ?? []) {
      this.addSchema(schemaClass);
    }
  }

  /**
   * Tree-mode serialization (JSON-like, type-aware): no `__graph` envelope, shared
   * references are emitted as copies and circular structures throw. This is not an
   * alias of `serialize()`, which uses graph mode and preserves identity and cycles.
   */
  public stringify<T>(value: T): string {
    const root = serializeTreeValue(
      value,
      {
        stack: new WeakSet(),
        serializingValueTypes: new WeakSet(),
        excludedTypeIds: [],
      },
      0,
      this.runtimeOptions,
    );
    return this.jsonStringify(root);
  }

  /**
   * Alias of `deserialize()` to match the historical remote-lane serializer surface.
   */
  public parse<TSchemaParsed>(
    payload: string,
    options: { schema: SerializerSchemaLike<TSchemaParsed> },
  ): TSchemaParsed;
  public parse<TSchema extends StandardSchemaV1<any, any>>(
    payload: string,
    options: { schema: TSchema },
  ): InferStandardSchemaOutput<TSchema>;
  public parse<T = unknown>(
    payload: string,
    options?: SerializerDeserializeOptions,
  ): T;
  public parse<T = unknown>(
    payload: string,
    options?: SerializerDeserializeOptions,
  ): T {
    return this.deserialize<T>(payload, options);
  }

  /**
   * Serialize an arbitrary value into a JSON string.
   */
  public serialize<T>(value: T, context?: SerializationContext): string {
    const serializationContext: SerializationContext = context ?? {
      objectIds: new WeakMap(),
      idCounter: 0,
      nodeCount: 0,
      nodes: Object.create(null),
    };

    const state: SerializeState = {
      serializingValueTypes: new WeakSet(),
      excludedTypeIds: [],
    };

    const root = serializeValue(
      value,
      serializationContext,
      state,
      0,
      this.runtimeOptions,
    );
    if (serializationContext.nodeCount === 0 && !isObjectReference(root)) {
      return this.jsonStringify(root);
    }

    const graph: SerializedGraph = {
      __graph: true,
      version: GRAPH_VERSION,
      root,
      nodes: serializationContext.nodes,
    };

    return this.jsonStringify(graph);
  }

  /**
   * Deserialize a JSON string back to its original value.
   */
  public deserialize<TSchemaParsed>(
    payload: string,
    options: { schema: SerializerSchemaLike<TSchemaParsed> },
  ): TSchemaParsed;
  public deserialize<TSchema extends StandardSchemaV1<any, any>>(
    payload: string,
    options: { schema: TSchema },
  ): InferStandardSchemaOutput<TSchema>;
  public deserialize<T = unknown>(
    payload: string,
    options?: SerializerDeserializeOptions,
  ): T;
  public deserialize<T = unknown>(
    payload: string,
    options?: SerializerDeserializeOptions,
  ): T {
    const snapshotDefault = options?.[trustedSnapshotRead]
      ? Infinity
      : undefined;
    const maxPayloadEntries =
      this.maxPayloadEntries ?? snapshotDefault ?? DEFAULT_MAX_PAYLOAD_ENTRIES;
    assertJsonPayloadLimits(
      payload,
      this.maxPayloadBytes ?? snapshotDefault ?? DEFAULT_MAX_PAYLOAD_BYTES,
      maxPayloadEntries,
    );
    const parsed = parseJsonPayload(payload);
    const schema = normalizeSchemaOption(options?.schema);
    const deserializerOptions = {
      ...this.runtimeOptions,
      typedPayloadBudget: new TypedPayloadBudget(
        maxPayloadEntries,
        this.maxBigIntDigits,
      ),
    };

    if (!isGraphPayload(parsed)) {
      const deserialized = deserializeLegacy(parsed, 0, deserializerOptions);
      return parseWithSchema(deserialized, schema) as T;
    }

    const context: DeserializationContext = {
      nodes: toNodeRecord(parsed.nodes, this.unsafeKeys),
      resolved: new Map(),
      resolving: new Set(),
      resolvingRefs: new Set(),
    };

    const deserialized = deserializeValueFn(
      parsed.root,
      context,
      0,
      deserializerOptions,
    );

    return parseWithSchema(deserialized, schema) as T;
  }

  /**
   * Register a custom type for serialization/deserialization.
   */
  public addType<TInstance, TSerialized>(
    typeDef: TypeDefinition<TInstance, TSerialized>,
  ): void {
    this.typeRegistry.addType(typeDef);
  }

  /**
   * Register a Match schema DTO class as a serializer type.
   */
  public addSchema<TInstance>(
    schemaClass: SerializerSchemaClass<TInstance>,
  ): void {
    this.addType(toSchemaTypeDefinition(schemaClass));
  }

  private jsonStringify(value: unknown): string {
    const type = typeof value;
    if (type === "bigint" || type === "symbol" || type === "function") {
      throw genericError.new({
        message: `Cannot stringify value of type "${type}"`,
      });
    }
    return JSON.stringify(value ?? null, null, this.indent);
  }
}
