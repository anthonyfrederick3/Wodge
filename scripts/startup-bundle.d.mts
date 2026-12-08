/**
 * Types for the hand-written checker.
 *
 * The module is `.mjs` because `scripts/check-startup-bundle.mjs` runs it under
 * plain Node with no build step; this is what lets the app's typecheck and its test
 * see the same shapes.
 */

export interface ManifestChunk {
  readonly file: string;
  readonly isEntry?: boolean;
  readonly imports?: readonly string[];
  readonly dynamicImports?: readonly string[];
  readonly css?: readonly string[];
}

export type Manifest = Record<string, ManifestChunk>;

export interface LazySubject {
  readonly name: string;
  readonly pattern: RegExp;
}

export type ReadFile = (file: string) => string | undefined;

export declare const LAZY_ONLY: readonly LazySubject[];
export declare const APP_ENTRY: string;
export declare const eagerFiles: (manifest: Manifest, entry?: string) => string[];
export declare const lazyFiles: (manifest: Manifest) => string[];
export declare const offenders: (
  manifest: Manifest,
  read: ReadFile,
  subjects?: readonly LazySubject[],
) => { file: string; name: string }[];
export declare const presence: (
  manifest: Manifest,
  read: ReadFile,
  subjects?: readonly LazySubject[],
) => { name: string; inBuild: boolean }[];
