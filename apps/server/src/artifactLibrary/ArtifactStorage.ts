import {
  artifactContentType,
  ArtifactLibraryError,
  type ArtifactLibraryManageInput,
  type ArtifactLibraryReadInput,
  type ArtifactLibraryRemovalInput,
  type ArtifactLibrarySaveInput,
  type ThreadId,
  type ProjectId,
  type RunId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import { extractArtifactText } from "../provider/DocumentText.ts";
import { searchableThreadCondition } from "../orchestration-v2/messageSearchIndex.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { insufficientSpace, invalidSource, type makeArtifactFiles } from "./ArtifactFiles.ts";
import { libraryItem, type makeArtifactSearch, type SearchRow, words } from "./ArtifactSearch.ts";
import { resolveSelection } from "./ArtifactSelections.ts";
import { safeFileName, safeLabel } from "./CommandSanitizer.ts";
import { artifactSnippet, documentExtension } from "./ArtifactIndex.ts";

const encoder = new TextEncoder();
const isComplete = (row: Revision) => row.state === "saved" || row.state === "linked";
const linkOnly = (bytes: Uint8Array) => {
  const text = new TextDecoder().decode(bytes).trim();
  return /^(?:<?(?:https?|file):\/\/[^\s<>]+>?|\[[^\]\n]*\]\([^\s()]+\)|(?:\.{0,2}\/|~\/|[a-z]:[\\/])[^\s]+|[^\s]+\/[^\s]+\.[a-z0-9]{1,8})$/i.test(
    text,
  );
};
const encodeFingerprint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const missing = new ArtifactLibraryError({
  code: "not_found",
  message: "This Library item is unavailable.",
});
const disabled = new ArtifactLibraryError({
  code: "library_disabled",
  message: "Artifact Library is disabled.",
});
const changed = new ArtifactLibraryError({
  code: "version_conflict",
  message: "The saved versions changed. Review them again.",
});
const conflict = new ArtifactLibraryError({
  code: "operation_conflict",
  message: "This save request was already used for a different item.",
});
const pending = new ArtifactLibraryError({
  code: "save_pending",
  message: "Resolve the pending Library save first.",
});
const failed = new ArtifactLibraryError({
  code: "unavailable",
  message: "Could not save this item. Retry the save.",
});
const isLibraryError = Schema.is(ArtifactLibraryError);
const storageError = (error: unknown) => (isLibraryError(error) ? error : failed);

export interface DirectSave {
  readonly threadId: ThreadId;
  readonly operationId: string;
  readonly runId?: RunId;
  readonly expectedGeneration?: string;
  readonly expectedProjectId?: ProjectId;
  readonly id?: string;
  readonly baseVersion?: number;
  readonly createSeparately?: boolean;
  readonly from?: { readonly projectId: ProjectId; readonly id: string; readonly version: number };
  readonly source: { readonly kind: "content"; readonly name: string; readonly text: string };
}
export const nextArtifactVersion = Effect.fn("ArtifactStorage.nextVersion")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const [row] = yield* sql<{ version: number }>`SELECT 1+max(
    coalesce((SELECT max(version) FROM artifact_plan_versions WHERE artifact_id=${id}),0),
    coalesce((SELECT version FROM artifact_retired_versions WHERE artifact_id=${id}),0)) AS version`;
  return row!.version;
});

