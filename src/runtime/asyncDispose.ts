type SymbolWithAsyncDispose = typeof Symbol & {
  readonly asyncDispose?: symbol;
};

/**
 * Resolves `typeof Symbol.asyncDispose` when ambient disposable types are
 * present (`ESNext.Disposable` or `@types/node`), and `never` otherwise so
 * downstream consumers compiling with `skipLibCheck: false` and older `lib`
 * targets do not fail with `TS2550`.
 */
export type AsyncDisposeSymbolKey = SymbolConstructor extends {
  readonly asyncDispose: infer K extends symbol;
}
  ? K
  : never;

/**
 * Conditional async-disposal mixin exposing `[Symbol.asyncDispose]()` whenever
 * ambient disposable types are available.
 */
export type WithAsyncDispose = Record<
  AsyncDisposeSymbolKey,
  () => Promise<void>
>;

/**
 * Resolves `Symbol.asyncDispose` dynamically when available, falling back to
 * `Symbol.for("Symbol.asyncDispose")` on runtimes without a native symbol.
 */
export function getAsyncDisposeSymbol(
  symbolRef: SymbolWithAsyncDispose = Symbol,
): symbol {
  return symbolRef.asyncDispose ?? Symbol.for("Symbol.asyncDispose");
}

/**
 * Attaches a non-enumerable `[Symbol.asyncDispose]()` method to a runtime
 * instance at creation time so consumer polyfills installed before `run()`
 * are honored without module-load side effects.
 */
export function attachAsyncDispose(
  target: object,
  dispose: () => Promise<void>,
  symbolRef: SymbolWithAsyncDispose = Symbol,
): void {
  Object.defineProperty(target, getAsyncDisposeSymbol(symbolRef), {
    value: dispose,
    configurable: true,
    writable: true,
    enumerable: false,
  });
}
