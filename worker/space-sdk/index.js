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

// Privileged contracts. server/src/actions.ts imports its contract
// descriptors from "@space/privileged" — a module the Muse build
// generates from server/src/privileged.ts — and those descriptors are
// built by definePrivilegedContracts below, so this package has to
// export it (plus its companions) with the same brand strings. No
// privileged handler ever runs on the Worker: worker.ts's
// ctx.executePrivileged says so plainly. The descriptors only have to
// exist so the module graph loads exactly as it does on Muse hosting.

export const PRIVILEGED_CONTRACT_BRAND = "@hatch/space-sdk/privileged-contract/v1";

export const PRIVILEGED_HANDLERS_FORMAT = "hatch-space-privileged-handlers-v1";

export function definePrivilegedContracts(specs) {
  const contracts = {};
  for (const [name, spec] of Object.entries(specs)) {
    contracts[name] = {
      __brand: PRIVILEGED_CONTRACT_BRAND,
      name,
      request: spec.request,
      response: spec.response,
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    };
  }
  return contracts;
}

export function isPrivilegedContract(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "__brand" in value &&
    value.__brand === PRIVILEGED_CONTRACT_BRAND
  );
}

export function definePrivilegedHandlers(contracts, handlers) {
  const entries = [];
  for (const [key, handler] of Object.entries(handlers)) {
    if (handler === undefined) continue;
    const contract = contracts[key];
    if (!isPrivilegedContract(contract)) {
      throw new Error(`privileged handler '${key}' does not have a contract descriptor`);
    }
    entries.push({ contract, handler });
  }
  return { format: PRIVILEGED_HANDLERS_FORMAT, entries };
}

export function isPrivilegedHandlers(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "format" in value &&
    value.format === PRIVILEGED_HANDLERS_FORMAT &&
    Array.isArray(value.entries)
  );
}
