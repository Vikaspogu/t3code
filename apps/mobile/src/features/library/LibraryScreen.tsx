import { LibraryFile, LibraryManagement, LibraryStorage, libraryStatus } from "./LibraryControls";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  artifactLibraryDraftReference,
  formatArtifactBytes,
  artifactLibraryFilterFrom,
  artifactLibraryHistory,
  artifactLibraryInitialScope,
  artifactLibraryListInput,
  artifactLibraryPreviewInput,
  artifactLibraryPreviewTarget,
  artifactLibraryRevisionPicker,
  artifactLibraryTarget,
  artifactLibraryThumbnail,
  initialArtifactLibraryVisibleCount,
  nextArtifactLibraryVisibleCount,
  type ArtifactLibraryThumbnail,
  type ArtifactLibraryPreviewTarget,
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
  type ProjectId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages, type M } from "gt-react-native";
import { use, useState, type ReactNode } from "react";
import { View } from "react-native";
import { Image } from "expo-image";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAssetUrlState } from "../../state/assets";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useDebouncedValue } from "../../state/queries";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  composerDraftsLoadedAtom,
  createNewTaskDraft,
  insertComposerDraftContext,
} from "../../state/use-composer-drafts";
import { useAtomValueWhileVisible, useHomeRouteVisible } from "../home/home-route-visibility";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { requestThreadMessageJump } from "../threads/threadMessageJump";

const library = serverEnvironment.artifactLibrary;

function Page({ children }: { readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      keyboardShouldPersistTaps="handled"
    >
      {children}
    </ScreenScrollView>
  );
}

function Notice({ text, retry }: { readonly text: string; readonly retry?: () => void }) {
  const gt = useGT();
  return (
    <>
      <AppText className="text-sm text-foreground-muted">{text}</AppText>
      {retry && (
        <SettingsSection>
          <ListRow icon="arrow.clockwise" label={gt`Retry`} onPress={retry} />
        </SettingsSection>
      )}
    </>
  );
}

export function LibraryScreen({ route }: StaticScreenProps<Readonly<ArtifactLibraryTarget>>) {
  return <LibraryBrowser initial={route.params} workspace={false} />;
}

export function WorkspaceLibraryScreen() {
  const gt = useGT();
  const active = useHomeRouteVisible();
  const { environments } = useEnvironments();
  const ids = useAtomValue(
    library.enabledEnvironmentIdsAtom(environments.map((entry) => entry.environmentId)),
  );
  const target = artifactLibraryTarget(ids);
  if (target) return <LibraryBrowser initial={target} workspace active={active} />;
  return (
    <SettingsScreen title={gt`Library`} workspaceRoot>
      <Page>
        <Notice text={gt`Library unavailable`} />
        {environments.some(
          (entry) =>
            entry.serverConfig?.artifactLibrary &&
            !entry.serverConfig.settings.enableArtifactLibrary,
        ) && (
          <AppText className="text-sm text-foreground-muted">
            {gt`Settings`} → {gt`General`} → {gt`Enable Artifact Library`}
          </AppText>
        )}
      </Page>
    </SettingsScreen>
  );
}

