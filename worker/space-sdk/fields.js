// Build-time macro for the standalone port (@hatch/space-sdk/fields).
//
// Used by the client as:
//
//   import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
//   const FIELDS = actionFields<typeof Actions>();
//
// Bun runs this function while bundling the client and inlines the
// result: each action's request fields as form-input attributes
// (maxLength, min/max, step, required, type), read from the same zod
// request schemas the server enforces — so the page and the server
// can't disagree about a field's limits, and the bundle carries no
// copy of the schemas themselves. It reads server/src/actions.ts
// relative to the build's working directory (the repo root), exactly
// like the Muse SDK's macro does.

import { createRequire } from "node:module";
import { join } from "node:path";

export function actionFields() {
  const actionsPath = join(process.cwd(), "server", "src", "actions.ts");
  const loaded = createRequire(join(process.cwd(), "package.json"))(actionsPath);
  if (loaded.Actions === undefined) {
    throw new Error(`actionFields: ${actionsPath} does not export \`Actions\``);
  }
  const fields = {};
  for (const [action, definition] of Object.entries(loaded.Actions)) {
    fields[action] = describeRequest(definition.request);
  }
  return fields;
}

// Form-input attributes read from a zod request schema. Wrapper
// schemas (optional/nullable/default/…) are unwrapped; a field inside
// an optional section or a list item is never `required`, because the
// server accepts the section left empty.
const WRAPPERS = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "catch",
]);
const INTEGER_FORMATS = new Set(["safeint", "int32", "uint32", "int64", "uint64"]);

function describeRequest(schema) {
  const node = schema;
  if (node?._zod?.def.type !== "object") {
    return {};
  }
  return describe(node, "", new Set());
}

function describe(start, name, active, parentOptional = false) {
  let node = start;
  let optional = parentOptional;
  while (WRAPPERS.has(node._zod.def.type) && node._zod.def.innerType !== undefined) {
    if (node._zod.def.type !== "readonly" && node._zod.def.type !== "catch") {
      optional = true;
    }
    node = node._zod.def.innerType;
  }
  const def = node._zod.def;
  if (def.type === "object" && def.shape !== undefined) {
    if (active.has(node)) return {};
    active.add(node);
    const fields = {};
    for (const [field, child] of Object.entries(def.shape)) {
      fields[field] = describe(child, field, active, optional);
    }
    active.delete(node);
    return fields;
  }
  if (def.type === "array" && def.element !== undefined) {
    return describe(def.element, name, active, true);
  }
  return scalar(node, name, optional);
}

function scalar(node, name, optional) {
  const props = { name };
  const bag = node._zod.bag;
  if (node._zod.def.type === "string") {
    if (bag.minimum !== undefined && bag.minimum > 0) {
      props.minLength = bag.minimum;
      if (!optional) props.required = true;
    }
    if (bag.maximum !== undefined) props.maxLength = bag.maximum;
    if (bag.format === "email" || bag.format === "url") {
      props.type = bag.format;
      if (!optional) props.required = true;
    }
    return props;
  }
  if (node._zod.def.type === "number") {
    // An exclusive bound on an integer becomes the next allowed whole
    // number; on a decimal it stays the bound itself (HTML has no
    // exclusive bound), and the server still rejects the bound itself.
    const integer = bag.format !== undefined && INTEGER_FORMATS.has(bag.format);
    const step = integer ? 1 : 0;
    props.type = "number";
    props.step = integer ? 1 : "any";
    if (!optional) props.required = true;
    const min = tightest(Math.max, bag.minimum, bag.exclusiveMinimum, step);
    const max = tightest(Math.min, bag.maximum, bag.exclusiveMaximum, -step);
    if (min !== undefined) props.min = min;
    if (max !== undefined) props.max = max;
  }
  return props;
}

// `.int()` adds the safe-integer range as its own bound; it is not a
// limit a person could reach by typing, so it never becomes an
// attribute.
function tightest(pick, inclusive, exclusive, integerStep) {
  const bounds = [inclusive, exclusive === undefined ? undefined : exclusive + integerStep].filter(
    (bound) =>
      bound !== undefined &&
      Number.isFinite(bound) &&
      Math.abs(bound) < Number.MAX_SAFE_INTEGER,
  );
  return bounds.length === 0 ? undefined : bounds.reduce(pick);
}
