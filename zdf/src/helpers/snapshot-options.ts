// Per-invocation state for the global `--output-dir <path>` / `--force` options (AC-6, FINT-17214
// G6). Kept in its own dependency-free module so `runCommand` can set it without importing it from
// file-io.ts / dependency-graph.ts — both are blanket-mocked (factory mocks) by many command tests,
// and a new import from a mocked module would break every one of them. file-io.ts re-exports
// `setOutputDirOverride` and dependency-graph.ts re-exports `setForceOverwrite`/`getForceOverwrite`,
// which are the public entry points.

let outputDirOverride: string | undefined;
let forceOverwrite = false;

/** `--output-dir`: overrides ZDF_OUTPUT_DIR / the default for this invocation. `undefined` clears it. */
export function setOutputDirOverride(dir: string | undefined): void {
  outputDirOverride = dir;
}

export function getOutputDirOverride(): string | undefined {
  return outputDirOverride;
}

/** `--force`: allow a pull to overwrite a local snapshot that holds ANOTHER env's data. */
export function setForceOverwrite(b: boolean): void {
  forceOverwrite = b;
}

export function getForceOverwrite(): boolean {
  return forceOverwrite;
}
