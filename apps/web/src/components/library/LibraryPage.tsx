import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  artifactLibraryDraftReference,
  artifactLibraryFile,
  artifactLibraryFilterFrom,
  artifactLibraryHistory,
  artifactLibraryRestoreTarget,
  artifactLibraryListInput,
  artifactLibraryMatchLabel,
  artifactLibraryPreviewInput,
  artifactLibraryPreviewTarget,
  artifactLibraryRevisionChoices,
  artifactLibraryThumbnail,
  initialArtifactLibraryVisibleCount,
  nextArtifactLibraryVisibleCount,
  type ArtifactLibraryScope,
  type ArtifactLibraryTarget,
} from "@t3tools/client-runtime/state/artifact-library";
import {
  ARTIFACT_LIBRARY_QUERY_MAX_LENGTH,
  AuthOrchestrationOperateScope,
  MessageId,
  type ArtifactLibraryItem,
  type ArtifactLibraryListInput,
  type ArtifactLibraryReadResult,
  type AssetResource,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  FileTextIcon,
  ImageIcon,
  LibraryIcon,
  SearchIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn, randomUUID } from "~/lib/utils";
import { useProjects, useQuietThreadShell, useDestinationThreadShells } from "~/state/entities";
import { useDebouncedValue } from "~/state/queries";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import ChatMarkdown from "../ChatMarkdown";
import { getAppModalReturnThreadTarget, useCloseAppModal } from "../sidebar/mainAppLocation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { useLibraryTarget } from "./useLibraryTarget";
import { LibraryActions, LibraryCoverage, LibraryStatus, LibraryUsage } from "./LibraryActions";
import { SaveToLibrary } from "./SaveToLibrary";

const AttachmentFilePreview = lazy(() =>
  import("../files/AttachmentFilePreview").then((module) => ({
    default: module.AttachmentFilePreview,
  })),
);

interface LibrarySelection {
  readonly selectedId?: string | null;
  readonly selectedVersion?: number;
}

interface LibraryLocation extends ArtifactLibraryTarget, LibrarySelection {
  readonly agent?: string;
  readonly days?: 7 | 30 | 90;
  readonly cursor?: string | null;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    library?: LibraryLocation;
    librarySource?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ArtifactLibraryItem["threadId"];
      readonly messageId: MessageId;
      readonly command: boolean;
      readonly key: string;
    };
  }
}

