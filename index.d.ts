// Types for the standalone port shim (@hatch/space-sdk).
//
// These mirror the Muse Space SDK's types for exactly the surface
// server/src/actions.ts uses, so the action code typechecks the same
// way it does on Muse hosting. The database type is the portable
// subset the Muse SDK itself documents for both of its runtimes
// (select/insert/update/delete/run/all/get/batch — no transaction:
// D1 rejects SQL BEGIN from Worker bindings, and this site's actions
// never use one).

import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { z } from "zod";

export { z };

export type SpaceDb<
  TSchema extends Record<string, unknown> = Record<string, never>,
> = Pick<
  LibSQLDatabase<TSchema>,
  "select" | "insert" | "update" | "delete" | "run" | "all" | "get" | "batch"
>;

export type SpaceDbAccessor = <
  TSchema extends Record<string, unknown> = Record<string, never>,
>() => SpaceDb<TSchema>;

export type BlobPutData = string | ArrayBuffer | ArrayBufferView | Blob;

export interface BlobPutOptions {
  readonly contentType?: string;
  readonly public?: boolean;
}

export interface BlobUrlOptions {
  readonly expiresInSeconds?: number;
  readonly public?: boolean;
}

export interface BlobMetadata {
  readonly key: string;
  readonly contentType: string;
  readonly size: number;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly visibility: "private" | "public";
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly public: boolean;
}

export interface BlobClient {
  put(key: string, data: BlobPutData, options?: BlobPutOptions): Promise<void>;
  getUrl(key: string, options?: BlobUrlOptions): Promise<string>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<BlobMetadata | null>;
  list(prefix?: string): Promise<BlobMetadata[]>;
}

export interface AgentTaskOptions {
  expectsAction?: string;
  dedupeKey?: string;
  allowParallel?: boolean;
}

export interface AgentTaskResult {
  ok: boolean;
  taskId?: string;
  finalResponse?: string;
  statusMessage?: string;
  failureReason?: string;
  expectedAction?: string;
  completedAction?: string;
}

export interface Ctx {
  readonly slug: string;
  readonly invocationId: string;
  readonly spaceDir: string;
  readonly db: SpaceDbAccessor;
  readonly blobs: BlobClient;
  readonly agent: {
    spawnTask(message: string, options?: AgentTaskOptions): Promise<AgentTaskResult>;
    send(message: string, options?: AgentTaskOptions): Promise<AgentTaskResult>;
    status(taskId: string): Promise<{ status: string }>;
  };
  readonly inference: {
    complete(
      prompt: string,
      options?: { schema?: unknown; system?: string; timeout_secs?: number },
    ): Promise<unknown>;
  };
  readonly tool: {
    generate_media(
      prompt: string,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
  invalidateQueries(invalidation?: unknown): void;
  executePrivileged(contract: unknown, args: unknown): Promise<unknown>;
}

export declare const ACTION_BRAND: "@hatch/space-sdk/action/v1";

export interface ActionDefinition<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  readonly __brand: typeof ACTION_BRAND;
  readonly request: Req;
  readonly response: Res;
  readonly description?: string;
  readonly privileged?: readonly unknown[];
  readonly handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}

export declare function defineAction<
  Req extends z.ZodType,
  Res extends z.ZodType,
>(spec: {
  request: Req;
  response: Res;
  description?: string;
  privileged?: readonly unknown[];
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}): ActionDefinition<Req, Res>;

export declare function isAction(value: unknown): boolean;

export type ActionsModule = Record<string, ActionDefinition>;