interface Revision extends SearchRow {
  rowId: number;
  sourceRunId: string | null;
  digest: string | null;
  attachmentId: string | null;
  workspacePath: string | null;
  size: number;
}
export interface ArtifactData {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly mimeType: string;
}
export function makeArtifactStorage(options: {
  sql: SqlClient.SqlClient;
  files: Effect.Success<ReturnType<typeof makeArtifactFiles>>;
  search: ReturnType<typeof makeArtifactSearch>;
  settings: ServerSettings.ServerSettingsService["Service"];
  guard: (before?: number) => Effect.Effect<number, ArtifactLibraryError>;
  current: () => number;
  isCurrentGeneration: (generation: string) => boolean;
  worker: Semaphore.Semaphore;
  notify: Effect.Effect<void>;
  reserve: (bytes: number) => boolean;
  reservePending: () => Effect.Effect<boolean, ArtifactLibraryError>;
}) {
  const { sql, files, search, guard, settings, worker, notify } = options;
  const { planSource, planVisible, planFields } = search;
  const invalidate = sql`UPDATE artifact_library_state SET generation=generation+1`;
  const checked = <A, E>(before: number, operation: Effect.Effect<A, E>) =>
    settings.withSettingsSnapshot((snapshot) =>
      Effect.gen(function* () {
        if (!snapshot.enableArtifactLibrary || options.current() !== before) return yield* disabled;
        return yield* sql.withTransaction(operation);
      }),
    );
  const owner = (id: ThreadId) => sql<{ cwd: string; projectId: string }>`
    SELECT coalesce(json_extract(threads.payload_json,'$.worktreePath'),projects.workspace_root) AS cwd,
    projects.project_id AS "projectId" FROM orchestration_v2_projection_threads threads
    JOIN projection_projects projects ON projects.project_id=threads.project_id
    WHERE threads.thread_id=${id} AND projects.deleted_at IS NULL AND projects.archived_at IS NULL
      AND ${searchableThreadCondition(sql)} AND NOT EXISTS (
        SELECT 1 FROM artifact_project_removal r WHERE r.project_id=projects.project_id)`;
  const authorized = (id: string, projectId?: string) => sql<Revision>`
    SELECT ${planFields},v.row_id AS "rowId",v.run_id AS "sourceRunId",v.digest,v.attachment_id AS "attachmentId",
      v.workspace_path AS "workspacePath",v.size_bytes AS size FROM artifact_plan_versions v ${planSource}
    WHERE v.artifact_id=${id} AND v.version IS NOT NULL AND ${planVisible}
      ${projectId === undefined ? sql`` : sql`AND projects.project_id=${projectId}`} ORDER BY v.version`;
  const revision = Effect.fn("ArtifactStorage.revision")(function* (
    { id, version }: ArtifactLibraryReadInput,
    projectId?: string,
  ) {
    const rows = yield* authorized(id, projectId);
    const row =
      version === undefined ? rows.at(-1) : rows.find((entry) => entry.version === version);
    if (!row) return yield* missing;
    return {
      row,
      versions: rows.map((entry) => entry.version),
      approvedVersions: rows.filter((entry) => entry.accepted).map((entry) => entry.version),
    };
  });
  const bytesFor = Effect.fn("ArtifactStorage.bytesFor")(function* (row: Revision) {
    if (row.digest) return yield* files.readBytes(row.digest, row.size);
    if (!row.attachmentId) return yield* missing;
    const bytes = yield* files.attachment(row.attachmentId);
    if (bytes.length !== row.size) return yield* missing;
    return bytes;
  });
  const verify = Effect.fn("ArtifactStorage.verify")(function* (before: number, row: Revision) {
    yield* guard(before);
    const current = yield* revision(row, row.projectId);
    const latest = current.row;
    if (
      latest.rowId !== row.rowId ||
      latest.digest !== row.digest ||
      latest.attachmentId !== row.attachmentId ||
      latest.independent !== row.independent ||
      latest.state !== row.state
    )
      return yield* missing;
    return current;
  });
  const read = Effect.fn("ArtifactStorage.read")(function* (
    input: ArtifactLibraryReadInput,
    before: number,
    projectId?: ProjectId,
    extractText = false,
  ) {
    const { row } = yield* revision(input, projectId);
    const text =
      row.kind === "plan" ||
      row.kind === "message" ||
      ((row.mime === "text/plain" || row.mime === "text/markdown") && row.size <= 1024 * 1024);
    let markdown = "";
    let snippet: string | undefined;
    const query =
      row.indexStatus === "full" || row.indexStatus === "partial" ? input.query : undefined;
    if (isComplete(row) && (text || query || extractText)) {
      const bytes = yield* bytesFor(row);
      if (extractText) markdown = (yield* extractArtifactText(bytes, documentExtension(row))).text;
      else if (text) markdown = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
      if (query) snippet = yield* artifactSnippet(bytes, documentExtension(row), query);
    }
    const { row: verified, versions, approvedVersions } = yield* verify(before, row);
    return {
      item: libraryItem(verified),
      versions,
      approvedVersions,
      markdown,
      ...(snippet && snippet !== markdown.trim() ? { snippet } : {}),
    };
  }, Effect.mapError(storageError));
  const assetMetadata = Effect.fn("ArtifactStorage.assetMetadata")(function* (
    input: ArtifactLibraryReadInput,
  ) {
    const before = yield* guard();
    const { row } = yield* revision(input);
    if (!input.version || !row.name || !row.mime || row.state !== "saved") return yield* missing;
    yield* guard(before);
    return { fileName: row.name, mimeType: row.mime };
  }, Effect.mapError(storageError));
  const resource = Effect.fn("ArtifactStorage.resource")(function* (
    input: ArtifactLibraryReadInput,
  ) {
    const before = yield* guard();
    const { row } = yield* revision(input);
    if (!input.version || row.state !== "saved" || !row.name || !row.mime) return yield* missing;
    const bytes = yield* bytesFor(row);
    yield* verify(before, row);
    return { bytes, fileName: row.name, mimeType: row.mime } satisfies ArtifactData;
  }, Effect.mapError(storageError));
  const removal = Effect.fn("ArtifactStorage.removal")(function* ({
    threadId,
  }: ArtifactLibraryRemovalInput) {
    const [summary] = yield* sql<{ removed: number; kept: number; pending: number }>`
      SELECT count(DISTINCT CASE WHEN kept=0 THEN artifact_id END) +
        (SELECT count(*) FROM artifact_commands WHERE thread_id=${threadId}) AS removed,
        count(DISTINCT CASE WHEN kept=1 THEN artifact_id END) AS kept,
        count(*) FILTER(WHERE keep_pending=1 OR workspace_path IS NOT NULL) AS pending
      FROM artifact_plan_versions WHERE thread_id=${threadId}
      HAVING EXISTS (SELECT 1 FROM orchestration_v2_projection_threads threads
        JOIN projection_projects projects ON projects.project_id=threads.project_id
        WHERE threads.thread_id=${threadId} AND projects.deleted_at IS NULL AND threads.deleted_at IS NULL)`;
    if (!summary) return yield* missing;
    return summary;
  }, Effect.mapError(storageError));
  const usage = Effect.fn("ArtifactStorage.usage")(function* () {
    const [row] = yield* sql<{ bytes: number }>`SELECT coalesce(sum(size),0) AS bytes FROM (
      SELECT max(v.size_bytes) AS size FROM artifact_plan_versions v ${planSource}
        WHERE v.digest IS NOT NULL AND v.version IS NOT NULL AND v.save_state IN ('saved','linked') AND ${planVisible} GROUP BY v.digest
      UNION ALL SELECT v.size_bytes+v.sidecar_bytes AS size FROM artifact_plan_versions v ${planSource}
        WHERE v.attachment_id IS NOT NULL AND v.save_state='saved' AND ${planVisible})`;
    const availableBytes = yield* files.available;
    return { bytes: row?.bytes ?? 0, availableBytes, lowSpace: availableBytes <= files.reserve };
  });
  const versionSet = Effect.fn("ArtifactStorage.versionSet")(function* (
    input: ArtifactLibraryManageInput,
  ) {
    const rows = yield* authorized(input.id);
    const latest = rows.at(-1);
    if (!latest) return yield* missing;
    const approval = input.action === "approve" || input.action === "unapprove";
    const target = approval ? rows.find((row) => row.version === input.version) : latest;
    if (
      target?.version !== input.version ||
      rows.length !== input.versions.length ||
      rows.some((row, i) => row.version !== input.versions[i])
    )
      return yield* changed;
    const [protectedSet] =
      yield* sql`SELECT 1 FROM artifact_project_removal WHERE project_id=${target.projectId}
      UNION ALL SELECT 1 WHERE ${!approval ? 1 : 0} AND (SELECT count(*) FROM artifact_plan_versions WHERE artifact_id=${input.id})<>${rows.length} LIMIT 1`;
    if (protectedSet) return yield* changed;
    return { rows, latest, target };
  });
  const loadMessage = Effect.fn("ArtifactStorage.loadMessage")(function* (
    threadId: string,
    id: string,
  ) {
    const [source] = yield* sql<{ text: string; runId: string | null }>`
      SELECT json_extract(m.payload_json,'$.text') AS text,m.run_id AS "runId"
      FROM orchestration_v2_projection_messages m
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id AND r.thread_id=m.thread_id
      WHERE m.message_id=${id} AND m.thread_id=${threadId} AND m.streaming=0 AND m.role IN ('assistant','user')
        AND (m.run_id IS NULL OR r.status<>'rolled_back')
        AND json_extract(m.payload_json,'$.workflowScript') IS NOT 1`;
    if (!source?.text?.trim()) return yield* missing;
    return source;
  });

  const prepare = Effect.fn("ArtifactStorage.prepare")(function* (
    input: ArtifactLibrarySaveInput | DirectSave,
    cwd: string,
  ) {
    const source = input.source;
    if (source.kind === "workspace") {
      const result = yield* files.workspace(cwd, source.path);
      return {
        ...result,
        kind: result.mimeType === "text/html" ? "html" : "file",
        messageId: null,
        runId: null,
        title: result.name,
      };
    }
    if (source.kind === "content") {
      const mimeType = artifactContentType(source.name);
      if (
        (!mimeType?.startsWith("text/") && mimeType !== "application/json") ||
        !source.text.trim() ||
        /[\\/\0]/.test(source.name) ||
        source.name.startsWith(".")
      )
        return yield* invalidSource;
      return {
        bytes: encoder.encode(source.text),
        kind: mimeType === "text/html" ? "html" : "file",
        mimeType,
        name: source.name,
        relative: null,
        messageId: null,
        runId: null,
        title: source.name,
      };
    }
    if (source.kind === "command") {
      const command = yield* search.readCommand(source.id);
      if (!command?.command || command.item.threadId !== input.threadId) return yield* missing;
      return {
        bytes: encoder.encode(command.command),
        kind: "file",
        mimeType: "text/plain",
        name: "command.txt",
        relative: null,
        messageId: null,
        runId: null,
        title: command.item.title,
      };
    }
    if (source.kind === "restore") return yield* invalidSource;
    const message = yield* loadMessage(input.threadId, source.messageId);
    return {
      bytes: encoder.encode(message.text),
      kind: "message",
      mimeType: "text/markdown",
      name: "message.md",
      relative: null,
      messageId: source.messageId,
      runId: message.runId,
      title: message.text.split(/\r?\n/, 1)[0] ?? "",
    };
  });
  const finish = Effect.fn("ArtifactStorage.finish")(function* (
    row: Revision,
    before: number,
    bytes?: Uint8Array,
  ) {
    if (!row.digest) return yield* missing;
    const digest = row.digest;
    if (bytes) {
      if ((yield* files.hash(bytes)) !== digest) return yield* changed;
      yield* files.install(row.rowId, digest, bytes);
    }
    const state =
      row.kind === "message" && linkOnly(bytes ?? (yield* files.readBytes(digest, row.size)))
        ? "linked"
        : "saved";
    return yield* checked(
      before,
      Effect.gen(function* () {
        const [origin] = yield* owner(row.threadId);
        if (origin?.projectId !== row.projectId) return yield* missing;
        const [current] =
          yield* sql`UPDATE artifact_plan_versions SET save_state=${state},workspace_path=NULL
        WHERE row_id=${row.rowId} AND digest=${digest} AND save_state NOT IN ('saved','linked') RETURNING row_id`;
        if (!current) return yield* missing;
        yield* invalidate;
        return libraryItem((yield* revision(row)).row);
      }),
    );
  });
  const recordFailure = (rowId: number) =>
    sql`UPDATE artifact_plan_versions SET save_state='failed'
    WHERE row_id=${rowId} AND save_state NOT IN ('saved','linked')`.pipe(Effect.ignore);
  const recover = Effect.fn("ArtifactStorage.recover")(function* (row: Revision, before: number) {
    if (!row.digest) return yield* missing;
    const installed = yield* files.readBytes(row.digest, row.size).pipe(Effect.option);
    if (installed._tag === "Some") return yield* finish(row, before);
    if (row.attachmentId)
      return yield* finish(row, before, yield* files.attachment(row.attachmentId));
    if (row.workspacePath) {
      const [origin] = yield* owner(row.threadId);
      if (!origin) return yield* missing;
      return yield* withWorkspaceLease(
        origin.cwd,
        Effect.gen(function* () {
          const { bytes } = yield* files.workspace(origin.cwd, row.workspacePath!);
          return yield* finish(row, before, bytes);
        }),
      );
    }
    if (row.message) {
      const message = yield* loadMessage(row.threadId, row.message);
      return yield* finish(row, before, encoder.encode(message.text));
    }
    return yield* failed;
  });
  const recoverNext = Effect.fn("ArtifactStorage.recoverNext")(function* (before: number) {
    const [job] =
      yield* sql<Revision>`SELECT ${planFields},v.row_id AS "rowId",v.run_id AS "sourceRunId",v.digest,v.size_bytes AS size,
      v.workspace_path AS "workspacePath",v.attachment_id AS "attachmentId"
      FROM artifact_plan_versions v ${planSource} WHERE v.save_state='saving' AND v.operation_id IS NOT NULL
        AND ${planVisible} AND NOT EXISTS(SELECT 1 FROM artifact_project_removal r WHERE r.project_id=v.project_id) LIMIT 1`;
    if (!job) return false;
    yield* recover(job, before).pipe(Effect.catch(() => recordFailure(job.rowId)));
    return true;
  });

  const publishRevision = Effect.fn("ArtifactStorage.publishRevision")(function* (
    input: ArtifactLibrarySaveInput | DirectSave,
    before: number,
  ) {
    const restore = input.source.kind === "restore" ? input.source : undefined;
    const agent = "runId" in input ? input : undefined;
    const id = restore?.id ?? agent?.id;
    const baseVersion = restore?.baseVersion ?? agent?.baseVersion;
    if (
      agent?.expectedGeneration !== undefined &&
      !options.isCurrentGeneration(agent.expectedGeneration)
    )
      return yield* disabled;
    if (
      (!restore && !agent?.runId) ||
      (restore && restore.version >= restore.baseVersion) ||
      (id === undefined) !== (baseVersion === undefined) ||
      (id && (agent?.createSeparately || agent?.from)) ||
      (agent?.from && !agent.createSeparately)
    )
      return yield* invalidSource;
    const fingerprint = yield* files.hash(
      encoder.encode(
        yield* encodeFingerprint([
          input.threadId,
          input.source,
          agent?.runId ?? null,
          id ?? null,
          baseVersion ?? null,
          agent?.createSeparately ?? false,
          agent?.from ?? null,
        ]),
      ),
    );
    const check = Effect.gen(function* () {
      const [origin] = yield* owner(input.threadId);
      if (
        !origin ||
        (agent?.expectedProjectId !== undefined && origin.projectId !== agent.expectedProjectId)
      )
        return yield* missing;
      let messageId: string | null = null;
      if (agent?.runId) {
        const [active] = yield* sql<{
          messageId: string;
        }>`SELECT json_extract(r.payload_json,'$.userMessageId') AS "messageId"
          FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
          WHERE r.run_id=${agent.runId} AND r.thread_id=${input.threadId}
            AND r.status='running' AND json_extract(t.payload_json,'$.linkOrigin') IS NULL`;
        if (!active?.messageId) return yield* missing;
        messageId = active.messageId;
        if (agent.from) {
          const grant = yield* resolveSelection(
            sql,
            {
              threadId: input.threadId,
              runId: agent.runId,
              id: agent.from.id,
              version: agent.from.version,
            },
            true,
          );
          if (grant !== agent.from.projectId || grant === origin.projectId) return yield* missing;
        }
      }
      const [receipt] = yield* sql<{ id: string; version: number; fingerprint: string }>`
        SELECT artifact_id AS id,version,fingerprint FROM artifact_save_receipts WHERE operation_id=${input.operationId}`;
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) return yield* conflict;
        return { replay: libraryItem((yield* revision(receipt, origin.projectId)).row) };
      }
      const copy = restore
        ? (yield* revision(restore, origin.projectId)).row
        : agent?.from
          ? (yield* revision(agent.from, agent.from.projectId)).row
          : undefined;
      if (copy && !isComplete(copy)) return yield* missing;
      const head = id ? (yield* revision({ id }, origin.projectId)).row : undefined;
      if (head && head.version !== baseVersion)
        return yield* new ArtifactLibraryError({
          code: "version_conflict",
          currentVersion: head.version,
          message: "Read the latest version before saving your changes.",
        });
      if (head && (!isComplete(head) || head.pendingKeep)) return yield* pending;
      return { origin, head, copy, messageId };
    });
    const initial = yield* checked(before, check);
    if (initial.replay) return initial.replay;
    const selected = restore ? initial.copy : undefined;
    const source = selected
      ? {
          bytes: yield* bytesFor(selected),
          name: selected.name,
          mimeType: selected.mime,
          kind: selected.kind,
          title: selected.title,
        }
      : yield* prepare(input, initial.origin.cwd);
    const { bytes, mimeType } = source;
    const name = source.name === null ? null : safeFileName(source.name);
    if (
      !selected &&
      (!name ||
        artifactContentType(name) !== mimeType ||
        bytes.length > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    )
      return yield* invalidSource;
    const kind =
      initial.head?.kind === "plan" && mimeType === "text/markdown" ? "plan" : source.kind;
    const title =
      kind === "plan" && agent
        ? safeLabel(proposedPlanTitle(agent.source.text) ?? null)
            .slice(0, 120)
            .trim() || initial.head!.title
        : (source.title === source.name && name ? name : safeLabel(source.title))
            .slice(0, 120)
            .trim() ||
          name ||
          source.title;
    const index = words([title, name].join(" ")).join(" ");
    const digest = selected?.digest ?? (yield* files.hash(bytes));
    const unchanged =
      !restore &&
      initial.head &&
      (initial.head.digest ?? (yield* files.hash(yield* bytesFor(initial.head)))) === digest;
    yield* options.reservePending();
    const install = !unchanged && !selected?.digest;
    if (!options.reserve((install ? bytes.length : 0) + 32768)) return yield* insufficientSpace;
    let stageId: number | undefined;
    if (install) {
      // Only this worker installs and collects files. Negative IDs reserve an unpublished
      // object for crash cleanup without exposing a new head before the commit.
      const [stage] = yield* checked(
        before,
        sql<{ rowId: number }>`
        INSERT INTO artifact_library_cleanup(row_id,digest)
        SELECT min(coalesce(min(row_id),0),0)-1,${digest} FROM artifact_library_cleanup RETURNING row_id AS "rowId"`,
      );
      if (!stage) return yield* failed;
      stageId = stage.rowId;
      yield* files.install(stageId, digest, bytes);
    }
    return yield* checked(
      before,
      Effect.gen(function* () {
        const current = yield* check;
        if (stageId !== undefined)
          yield* sql`DELETE FROM artifact_library_cleanup WHERE row_id=${stageId}`;
        if (current.replay) return current.replay;
        const { origin, head, copy, messageId } = current;
        if (
          origin.projectId !== initial.origin.projectId ||
          head?.rowId !== initial.head?.rowId ||
          copy?.rowId !== initial.copy?.rowId ||
          messageId !== initial.messageId
        )
          return yield* changed;
        if (!id && !agent?.createSeparately) {
          const stem = words(title.replace(/\.[^.]+$/, "")).join(" ");
          const candidates = yield* sql<SearchRow>`SELECT ${planFields},max(v.version) AS latest
          FROM artifact_plan_versions v ${planSource}
          WHERE v.version IS NOT NULL AND v.project_id=${origin.projectId} AND ${planVisible}
            AND (v.digest=${digest} OR v.file_name=${name} COLLATE NOCASE OR v.title_words IN (${stem},${index}))
          GROUP BY v.artifact_id ORDER BY v.updated_at DESC LIMIT 5`;
          if (candidates.length)
            return yield* new ArtifactLibraryError({
              code: "duplicate_candidates",
              message: "Review similar items before creating a separate artifact.",
              candidates: candidates.map(libraryItem),
            });
        }
        let result = head;
        if (!unchanged) {
          const version = id ? yield* nextArtifactVersion(sql, id) : 1;
          const timestamp = DateTime.formatIso(yield* DateTime.now);
          const originRevision =
            restore && copy?.threadId === input.threadId && !copy.independent ? copy : undefined;
          const sourceItem =
            originRevision?.sourceItem ??
            (originRevision?.kind === "plan" && !originRevision.manual
              ? originRevision.turnItemId
              : null);
          const [created] = yield* sql<{ id: string }>`INSERT INTO artifact_plan_versions(
          project_id,thread_id,item_id,run_id,source_sequence,updated_at,size_bytes,digest,artifact_id,
          version,title,kind,file_name,mime_type,message_id,source_item,search_text,title_words,save_state,operation_id,base_row,copied_from)
          VALUES(${origin.projectId},${input.threadId},'manual:'||lower(hex(randomblob(16))),${agent?.runId ?? originRevision?.sourceRunId ?? null},0,${timestamp},
          ${bytes.length},${digest},coalesce(${id ?? null},lower(hex(randomblob(16)))),${version},${title},${kind},${name},${mimeType},
          ${messageId ?? originRevision?.message ?? null},${sourceItem},${index},${index},${selected?.state ?? "saved"},${input.operationId},${head?.rowId ?? null},
          ${copy?.rowId ?? null}) RETURNING artifact_id AS id`;
          if (!created) return yield* failed;
          result = (yield* revision({ id: created.id, version }, origin.projectId)).row;
          yield* invalidate;
        }
        if (!result) return yield* failed;
        yield* sql`INSERT INTO artifact_save_receipts(operation_id,fingerprint,artifact_id,version)
        VALUES(${input.operationId},${fingerprint},${result.id},${result.version})`;
        return libraryItem(result);
      }),
    );
  });

  const save = Effect.fn("ArtifactStorage.save")(
    function* (input: ArtifactLibrarySaveInput | DirectSave) {
      const before = yield* guard();
      if (
        input.source.kind === "restore" ||
        "runId" in input ||
        "id" in input ||
        "from" in input ||
        "baseVersion" in input
      )
        return yield* publishRevision(input, before);
      const fingerprint = yield* files.hash(
        encoder.encode(yield* encodeFingerprint([input.threadId, input.source])),
      );
      const [receipt] = yield* sql<{ id: string; version: number; fingerprint: string }>`
      SELECT artifact_id AS id,version,fingerprint FROM artifact_save_receipts WHERE operation_id=${input.operationId}`;
      if (receipt && receipt.fingerprint !== fingerprint) return yield* conflict;
      const prior = receipt ? (yield* revision(receipt)).row : null;
      if (prior && isComplete(prior)) return libraryItem((yield* verify(before, prior)).row);
      if (
        prior?.digest &&
        (yield* files.readBytes(prior.digest, prior.size).pipe(Effect.isSuccess))
      )
        return yield* finish(prior, before);
      const [origin] = yield* owner(input.threadId);
      if (!origin) return yield* missing;
      const write = Effect.gen(function* () {
        const source = yield* prepare(input, origin.cwd);
        const { bytes, kind, mimeType, relative } = source;
        if (bytes.length > PROVIDER_SEND_TURN_MAX_FILE_BYTES) return yield* invalidSource;
        const digest = yield* files.hash(bytes);
        if (prior?.digest && prior.digest !== digest) return yield* conflict;
        const name = safeFileName(source.name);
        if (!name || artifactContentType(name) !== mimeType) return yield* invalidSource;
        const title =
          (source.title === source.name ? name : safeLabel(source.title)).slice(0, 120).trim() ||
          name;
        const index = words([title, name].join(" ")).join(" ");
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        yield* options.reservePending();
        const row =
          prior ??
          (yield* checked(
            before,
            Effect.gen(function* () {
              const [current] = yield* owner(input.threadId);
              if (current?.projectId !== origin.projectId || current.cwd !== origin.cwd)
                return yield* missing;
              if (source.messageId) {
                const active = yield* loadMessage(input.threadId, source.messageId);
                if (
                  active.runId !== source.runId ||
                  (yield* files.hash(encoder.encode(active.text))) !== digest
                )
                  return yield* changed;
              }
              const [claim] = yield* sql<{ id: string }>`INSERT INTO artifact_plan_versions(
          project_id,thread_id,item_id,run_id,source_sequence,updated_at,size_bytes,digest,artifact_id,
          version,title,kind,file_name,mime_type,message_id,search_text,title_words,save_state,workspace_path,operation_id)
          VALUES(${current.projectId},${input.threadId},'manual:'||lower(hex(randomblob(16))),${source.runId},0,${timestamp},
          ${bytes.length},${digest},lower(hex(randomblob(16))),1,${title},${kind},${name},${mimeType},${source.messageId},
          ${index},${index},'saving',${relative},${input.operationId}) RETURNING artifact_id AS id`;
              if (!claim) return yield* missing;
              yield* sql`INSERT INTO artifact_save_receipts(operation_id,fingerprint,artifact_id,version)
          VALUES(${input.operationId},${fingerprint},${claim.id},1)`;
              yield* invalidate;
              return (yield* revision(claim)).row;
            }),
          ));
        return yield* Effect.gen(function* () {
          if (!prior && !options.reserve(bytes.length + 32768)) return yield* insufficientSpace;
          return yield* finish(row, before, bytes);
        }).pipe(Effect.onError(() => recordFailure(row.rowId)));
      });
      return yield* input.source.kind === "workspace"
        ? withWorkspaceLease(origin.cwd, write)
        : write;
    },
    worker.withPermits(1),
    Effect.ensuring(notify),
    Effect.mapError(storageError),
  );

  const keep = Effect.fn("ArtifactStorage.keep")(function* (
    input: ArtifactLibraryManageInput,
    before: number,
  ) {
    const rows = yield* checked(
      before,
      Effect.gen(function* () {
        const { rows } = yield* versionSet(input);
        if (rows.some((row) => !isComplete(row))) return yield* pending;
        yield* sql`UPDATE artifact_plan_versions SET keep_pending=1 WHERE artifact_id=${input.id} AND kept=0`;
        yield* invalidate;
        return rows;
      }),
    );
    const fits = yield* options.reservePending();
    for (const row of rows) {
      if (row.permanentlyKept) continue;
      if (row.digest) {
        const installed = yield* files.readBytes(row.digest, row.size).pipe(Effect.isSuccess);
        if (installed) continue;
        if (!row.attachmentId) return yield* failed;
      }
      if (!fits) return yield* insufficientSpace;
      if (!row.attachmentId) return yield* missing;
      const bytes = yield* files.attachment(row.attachmentId);
      const digest = yield* files.hash(bytes);
      if (bytes.length !== row.size || (row.digest && digest !== row.digest)) return yield* changed;
      const [claim] = yield* checked(
        before,
        sql`UPDATE artifact_plan_versions SET digest=${digest}
        WHERE row_id=${row.rowId} AND keep_pending=1 AND NOT EXISTS(
          SELECT 1 FROM artifact_project_removal r WHERE r.project_id=artifact_plan_versions.project_id) RETURNING row_id`,
      );
      if (!claim) return yield* changed;
      yield* files
        .install(row.rowId, digest, bytes)
        .pipe(
          Effect.onError(() =>
            sql`UPDATE artifact_plan_versions SET digest=NULL WHERE row_id=${row.rowId} AND keep_pending=1`.pipe(
              Effect.ignore,
            ),
          ),
        );
    }
    yield* checked(
      before,
      Effect.gen(function* () {
        const { rows: current } = yield* versionSet(input);
        if (current.some((row) => !row.digest || (!row.permanentlyKept && !row.pendingKeep)))
          return yield* changed;
        // Plans saved before file retention have no title-only search terms.
        for (const row of yield* sql<{ id: number; title: string }>`
          SELECT row_id AS id,title FROM artifact_plan_versions WHERE artifact_id=${input.id} AND title_words IS NULL`)
          yield* sql`UPDATE artifact_plan_versions SET title_words=${words(row.title).join(" ")} WHERE row_id=${row.id}`;
        yield* sql`UPDATE artifact_plan_versions SET kept=1,keep_pending=0 WHERE artifact_id=${input.id}`;
        yield* invalidate;
      }),
    );
  });

  const manage = Effect.fn("ArtifactStorage.manage")(
    function* (input: ArtifactLibraryManageInput) {
      const before = yield* guard();
      const { rows, latest, target } = yield* versionSet(input);
      if (input.action === "approve" || input.action === "unapprove") {
        if (target.kind !== "plan" || target.state !== "saved" || !target.digest)
          return yield* invalidSource;
        // Implement references name a mutable plan. Only a paired user's explicit choice
        // of this immutable revision can approve the exact bytes verified here.
        yield* files.readBytes(target.digest, target.size);
        yield* checked(
          before,
          Effect.gen(function* () {
            const { target: current } = yield* versionSet(input);
            if (
              current.rowId !== target.rowId ||
              current.projectId !== target.projectId ||
              current.digest !== target.digest ||
              current.state !== "saved"
            )
              return yield* changed;
            yield* sql`UPDATE artifact_plan_versions SET approved=${input.action === "approve" ? 1 : 0}
            WHERE row_id=${current.rowId}`;
            yield* invalidate;
          }),
        );
        return;
      }
      if (
        input.action === "keep" ||
        (input.action === "retry" && rows.some((row) => row.pendingKeep))
      ) {
        yield* keep(input, before);
        return;
      }
      if (input.action === "unkeep") {
        for (const row of rows) {
          if (
            row.attachmentId &&
            row.digest &&
            (yield* files.hash(yield* files.attachment(row.attachmentId))) !== row.digest
          )
            return yield* missing;
        }
      }
      if (input.action === "retry" && latest.digest && !isComplete(latest)) {
        yield* recover(latest, before).pipe(Effect.onError(() => recordFailure(latest.rowId)));
        return;
      }
      yield* checked(
        before,
        Effect.gen(function* () {
          const { rows: current } = yield* versionSet(input);
          const hasPending = current.some((row) => row.pendingKeep);
          if (hasPending && input.action !== "cancel") return yield* pending;
          switch (input.action) {
            case "retry":
              yield* sql`UPDATE artifact_plan_versions SET save_state='saving' WHERE artifact_id=${input.id} AND attachment_id IS NOT NULL AND save_state IN ('failed','missing')`;
              break;
            case "delete":
              yield* sql`INSERT OR IGNORE INTO artifact_dismissed(item_id,thread_id)
            SELECT item_id,thread_id FROM artifact_plan_versions WHERE artifact_id=${input.id}
              AND detached=0 AND (kind='plan' OR attachment_id IS NOT NULL OR item_id GLOB 'delivery:*')`;
              yield* sql`DELETE FROM artifact_plan_versions WHERE artifact_id=${input.id}`;
              break;
            case "cancel":
              if (!hasPending) {
                if (isComplete(latest)) return yield* changed;
                yield* sql`DELETE FROM artifact_plan_versions WHERE row_id=${latest.rowId} AND save_state NOT IN ('saved','linked')`;
                break;
              }
              yield* sql`UPDATE artifact_plan_versions SET keep_pending=0,
                digest=CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE digest END
                WHERE artifact_id=${input.id} AND keep_pending=1`;
              break;
            case "unkeep":
              if (current.some((row) => row.independent)) return yield* missing;
              yield* sql`UPDATE artifact_plan_versions SET kept=0,
                digest=CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE digest END WHERE artifact_id=${input.id}`;
              break;
          }
          yield* invalidate;
        }),
      );
      yield* notify;
    },
    worker.withPermits(1),
    Effect.mapError(storageError),
  );

  return { save, manage, removal, usage, resource, assetMetadata, read, recoverNext };
}
