// Server surface of the standalone port shim (@hatch/space-sdk).
//
// On Muse hosting, server/src/actions.ts imports defineAction and z
// from the Muse Space SDK. This file provides the same contract for the
// site's own Cloudflare Worker: defineAction records each action's
// request/response zod schemas and handler, and worker/worker.ts
// dispatches POST /actions calls to them — parse the args with the
// request schema, run the handler with a Worker-backed ctx, validate
// the result with the response schema, and answer in the client's
// { data } / { error } envelope.
//
// The brand string matches the Muse SDK's on purpose: it is how a
// dispatcher recognizes a value as an action definition, and it stays
// stable across separately bundled copies of the module.

import { z } from "zod";

export { z };

export const ACTION_BRAND = "@hatch/space-sdk/action/v1";

export function defineAction(spec) {
  return {
    __brand: ACTION_BRAND,
    request: spec.request,
    response: spec.response,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.privileged !== undefined ? { privileged: spec.privileged } : {}),
    handler: spec.handler,
  };
}

export function isAction(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "__brand" in value &&
    value.__brand === ACTION_BRAND
  );
}
