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
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { useDebouncedValue } from "../../state/queries";
import { serverEnvironment } from "../../state/server";
import type { CommandPaletteResult } from "../keyboard/commandPaletteItems";

export function useLibrarySearch(environmentId: EnvironmentId | null, query: string) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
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
        ...(first ? { sectionTitle: kind === "command" ? gt`Agent commands` : gt`Artifacts` } : {}),
        title: item?.title ?? gt`See all in Library`,
        detail: [
          !item && kind === hits[0]?.kind
            ? m(msg("Narrow your search to find older matches."))
            : null,
          match && m(match),
          coverage && m(coverage),
          item?.redacted ? gt`Redacted` : null,
          item?.agent,
        ]
          .filter(Boolean)
          .join(" • "),
        run: () => {
          if (item) {
            const preview = artifactLibraryPreviewTarget(environmentId, item, trimmed);
            navigation.dispatch(StackActions.push("LibraryPreview", preview));
          } else {
            const target = { environmentId, query: trimmed, kind };
            navigation.dispatch(StackActions.push("Library", target));
          }
        },
      };
    });
    if (status)
      rows.push({
        kind: "action",
        key: JSON.stringify(["library", environmentId, "status", status]),
        sectionTitle: gt`Library`,
        searchTerms: [],
        detail:
          status === "metadata"
            ? m(msg("Full-text search is unavailable. You can still search titles and requests."))
            : "",
        title:
          status === "offline"
            ? gt`Offline`
            : status === "failed"
              ? gt`Could not load the Library`
              : status === "metadata"
                ? m(msg("Metadata only"))
                : gt`Importing older items…`,
        run: () =>
          navigation.dispatch(StackActions.push("Library", { environmentId, query: trimmed })),
      });
    return rows;
  }, [debounced, offline, environmentId, gt, m, navigation, result, trimmed]);
}

export function LibrarySearchResults({
  rows,
  hasThreads,
}: {
  readonly rows: readonly CommandPaletteResult[];
  readonly hasThreads: boolean;
}) {
  const gt = useGT();
  if (rows.length === 0) return null;
  return (
    <View className="px-3">
      {rows.map((row) => (
        <View key={row.key}>
          {row.sectionTitle && (
            <AppText className="px-2 pt-3 pb-1 text-sm font-t3-medium text-foreground-muted">
              {row.sectionTitle}
            </AppText>
          )}
          <ListRow
            label={row.title}
            {...(row.detail ? { description: row.detail } : {})}
            onPress={row.run}
          />
        </View>
      ))}
      {hasThreads && (
        <AppText className="px-2 pt-3 pb-1 text-sm font-t3-medium text-foreground-muted">{gt`Threads`}</AppText>
      )}
    </View>
  );
}
