/**
 * Types for the sliver of `transit-js` this service uses.
 *
 * The package ships no declarations. Declaring it `any` would be the quick fix
 * and the wrong one: this decoder sits on the authorisation path, and the whole
 * reason it is here rather than a hand-rolled parser is to be exact about what
 * comes out of a request body. `unknown` returns keep that honest — the caller
 * has to narrow before trusting anything.
 */
declare module "transit-js" {
  /** A decoded transit map. Only the lookup this service needs is modelled. */
  export interface TransitMap {
    get(key: unknown): unknown;
    keys(): Iterable<unknown>;
  }

  export interface Reader {
    read(text: string): unknown;
  }

  export function reader(type: "json" | "json-verbose"): Reader;

  export interface Writer {
    write(value: unknown): string;
  }

  export function writer(type: "json" | "json-verbose"): Writer;

  /** Builds the keyword form transit uses for map keys (`~:name`). */
  export function keyword(name: string): unknown;
}