function LibraryBrowser({
  initial,
  workspace,
  active = true,
}: {
  readonly initial: ArtifactLibraryTarget;
  readonly workspace: boolean;
  readonly active?: boolean;
}) {
  const gt = useGT();
  const [target, setTarget] = useState(initial);
  const { environmentId, projectId, threadId } = target;
  const [scope, setScope] = useState<ArtifactLibraryScope>(
    artifactLibraryInitialScope(initial, workspace),
  );
  const [kind, setKind] = useState<"all" | "artifact" | "command">(initial.kind ?? "all");
  const [days, setDays] = useState<0 | 7 | 30 | 90>(0);
  const [agent, setAgent] = useState("");
  const [showAgent, setShowAgent] = useState(false);
  const agentFilter = useDebouncedValue(agent, 220);
  const [query, setQuery] = useState(initial.query ?? "");
  const search = useDebouncedValue(query, 220);
  const { environments } = useEnvironments();
  const ids = useAtomValue(
    library.enabledEnvironmentIdsAtom(environments.map((entry) => entry.environmentId)),
  );
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const project = projects.find((entry) => entry.id === projectId);
  const input = artifactLibraryListInput({
    projectId,
    threadId,
    scope,
    query: search,
    ...(kind === "all" ? {} : { kind }),
    ...(days ? { from: artifactLibraryFilterFrom(days) } : {}),
    agent: agentFilter,
  });
  const enabled = ids.includes(environmentId);
  if (target.pickEnvironment) {
    return (
      <SettingsScreen title={gt`Library`} workspaceRoot={workspace}>
        <Page>
          {ids.length === 0 ? (
            <Notice text={gt`Library unavailable`} />
          ) : (
            <SettingsSection title={gt`Choose environment`} separated>
              {environments
                .filter((entry) => ids.includes(entry.environmentId))
                .map((entry) => (
                  <ListRow
                    key={entry.environmentId}
                    label={entry.label}
                    onPress={() => setTarget({ environmentId: entry.environmentId })}
                  />
                ))}
            </SettingsSection>
          )}
        </Page>
      </SettingsScreen>
    );
  }
  const environmentMenu = {
    title: gt`Environments`,
    icon: "desktopcomputer" as const,
    items: environments
      .filter((entry) => ids.includes(entry.environmentId))
      .map((entry) => ({
        id: entry.environmentId,
        title: entry.label,
        selected: entry.environmentId === environmentId,
        onPress: () => {
          if (environmentId === entry.environmentId) return;
          setTarget(
            entry.environmentId === initial.environmentId && !initial.pickEnvironment
              ? initial
              : { environmentId: entry.environmentId },
          );
          setScope(artifactLibraryInitialScope(initial, workspace, entry.environmentId));
        },
      })),
  };
  const showEnvironments = ids.length > 1 || (!enabled && ids.length > 0);
  const dateOptions = [
    { value: 0, label: gt`Any time` },
    { value: 7, label: gt`7 days` },
    { value: 30, label: gt`30 days` },
    { value: 90, label: gt`90 days` },
  ] as const;
  const filters: AppBarMenu = {
    title: gt`Filters`,
    icon:
      days || agent.trim()
        ? "line.3.horizontal.decrease.circle.fill"
        : "line.3.horizontal.decrease",
    items: [
      ...(showEnvironments ? [{ id: "environments", ...environmentMenu }] : []),
      ...dateOptions.map(({ value, label }) => ({
        id: `days:${value}`,
        title: label,
        selected: days === value,
        onPress: () => setDays(value),
      })),
      {
        id: "agent",
        title: gt`Agent`,
        selected: showAgent,
        onPress: () => {
          setShowAgent(!showAgent);
          setAgent("");
        },
      },
    ],
  };
  return (
    <SettingsScreen
      title={gt`Library`}
      workspaceRoot={workspace}
      menus={workspace && enabled ? [filters] : showEnvironments ? [environmentMenu] : undefined}
      search={
        enabled
          ? {
              value: query,
              onChangeText: (value) => setQuery(value.slice(0, ARTIFACT_LIBRARY_QUERY_MAX_LENGTH)),
              placeholder: gt`Search Library`,
            }
          : undefined
      }
    >
      <Page>
        {environment && (!workspace || !enabled) && (
          <AppText className="text-sm text-foreground-muted">{environment.label}</AppText>
        )}
        {!enabled ? (
          <Notice
            text={
              environment?.connection.phase === "connected" ? gt`Library unavailable` : gt`Offline`
            }
          />
        ) : (
          <>
            {workspace ? (
              <View className="flex-row items-center justify-between gap-3">
                <View className="shrink">
                  <ListFilterMenu
                    label={
                      project?.title ?? (projectId ? gt`Unavailable project` : gt`All projects`)
                    }
                    selectionIcon="folder"
                    accessibilityLabel={gt`Choose project`}
                    active={Boolean(project)}
                    actions={[
                      { id: "all", title: gt`All projects`, state: projectId ? "off" : "on" },
                      ...projects.map((entry) => ({
                        id: `project:${entry.id}`,
                        title: entry.title,
                        state: entry.id === projectId ? ("on" as const) : ("off" as const),
                      })),
                    ]}
                    onSelect={(id) => {
                      const selected = projects.find((entry) => `project:${entry.id}` === id);
                      if (!selected && id !== "all") return;
                      setTarget(
                        selected ? { environmentId, projectId: selected.id } : { environmentId },
                      );
                      setScope(selected ? "project" : "all");
                    }}
                  />
                </View>
                <AppText className="shrink text-sm text-foreground-muted" numberOfLines={1}>
                  {environment?.label}
                </AppText>
              </View>
            ) : (
              <SegmentedControl<ArtifactLibraryScope>
                selected={scope}
                onSelect={setScope}
                options={[
                  ...(threadId ? [{ value: "thread" as const, label: gt`This thread` }] : []),
                  { value: "project", label: gt`This project` },
                  {
                    value: "all",
                    label: gt`All projects`,
                    accessibilityLabel: gt`All accessible projects`,
                  },
                ]}
              />
            )}
            <SegmentedControl<"all" | "artifact" | "command">
              selected={kind}
              onSelect={setKind}
              options={[
                { value: "all", label: gt`All` },
                { value: "artifact", label: gt`Artifacts` },
                { value: "command", label: gt`Agent commands` },
              ]}
            />
            {(!workspace || days !== 0) && (
              <SegmentedControl<0 | 7 | 30 | 90>
                selected={days}
                onSelect={setDays}
                options={dateOptions}
              />
            )}
            {(!workspace || showAgent) && (
              <SettingsSection>
                <AppTextInput
                  accessibilityLabel={gt`Agent`}
                  placeholder={gt`All agents`}
                  autoFocus={workspace}
                  value={agent}
                  onChangeText={setAgent}
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="min-h-11 px-4 py-2 text-base text-foreground"
                />
              </SettingsSection>
            )}
            {!workspace && scope === "project" && project && (
              <SettingsSection>
                <ListRow
                  label={project.title}
                  icon="folder"
                  onPress={() =>
                    setTarget(threadId ? { environmentId, threadId } : { environmentId })
                  }
                />
              </SettingsSection>
            )}
            {input ? (
              <Results
                key={JSON.stringify([environmentId, input])}
                environmentId={environmentId}
                input={input}
                workspace={workspace}
                active={active}
              />
            ) : (
              <SettingsSection title={gt`Choose project`} separated>
                {projects.map((entry) => (
                  <ListRow
                    key={entry.id}
                    label={entry.title}
                    icon="folder"
                    onPress={() => setTarget({ ...target, projectId: entry.id })}
                  />
                ))}
              </SettingsSection>
            )}
          </>
        )}
      </Page>
    </SettingsScreen>
  );
}

