import {
  DefaultErrorType,
  ErrorThrowArgs,
  IErrorDefinition,
  IErrorHelper,
  IErrorDefinitionFinal,
} from "../types/error";
import type { IErrorMeta } from "../types/meta";
import type { TagType } from "../types/tag";
import {
  symbolError,
  symbolDefinitionIdentity,
  symbolFilePath,
  symbolOptionalDependency,
} from "../types/symbols";
import { getCallerFile } from "../tools/getCallerFile";
import { deepFreeze, freezeIfLineageLocked } from "../tools/deepFreeze";
import {
  getDefinitionIdViolation,
  getTagTargetViolation,
} from "./definitionValidation";
import { getValidationError } from "./foundationErrorRegistry";
import { getTagTargetNotAllowedError } from "./tagTargetErrorRegistry";
import {
  isStandardSchemaV1,
  toValidationSchemaFromStandard,
} from "../tools/standardSchema";
import {
  isClassConstructor,
  hasParseFunction,
  isObjectRecord,
} from "../tools/typeChecks";
import { getRegisteredCheckRuntime } from "../tools/check/runtime";
import type {
  InferValidationSchemaInput,
  IValidationSchema,
  ValidationSchemaInput,
} from "../types/utilities";
import { isSameDefinition } from "../tools/isSameDefinition";

const isValidHttpCode = (value: number): boolean =>
  Number.isInteger(value) && value >= 100 && value <= 599;

const assertHttpCode = (value: number): void => {
  if (!isValidHttpCode(value)) {
    throw new RunnerError(
      "error-invalidHttpCode",
      `Error httpCode must be an integer between 100 and 599. Received: ${value}`,
      { value },
    );
  }
};

export const matchesRunnerErrorData = <
  TData extends DefaultErrorType = DefaultErrorType,
>(
  data: TData,
  partialData?: Partial<TData>,
): boolean => {
  if (partialData === undefined) {
    return true;
  }

  for (const [key, value] of Object.entries(partialData)) {
    if (data[key] !== value) {
      return false;
    }
  }

  return true;
};

const normalizeErrorDataSchema = <TData extends DefaultErrorType>(
  schema: ValidationSchemaInput<TData> | undefined,
  errorId: string,
): IValidationSchema<TData> | undefined => {
  if (schema === undefined) {
    return undefined;
  }

  if (hasParseFunction<TData>(schema)) {
    return schema;
  }

  if (isStandardSchemaV1<TData>(schema)) {
    return toValidationSchemaFromStandard(
      schema,
      (message) => new RunnerError("genericError", message, { message }),
    );
  }

  if (isClassConstructor(schema)) {
    let compiledSchema: IValidationSchema<TData> | undefined;

    return {
      parse(data: TData): TData {
        if (!compiledSchema) {
          const { Match, hasClassSchemaMetadata } = getRegisteredCheckRuntime();
          if (!hasClassSchemaMetadata(schema)) {
            throw new RunnerError(
              "validation",
              `Error data validation failed for ${errorId}: Class schema shorthand requires @Match.Schema() metadata for ${schema.name || "Anonymous"}.`,
              {
                subject: "Error data",
                id: errorId,
                originalError: "Missing @Match.Schema() metadata",
              },
            );
          }

          compiledSchema = Match.fromSchema(schema) as IValidationSchema<TData>;
        }

        return compiledSchema.parse(data);
      },
    } satisfies IValidationSchema<TData>;
  }

  let compiledSchema: IValidationSchema<TData> | undefined;

  return {
    parse(data: TData): TData {
      if (!compiledSchema) {
        const { Match } = getRegisteredCheckRuntime();
        compiledSchema = Match.compile(
          schema as never,
        ) as IValidationSchema<TData>;
      }

      return compiledSchema.parse(data);
    },
  } satisfies IValidationSchema<TData>;
};

export class RunnerError<
  TData extends DefaultErrorType = DefaultErrorType,
> extends Error {
  public readonly data!: TData;
  public readonly httpCode?: number;
  public readonly remediation?: string;
  public readonly [symbolDefinitionIdentity]?: object;
  constructor(
    public readonly id: string,
    message: string,
    data: TData,
    httpCode?: number,
    remediation?: string,
    definitionIdentity?: object,
  ) {
    super(
      remediation !== undefined
        ? `${message}\n\nRemediation: ${remediation}`
        : message,
    );
    this.data = data;
    this.name = id;
    this.httpCode = httpCode;
    this.remediation = remediation;
    this[symbolDefinitionIdentity] = definitionIdentity;
  }
}

export class ErrorHelper<
  TData extends DefaultErrorType = DefaultErrorType,
