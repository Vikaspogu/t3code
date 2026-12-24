import { useAtomValue } from "@effect/atom-react";
import {
  artifactLibraryIndexLabel,
  artifactLibraryMatchLabel,
  artifactLibraryPreviewTarget,
  artifactLibrarySearchRows,
  artifactLibrarySearchStatus,
} from "@t3tools/client-runtime/state/artifact-library";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  openArtifactLibrary,
  openArtifactLibraryPreview,
} from "../../navigation/rootNavigation.ts";
import { serverEnvironment } from "../../state/server.ts";
import { useDebouncedValue } from "../../state/threadList.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { CommandPaletteResult } from "../keyboard/commandPaletteItems.ts";

export function useLibrarySearch(environmentId: EnvironmentId | null, query: string) {
  const m = useMessages();
  const trimmed = query.trim();
  const debounced = useDebouncedValue(trimmed, 220);
  const offline = useAtomValue(serverEnvironment.artifactLibrary.offlineAtom(environmentId));
  const result = useAtomValue(
    serverEnvironment.artifactLibrary.search({
      environmentId: offline ? null : environmentId,
      query: debounced === trimmed ? trimmed : "",
    }),
  );
  return useMemo((): CommandPaletteResult[] => {
    if (!environmentId || !trimmed || trimmed.startsWith(">") || debounced !== trimmed) return [];
    const status = artifactLibrarySearchStatus(offline, result);
    const hits =
      !offline && AsyncResult.isSuccess(result) ? artifactLibrarySearchRows(result.value) : [];
    const rows = hits.map<CommandPaletteResult>(({ item, kind, first }) => {
      const match = item && artifactLibraryMatchLabel(item);
      const coverage = artifactLibraryIndexLabel(item?.indexStatus);
      return {
        key: JSON.stringify(["library", environmentId, kind, item?.id, item?.version ?? trimmed]),
        kind: "action",
        searchTerms: [],
        ...(first
          ? { sectionTitle: kind === "command" ? m(msg("Agent commands")) : m(msg("Artifacts")) }
          : {}),
        title: item?.title ?? m(msg("See all in Library")),
        detail: [
          !item && kind === hits[0]?.kind
            ? m(msg("Narrow your search to find older matches."))
            : null,
          match && m(match),
          coverage && m(coverage),
          item?.redacted ? m(msg("Redacted")) : null,
          item?.agent,
        ]
          .filter(Boolean)
          .join(" • "),
        run: () => {
          if (item) {
            const preview = artifactLibraryPreviewTarget(environmentId, item, trimmed);
            openArtifactLibraryPreview(preview);
          } else {
            const target = { environmentId, query: trimmed, kind };
            openArtifactLibrary(target);
          }
        },
      };
    });
    if (status)
      rows.push({
        kind: "action",
        key: JSON.stringify(["library", environmentId, "status", status]),
        sectionTitle: m(msg("Library")),
        searchTerms: [],
        detail:
          status === "metadata"
            ? m(msg("Full-text search is unavailable. You can still search titles and requests."))
            : "",
        title:
          status === "offline"
            ? m(msg("Offline"))
            : status === "failed"
              ? m(msg("Could not load the Library"))
              : status === "metadata"
                ? m(msg("Metadata only"))
                : m(msg("Importing older items…")),
        run: () => openArtifactLibrary({ environmentId, query: trimmed }),
      });
    return rows;
  }, [debounced, offline, environmentId, m, result, trimmed]);
}

export function LibrarySearchResults({
  rows,
  hasThreads,
}: {
  readonly rows: readonly CommandPaletteResult[];
  readonly hasThreads: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12 }}>
      {rows.map((row) => (
        <View key={row.key}>
          {row.sectionTitle && (
            <Text fontSize={13} color={theme.muted} layout={{ paddingTop: 12, paddingBottom: 4 }}>
              {row.sectionTitle}
            </Text>
          )}
          <GroupedRow
            title={row.title}
            {...(row.detail ? { subtitle: row.detail } : {})}
            onPress={row.run}
            chevron
          />
        </View>
      ))}
      {hasThreads && (
        <Text fontSize={13} color={theme.muted} layout={{ paddingTop: 12, paddingBottom: 4 }}>
          {m(msg("Threads"))}
        </Text>
      )}
    </View>
  );
}