export function LibraryPage() {
  const gt = useGT();
  const { enabled, environments, target } = useLibraryTarget();
  const initial = useLocation({ select: (location) => location.state.library });
  const navigate = useNavigate();
  const selected = initial ?? target;
  const current = selected?.pickEnvironment ? null : selected;
  const server = environments.find((entry) => entry.environmentId === current?.environmentId);
  const available = environments.filter((entry) => enabled.includes(entry.environmentId));
  const online = server?.connection.phase === "connected";
  const canBrowse = current && online && enabled.includes(current.environmentId);
  return (
    <AppRouteModal label={gt`Library`}>
      <header className="flex min-h-14 items-center gap-3 border-b px-4 sm:px-6">
        <LibraryIcon className="size-4 text-muted-foreground" />
        <h1 className="text-sm font-semibold">
          <T>Library</T>
        </h1>
        <div className="ms-auto min-w-0 max-w-[55%]">
          {available.length > 1 ||
          (available.length > 0 && (!server || !available.includes(server))) ? (
            <Select
              value={server?.environmentId ?? null}
              onValueChange={(id) => {
                if (id && id !== current?.environmentId) {
                  void navigate({
                    to: "/library",
                    replace: true,
                    state: {
                      library:
                        target?.environmentId === id && !target.pickEnvironment
                          ? target
                          : { environmentId: id },
                    },
                  });
                }
              }}
            >
              <SelectTrigger variant="ghost" size="sm" aria-label={gt`Environment`}>
                <SelectValue>{server?.label ?? gt`Select environment`}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                {available.map((entry) => (
                  <SelectItem value={entry.environmentId} key={entry.environmentId}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <span className="block truncate text-xs text-muted-foreground">{server?.label}</span>
          )}
        </div>
        <AppRouteModalClose />
      </header>
      {canBrowse ? (
        <LibraryBrowser key={JSON.stringify(current)} initial={current} />
      ) : (
        <Empty>
          <EmptyTitle>
            {!server && available.length ? (
              <T>Select environment</T>
            ) : server && !online ? (
              <T>Environment offline</T>
            ) : (
              <T>Library unavailable</T>
            )}
          </EmptyTitle>
        </Empty>
      )}
    </AppRouteModal>
  );
}

function LibraryBrowser({ initial }: { initial: LibraryLocation }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, threadId } = initial;
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [scope, setScope] = useState<ArtifactLibraryScope>(initial.scope ?? "project");
  const [projectId, setProjectId] = useState<ProjectId | null>(initial.projectId ?? null);
  const [query, setQuery] = useState(initial.query ?? "");
  const [kind, setKind] = useState(initial.kind);
  const [agent, setAgent] = useState(initial.agent ?? "");
  const [days, setDays] = useState(initial.days);
  const [cursor, setCursor] = useState(initial.cursor ?? null);
  const [selection, setSelection] = useState<LibrarySelection>(initial);
  const debounced = useDebouncedValue(query, 180);
  const debouncedAgent = useDebouncedValue(agent, 180);
  const selectedProject = projects.find((project) => project.id === projectId);
  const input = artifactLibraryListInput({
    scope,
    projectId,
    threadId: threadId ?? null,
    query: debounced,
    kind,
    agent: debouncedAgent,
    from: days ? artifactLibraryFilterFrom(days) : undefined,
    cursor,
  });
  const reset = () => {
    setSelection({});
    setCursor(null);
  };
  const openSource = async (item: ArtifactLibraryItem) => {
    // Preserve the search on Back. Chat receives only the item address.
    await navigate({
      to: "/library",
      replace: true,
      state: {
        library: {
          environmentId,
          scope,
          query,
          cursor,
          selectedId: item.id,
          ...(item.kind !== "command" ? { selectedVersion: item.version } : {}),
          ...(kind ? { kind } : {}),
          ...(days ? { days } : {}),
          ...(agent ? { agent } : {}),
          ...(threadId ? { threadId } : {}),
          ...(projectId ? { projectId } : {}),
        },
      },
    });
    await navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: item.threadId },
      state: {
        librarySource: {
          environmentId,
          threadId: item.threadId,
          messageId: item.messageId ?? MessageId.make(item.turnItemId),
          command: item.kind === "command",
          key: randomUUID(),
        },
      },
    });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-3 border-b px-4 py-4 sm:px-6">
        <div className="relative">
          <Input
            type="search"
            aria-label={gt`Search Library`}
            placeholder={gt`Search artifacts, commands or requests`}
            maxLength={ARTIFACT_LIBRARY_QUERY_MAX_LENGTH}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              reset();
            }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(["thread", "project", "all"] as const).map((value) => (
            <Button
              key={value}
              size="sm"
              variant={scope === value ? "secondary" : "ghost"}
              disabled={value === "thread" && !threadId}
              aria-pressed={scope === value}
              onClick={() => {
                setScope(value);
                reset();
              }}
            >
              {value === "thread" ? (
                <T>This thread</T>
              ) : value === "project" ? (
                <T>This project</T>
              ) : (
                <T>All accessible projects</T>
              )}
            </Button>
          ))}
          {scope === "project" ? (
            <div className="min-w-0 max-w-full sm:ms-auto sm:max-w-[40%]">
              <Select
                value={projectId}
                onValueChange={(value) => {
                  setProjectId(value);
                  reset();
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Project`}>
                  <SelectValue>{selectedProject?.title ?? gt`Choose a project`}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end">
                  {projects.map((project) => (
                    <SelectItem value={project.id} key={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-36">
            <Select<"all" | "artifact" | "command">
              value={kind ?? "all"}
              onValueChange={(value) => {
                setKind(value === "all" || !value ? undefined : value);
                reset();
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Type`}>
                <SelectValue>
                  {kind === "command"
                    ? gt`Agent commands`
                    : kind === "artifact"
                      ? gt`Artifacts`
                      : gt`All`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt`All`}</SelectItem>
                <SelectItem value="artifact">{gt`Artifacts`}</SelectItem>
                <SelectItem value="command">{gt`Agent commands`}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
          <div className="min-w-0 flex-1 basis-36">
            <Select<7 | 30 | 90 | 0>
              value={days ?? 0}
              onValueChange={(value) => {
                setDays(value || undefined);
                reset();
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Date`}>
                <SelectValue>{days ? gt`Last ${{ days }} days` : gt`Any date`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={0}>{gt`Any date`}</SelectItem>
                {([7, 30, 90] as const).map((days) => (
                  <SelectItem key={days} value={days}>{gt`Last ${{ days }} days`}</SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <div className="min-w-0 flex-1 basis-36">
            <Input
              size="sm"
              aria-label={gt`Agent`}
              placeholder={gt`Filter by agent`}
              maxLength={256}
              value={agent}
              onChange={(event) => {
                setAgent(event.target.value);
                reset();
              }}
            />
          </div>
        </div>
      </div>
      {!input ? (
        <Empty>
          <EmptyTitle>
            <T>Choose a project</T>
          </EmptyTitle>
        </Empty>
      ) : (
        <LibraryResults
          key={JSON.stringify(input)}
          environmentId={environmentId}
          input={input}
          selection={selection}
          onSelect={setSelection}
          onPage={(value) => {
            setSelection({});
            setCursor(value);
          }}
          onOpenSource={openSource}
        />
      )}
    </div>
  );
}

function LibraryResults({
  environmentId,
  input,
  selection,
  onSelect,
  onPage,
  onOpenSource,
}: {
  environmentId: EnvironmentId;
  input: ArtifactLibraryListInput;
  selection: LibrarySelection;
  onSelect: (selection: LibrarySelection) => void;
  onPage: (cursor: string | null) => void;
  onOpenSource: (item: ArtifactLibraryItem) => void;
}) {
  const atom = serverEnvironment.artifactLibrary.list({ environmentId, input });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  if (result._tag === "Failure") return <LibraryError retry={refresh} />;
  if (result._tag === "Initial")
    return (
      <Empty role="status">
        <T>Loading…</T>
      </Empty>
    );
  const { items, nextCursor } = result.value;
  const selected = items.find((item) => item.id === selection.selectedId);
  const filtered = Boolean(input.kind || input.agent || input.query || input.from);
  return (
    <>
      <LibraryUsage
        environmentId={environmentId}
        list={result.value}
        searching={Boolean(input.query)}
      />
      {items.length === 0 && !input.cursor ? (
        <Empty>
          <EmptyHeader>
            <SearchIcon className="mb-2 size-5 text-muted-foreground" />
            <EmptyTitle>{filtered ? <T>No matching items</T> : <T>No items yet</T>}</EmptyTitle>
            <EmptyDescription>
              {filtered ? (
                <T>Try another search or change the filters.</T>
              ) : (
                <T>Plans, saved files and agent commands will appear here.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex min-h-0 flex-1">
          <LibraryResultList
            key={JSON.stringify(input)}
            environmentId={environmentId}
            items={items}
            selected={selected}
            hasCursor={Boolean(input.cursor)}
            nextCursor={nextCursor}
            onSelect={onSelect}
            onPage={onPage}
          />
          {selected ? (
            <LibraryPreview
              key={selected.id}
              environmentId={environmentId}
              item={selected}
              query={input.query}
              selectedVersion={selection.selectedVersion}
              onVersionChange={(selectedVersion) =>
                onSelect({ selectedId: selected.id, selectedVersion })
              }
              onBack={() => onSelect({})}
              onOpenSource={onOpenSource}
            />
          ) : null}
        </div>
      )}
    </>
  );
}

function LibraryResultList({
  environmentId,
  items,
  selected,
  hasCursor,
  nextCursor,
  onSelect,
  onPage,
}: {
  environmentId: EnvironmentId;
  items: ReadonlyArray<ArtifactLibraryItem>;
  selected: ArtifactLibraryItem | undefined;
  hasCursor: boolean;
  nextCursor: string | null | undefined;
  onSelect: (selection: LibrarySelection) => void;
  onPage: (cursor: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [visibleCount, setVisibleCount] = useState(() =>
    initialArtifactLibraryVisibleCount(items, selected?.id),
  );
  const renderedCount =
    typeof IntersectionObserver === "undefined"
      ? items.length
      : Math.max(visibleCount, initialArtifactLibraryVisibleCount(items, selected?.id));
  const visibleItems = items.slice(0, renderedCount);
  const hasMoreVisible = visibleItems.length < items.length;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the scroll sentinel DOM node to reveal the next batch of rows
  useEffect(() => {
    if (!hasMoreVisible || typeof IntersectionObserver === "undefined") return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisibleCount((current) =>
          nextArtifactLibraryVisibleCount(Math.max(current, renderedCount), items.length),
        );
      },
      { root: listRef.current, rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreVisible, items.length, renderedCount]);

  const compact = Boolean(selected);
  return (
    <div
      ref={listRef}
      className={cn(
        "min-h-0 overflow-y-auto p-2",
        compact ? "w-full shrink-0 max-md:hidden md:w-2/5 md:max-w-96 md:border-e" : "flex-1",
      )}
    >
      <ul aria-label={gt`Library`} className="space-y-1">
        {visibleItems.map((item) => {
          const match = artifactLibraryMatchLabel(item);
          const isSelected = selected?.id === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                className="flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent"
                aria-pressed={isSelected}
                onClick={() => onSelect(isSelected ? {} : { selectedId: item.id })}
              >
                <LibraryItemThumbnail environmentId={environmentId} item={item} compact={compact} />
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-sm font-medium wrap-anywhere" dir="auto">
                    {item.title}
                  </span>
                  {match ? <span className="mt-1 block text-xs">{m(match)}</span> : null}
                  <span className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                    <time dateTime={item.updatedAt}>
                      {formatDateTimeTimestamp(item.updatedAt, timestampFormat)}
                    </time>
                    <LibraryCoverage item={item} />
                  </span>
                  {item.kind === "command" ? (
                    <span className="mt-1.5 flex flex-wrap gap-1">
                      <CommandStatus item={item} />
                    </span>
                  ) : (
                    <LibraryStatus item={item} />
                  )}
                </span>
                {item.kind === "plan" && !match ? (
                  <Badge variant="secondary">{`v${item.version}`}</Badge>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
      {hasMoreVisible ? (
        <div ref={sentinelRef} className="h-1 shrink-0" aria-hidden="true" />
      ) : null}
      <div className="flex justify-between gap-2 p-2">
        {hasCursor ? (
          <Button size="sm" variant="outline" onClick={() => onPage(null)}>
            <T>First page</T>
          </Button>
        ) : null}
        {nextCursor ? (
          <Button size="sm" variant="outline" onClick={() => onPage(nextCursor)}>
            <T>Next page</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function LibraryImageThumbnail({
  environmentId,
  resource,
  boxClass,
}: {
  environmentId: EnvironmentId;
  resource: AssetResource;
  boxClass: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const assetUrl = useAssetUrlState(environmentId, resource);
  const shownUrl = useShownImageAssetUrlState(environmentId, resource, assetUrl);
  const src = shownUrl._tag === "Success" ? shownUrl.url : null;

  if (src && failedSrc !== src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailedSrc(src)}
        className={cn("mt-0.5 shrink-0 rounded-md border bg-muted/40 object-cover", boxClass)}
      />
    );
  }

  return (
    <span
      className={cn(
        "mt-0.5 flex shrink-0 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground",
        boxClass,
      )}
      aria-hidden="true"
    >
      <ImageIcon className="size-4" />
    </span>
  );
}

function LibraryItemThumbnail({
  environmentId,
  item,
  compact,
}: {
  environmentId: EnvironmentId;
  item: ArtifactLibraryItem;
  compact: boolean;
}) {
  const thumbnail = artifactLibraryThumbnail(item);
  const boxClass = compact ? "size-10" : "size-12";
  if (thumbnail) {
    return (
      <LibraryImageThumbnail
        environmentId={environmentId}
        resource={thumbnail.resource}
        boxClass={boxClass}
      />
    );
  }

  const Icon =
    item.kind === "command"
      ? TerminalIcon
      : artifactLibraryFile(item)?.preview === "image"
        ? ImageIcon
        : FileTextIcon;
  return (
    <span
      className={cn(
        "mt-0.5 flex shrink-0 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground",
        boxClass,
      )}
      aria-hidden="true"
    >
      <Icon className="size-4" />
    </span>
  );
}

function LibraryVersionPicker({
  choices,
  selected,
  onChange,
}: {
  choices: readonly number[];
  selected: number;
  onChange: (version: number) => void;
}) {
  const gt = useGT();
  const label = (version: number) =>
    version === choices[0] ? gt`Latest v${{ version }}` : gt`Matched v${{ version }}`;
  if (choices.length <= 3)
    return choices.map((version) => (
      <Button
        key={version}
        size="xs"
        variant={version === selected ? "secondary" : "ghost"}
        aria-pressed={version === selected}
        onClick={() => onChange(version)}
      >
        {label(version)}
      </Button>
    ));
  return (
    <Select<number>
      value={selected}
      onValueChange={(value) => {
        if (value !== null) onChange(value);
      }}
    >
      <SelectTrigger variant="ghost" size="xs" aria-label={gt`Matching versions`}>
        <SelectValue>{label(selected)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {choices.map((version) => (
          <SelectItem value={version} key={version}>
            {label(version)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function LibraryPreview({
  environmentId,
  item,
  query,
  selectedVersion,
  onVersionChange,
  onBack,
  onOpenSource,
}: {
  environmentId: EnvironmentId;
  item: ArtifactLibraryItem;
  query: string | undefined;
  selectedVersion: number | undefined;
  onVersionChange: (version: number) => void;
  onBack: () => void;
  onOpenSource: (item: ArtifactLibraryItem) => void;
}) {
  const gt = useGT();
  const choices = artifactLibraryRevisionChoices(item);
  const version = selectedVersion ?? item.version;
  const target = artifactLibraryPreviewTarget(environmentId, item, query);
  const atom = serverEnvironment.artifactLibrary.read({
    environmentId,
    input: artifactLibraryPreviewInput(target, version),
  });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const current = result._tag === "Success" ? result.value.item : null;
  const source = current?.sourceAvailable === false ? null : current;
  const thread = useQuietThreadShell(source ? { environmentId, threadId: source.threadId } : null);
  const project = useProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === item.projectId,
  );
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-label={current?.title ?? item.title}>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <div className="md:hidden">
          <Button size="icon-sm" variant="ghost" aria-label={gt`Back`} onClick={onBack}>
            <ArrowLeftIcon />
          </Button>
        </div>
        <div className="min-w-0 flex-1 basis-36 text-xs text-muted-foreground">
          <div className="truncate text-sm font-medium text-foreground">
            {project?.title ?? item.projectId}
          </div>
          {source ? <div className="truncate">{thread?.title ?? source.threadId}</div> : null}
        </div>
        {current ? (
          <div className="ms-auto flex flex-wrap gap-2">
            <UseInChat environmentId={environmentId} item={current} />
            {source ? (
              <Button variant="outline" size="sm" onClick={() => onOpenSource(source)}>
                <T>View in thread</T>
                <ArrowUpRightIcon />
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className={cn("hidden md:block", !current && "ms-auto")}>
          <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={onBack}>
            <XIcon />
          </Button>
        </div>
      </div>
      {choices.length > 1 && choices.includes(version) ? (
        <div className="flex flex-wrap items-center gap-1 border-b px-4 py-2">
          <LibraryVersionPicker choices={choices} selected={version} onChange={onVersionChange} />
          {current && current.title !== item.title ? (
            <span className="ms-1 min-w-0 flex-1 truncate text-xs text-muted-foreground" dir="auto">
              {current.title}
            </span>
          ) : null}
        </div>
      ) : null}
      {result._tag === "Failure" ? (
        <LibraryError retry={refresh} />
      ) : result._tag === "Initial" ? (
        <Empty role="status">
          <T>Loading…</T>
        </Empty>
      ) : (
        <>
          {result.value.snippet ? (
            <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground" dir="auto">
              <span className="line-clamp-3 wrap-anywhere whitespace-pre-wrap">
                {result.value.snippet}
              </span>
            </p>
          ) : null}
          {result.value.item.kind === "command" ? (
            <LibraryContent result={result.value} environmentId={environmentId} />
          ) : (
            <LibraryHistory
              key={version}
              result={result.value}
              environmentId={environmentId}
              onVersionChange={onVersionChange}
              latestVersion={item.version}
              onDeleted={onBack}
            />
          )}
        </>
      )}
    </section>
  );
}

function LibraryHistory({
  result,
  environmentId,
  onVersionChange,
  latestVersion,
  onDeleted,
}: {
  result: ArtifactLibraryReadResult;
  environmentId: EnvironmentId;
  onVersionChange: (version: number) => void;
  latestVersion: number;
  onDeleted: () => void;
}) {
  const gt = useGT();
  const { item, versions, approvedVersions } = result;
  const { latest, latestApproved, compare } = artifactLibraryHistory(result, latestVersion);
  const [comparing, setComparing] = useState(false);
  const threads = useDestinationThreadShells(item.detached === true);
  const restore = artifactLibraryRestoreTarget(result, environmentId, threads);
  const approved = new Set(approvedVersions);
  const label = (version: number) =>
    approved.has(version) ? gt`Approved v${{ version }}` : gt`Version ${{ version }}`;
  return (
    <>
      {versions && (versions.length > 1 || item.approved) && (
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
          {versions.length > 1 && (
            <Select<number>
              value={item.version}
              onValueChange={(value) => {
                if (value !== null) onVersionChange(value);
              }}
            >
              <SelectTrigger size="xs" aria-label={gt`Version history`}>
                <SelectValue>{label(item.version)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {versions.toReversed().map((version) => (
                  <SelectItem key={version} value={version}>
                    {label(version)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
          {item.approved ? (
            <Badge variant="success">{gt`Approved`}</Badge>
          ) : latestApproved !== undefined && item.version === latest ? (
            <Button size="xs" variant="ghost" onClick={() => onVersionChange(latestApproved)}>
              {label(latestApproved)}
            </Button>
          ) : null}
          {compare !== undefined && (
            <Button
              size="xs"
              variant="ghost"
              aria-pressed={comparing}
              onClick={() => setComparing(!comparing)}
            >
              {comparing ? gt`Close comparison` : gt`Compare with v${{ version: compare }}`}
            </Button>
          )}
          {restore && (
            <SaveToLibrary
              threadRef={{ environmentId, threadId: restore.threadId }}
              source={restore.source}
              restore={{ title: restore.title, onSaved: onVersionChange }}
            />
          )}
        </div>
      )}
      {comparing && compare !== undefined ? (
        <div className="grid min-h-0 flex-1 grid-rows-2 divide-y md:grid-cols-2 md:grid-rows-1 md:divide-x md:divide-y-0">
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            <h3 className="border-b px-4 py-2 text-xs font-medium">{label(item.version)}</h3>
            <LibraryContent result={result} environmentId={environmentId} />
          </div>
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
            <h3 className="border-b px-4 py-2 text-xs font-medium">{label(compare)}</h3>
            <ComparisonRevision environmentId={environmentId} id={item.id} version={compare} />
          </div>
        </div>
      ) : (
        <LibraryContent result={result} environmentId={environmentId} />
      )}
      <LibraryActions
        environmentId={environmentId}
        result={result}
        latestVersion={latest}
        onDeleted={onDeleted}
      />
    </>
  );
}

function ComparisonRevision({
  environmentId,
  id,
  version,
}: {
  environmentId: EnvironmentId;
  id: string;
  version: number;
}) {
  const atom = serverEnvironment.artifactLibrary.read({ environmentId, input: { id, version } });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  if (result._tag === "Failure") return <LibraryError retry={refresh} />;
  if (result._tag === "Initial")
    return (
      <Empty role="status">
        <T>Loading…</T>
      </Empty>
    );
  return <LibraryContent result={result.value} environmentId={environmentId} />;
}

function LibraryContent({
  result,
  environmentId,
}: {
  result: ArtifactLibraryReadResult;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { item } = result;
  const file = artifactLibraryFile(item);
  if (file)
    return (
      <Suspense fallback={<Empty role="status">{gt`Loading…`}</Empty>}>
        <AttachmentFilePreview
          key={JSON.stringify([item.id, item.version])}
          asset={{ environmentId, resource: file.resource }}
          mimeType={file.mimeType}
          name={file.name}
          sizeBytes={item.sizeBytes ?? 0}
          htmlRender={file.preview === "html"}
          origin={gt`Library`}
        />
      </Suspense>
    );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:px-8 sm:py-6">
      {item.kind === "command" ? (
        <CommandPreview environmentId={environmentId} result={result} />
      ) : item.saveState === "linked" ? (
        <p className="text-sm wrap-anywhere whitespace-pre-wrap" dir="auto">
          {result.markdown || item.title}
        </p>
      ) : result.markdown ? (
        <ChatMarkdown
          text={result.markdown}
          cwd={undefined}
          environmentId={environmentId}
          parseRawHtml={false}
        />
      ) : (
        <Empty>
          <EmptyTitle>{item.title}</EmptyTitle>
          <LibraryStatus item={item} />
        </Empty>
      )}
    </div>
  );
}

function LibraryError({ retry }: { retry: () => void }) {
  return (
    <Empty role="alert">
      <EmptyTitle>
        <T>Could not load the Library</T>
      </EmptyTitle>
      <Button variant="outline" onClick={retry}>
        <T>Retry</T>
      </Button>
    </Empty>
  );
}

function CommandStatus({ item }: { item: ArtifactLibraryItem }) {
  const gt = useGT();
  const status =
    item.outcome === "succeeded"
      ? gt`Succeeded`
      : item.outcome === "failed"
        ? gt`Failed`
        : item.outcome === "interrupted"
          ? gt`Interrupted`
          : gt`Unknown`;
  return (
    <>
      <Badge
        variant={
          item.outcome === "succeeded"
            ? "success"
            : item.outcome === "failed"
              ? "error"
              : "secondary"
        }
      >
        {status}
      </Badge>
      {item.redacted ? <Badge variant="warning">{gt`Redacted`}</Badge> : null}
    </>
  );
}

function CommandPreview({
  environmentId,
  result,
}: {
  environmentId: EnvironmentId;
  result: ArtifactLibraryReadResult;
}) {
  const gt = useGT();
  const { item, command, request } = result;
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  return (
    <div className="space-y-5 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <CommandStatus item={item} />
        <LibraryCoverage item={item} />
        {item.exitCode !== undefined ? (
          <span>{gt`Exit code ${{ code: item.exitCode }}`}</span>
        ) : null}
        <bdi className="wrap-anywhere">{item.agent ?? gt`Unknown agent`}</bdi>
        <time dateTime={item.updatedAt}>
          {formatDateTimeTimestamp(item.updatedAt, timestampFormat)}
        </time>
      </div>
      <div>
        <h2 className="mb-2 font-medium">{gt`Command`}</h2>
        <pre
          className="rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap"
          dir="ltr"
        >
          {command ?? gt`Command unavailable`}
        </pre>
        {command && (
          <div className="mt-2">
            <SaveToLibrary
              threadRef={{ environmentId, threadId: item.threadId }}
              source={{ kind: "command", id: item.id }}
            />
          </div>
        )}
      </div>
      <div>
        <h2 className="mb-2 font-medium">{gt`Request`}</h2>
        <p className="leading-relaxed wrap-anywhere whitespace-pre-wrap" dir="auto">
          {request ?? gt`Request unavailable`}
        </p>
      </div>
    </div>
  );
}

function UseInChat({
  environmentId,
  item,
}: {
  environmentId: EnvironmentId;
  item: ArtifactLibraryItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const close = useCloseAppModal();
  const newThread = useNewThreadHandler();
  const canChat = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [opening, setOpening] = useState(false);
  const route = getAppModalReturnThreadTarget();
  const ref =
    route?.kind === "server" && route.threadRef.environmentId === environmentId
      ? route.threadRef
      : null;
  const thread = useQuietThreadShell(ref);
  const draft = useComposerDraftStore((store) =>
    route?.kind === "draft" ? store.getDraftSession(route.draftId) : null,
  );
  const current =
    thread && ref
      ? ref
      : route?.kind === "draft" && draft?.environmentId === environmentId
        ? route.draftId
        : null;
  const projectId = thread?.projectId ?? draft?.projectId;
  const destination = useProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === projectId,
  );
  const insert = async (separate: boolean) => {
    const reference = artifactLibraryDraftReference(environmentId, item, separate, m);
    setOpening(true);
    try {
      const target =
        current ?? (await newThread(scopeProjectRef(environmentId, item.projectId)))?.draftId;
      if (target) {
        useComposerDraftStore
          .getState()
          .addEnvironmentContexts(target, reference.context.records, { insertAtCaret: false });
        if (current) await close();
      } else {
        toastManager.add({ type: "error", title: gt`Unable to add to chat` });
      }
    } catch {
      toastManager.add({ type: "error", title: gt`Unable to add to chat` });
    }
    setOpening(false);
  };
  if (!canChat) return null;
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => void insert(false)} disabled={opening}>
        {gt`Use in chat`}
      </Button>
      {current && destination && destination.id !== item.projectId && item.kind !== "command" && (
        <>
          <Button size="sm" variant="outline" onClick={() => void insert(true)} disabled={opening}>
            {gt`Create separately`}
          </Button>
          <p
            className="order-last basis-full text-xs text-muted-foreground"
            dir="auto"
          >{gt`Create separately asks the agent to save a copy in ${{ project: destination.title }} and leave the original unchanged.`}</p>
        </>
      )}
    </>
  );
}
