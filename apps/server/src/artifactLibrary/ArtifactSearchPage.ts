import {
  ARTIFACT_LIBRARY_PAGE_SIZE,
  ArtifactLibraryError,
  type ArtifactLibraryListInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { libraryItem, type makeArtifactSearch, type SearchRow, words } from "./ArtifactSearch.ts";
import { sanitizerVersion } from "./CommandSanitizer.ts";

const maxCandidates = 10_000;
const maxResults = 2_000;
const encode = new TextEncoder();
const expired = new ArtifactLibraryError({
  code: "cursor_expired",
  message: "Search results changed. Start from the first page.",
});

export interface LibraryReader {
  readonly sessionId: string;
  readonly scopes: readonly string[];
}

interface Ranked extends SearchRow {
  latest: number;
  direct: number;
  matched: string;
}

export function makeArtifactSearchPage(
  sql: SqlClient.SqlClient,
  search: ReturnType<typeof makeArtifactSearch>,
  salt: string,
  hash: (bytes: Uint8Array) => Effect.Effect<string>,
) {
  const { planSource, planVisible, commandSource, visible, fullText } = search;
  return Effect.fn("ArtifactLibrary.page")(
    function* (
      input: ArtifactLibraryListInput,
      before: number,
      commandsPaused: boolean,
      indexPaused: boolean,
      reader?: LibraryReader,
    ) {
      const [state] = yield* sql<{
        generation: number;
        indexing: number;
        plans: number;
        commands: number;
      }>`
        SELECT generation, (import_after IS NOT NULL OR message_after IS NOT NULL) AS indexing,
          coalesce((SELECT max(row_id) FROM artifact_plan_versions),0) AS plans,
          coalesce((SELECT max(row_id) FROM artifact_commands),0) AS commands
        FROM artifact_library_state`;
      if (!state) return yield* expired;
      const terms = [...new Set(words(input.query ?? ""))];
      const limit = input.limit ?? ARTIFACT_LIBRARY_PAGE_SIZE;
      const threadScope =
        input.threadId === undefined ? sql`` : sql`AND v.thread_id=${input.threadId}`;
      const scope = sql`
        ${input.agent === undefined ? sql`` : sql`AND run.provider_instance_id=${input.agent}`}
        ${input.from === undefined ? sql`` : sql`AND v.updated_at>=${input.from}`}
        ${input.to === undefined ? sql`` : sql`AND v.updated_at<=${input.to}`}
        ${input.projectId === undefined ? sql`` : sql`AND projects.project_id=${input.projectId}`}
        ${threadScope}
      `;
      const cursor = (offset: number, last: Ranked) =>
        hash(
          encode.encode(
            JSON.stringify([
              salt,
              state.generation,
              state.plans,
              state.commands,
              before,
              reader?.sessionId,
              reader?.scopes,
              input.query,
              input.projectId,
              input.threadId,
              input.agent,
              input.kind,
              input.from,
              input.to,
              limit,
              offset,
              last.latest,
              last.direct,
              last.matched,
              last.id,
            ]),
          ),
        ).pipe(Effect.map((digest) => `${offset}.${digest}`));
      const offset = input.cursor === undefined ? 0 : Number(input.cursor.split(".", 1)[0]);
      if (
        input.cursor !== undefined &&
        (!Number.isInteger(offset) || offset < 1 || offset >= maxResults)
      )
        return yield* expired;

      const match = (expression: Statement.Fragment) =>
        input.query === undefined
          ? sql`1`
          : !terms.length
            ? sql`0`
            : sql.and(
                terms.map((word) => sql`instr(' ' || ${expression} || ' ', ${` ${word} `}) > 0`),
              );
      const indexed = fullText && terms.length > 0;
      // Each word contains only normalized Unicode letters and numbers. User
      // punctuation and operators never become part of the MATCH grammar.
      const query = terms.map((word) => `"${word}"`).join(" AND ");
      // History can arrive after live files. Scope and sort before either browsing limit.
      const browsing = input.query === undefined;
      const byDate = browsing ? sql`v.updated_at DESC,` : sql``;
      const plans = sql`SELECT row_id AS rid,0 AS body FROM artifact_plan_versions v
        WHERE version IS NOT NULL AND row_id<=${state.plans} ${threadScope}
        ${indexed ? sql`AND index_status='indexing'` : sql``}
        ORDER BY ${byDate} row_id DESC LIMIT ${maxCandidates}`;
      const waitingForIndex = sql`(sanitizer_version=${sanitizerVersion} AND indexed=0)`;
      const commands = sql`SELECT row_id AS rid,0 AS body${browsing ? sql`, updated_at, id` : sql``}
        FROM artifact_commands
        WHERE row_id<=${state.commands} ${indexed ? sql`AND ${waitingForIndex}` : sql``}
        ORDER BY row_id DESC LIMIT ${maxCandidates}`;
      const planIds = !indexed
        ? plans
        : sql`
        SELECT * FROM (SELECT rowid AS rid,1 AS body FROM artifact_search
          WHERE artifact_search MATCH ${query} AND rowid>0 AND rowid<=${state.plans}
          ORDER BY rowid DESC LIMIT ${maxCandidates})
        UNION ALL SELECT * FROM (${plans}) ORDER BY rid DESC LIMIT ${maxCandidates}`;
      const commandIds = !indexed
        ? commands
        : sql`
        SELECT * FROM (SELECT -rowid AS rid,1 AS body FROM artifact_search
          WHERE artifact_search MATCH ${query} AND rowid<0 AND rowid>=${-state.commands}
          ORDER BY rowid ASC LIMIT ${maxCandidates})
        UNION ALL SELECT * FROM (${commands}) ORDER BY rid DESC LIMIT ${maxCandidates}`;
      // Join by the bounded candidate IDs first. The visibility predicate is
      // repeated for the head because it may belong to a different thread.
      const planRows = sql`
        WITH candidates AS MATERIALIZED (${planIds}), authorized AS MATERIALIZED (
          SELECT v.artifact_id AS id,v.version,v.updated_at,${match(sql`coalesce(v.title_words,v.search_text)`)} AS direct
          FROM candidates c CROSS JOIN artifact_plan_versions v ON v.row_id=c.rid ${planSource}
          WHERE (c.body=1 OR (${match(sql`v.search_text`)})) AND ${planVisible} ${scope}
          ORDER BY ${byDate} c.rid DESC LIMIT ${maxResults}
        ), grouped AS MATERIALIZED (
          SELECT id,max(version) AS newest,max(direct) AS direct,max(updated_at) AS matched,
            ${input.query ? sql`group_concat(version ORDER BY version DESC)` : sql`NULL`} AS hits
          FROM authorized GROUP BY id
        )
        SELECT ${search.planFields},g.hits,g.newest=v.version AS latest,g.direct,g.matched
        FROM grouped g CROSS JOIN artifact_plan_versions v ON v.row_id=(
          SELECT v.row_id FROM artifact_plan_versions v ${planSource}
          WHERE v.artifact_id=g.id AND v.version IS NOT NULL AND ${planVisible}
            ${input.projectId === undefined ? sql`` : sql`AND projects.project_id=${input.projectId}`}
          ORDER BY v.version DESC LIMIT 1
        ) ${planSource}`;
      // Imports can arrive out of order. Sort the bounded IDs by time before
      // opening source rows so browsing can stop after a page of visible results.
      const commandCandidates = browsing
        ? sql`SELECT * FROM (${commandIds}) ORDER BY updated_at DESC,id DESC LIMIT ${maxCandidates}`
        : commandIds;
      const commandRows = sql`
        WITH candidates AS NOT MATERIALIZED (${commandCandidates})
        SELECT ${search.commandFields},NULL AS hits,1 AS latest,${match(sql`v.command_words`)} AS direct,v.updated_at AS matched
        FROM candidates c CROSS JOIN artifact_commands v ON v.row_id=c.rid ${commandSource}
        WHERE v.sanitizer_version=${sanitizerVersion} AND ${visible} ${scope}
          AND (c.body=1 OR (${match(sql`(v.command_words || ' ' || v.request_words)`)}))
        ${
          browsing
            ? sql`ORDER BY c.updated_at DESC,c.id DESC LIMIT ${Math.min(offset + limit + 1, maxResults)}`
            : sql`ORDER BY c.rid DESC LIMIT ${maxResults}`
        }`;
      const combined =
        input.kind === "command"
          ? commandRows
          : input.kind === "artifact"
            ? planRows
            : sql`SELECT * FROM (${planRows}) UNION ALL SELECT * FROM (${commandRows})`;
      const rows = yield* sql<Ranked>`
        SELECT * FROM (${combined}) ORDER BY latest DESC,direct DESC,matched DESC,id DESC
        LIMIT ${limit + (offset ? 2 : 1)} OFFSET ${Math.max(0, offset - 1)}`;
      if (
        input.cursor !== undefined &&
        (!rows[0] || input.cursor !== (yield* cursor(offset, rows[0])))
      )
        return yield* expired;
      const page = offset ? rows.slice(1) : rows;
      // Start from the two work queues. Otherwise SQLite walks every tool call in
      // the project to discover that no commands need processing.
      const [pendingCommands] =
        input.kind === "artifact"
          ? []
          : yield* sql<{ pending: number; indexing: number }>`
        WITH waiting AS MATERIALIZED (
          SELECT row_id FROM artifact_commands
          WHERE ${search.pending} ${fullText ? sql`OR ${waitingForIndex}` : sql``}
        )
        SELECT count(*) FILTER (WHERE v.sanitizer_version<>${sanitizerVersion}) AS pending,count(*) AS indexing
        FROM waiting w CROSS JOIN artifact_commands v ON v.row_id=w.row_id ${commandSource}
        WHERE ${visible} ${scope}`;
      const [counts] =
        input.kind === "command"
          ? []
          : yield* sql<{ pending: number; failed: number; waiting: number; errors: number }>`
        SELECT count(*) FILTER(WHERE v.version IS NULL OR v.save_state='saving') AS pending,
          count(*) FILTER(WHERE v.failed<>0) AS failed,
          count(*) FILTER(WHERE v.index_status='indexing' AND v.version IS NOT NULL) AS waiting,
          count(*) FILTER(WHERE v.index_status='unavailable') AS errors
        FROM artifact_plan_versions v ${planSource}
        WHERE (v.version IS NULL OR v.save_state='saving'
          ${fullText ? sql`OR (v.index_status='indexing' AND v.version IS NOT NULL) OR v.index_status='unavailable'` : sql``})
          AND ${planVisible} ${scope}`;
      const next = offset + limit;
      const nextCursor =
        page.length > limit && next < maxResults ? yield* cursor(next, page[limit - 1]!) : null;
      const waiting =
        fullText &&
        ((counts?.waiting ?? 0) > 0 ||
          (pendingCommands?.indexing ?? 0) > (pendingCommands?.pending ?? 0));
      return {
        items: page.slice(0, Math.min(limit, maxResults - offset)).map(libraryItem),
        nextCursor,
        indexing:
          (!commandsPaused && (state.indexing === 1 || (pendingCommands?.pending ?? 0) > 0)) ||
          (counts?.pending ?? 0) > (counts?.failed ?? 0) ||
          (waiting && !indexPaused),
        failedCount: (counts?.failed ?? 0) + (commandsPaused ? (pendingCommands?.pending ?? 0) : 0),
        ...(!fullText ? { metadataOnly: true } : {}),
        ...(indexPaused && waiting ? { indexPaused: true } : {}),
        ...(fullText && counts?.errors ? { indexFailures: counts.errors } : {}),
      };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
  );
}
