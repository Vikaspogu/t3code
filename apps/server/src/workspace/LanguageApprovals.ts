import { WS_METHODS, clientRpcRequiredScopes, type AuthSessionId } from "@t3tools/contracts";
import type {
  ProjectLanguageApprovalInput,
  ProjectLanguageQuery,
  ProjectLanguageResult,
  ThreadId,
} from "@t3tools/contracts";
import { languageForPath } from "@t3tools/shared/languageServerCommands";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import type { WorkspaceLanguage } from "./WorkspaceLanguage.ts";

export const sessionActive = Effect.fn("LanguageApprovals.sessionActive")(
  function* (sessions: AuthSessionRepository["Service"], sessionId: AuthSessionId) {
    const current = yield* sessions.getById({ sessionId });
    if (Option.isNone(current)) return false;
    const session = current.value;
    return (
      session.revokedAt === null &&
      session.expiresAt.epochMilliseconds > (yield* Clock.currentTimeMillis) &&
      clientRpcRequiredScopes(WS_METHODS.projectsLanguageApproval, undefined).every((scope) =>
        session.scopes.includes(scope),
      )
    );
  },
  Effect.orElseSucceed(() => false),
);

type Approval = "approved" | "inactive" | "denied";
type Editor = {
  threadId: ThreadId;
  cwd: string;
  root: string;
  language: string;
  members: Set<string>;
  pending: Map<string, symbol>;
  active: Effect.Effect<boolean>;
  revoked?: Deferred.Deferred<void> | undefined;
};

export class LanguageApprovalWrites extends Context.Service<
  LanguageApprovalWrites,
  {
    readonly connect: (active: Effect.Effect<boolean>) => {
      update: <R>(
        input: ProjectLanguageApprovalInput,
        resolve: Effect.Effect<string | undefined, never, R>,
      ) => Effect.Effect<Approval, never, R>;
      disconnect: Effect.Effect<void>;
    };
  }
>()("t3/workspace/LanguageApprovals/LanguageApprovalWrites") {}

export class LanguageAccess extends Context.Service<
  LanguageAccess,
  {
    readonly query: (
      threadId: ThreadId,
      cwd: string,
      input: ProjectLanguageQuery,
      language: WorkspaceLanguage["Service"],
      callerActive: Effect.Effect<boolean>,
    ) => Effect.Effect<ProjectLanguageResult>;
  }
>()("t3/workspace/LanguageApprovals/LanguageAccess") {}

const inactive = { version: 1, unavailable: "inactive" } as const;

export const layer = Layer.effectContext(
  Effect.sync(() => {
    const grants = new Set<Editor>();
    const revoke = (editor: Editor) => {
      grants.delete(editor);
      for (const id of editor.members) editor.pending.delete(id);
      if (editor.revoked) Deferred.doneUnsafe(editor.revoked, Effect.void);
      editor.revoked = undefined;
    };

    // Only the authenticated WebSocket layer gets a writer. Its closure owns one connection.
    const connect: LanguageApprovalWrites["Service"]["connect"] = (active) => {
      const editors = new Map<string, Editor>();
      const pending = new Map<string, symbol>();
      let disconnected = false;
      const disconnect = Effect.sync(() => {
        disconnected = true;
        pending.clear();
        for (const editor of editors.values()) revoke(editor);
        editors.clear();
      });
      const update = Effect.fn("LanguageApprovalWrites.update")(function* <R>(
        input: ProjectLanguageApprovalInput,
        resolve: Effect.Effect<string | undefined, never, R>,
      ): Effect.fn.Return<Approval, never, R> {
        const { threadId, cwd, language, editorId, action } = input;
        const current = editors.get(editorId);
        if (disconnected) return "denied";
        if (action === "close" || action === "revoke") {
          pending.delete(editorId);
          if (current && action === "close") {
            editors.delete(editorId);
            current.members.delete(editorId);
            if (current.members.size === 0) revoke(current);
          } else if (current) revoke(current);
          return "inactive";
        }
        if (pending.size >= 64 || pending.has(editorId)) return "denied";
        if (action === "open" ? current !== undefined : !current) return "denied";
        // A close or a sibling's revoke can overtake either asynchronous check.
        const attempt = Symbol();
        pending.set(editorId, attempt);
        const [root, live] = yield* Effect.all([resolve, active]).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (pending.get(editorId) === attempt) pending.delete(editorId);
            }),
          ),
        );
        if (pending.get(editorId) !== attempt) return "denied";
        pending.delete(editorId);
        if (!root || !live) return "denied";
        const matches = (item: Editor) =>
          item.threadId === threadId &&
          item.root === root &&
          item.language === language &&
          item.cwd === cwd;
        if (action === "open") {
          if (editors.size >= 64) return "denied";
          const editor = Array.from(editors.values()).find(matches) ?? {
            threadId,
            root,
            cwd,
            language,
            active,
            pending,
            members: new Set<string>(),
          };
          editors.set(editorId, editor);
          editor.members.add(editorId);
          return grants.has(editor) ? "approved" : "inactive";
        }
        if (!current || !matches(current)) return "denied";
        if (!current.revoked) current.revoked = Deferred.makeUnsafe();
        grants.add(current);
        return "approved";
      });
      return { update, disconnect };
    };

    const query: LanguageAccess["Service"]["query"] = Effect.fn("LanguageAccess.query")(
      function* (threadId, cwd, input, language, callerActive) {
        const family = languageForPath(input.relativePath);
        const editor = Array.from(grants).find(
          (entry) => entry.threadId === threadId && entry.cwd === cwd && entry.language === family,
        );
        const generation = editor?.revoked;
        if (!editor || !generation) return inactive;
        const authorized = Effect.gen(function* () {
          if (generation !== editor.revoked) return false;
          if (!(yield* editor.active)) {
            if (generation === editor.revoked) revoke(editor);
            return false;
          }
          return generation === editor.revoked;
        });
        const result = yield* Effect.raceFirst(
          language.requestFromDisk(input, cwd, (root, kind) =>
            root === editor.root && kind === family ? authorized : Effect.succeed(false),
          ),
          Deferred.await(generation).pipe(Effect.as(inactive)),
        );
        if (result.unavailable === "inactive" || !(yield* callerActive) || !(yield* authorized))
          return inactive;
        // The last identity check and result handoff run in the same synchronous step.
        return generation === editor.revoked ? result : inactive;
      },
    );
    return Context.make(LanguageApprovalWrites, { connect }).pipe(
      Context.add(LanguageAccess, { query }),
    );
  }),
);