> implements IErrorHelper<TData> {
  [symbolError] = true as const;
  [symbolFilePath]: string;
  [symbolDefinitionIdentity]?: object;
  constructor(
    private readonly definition: IErrorDefinitionFinal<TData>,
    filePath: string,
    definitionIdentity?: object,
  ) {
    this[symbolFilePath] = filePath;
    this[symbolDefinitionIdentity] = definitionIdentity;
  }
  get id(): string {
    return this.definition.id;
  }
  get httpCode(): number | undefined {
    return this.definition.httpCode;
  }
  get tags(): TagType[] {
    return this.definition.tags ?? [];
  }
  get meta(): IErrorMeta {
    return this.definition.meta ?? {};
  }
  private buildRunnerError(...args: ErrorThrowArgs<TData>): RunnerError<TData> {
    const data = (args[0] ?? ({} as TData)) as TData;
    const parsed = this.definition.dataSchema
      ? this.definition.dataSchema.parse(data)
      : data;

    const message = this.definition.format(parsed);
    const remediation =
      typeof this.definition.remediation === "function"
        ? this.definition.remediation(parsed)
        : this.definition.remediation;
    return new RunnerError(
      this.definition.id,
      message,
      parsed,
      this.definition.httpCode,
      remediation,
      this[symbolDefinitionIdentity],
    );
  }
  ["new"](...args: ErrorThrowArgs<TData>): RunnerError<TData> {
    return this.buildRunnerError(...args);
  }
  throw(...args: ErrorThrowArgs<TData>): never {
    throw this.buildRunnerError(...args);
  }
  is(error: unknown): error is RunnerError<TData>;
  is(error: unknown, partialData: Partial<TData>): error is RunnerError<TData>;
  is(error: unknown, partialData?: unknown): error is RunnerError<TData> {
    const safePartialData = isObjectRecord(partialData)
      ? (partialData as Partial<TData>)
      : undefined;

    return (
      error instanceof RunnerError &&
      isSameDefinition(this, error) &&
      matchesRunnerErrorData(error.data, safePartialData)
    );
  }
  optional() {
    const wrapper = {
      inner: this as IErrorHelper<TData>,
      [symbolOptionalDependency]: true,
    } as const;
    return freezeIfLineageLocked(this, wrapper);
  }
}

/**
 * Create a new error that is going to be used
 * @param definition
 * @returns
 */
export function defineError<
  TSchema extends ValidationSchemaInput<any>,
  TData extends DefaultErrorType = InferValidationSchemaInput<TSchema> &
    DefaultErrorType,
>(
  definition: Omit<IErrorDefinition<TData>, "dataSchema"> & {
    dataSchema: TSchema;
  },
  filePath?: string,
): IErrorHelper<TData>;
export function defineError<TData extends DefaultErrorType = DefaultErrorType>(
  definition: IErrorDefinition<TData>,
  filePath?: string,
): IErrorHelper<TData>;
export function defineError<TData extends DefaultErrorType = DefaultErrorType>(
  definition: IErrorDefinition<TData>,
  filePath?: string,
) {
  const resolvedFilePath = filePath ?? getCallerFile();
  const idViolation = getDefinitionIdViolation("Error", definition.id);
  if (idViolation) {
    const registeredError = getValidationError();
    if (registeredError) {
      registeredError.throw(idViolation);
    }
    throw new RunnerError(
      "validation",
      `${idViolation.subject} validation failed for ${idViolation.id}: ${idViolation.originalError}`,
      idViolation,
    );
  }

  if (definition.httpCode !== undefined) {
    assertHttpCode(definition.httpCode);
  }

  if (!definition.format) {
    definition.format = (data) => `${JSON.stringify(data)}`;
  }

  const tagViolation = getTagTargetViolation(
    "Error",
    definition.id,
    "errors",
    definition.tags,
  );
  if (tagViolation) {
    const registeredError = getTagTargetNotAllowedError();
    if (registeredError) {
      registeredError.throw(tagViolation);
    }
    throw new RunnerError(
      "tagTargetNotAllowed",
      `${tagViolation.definitionType} "${tagViolation.definitionId}" cannot use tag "${tagViolation.tagId}" on "${tagViolation.attemptedTarget}". Allowed targets: ${tagViolation.allowedTargets.join(", ")}.`,
      tagViolation,
    );
  }

  const finalDefinition: IErrorDefinitionFinal<TData> = {
    ...definition,
    format: definition.format,
    dataSchema: normalizeErrorDataSchema(definition.dataSchema, definition.id),
  } as IErrorDefinitionFinal<TData>;
  const definitionIdentity = {};

  return deepFreeze(
    new ErrorHelper<TData>(
      finalDefinition,
      resolvedFilePath,
      definitionIdentity,
    ),
  );
}
