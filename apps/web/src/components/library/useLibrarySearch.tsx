import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  artifactLibraryMatchLabel,
  artifactLibrarySearchRows,
  artifactLibrarySearchStatus,
  type ArtifactLibraryTarget,
} from "@t3tools/client-runtime/state/artifact-library";
import { ARTIFACT_LIBRARY_QUERY_MAX_LENGTH } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, FileTextIcon, LibraryIcon, TerminalIcon } from "lucide-react";

import { useDebouncedValue } from "~/state/queries";
import { serverEnvironment } from "~/state/server";
import type { CommandPaletteActionItem } from "../CommandPalette.logic";
import { useLibraryTarget } from "./useLibraryTarget";

export interface LibrarySearchGroup {
  value: string;
  label: string;
  items: CommandPaletteActionItem[];
}

export function useLibrarySearch(rawQuery: string) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const {
    target: threadTarget,
    activeEnvironmentId: threadEnvironmentId,
    environments,
    enabled,
  } = useLibraryTarget();
  const selected = useLocation({
    select: (location) =>
      location.pathname === "/library" && !location.state.library?.pickEnvironment
        ? location.state.library?.environmentId
        : undefined,
  });
  const target: ArtifactLibraryTarget | null =
    selected && (selected !== threadTarget?.environmentId || threadTarget.pickEnvironment)
      ? enabled.includes(selected)
        ? { environmentId: selected }
        : null
      : threadTarget;
  const activeEnvironmentId = selected ?? threadEnvironmentId;
  const query = rawQuery.trim().slice(0, ARTIFACT_LIBRARY_QUERY_MAX_LENGTH).trimEnd();
  const searching = !target?.pickEnvironment && query !== "" && !query.startsWith(">");
  const debounced = useDebouncedValue(searching && target ? query : "", 180);
  const result = useAtomValue(
    serverEnvironment.artifactLibrary.search({
      environmentId: target?.environmentId ?? null,
      query: searching && query === debounced ? query : "",
    }),
  );
  const groups: LibrarySearchGroup[] = [];
  const active = environments.find((entry) => entry.environmentId === activeEnvironmentId);
  const offline =
    active?.serverConfig?.artifactLibrary &&
    active.serverConfig.settings.enableArtifactLibrary &&
    active.connection.phase !== "connected";
  const pending = searching && target !== null && result._tag === "Initial";
  if (!searching) return { groups, pending, target };
  if (target && result._tag === "Success") {
    for (const { kind, first, item } of artifactLibrarySearchRows(result.value)) {
      const command = kind === "command";
      if (first)
        groups.push({
          value: `library-${kind}`,
          label: command ? gt`Agent commands` : gt`Artifacts`,
          items: [],
        });
      const label = item?.title ?? gt`See all in Library`;
      const match = item && artifactLibraryMatchLabel(item);
      const detail = item?.redacted ? gt`Redacted` : match ? m(match) : null;
      groups.at(-1)!.items.push({
        kind: "action",
        value: JSON.stringify(["library", target.environmentId, kind, item?.id]),
        title: label,
        titleTrailingContent: detail ? (
          <span className="max-w-[65%] shrink-0 truncate text-xs text-muted-foreground">
            {detail}
          </span>
        ) : null,
        icon: !item ? (
          <ArrowUpRightIcon className="size-4" />
        ) : command ? (
          <TerminalIcon className="size-4" />
        ) : (
          <FileTextIcon className="size-4" />
        ),
        searchTerms: [],
        run: () =>
          navigate({
            to: "/library",
            state: {
              library: { ...target, scope: "all", query, kind, selectedId: item?.id ?? null },
            },
          }),
      });
    }
  }
  const environmentId = target?.environmentId ?? (offline ? activeEnvironmentId : undefined);
  const status = artifactLibrarySearchStatus(Boolean(offline), result);
  if (environmentId && status) {
    groups.push({
      value: "library-status",
      label: gt`Library`,
      items: [
        {
          kind: "action",
          value: JSON.stringify(["library", environmentId, "status"]),
          title:
            status === "offline"
              ? gt`Environment offline`
              : status === "failed"
                ? gt`Could not load the Library`
                : status === "metadata"
                  ? gt`Full-text search is unavailable`
                  : gt`Importing history…`,
          icon: <LibraryIcon className="size-4" />,
          searchTerms: [],
          run: () =>
            navigate({
              to: "/library",
              state: { library: { ...target, environmentId, scope: "all", query } },
            }),
        },
      ],
    });
  }
  return { groups, pending, target };
}
