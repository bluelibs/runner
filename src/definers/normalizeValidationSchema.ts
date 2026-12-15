import { genericError, validationError } from "../errors";
import { Match } from "../tools/check";
import { hasClassSchemaMetadata } from "../tools/check/classSchema";
import {
  isStandardSchemaV1,
  toValidationSchemaFromStandard,
} from "../tools/standardSchema";
import { isClassConstructor, hasParseFunction } from "../tools/typeChecks";
import type {
  IValidationSchema,
  ValidationSchemaInput,
} from "../types/utilities";

type NormalizationContext = {
  definitionId: string;
  subject: string;
};

export function normalizeValidationSchema<T>(
  input: ValidationSchemaInput<T>,
  context: NormalizationContext,
): IValidationSchema<T> {
  if (hasParseFunction<T>(input)) {
    return input;
  }

  if (isStandardSchemaV1<T>(input)) {
    return toValidationSchemaFromStandard(input, (message) =>
      genericError.new({ message }),
    );
  }

  if (isClassConstructor(input)) {
    if (!hasClassSchemaMetadata(input)) {
      validationError.throw({
        subject: context.subject,
        id: context.definitionId,
        originalError: `Class schema shorthand requires @Match.Schema() metadata for ${input.name || "Anonymous"}.`,
      });
    }

    return Match.fromSchema(input) as IValidationSchema<T>;
  }

  return Match.compile(input as never) as IValidationSchema<T>;
}

export function normalizeOptionalValidationSchema<T>(
  input: ValidationSchemaInput<T> | undefined,
  context: NormalizationContext,
): IValidationSchema<T> | undefined {
  if (input === undefined) {
    return undefined;
  }

  return normalizeValidationSchema(input, context);
}
