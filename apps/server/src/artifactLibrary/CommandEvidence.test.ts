import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeMessage,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { commandEvidence, commandRequest } from "./CommandEvidence.ts";
import { safeLabel, safeRequest, sanitizeExecution } from "./CommandSanitizer.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const threadId = ThreadId.make("thread");
const providerThreadId = ProviderThreadId.make("provider-thread");
const providerTurnId = ProviderTurnId.make("provider-turn");
const nativeItemRef = {
  driver: ProviderDriverKind.make("pi"),
  nativeId: "shell",
  strength: "strong" as const,
};
const run = makeRun(threadId, RunId.make("run"), now, { providerThreadId });
const command = makeTurnItem(threadId, TurnItemId.make("command"), now, {
  type: "command_execution",
  runId: run.id,
  providerThreadId,
  providerTurnId,
  nativeItemRef,
  input: "gcloud container clusters resize demo",
});

it("keeps infrastructure commands through simple wrappers and skips shell noise", () => {
  const input = "gcloud container clusters resize demo --region us-east4 --num-nodes=10";
  for (const line of [input, `/bin/bash -lc '${input}'`, `/usr/bin/zsh -lc "${input}"`]) {
    assert.deepEqual(sanitizeExecution(line, "Increase cache"), {
      command: input,
      request: "Increase cache",
      redacted: false,
    });
  }
  for (const line of [
    "sudo kubectl get pods",
    "rtk proxy helm list",
    "terraform plan",
    "docker ps",
    "kubectl get pods 2>&1",
    "helm list 2>/dev/null",
  ]) {
    assert.equal(sanitizeExecution(line, null).command, line);
  }
  assert.equal(
    sanitizeExecution("sudo /usr/local/bin/kubectl get pods", null).command,
    "sudo kubectl get pods",
  );
  assert.deepEqual(sanitizeExecution("kubectl get pods 2>&1 | grep canary | head", null), {
    command: "kubectl get pods 2>&1 | [redacted]",
    request: null,
    redacted: true,
  });
  for (const line of [
    "echo kubectl get pods",
    "rtk git log --grep=terraform",
    "/bin/bash -lc 'ls -la'",
    "kubectl-helper get pods",
    "[redacted]",
    "sudo kubectl [redacted]",
    "kubectl '[redacted]'",
    "kubectl get pods | sh",
    "kubectl get pods | head && cat canary",
    "kubectl get $(cat canary) | head",
    "kubectl get pods > /tmp/canary",
    "az aks show && cat canary",
    "echo $(cat canary)",
    "az 'canary",
    "eval canary",
    "sh -c 'echo canary'",
    "cmd && cat canary",
    "cat <<EOF\ncanary\nEOF",
    "az \u0000canary",
  ]) {
    assert.deepEqual(sanitizeExecution(line, "Increase cache"), {
      command: null,
      request: null,
      redacted: true,
    });
  }
});

it("masks credentials before indexing command, request and title text", () => {
  for (const secret of [
    "FOO=canary",
    "--client-secret canary",
    "--token='canary second'",
    "-p canary",
    "-H 'Authorization: Bearer canary'",
    "https://u:canary@example.org",
    "ghp_canary0000000",
    "/run/secrets/canary",
    "cat .env.canary",
    "--key-file ./canary.json",
    "--subscription-key=canary",
    "secret: canary",
    "X-Api-Key: canary",
    "Bearer canary",
  ]) {
    const result = sanitizeExecution("az aks " + secret, "Scale cluster " + secret);
    assert.notMatch(JSON.stringify(result), /canary|second/u, secret);
    assert.isTrue(result.redacted);
  }
  for (const request of [
    "Run it using --password\ncanary",
    "Set API_KEY=\ncanary",
    "This is the token\ncanary",
    "Set FOO=\ncanary",
    'Use --password "open\ncanary"',
    "use --sas-token canary",
    "use .env/secret-canary",
    "Use --client-key=canary",
    "password canary",
  ]) {
    assert.notInclude(safeRequest(request) ?? "", "canary", request);
  }
  assert.equal(safeLabel("Cache plan\nAuthorization: Bearer canary"), "Cache plan");
  assert.equal(safeLabel("Token refresh"), "Token refresh");
});

