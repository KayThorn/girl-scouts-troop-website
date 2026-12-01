// Types for the fields macro of the standalone port shim.
// Mirrors the Muse SDK's typing: input attributes for each action's
// request fields, keyed by action name and then field name. An object
// field nests its fields, and a list field takes the fields of one
// item: FIELDS.logWorkout.sets.rpe.

/** Attributes to spread onto the `<input>` or `<textarea>` that feeds one request field. */
export type FieldProps = {
  name: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  step?: number | "any";
  type?: "email" | "url" | "number";
};

/**
 * One request schema's fields: an object field nests its own fields, a
 * list field takes the fields of one item, and every other field is
 * the attributes of its input.
 */
export type RequestFields<S> =
  S extends { shape: infer Shape }
    ? { readonly [F in keyof Shape]: RequestFields<Shape[F]> }
    : S extends { element: infer Item }
      ? RequestFields<Item>
      : S extends { unwrap(): infer Inner }
        ? RequestFields<Inner>
        : FieldProps;

type ActionRequestFields<A> =
  A extends { request: { shape: infer Shape } }
    ? { readonly [F in keyof Shape]: RequestFields<Shape[F]> }
    : Record<never, never>;

/**
 * Input attributes for each action's request fields, keyed by action
 * name and then field name.
 */
export type ActionFields<A> = {
  readonly [K in keyof A]: ActionRequestFields<A[K]>;
};

/**
 * Must be imported `with { type: "macro" }`; it reads the repo's
 * `server/src/actions.ts`, relative to the client build's working
 * directory (the repo root).
 */
export declare function actionFields<A>(): ActionFields<A>;