function commandOutcome(item: ArtifactLibraryItem, m: M) {
  if (item.outcome === "succeeded") return m(msg("Succeeded"));
  if (item.outcome === "failed") return m(msg("Failed"));
  if (item.outcome === "interrupted") return m(msg("Interrupted"));
  return m(msg("Unknown"));
}

function libraryIcon(item: ArtifactLibraryItem) {
  if (item.kind === "command") return "terminal";
  if (item.kind === "html") return "chevron.left.forwardslash.chevron.right";
  if (item.kind === "message") return "text.bubble";
  if (item.mimeType?.startsWith("image/")) return "photo";
  return "doc.text";
}

function LibraryItemThumbnail({
  environmentId,
  thumbnail,
}: {
  readonly environmentId: EnvironmentId;
  readonly thumbnail: ArtifactLibraryThumbnail;
}) {
  const state = useAssetUrlState(environmentId, thumbnail.resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (state._tag === "Success" && failedUrl !== state.url) {
    return (
      <Image
        source={{ uri: state.url }}
        contentFit="cover"
        style={{ width: 40, height: 40, borderRadius: 8 }}
        onError={() => setFailedUrl(state.url)}
      />
    );
  }
  return (
    <View className="size-10 items-center justify-center rounded-lg bg-subtle">
      <SymbolView
        name="photo"
        size={18}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
    </View>
  );
}

function Results({
  environmentId,
  input,
  workspace,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ArtifactLibraryListInput;
  readonly workspace: boolean;
  readonly active: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const projects = useProjects();
  const [cursor, setCursor] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number | null>(null);
  const atom = library.list({
    environmentId,
    input: cursor === null ? input : { ...input, cursor },
  });
  const result = useAtomValueWhileVisible(atom, active);
  const registry = use(RegistryContext);
  const retry = () => registry.refresh(atom);
  if (AsyncResult.isInitial(result)) return <Notice text={gt`Loading…`} />;
  if (AsyncResult.isFailure(result))
    return <Notice text={gt`Could not load the Library`} retry={retry} />;
  const { items, indexing, nextCursor } = result.value;
  const renderedCount = visibleCount ?? initialArtifactLibraryVisibleCount(items);
  const visibleItems = items.slice(0, renderedCount);
  const hasMoreVisible = visibleItems.length < items.length;
  const sections: { title: string; rows: ArtifactLibraryItem[] }[] = [];
  for (const item of visibleItems) {
    const title = workspace
      ? new Date(item.updatedAt).toLocaleDateString(locale, { dateStyle: "medium" })
      : "";
    const last = sections.at(-1);
    if (last && last.title === title) last.rows.push(item);
    else sections.push({ title, rows: [item] });
  }
  return (
    <>
      {indexing && <Notice text={gt`Importing older items…`} />}
      <LibraryStorage environmentId={environmentId} result={result.value} />
      {items.length === 0 && !indexing && (
        <Notice
          text={
            input.query || input.kind || input.agent || input.from
              ? gt`No matching items`
              : gt`Saved artifacts and agent commands will appear here.`
          }
        />
      )}
      {sections.map(({ title, rows }) => (
        <SettingsSection key={rows[0]!.id} title={title} separated>
          {rows.map((item) => (
            <ListRow
              key={item.id}
              label={item.title}
              {...(() => {
                const thumbnail = artifactLibraryThumbnail(item);
                if (thumbnail) {
                  return {
                    leading: (
                      <LibraryItemThumbnail environmentId={environmentId} thumbnail={thumbnail} />
                    ),
                  };
                }
                return workspace ? { icon: libraryIcon(item) } : {};
              })()}
              description={[
                workspace && item.kind === "command" ? commandOutcome(item, m) : null,
                workspace && item.kind !== "command" && !item.matchedVersions?.length
                  ? m(msg`Version ${{ version: item.version }}`)
                  : null,
                libraryStatus(item, m),
                item.redacted ? gt`Redacted` : null,
                workspace && input.projectId
                  ? null
                  : projects.find(
                      (entry) =>
                        entry.environmentId === environmentId && entry.id === item.projectId,
                    )?.title,
                item.agent,
              ]
                .filter(Boolean)
                .join(" • ")}
              detail={
                workspace
                  ? new Date(item.updatedAt).toLocaleTimeString(locale, { timeStyle: "short" })
                  : item.kind === "command" || item.matchedVersions?.length
                    ? new Date(item.updatedAt).toLocaleDateString(locale)
                    : gt`v${{ version: item.version }} • ${{ date: new Date(item.updatedAt).toLocaleDateString(locale) }}`
              }
              onPress={() =>
                navigation.dispatch(
                  StackActions.push(
                    "LibraryPreview",
                    artifactLibraryPreviewTarget(environmentId, item, input.query),
                  ),
                )
              }
            />
          ))}
        </SettingsSection>
      ))}
      {input.query && <Notice text={gt`Narrow your search to find older matches.`} />}
      {(hasMoreVisible || cursor !== null || nextCursor !== null) && (
        <SettingsSection separated>
          {hasMoreVisible && (
            <ListRow
              label={gt`Show more`}
              onPress={() =>
                setVisibleCount((current) =>
                  nextArtifactLibraryVisibleCount(
                    current ?? initialArtifactLibraryVisibleCount(items),
                    items.length,
                  ),
                )
              }
            />
          )}
          {cursor !== null && (
            <ListRow
              label={gt`First page`}
              onPress={() => {
                setCursor(null);
                setVisibleCount(null);
              }}
            />
          )}
          {nextCursor !== null && (
            <ListRow
              label={gt`Next page`}
              onPress={() => {
                setCursor(nextCursor);
                setVisibleCount(null);
              }}
            />
          )}
        </SettingsSection>
      )}
    </>
  );
}

export function LibraryPreviewScreen({ route }: StaticScreenProps<ArtifactLibraryPreviewTarget>) {
  const gt = useGT();
  const enabled = useAtomValue(library.enabledAtom(route.params.environmentId));
  const [open, setOpen] = useState(enabled);
  if (!enabled && open) setOpen(false);
  return (
    <SettingsScreen title={gt`Library`}>
      <Page>
        {!enabled ? (
          <Notice text={gt`Library unavailable`} />
        ) : open ? (
          <Preview {...route.params} />
        ) : (
          <SettingsSection>
            <ListRow label={gt`Show preview`} onPress={() => setOpen(true)} />
          </SettingsSection>
        )}
      </Page>
    </SettingsScreen>
  );
}

function Preview(target: ArtifactLibraryPreviewTarget) {
  const m = useMessages();
  const [selected, setSelected] = useState(target.input.version);
  const { latest, version, match, newer, older } = artifactLibraryRevisionPicker(target, selected);
  return (
    <>
      {selected === version && match !== undefined && (
        <SegmentedControl
          selected={version}
          onSelect={setSelected}
          options={[
            { value: latest, label: m(msg`Latest v${{ version: latest }}`) },
            { value: match, label: m(msg`Matched v${{ version: match }}`) },
          ]}
        />
      )}
      {(newer !== undefined || older !== undefined) && (
        <SettingsSection separated>
          {newer !== undefined && (
            <ListRow
              label={m(msg`Matched v${{ version: newer }}`)}
              onPress={() => setSelected(newer)}
            />
          )}
          {older !== undefined && (
            <ListRow
              label={m(msg`Matched v${{ version: older }}`)}
              onPress={() => setSelected(older)}
            />
          )}
        </SettingsSection>
      )}
      <Revision key={selected} target={target} version={selected} onVersionChange={setSelected} />
    </>
  );
}

function Revision({
  target,
  version,
  onVersionChange,
}: {
  readonly target: ArtifactLibraryPreviewTarget;
  readonly version: number;
  readonly onVersionChange: (version: number) => void;
}) {
  const { environmentId } = target;
  const input = artifactLibraryPreviewInput(target, version);
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canChat = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const atom = library.read({ environmentId, input });
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const locale = useFormattingLocale();
  const current = AsyncResult.isSuccess(result) ? result.value.item : null;
  const projects = useProjects().filter((entry) => entry.environmentId === environmentId);
  const project = projects.find((entry) => entry.id === current?.projectId);
  const [destinationId, setDestinationId] = useState<ProjectId | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [comparing, setComparing] = useState(false);
  const destination = destinationId
    ? projects.find((entry) => entry.id === destinationId)
    : project;
  const draftReady = useAtomValue(composerDraftsLoadedAtom);
  const thread = useThreadShell(current ? { environmentId, threadId: current.threadId } : null);
  if (AsyncResult.isInitial(result)) return <Notice text={gt`Loading…`} />;
  if (AsyncResult.isFailure(result))
    return <Notice text={gt`Could not load the Library`} retry={retry} />;
  const { item, command, request, snippet } = result.value;
  const { latest, latestApproved, previous, next, compare } = artifactLibraryHistory(
    result.value,
    target.input.version,
  );
  const versionLabel = (version: number) =>
    result.value.approvedVersions?.includes(version)
      ? m(msg`Approved v${{ version }}`)
      : m(msg`Version ${{ version }}`);
  const insertInChat = (separate: boolean) => {
    if (!draftReady || !destination) return;
    const reference = artifactLibraryDraftReference(environmentId, item, separate, m);
    const draftId = createNewTaskDraft({ environmentId, projectId: destination.id });
    if (!insertComposerDraftContext(draftId, reference)) return;
    navigation.dispatch(
      StackActions.push("Thread", { draft: { draftId, title: destination.title } }),
    );
  };
  const outcome = commandOutcome(item, m);
  return (
    <>
      <AppText className="font-t3-medium text-lg text-foreground">{item.title}</AppText>
      <AppText className="text-sm text-foreground-muted">
        {[
          item.kind === "command" ? null : m(msg`Version ${{ version: item.version }}`),
          item.approved ? m(msg("Approved")) : null,
          project?.title ?? item.projectId,
          item.sourceAvailable === false ? null : thread?.title || item.threadId,
          libraryStatus(item, m),
          item.sizeBytes !== undefined ? formatArtifactBytes(item.sizeBytes) : null,
          item.agent,
          new Date(item.updatedAt).toLocaleString(locale),
        ]
          .filter(Boolean)
          .join(" • ")}
      </AppText>
      {snippet && (
        <AppText selectable className="text-base text-foreground">
          {snippet}
        </AppText>
      )}
      {item.kind === "command" && (
        <>
          <AppText className="text-sm text-foreground-muted">
            {[
              item.redacted ? gt`Redacted` : null,
              outcome,
              item.exitCode === undefined ? null : gt`Exit code ${{ code: item.exitCode }}`,
            ]
              .filter(Boolean)
              .join(" • ")}
          </AppText>
          <AppText selectable className="text-base text-foreground">
            {command ?? gt`Command unavailable`}
          </AppText>
          <AppText className="text-sm text-foreground-muted">{gt`Request`}</AppText>
          <AppText selectable className="text-base text-foreground">
            {request ?? gt`Request unavailable`}
          </AppText>
        </>
      )}
      {compare !== undefined && (
        <SettingsSection title={m(msg("Version history"))} separated>
          {latestApproved !== undefined &&
            item.version === latest &&
            latestApproved !== item.version &&
            latestApproved !== previous && (
              <ListRow
                label={versionLabel(latestApproved)}
                onPress={() => onVersionChange(latestApproved)}
              />
            )}
          {previous !== undefined && (
            <ListRow label={versionLabel(previous)} onPress={() => onVersionChange(previous)} />
          )}
          {next !== undefined && (
            <ListRow label={versionLabel(next)} onPress={() => onVersionChange(next)} />
          )}
          {next !== undefined && next !== latest && (
            <ListRow
              label={m(msg`Latest v${{ version: latest }}`)}
              onPress={() => onVersionChange(latest)}
            />
          )}
          <ListRow
            label={
              comparing ? m(msg("Close comparison")) : m(msg`Compare with v${{ version: compare }}`)
            }
            onPress={() => setComparing(!comparing)}
          />
        </SettingsSection>
      )}
      {(item.sourceAvailable !== false || canChat) && (
        <SettingsSection>
          {item.sourceAvailable !== false && (
            <ListRow
              icon="text.bubble"
              label={gt`View in thread`}
              {...(item.kind === "plan"
                ? { detail: gt`Version ${{ version: item.version }}` }
                : {})}
              onPress={() => {
                requestThreadMessageJump(
                  scopedThreadKey(environmentId, item.threadId),
                  item.messageId ?? MessageId.make(item.turnItemId),
                );
                navigation.dispatch(
                  StackActions.push("Thread", { environmentId, threadId: item.threadId }),
                );
              }}
            />
          )}
          {canChat && projects.length > 1 && (
            <ListRow
              label={m(msg("Choose project"))}
              detail={destination?.title ?? ""}
              onPress={() => setChoosing(!choosing)}
            />
          )}
          {canChat &&
            choosing &&
            projects.map((entry) => (
              <ListRow
                key={entry.id}
                label={entry.title}
                onPress={() => {
                  setDestinationId(entry.id);
                  setChoosing(false);
                }}
              />
            ))}
          {canChat && (
            <ListRow
              label={m(msg("Use in chat"))}
              disabled={!draftReady || !destination}
              onPress={() => insertInChat(false)}
            />
          )}
          {canChat &&
            destination &&
            destination.id !== item.projectId &&
            item.kind !== "command" && (
              <ListRow
                label={m(msg("Create separately"))}
                disabled={!draftReady}
                onPress={() => insertInChat(true)}
              />
            )}
        </SettingsSection>
      )}
      {canChat && destination && destination.id !== item.projectId && item.kind !== "command" && (
        <AppText className="text-sm text-foreground-muted">
          {m(
            msg`Create separately asks the agent to save a copy in ${{ project: destination.title }} and leave the original unchanged.`,
          )}
        </AppText>
      )}
      <LibraryManagement
        environmentId={environmentId}
        result={result.value}
        latestVersion={latest}
        onVersionChange={onVersionChange}
      />
      {comparing && compare !== undefined ? (
        <View style={{ flexDirection: "row", gap: 12 }}>
          <View style={{ flex: 1, gap: 8 }}>
            <AppText className="text-sm text-foreground-muted">
              {versionLabel(item.version)}
            </AppText>
            <RevisionBody environmentId={environmentId} result={result.value} />
          </View>
          <View style={{ flex: 1, gap: 8 }}>
            <AppText className="text-sm text-foreground-muted">{versionLabel(compare)}</AppText>
            <ComparisonRevision environmentId={environmentId} id={item.id} version={compare} />
          </View>
        </View>
      ) : (
        <RevisionBody environmentId={environmentId} result={result.value} />
      )}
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
  const m = useMessages();
  const atom = library.read({ environmentId, input: { id, version } });
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  if (AsyncResult.isInitial(result)) return <Notice text={m(msg("Loading…"))} />;
  if (AsyncResult.isFailure(result))
    return <Notice text={m(msg("Could not load the Library"))} retry={retry} />;
  return <RevisionBody environmentId={environmentId} result={result.value} />;
}

function RevisionBody({
  environmentId,
  result,
}: {
  environmentId: EnvironmentId;
  result: ArtifactLibraryReadResult;
}) {
  const { item, markdown } = result;
  return (
    <>
      <LibraryFile
        key={JSON.stringify([environmentId, item.id, item.version])}
        environmentId={environmentId}
        item={item}
      />
      {markdown.length > 0 && (
        <AppText selectable className="text-base text-foreground">
          {markdown}
        </AppText>
      )}
    </>
  );
}
