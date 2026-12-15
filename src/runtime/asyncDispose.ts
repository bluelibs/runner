type SymbolWithAsyncDispose = typeof Symbol & {
  readonly asyncDispose?: symbol;
};

/**
 * Resolves the well-known `Symbol.asyncDispose` symbol when available,
 * falling back to `Symbol.for("Symbol.asyncDispose")` to match TypeScript's
 * Explicit Resource Management downlevel convention on older runtimes.
 */
export function getAsyncDisposeSymbol(
  symbolRef: SymbolWithAsyncDispose = Symbol,
): typeof Symbol.asyncDispose {
  return (symbolRef.asyncDispose ??
    Symbol.for("Symbol.asyncDispose")) as typeof Symbol.asyncDispose;
}

/**
 * Runtime symbol key used to attach `[Symbol.asyncDispose]()` methods safely
 * across Node, browser, edge, and universal targets.
 */
export const asyncDisposeSymbol: typeof Symbol.asyncDispose =
  getAsyncDisposeSymbol();
