// Client surface of the standalone port shim (@hatch/space-sdk/client).
//
// On Muse hosting the client imports createActionClient,
// spaceQueryClient, and SafeAreaTopScrim from the Muse Space SDK.
// This file provides the same surface for the site's own hosting:
//
// - createActionClient POSTs { action, args } to ./actions (the Worker
//   entry point) and unwraps the { data } / { error } envelope the
//   Worker answers with — the same envelope the Muse runtime uses.
// - When the Worker reports that an action invalidated the site's data
//   (the "troop-invalidated" response header, set whenever an action
//   called ctx.invalidateQueries()), the query client refetches, which
//   is what the Muse hosting bridge does with the same signal.
// - spaceQueryClient carries the same conservative defaults as the
//   Muse one: 30s stale time, no refetch on window focus, bounded
//   retries, and a bottom-of-page notice for a mutation failure that
//   has no error handler of its own (so a failed save is never silent).

import { MutationCache, QueryClient } from "@tanstack/react-query";
import { createElement } from "react";

// --- failure notice -------------------------------------------------------

let failureNoticeText = null;

export function setFailureNoticeText(fn) {
  failureNoticeText = typeof fn === "function" ? fn : null;
}

function readableFailure(error) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = raw.replace(/^Error: /, "").trim();
  const crashLike =
    /^[A-Za-z]*(?:Error|Exception)\b/.test(message) ||
    message.startsWith("invalid args") ||
    message.startsWith("Failed query") ||
    message.includes("\n");
  if (message.length > 0 && message.length <= 500 && !crashLike) return message;
  return "That didn't go through — check your connection and try again.";
}

let noticeEl = null;
let noticeTimer = null;

function showFailureNotice(error) {
  if (typeof document === "undefined") return;
  const message = failureNoticeText
    ? failureNoticeText(error, readableFailure(error))
    : readableFailure(error);
  if (!noticeEl) {
    noticeEl = document.createElement("div");
    noticeEl.setAttribute("role", "alert");
    noticeEl.style.cssText = [
      "position:fixed",
      "left:50%",
      "transform:translateX(-50%)",
      "bottom:calc(1rem + env(safe-area-inset-bottom, 0px))",
      "z-index:60",
      "max-width:min(92vw, 34rem)",
      "padding:0.65rem 1rem",
      "border-radius:0.75rem",
      "background:#2e332c",
      "color:#fbf9f4",
      "font-size:0.875rem",
      "line-height:1.35",
      "box-shadow:0 8px 28px rgba(0,0,0,0.35)",
      "text-align:center",
    ].join(";");
    document.body.appendChild(noticeEl);
  }
  noticeEl.textContent = message;
  noticeEl.style.display = "block";
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (noticeEl) noticeEl.style.display = "none";
  }, 6000);
}

// --- query client ---------------------------------------------------------

export const spaceQueryClient = new QueryClient({
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      if (
        mutation.options.onError === undefined &&
        mutation.options.onSettled === undefined
      ) {
        showFailureNotice(error);
      }
    },
  }),
  defaultOptions: {
    queries: {
      retry: 2,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});

// --- action client --------------------------------------------------------

const DEFAULT_ENDPOINT = "./actions";

function resolveEndpoint(relative) {
  const href = globalThis.location?.href;
  if (typeof href !== "string" || href.length === 0) return relative;
  const base = new URL(href);
  base.hash = "";
  base.search = "";
  return new URL(relative, base).toString();
}

export function createActionClient(options = {}) {
  const endpoint = options.endpoint ?? resolveEndpoint(DEFAULT_ENDPOINT);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  return new Proxy(
    {},
    {
      get(_target, name) {
        // Symbols and the promise protocol must not become phantom
        // actions (awaiting the client would otherwise POST an action
        // named "then").
        if (typeof name !== "string") return undefined;
        if (name === "then" || name === "catch" || name === "finally") {
          return undefined;
        }
        return async (args) => {
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: name,
              args: args ?? {},
              actionCallId: crypto.randomUUID(),
            }),
          });
          if (response.headers.get("troop-invalidated")) {
            void spaceQueryClient.invalidateQueries();
          }
          const body = await response.json().catch(() => null);
          if (body && typeof body === "object" && "error" in body && body.error) {
            const message =
              typeof body.error === "string"
                ? body.error
                : (body.error?.message ?? "That didn't go through.");
            throw new Error(message);
          }
          if (!response.ok) {
            throw new Error(
              `action ${name} failed with status ${response.status}`,
            );
          }
          return body?.data;
        };
      },
    },
  );
}

// --- safe-area scrim ------------------------------------------------------

const TOP_SAFE_AREA_SCRIM_HEIGHT =
  "calc(var(--twsa-safe-area-inset-top) + min(2rem, var(--twsa-safe-area-inset-top)))";
const TOP_SAFE_AREA_INSET_HEIGHT = "var(--twsa-safe-area-inset-top)";
const TOP_SAFE_AREA_GRADIENT_MASK =
  "linear-gradient(to bottom, rgba(0, 0, 0, 1) 0%, rgba(0, 0, 0, 0.99) 10%, rgba(0, 0, 0, 0.96) 20%, rgba(0, 0, 0, 0.90) 30%, rgba(0, 0, 0, 0.80) 40%, rgba(0, 0, 0, 0.67) 50%, rgba(0, 0, 0, 0.52) 60%, rgba(0, 0, 0, 0.36) 70%, rgba(0, 0, 0, 0.20) 80%, rgba(0, 0, 0, 0.08) 90%, rgba(0, 0, 0, 0) 100%)";

/**
 * Fixed top safe-area protection for pages without a top-extending
 * header: covers the device status-bar inset with a small fade whose
 * height collapses to zero on desktop.
 */
export function SafeAreaTopScrim({
  variant = "gradient",
  backgroundColor,
  zIndex = 40,
  className,
  style,
  ...props
}) {
  const resolvedBackgroundColor =
    backgroundColor ?? style?.backgroundColor ?? "var(--bg)";
  const managedStyle = {
    ...style,
    position: "fixed",
    top: 0,
    left: 0,
    right: 0,
    zIndex,
    pointerEvents: "none",
    height:
      variant === "gradient"
        ? TOP_SAFE_AREA_SCRIM_HEIGHT
        : TOP_SAFE_AREA_INSET_HEIGHT,
    backgroundColor: resolvedBackgroundColor,
  };
  if (variant === "gradient") {
    managedStyle.maskImage = TOP_SAFE_AREA_GRADIENT_MASK;
    managedStyle.WebkitMaskImage = TOP_SAFE_AREA_GRADIENT_MASK;
  } else if (variant === "blur") {
    managedStyle.backdropFilter = style?.backdropFilter ?? "blur(12px)";
    managedStyle.WebkitBackdropFilter =
      style?.WebkitBackdropFilter ?? "blur(12px)";
  }
  return createElement("div", {
    ...props,
    "aria-hidden": props["aria-hidden"] ?? true,
    className,
    style: managedStyle,
  });
}
