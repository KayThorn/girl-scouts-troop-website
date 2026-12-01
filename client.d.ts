// Types for the client surface of the standalone port shim.
// Mirrors the Muse SDK's client typing for the surface this site
// uses: createActionClient, spaceQueryClient, SafeAreaTopScrim,
// setFailureNoticeText, and the ApiRequest/ApiResponse helpers.

import type { QueryClient } from "@tanstack/react-query";
import type { CSSProperties, ReactElement } from "react";
import type { z, ZodType } from "zod";

export declare const spaceQueryClient: QueryClient;

export type FailureNoticeText = (error: unknown, message: string) => string;

export declare function setFailureNoticeText(
  fn: FailureNoticeText | null,
): void;

export type SafeAreaTopScrimVariant = "gradient" | "blur" | "solid";

export interface SafeAreaTopScrimProps {
  variant?: SafeAreaTopScrimVariant;
  backgroundColor?: string;
  zIndex?: number;
  className?: string;
  style?: CSSProperties;
  "aria-hidden"?: boolean | "true" | "false";
}

export declare function SafeAreaTopScrim(
  props: SafeAreaTopScrimProps,
): ReactElement;

/**
 * Request shape for an action on a typed action client, by name.
 *
 *     import { api } from "./api";
 *     import type { ApiRequest } from "@hatch/space-sdk/client";
 *     type Filter = ApiRequest<typeof api, "listArticles">;
 */
export type ApiRequest<
  C extends Record<string, (args: never) => Promise<unknown>>,
  K extends keyof C,
> = Parameters<C[K]>[0];

/**
 * Response shape for an action on a typed action client, by name.
 *
 *     import { api } from "./api";
 *     import type { ApiResponse } from "@hatch/space-sdk/client";
 *     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
 */
export type ApiResponse<
  C extends Record<string, (args: never) => Promise<unknown>>,
  K extends keyof C,
> = Awaited<ReturnType<C[K]>>;

type ClientActionShape = {
  request: ZodType;
  response: ZodType;
};

type ActionResponse<D> =
  D extends { response: infer R } ? z.infer<R> : never;

export type ActionClient<A extends Record<string, ClientActionShape>> = {
  [K in keyof A]: (
    args: z.input<A[K]["request"]>,
  ) => Promise<ActionResponse<A[K]>>;
};

export interface ClientOptions {
  /** Override the action endpoint (defaults to `./actions` resolved against `location.href`). */
  endpoint?: string;
  /** Inject a custom fetch (mostly for tests). */
  fetch?: typeof globalThis.fetch;
}

export declare function createActionClient<
  A extends Record<string, ClientActionShape>,
>(options?: ClientOptions): ActionClient<A>;
