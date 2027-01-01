import { artifactContentType } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";
import { words } from "../../artifactLibrary/ArtifactSearch.ts";
import { safeFileName } from "../../artifactLibrary/CommandSanitizer.ts";

interface BrokenArtifactRow {
  readonly rowId: number;
  readonly itemId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly messageId: string | null;
  readonly attachmentId: string | null;
  readonly operationId: string | null;
  readonly workspacePath: string | null;
  readonly fileName: string | null;
  readonly title: string | null;
  readonly mimeType: string | null;
  readonly messageText: string | null;
  readonly messageAttachments: string | null;
}

const DELIVERY_PREFIX = "delivery:";
const EXTENSION_ONLY = /^\.[A-Za-z0-9]{1,10}$/;
const PATH_TOKEN = /\/[^\s`"'()<>]+/g;
const encoder = new TextEncoder();
function sha256Hex(value: string) {
  return Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
    return Hex.encode(new Uint8Array(digest));
  });
}

const recoverDeliveryPath = Effect.fn("RepairArtifactExtensionOnlyNames.recoverDeliveryPath")(
  function* (threadId: string, messageId: string, itemId: string, text: string) {
    const expected = itemId.slice(DELIVERY_PREFIX.length);
    for (const line of text.split(/\r\n?|\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("MEDIA:")) {
        const candidate = trimmed.slice("MEDIA:".length).trim();
        if (
          candidate &&
          (yield* sha256Hex([threadId, messageId, candidate].join("\0"))) === expected
        ) {
          return candidate;
        }
      }
      for (const match of trimmed.matchAll(PATH_TOKEN)) {
        const candidate = match[0];
        if ((yield* sha256Hex([threadId, messageId, candidate].join("\0"))) === expected) {
          return candidate;
        }
      }
    }
    return null;
  },
);

function recoverAttachmentName(attachmentId: string, rawAttachments: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawAttachments);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  for (const entry of parsed) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      "id" in entry &&
      "name" in entry &&
      entry.id === attachmentId &&
      typeof entry.name === "string"
    ) {
      return entry.name;
    }
  }
  return null;
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<BrokenArtifactRow>`
    SELECT
      a.row_id AS rowId,
      a.item_id AS itemId,
      a.thread_id AS threadId,
      a.run_id AS runId,
      a.message_id AS messageId,
      a.attachment_id AS attachmentId,
      a.operation_id AS operationId,
      a.workspace_path AS workspacePath,
      a.file_name AS fileName,
      a.title AS title,
      a.mime_type AS mimeType,
      CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.text') END AS messageText,
      CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.attachments') END AS messageAttachments
    FROM artifact_plan_versions a
    LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = a.message_id
    WHERE a.file_name LIKE '.%' OR a.title LIKE '.%'
  `;

  for (const row of rows) {
    const isBrokenExtension = (value: string | null) => {
      if (!value || !EXTENSION_ONLY.test(value)) return false;
      const extMime = artifactContentType(value);
      return Boolean(extMime && (!row.mimeType || extMime === row.mimeType));
    };
    const fileNameBroken = isBrokenExtension(row.fileName);
    const titleBroken =
      isBrokenExtension(row.title) && (fileNameBroken || row.title === row.fileName);
    if (!fileNameBroken && !titleBroken) continue;
    let rawName: string | null = null;
    if (row.itemId.startsWith(DELIVERY_PREFIX) && row.messageId && row.messageText) {
      rawName = yield* recoverDeliveryPath(
        row.threadId,
        row.messageId,
        row.itemId,
        row.messageText,
      );
    }
    if (!rawName && row.attachmentId && row.messageAttachments) {
      rawName = recoverAttachmentName(row.attachmentId, row.messageAttachments);
    }
    if (!rawName && row.workspacePath) {
      rawName = row.workspacePath;
    }
    if (!rawName && row.operationId) {
      const [toolItem] = yield* sql<{ readonly name: string | null }>`
        SELECT json_extract(payload_json, '$.input.name') AS name
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${row.threadId}
          AND (${row.runId} IS NULL OR run_id = ${row.runId})
          AND type = 'dynamic_tool'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.input.operationId') = ${row.operationId}
        LIMIT 1
      `;
      rawName = typeof toolItem?.name === "string" ? toolItem.name : null;
    }

    const repaired = safeFileName(rawName);
    if (!repaired) continue;
    if (row.mimeType && artifactContentType(repaired) !== row.mimeType) continue;

    const nextFileName = !row.fileName || fileNameBroken ? repaired : row.fileName;
    const nextTitle = !row.title || titleBroken ? repaired.slice(0, 120).trim() : row.title;
    const indexWords = words([nextTitle, nextFileName].join(" ")).join(" ");

    yield* sql`
      UPDATE artifact_plan_versions
      SET file_name = ${nextFileName},
          title = ${nextTitle},
          search_text = ${indexWords},
          title_words = ${indexWords}
      WHERE row_id = ${row.rowId}
    `;
  }
});