it("accepts only confirmed executions and preserves the reported exit code", () => {
  assert.deepEqual(commandEvidence({ ...command, exitCode: 0 }), {
    command: command.input,
    outcome: "succeeded",
    exitCode: 0,
  });
  const input = "az aks nodepool scale";
  assert.deepEqual(commandEvidence({ ...command, input, exitCode: 3 }), {
    command: input,
    outcome: "failed",
    exitCode: 3,
  });
  assert.equal(commandEvidence({ ...command, status: "failed", exitCode: 0 })?.outcome, "failed");
  assert.equal(
    commandEvidence({ ...command, status: "interrupted", exitCode: 0 })?.outcome,
    "interrupted",
  );
  assert.deepEqual(commandEvidence({ ...command, commandExecutionEvidence: "succeeded" }), {
    command: command.input,
    outcome: "succeeded",
  });
  for (const status of ["completed", "interrupted", "cancelled", "failed", "running"] as const) {
    assert.isNull(commandEvidence({ ...command, status, output: "Exit code 0" }));
    assert.isNull(
      commandEvidence({ ...command, status, toolNonExecutionKind: "declined", exitCode: 0 }),
    );
  }
  assert.isNull(commandEvidence({ ...command, status: "running", exitCode: 0 }));
  assert.isNull(commandEvidence({ ...command, nativeItemRef: null, exitCode: 0 }));
  for (const driver of ["codex", "muse", "cursor"]) {
    assert.isNull(
      commandEvidence({
        ...command,
        nativeItemRef: {
          ...nativeItemRef,
          driver: ProviderDriverKind.make(driver),
        },
        exitCode: 0,
      }),
    );
  }
  assert.isNull(
    commandEvidence({
      ...command,
      status: "failed",
      exitCode: 2,
      nativeItemRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "old",
        strength: "strong",
      },
    }),
  );
});

it("ignores pasted examples and unlinked Monitor launches", () => {
  const monitor = makeTurnItem(threadId, TurnItemId.make("monitor"), now, {
    type: "dynamic_tool",
    toolName: "Monitor",
    input: { command: command.input },
    nativeItemRef: { ...nativeItemRef, driver: ProviderDriverKind.make("claudeAgent") },
    output: { taskId: "some-id" },
  });
  assert.isNull(commandEvidence(monitor));
  const linked = { ...monitor, commandExecutionEvidence: "unknown" as const };
  assert.deepEqual(commandEvidence(linked), { command: command.input, outcome: "unknown" });
  assert.isNull(commandEvidence({ ...linked, toolName: "Other" }));
  assert.isNull(commandEvidence({ ...linked, nativeItemRef }));
  assert.isNull(commandEvidence({ ...linked, toolNonExecutionKind: "denied" }));
  assert.isNull(
    commandEvidence(
      makeTurnItem(threadId, TurnItemId.make("pasted"), now, {
        type: "user_message",
        inputIntent: "turn_start",
        messageId: run.userMessageId,
        createdBy: "user",
        creationSource: "web",
        text: command.input,
        attachments: [],
      }),
    ),
  );
});

it.effect(
  "links the exact delivered input at dispatch across later steers and repeated delivery",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const steerId = MessageId.make("steer");
      const at = DateTime.add(now, { seconds: 1 });
      const later = DateTime.add(now, { seconds: 2 });
      const steer = makeTurnItem(threadId, TurnItemId.make("steer"), now, {
        type: "user_message",
        runId: run.id,
        messageId: steerId,
        providerThreadId,
        providerTurnId,
        ordinal: 2,
        inputIntent: "steer",
        text: "Increase capacity",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        completedAt: at,
        updatedAt: at,
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("thread", makeThread(threadId, now)),
          runEvent("run", "run.created", run),
          messageUpdatedEvent(
            "initial",
            makeMessage(threadId, run.userMessageId, now, {
              role: "user",
              runId: run.id,
              text: "Check the cluster",
            }),
          ),
          messageUpdatedEvent(
            "steer",
            makeMessage(threadId, steerId, now, {
              role: "user",
              runId: run.id,
              text: steer.text,
            }),
          ),
          turnItemUpdatedEvent("steer-delivered", steer),
          turnItemUpdatedEvent("steer-again", steer),
        ],
      });
      const [position] = yield* sql<{
        ordinal: number;
      }>`SELECT ordinal FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steer.id}`;
      const after = { ...command, ordinal: position!.ordinal + 1, startedAt: later };
      assert.equal(
        (yield* commandRequest(sql, { ...after, startedAt: now }))?.messageId,
        run.userMessageId,
      );
      assert.equal(
        (yield* commandRequest(sql, { ...after, ordinal: 1 }))?.messageId,
        run.userMessageId,
      );
      assert.deepEqual(
        { ...(yield* commandRequest(sql, after)) },
        { messageId: steerId, text: steer.text },
      );
      assert.isNull(yield* commandRequest(sql, { ...after, runId: null }));
      assert.isNull(yield* commandRequest(sql, { ...after, providerTurnId: null }));
      assert.isNull(yield* commandRequest(sql, { ...after, providerThreadId: null }));
      yield* sink.write({
        events: [
          turnItemUpdatedEvent("ambiguous", {
            ...steer,
            id: TurnItemId.make("ambiguous"),
            messageId: MessageId.make("missing"),
          }),
        ],
      });
      assert.isNull(yield* commandRequest(sql, { ...after, ordinal: after.ordinal + 1 }));
    }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
);
