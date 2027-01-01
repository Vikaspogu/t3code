import {
  LibraryFile,
  LibraryManagement,
  LibraryStorage,
  libraryStatus,
} from "./LibraryControls.tsx";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
  type ArtifactLibraryScope,
} from "@t3tools/client-runtime/state/artifact-library";
import {
  AuthOrchestrationOperateScope,
  type ArtifactLibraryListInput,
  type ArtifactLibraryReadResult,
  type ProjectId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useAtomValueWhileVisible } from "../../lib/useAtomValueWhileVisible.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import {
  addComposerDraftRecord,
  setComposerDraftText,
  useComposerDraftsReady,
} from "../../state/composerDrafts.ts";
import { beginNewChat, newChatDraftAtom, selectNewChatProject } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useDebouncedValue } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { useAssetImageLoader } from "../../ui/assetImages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { FieldRow, Note, SettingsPage } from "../settings/controls.tsx";

const library = serverEnvironment.artifactLibrary;

function Retry({ text, retry }: { readonly text: string; readonly retry: () => void }) {
  const m = useMessages();
  return (
    <GroupedSection problem={text}>
      <GroupedRow icon="arrow.clockwise" title={m(msg("Retry"))} onPress={retry} />
    </GroupedSection>
  );
}

export function LibraryScreen() {
  return (
    <LibraryBrowser initial={useRoute().params as DetailRoutes["Library"]} workspace={false} />
  );
}

export function LibraryTabScreen() {
  const m = useMessages();
  const theme = useTheme();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const ids = useAtomValue(library.enabledEnvironmentIdsAtom([...environments.keys()]));
  const target = artifactLibraryTarget(ids);
  const focused = useIsFocused();
  if (target) return <LibraryBrowser initial={target} workspace active={focused} />;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Library")) }} />
      <SettingsPage>
        <Note>{m(msg("Library unavailable"))}</Note>
      </SettingsPage>
    </View>
  );
}

function LibraryBrowser({
  initial,
  workspace,
  active = true,
}: {
  readonly initial: DetailRoutes["Library"];
  readonly workspace: boolean;
  readonly active?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [target, setTarget] = useState(initial);
  const { environmentId, projectId, threadId } = target;
  const [scope, setScope] = useState<ArtifactLibraryScope>(
    artifactLibraryInitialScope(initial, workspace),
  );
  const [kind, setKind] = useState<"all" | "artifact" | "command">(initial.kind ?? "all");
  const [days, setDays] = useState<0 | 7 | 30 | 90>(0);
  const [agent, setAgent] = useState("");
  const agentFilter = useDebouncedValue(agent, 220);
  const [query, setQuery] = useState(initial.query ?? "");
  const search = useDebouncedValue(query, 220);
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const ids = useAtomValue(library.enabledEnvironmentIdsAtom([...environments.keys()]));
  const environment = environments.get(environmentId);
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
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
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: m(msg("Library")) }} />
        <SettingsPage>
          {ids.length === 0 ? (
            <Note>{m(msg("Library unavailable"))}</Note>
          ) : (
            <GroupedSection title={m(msg("Choose environment"))} separated>
              {ids.map((id) => (
                <GroupedRow
                  key={id}
                  title={environments.get(id)?.entry.target.label ?? id}
                  chevron
                  onPress={() => setTarget({ environmentId: id })}
                />
              ))}
            </GroupedSection>
          )}
        </SettingsPage>
      </View>
    );
  }
  const environmentMenu = {
    items: ids.map((id) => ({
      id,
      group: m(msg("Environments")),
      title: environments.get(id)?.entry.target.label ?? id,
      on: id === environmentId,
    })),
    onSelect: (id: string) => {
      const selected = ids.find((entry) => entry === id);
      if (!selected || selected === environmentId) return;
      setTarget(
        selected === initial.environmentId && !initial.pickEnvironment
          ? initial
          : { environmentId: selected },
      );
      setScope(artifactLibraryInitialScope(initial, workspace, selected));
    },
  };
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("Library")),
          ...(environment ? { subtitle: environment.entry.target.label } : {}),
          ...(ids.length > 1 || (!enabled && ids.length > 0) ? { menu: environmentMenu } : {}),
        }}
      />
      <SettingsPage>
        {!enabled ? (
          <Note>
            {environment?.connection.phase === "connected"
              ? m(msg("Library unavailable"))
              : m(msg("Offline"))}
          </Note>
        ) : (
          <>
            <GroupedSection>
              <FieldRow label={m(msg("Search Library"))} defaultValue={query} onChange={setQuery} />
            </GroupedSection>
            <SegmentedControl<ArtifactLibraryScope>
              selected={scope}
              onSelect={setScope}
              options={[
                ...(threadId ? [{ value: "thread" as const, label: m(msg("This thread")) }] : []),
                { value: "project", label: m(msg("This project")) },
                { value: "all", label: m(msg("All projects")) },
              ]}
            />
            <SegmentedControl<"all" | "artifact" | "command">
              selected={kind}
              onSelect={setKind}
              options={[
                { value: "all", label: m(msg("All")) },
                { value: "artifact", label: m(msg("Artifacts")) },
                { value: "command", label: m(msg("Agent commands")) },
              ]}
            />
            <SegmentedControl<0 | 7 | 30 | 90>
              selected={days}
              onSelect={setDays}
              options={[
                { value: 0, label: m(msg("Any time")) },
                { value: 7, label: m(msg("7 days")) },
                { value: 30, label: m(msg("30 days")) },
                { value: 90, label: m(msg("90 days")) },
              ]}
            />
            <GroupedSection>
              <FieldRow
                label={m(msg("Agent"))}
                placeholder={m(msg("All agents"))}
                defaultValue={agent}
                onChange={setAgent}
                verbatim
              />
            </GroupedSection>
            {scope === "project" && project && (
              <GroupedSection>
                <GroupedRow
                  title={project.title}
                  icon="folder"
                  chevron
                  onPress={() =>
                    setTarget(threadId ? { environmentId, threadId } : { environmentId })
                  }
                />
              </GroupedSection>
            )}
            {input ? (
              <Results
                key={JSON.stringify([environmentId, input])}
                environmentId={environmentId}
                input={input}
                active={active}
              />
            ) : (
              <GroupedSection title={m(msg("Choose project"))} separated>
                {projects.map((entry) => (
                  <GroupedRow
                    key={entry.id}
                    title={entry.title}
                    icon="folder"
                    onPress={() => setTarget({ ...target, projectId: entry.id })}
                  />
                ))}
              </GroupedSection>
            )}
          </>
        )}
      </SettingsPage>
    </View>
  );
}

const THUMBNAIL_LAYOUT = { width: 40, height: 40 } as const;
const THUMBNAIL_PLACEHOLDER_LAYOUT = {
  width: 40,
  height: 40,
  alignItems: "center",
  justifyContent: "center",
} as const;

function LibraryItemThumbnail({
  environmentId,
  thumbnail,
}: {
  readonly environmentId: EnvironmentId;
  readonly thumbnail: ArtifactLibraryThumbnail;
}) {
  const theme = useTheme();
  const state = useAssetUrlState(environmentId, thumbnail.resource);
  const loader = useAssetImageLoader(environmentId, thumbnail.resource, state);
  if (loader !== null) {
    return (
      <Image
        image={loader}
        resizeMode="cover"
        layout={THUMBNAIL_LAYOUT}
        style={{ cornerRadius: 8, background: theme.codeBackground }}
      />
    );
  }
  return (
    <View
      layout={THUMBNAIL_PLACEHOLDER_LAYOUT}
      style={{ cornerRadius: 8, background: theme.codeBackground }}
    >
      <Icon name="photo" size={18} color={theme.icon} />
    </View>
  );
}

function Results({
  environmentId,
  input,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ArtifactLibraryListInput;
  readonly active: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const locale = useFormattingLocale();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [cursor, setCursor] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number | null>(null);
  const atom = library.list({
    environmentId,
    input: cursor === null ? input : { ...input, cursor },
  });
  const result = useAtomValueWhileVisible(atom, active);
  const retry = () => appAtomRegistry.refresh(atom);
  if (AsyncResult.isInitial(result)) return <Note>{m(msg("Loading…"))}</Note>;
  if (AsyncResult.isFailure(result))
    return <Retry text={m(msg("Could not load the Library"))} retry={retry} />;
  const { items, indexing, nextCursor } = result.value;
  const renderedCount = visibleCount ?? initialArtifactLibraryVisibleCount(items);
  const visibleItems = items.slice(0, renderedCount);
  const hasMoreVisible = visibleItems.length < items.length;
  return (
    <>
      {indexing && <Note>{m(msg("Importing older items…"))}</Note>}
      <LibraryStorage environmentId={environmentId} result={result.value} />
      {items.length === 0 && !indexing && (
        <Note>
          {input.query || input.kind || input.agent || input.from
            ? m(msg("No matching items"))
            : m(msg("Saved artifacts and agent commands will appear here."))}
        </Note>
      )}
      {items.length > 0 && (
        <GroupedSection separated>
          {visibleItems.map((item) => {
            const thumbnail = artifactLibraryThumbnail(item);
            return (
              <GroupedRow
                key={item.id}
                {...(thumbnail
                  ? {
                      leading: (
                        <LibraryItemThumbnail environmentId={environmentId} thumbnail={thumbnail} />
                      ),
                    }
                  : {})}
                title={item.title}
                subtitle={[
                  libraryStatus(item, m),
                  item.redacted ? m(msg("Redacted")) : null,
                  projects.find(
                    (entry) => entry.environmentId === environmentId && entry.id === item.projectId,
                  )?.title,
                  item.agent,
                ]
                  .filter(Boolean)
                  .join(" • ")}
                detail={
                  item.kind === "command" || item.matchedVersions?.length
                    ? new Date(item.updatedAt).toLocaleDateString(locale)
                    : m(
                        msg`v${{ version: item.version }} • ${{ date: new Date(item.updatedAt).toLocaleDateString(locale) }}`,
                      )
                }
                chevron
                onPress={() =>
                  navigation.push(
                    "LibraryPreview",
                    artifactLibraryPreviewTarget(environmentId, item, input.query),
                  )
                }
              />
            );
          })}
        </GroupedSection>
      )}
      {input.query && <Note>{m(msg("Narrow your search to find older matches."))}</Note>}
      {(hasMoreVisible || cursor !== null || nextCursor !== null) && (
        <GroupedSection separated>
          {hasMoreVisible && (
            <GroupedRow
              title={m(msg("Show more"))}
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
            <GroupedRow
              title={m(msg("First page"))}
              onPress={() => {
                setCursor(null);
                setVisibleCount(null);
              }}
            />
          )}
          {nextCursor !== null && (
            <GroupedRow
              title={m(msg("Next page"))}
              onPress={() => {
                setCursor(nextCursor);
                setVisibleCount(null);
              }}
            />
          )}
        </GroupedSection>
      )}
    </>
  );
}

export function LibraryPreviewScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["LibraryPreview"];
  const enabled = useAtomValue(library.enabledAtom(params.environmentId));
  const [open, setOpen] = useState(enabled);
  if (!enabled && open) setOpen(false);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Library")) }} />
      <SettingsPage>
        {!enabled ? (
          <Note>{m(msg("Library unavailable"))}</Note>
        ) : open ? (
          <Preview {...params} />
        ) : (
          <GroupedSection>
            <GroupedRow title={m(msg("Show preview"))} onPress={() => setOpen(true)} />
          </GroupedSection>
        )}
      </SettingsPage>
    </View>
  );
}

function Preview(target: DetailRoutes["LibraryPreview"]) {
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
        <GroupedSection separated>
          {newer !== undefined && (
            <GroupedRow
              title={m(msg`Matched v${{ version: newer }}`)}
              onPress={() => setSelected(newer)}
            />
          )}
          {older !== undefined && (
            <GroupedRow
              title={m(msg`Matched v${{ version: older }}`)}
              onPress={() => setSelected(older)}
            />
          )}
        </GroupedSection>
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
  readonly target: DetailRoutes["LibraryPreview"];
  readonly version: number;
  readonly onVersionChange: (version: number) => void;
}) {
  const { environmentId } = target;
  const input = artifactLibraryPreviewInput(target, version);
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canChat = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const atom = library.read({ environmentId, input });
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const locale = useFormattingLocale();
  const current = AsyncResult.isSuccess(result) ? result.value.item : null;
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (entry) => entry.environmentId === environmentId,
  );
  const project = projects.find((entry) => entry.id === current?.projectId);
  const [destinationId, setDestinationId] = useState<ProjectId | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [comparing, setComparing] = useState(false);
  const destination = destinationId
    ? projects.find((entry) => entry.id === destinationId)
    : project;
  const draftReady = useComposerDraftsReady();
  const thread = useAtomValue(environmentThreadShells.quietThreadShellsAtom).find(
    (entry) => entry.environmentId === environmentId && entry.id === current?.threadId,
  );
  if (AsyncResult.isInitial(result)) return <Note>{m(msg("Loading…"))}</Note>;
  if (AsyncResult.isFailure(result))
    return <Retry text={m(msg("Could not load the Library"))} retry={retry} />;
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
    beginNewChat();
    selectNewChatProject(environmentId, destination.id);
    const draft = appAtomRegistry.get(newChatDraftAtom);
    if (!draft || draft.environmentId !== environmentId || draft.projectId !== destination.id)
      return;
    const key = `${environmentId}:${draft.threadId}`;
    if (!addComposerDraftRecord(key, reference.context.records[0])) return;
    setComposerDraftText(key, reference.text);
    openNewChatWithDraft();
  };
  const outcome =
    item.outcome === "succeeded"
      ? m(msg("Succeeded"))
      : item.outcome === "failed"
        ? m(msg("Failed"))
        : item.outcome === "interrupted"
          ? m(msg("Interrupted"))
          : m(msg("Unknown"));
  return (
    <>
      <Text fontSize={19} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {item.title}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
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
      </Text>
      {snippet && (
        <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
          {snippet}
        </Text>
      )}
      {item.kind === "command" && (
        <>
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {[
              item.redacted ? m(msg("Redacted")) : null,
              outcome,
              item.exitCode === undefined ? null : m(msg`Exit code ${{ code: item.exitCode }}`),
            ]
              .filter(Boolean)
              .join(" • ")}
          </Text>
          <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
            {command ?? m(msg("Command unavailable"))}
          </Text>
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {m(msg("Request"))}
          </Text>
          <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
            {request ?? m(msg("Request unavailable"))}
          </Text>
        </>
      )}
      {compare !== undefined && (
        <GroupedSection title={m(msg("Version history"))} separated>
          {latestApproved !== undefined &&
            item.version === latest &&
            latestApproved !== item.version &&
            latestApproved !== previous && (
              <GroupedRow
                title={versionLabel(latestApproved)}
                onPress={() => onVersionChange(latestApproved)}
              />
            )}
          {previous !== undefined && (
            <GroupedRow title={versionLabel(previous)} onPress={() => onVersionChange(previous)} />
          )}
          {next !== undefined && (
            <GroupedRow title={versionLabel(next)} onPress={() => onVersionChange(next)} />
          )}
          {next !== undefined && next !== latest && (
            <GroupedRow
              title={m(msg`Latest v${{ version: latest }}`)}
              onPress={() => onVersionChange(latest)}
            />
          )}
          <GroupedRow
            title={
              comparing ? m(msg("Close comparison")) : m(msg`Compare with v${{ version: compare }}`)
            }
            onPress={() => setComparing(!comparing)}
          />
        </GroupedSection>
      )}
      {(item.sourceAvailable !== false || canChat) && (
        <GroupedSection>
          {item.sourceAvailable !== false && (
            <GroupedRow
              icon="text.bubble"
              title={m(msg("View in thread"))}
              {...(item.kind === "plan"
                ? { detail: m(msg`Version ${{ version: item.version }}`) }
                : {})}
              chevron
              onPress={() =>
                navigation.push("Thread", {
                  environmentId,
                  threadId: item.threadId,
                  title: m(msg("Thread")),
                  subtitle: "",
                  focusTurnItemId: item.messageId ?? item.turnItemId,
                })
              }
            />
          )}
          {canChat && projects.length > 1 && (
            <GroupedRow
              title={m(msg("Choose project"))}
              detail={destination?.title ?? ""}
              onPress={() => setChoosing(!choosing)}
            />
          )}
          {canChat &&
            choosing &&
            projects.map((entry) => (
              <GroupedRow
                key={entry.id}
                title={entry.title}
                onPress={() => {
                  setDestinationId(entry.id);
                  setChoosing(false);
                }}
              />
            ))}
          {canChat && (
            <GroupedRow
              title={m(msg("Use in chat"))}
              disabled={!draftReady || !destination}
              onPress={() => insertInChat(false)}
            />
          )}
          {canChat &&
            destination &&
            destination.id !== item.projectId &&
            item.kind !== "command" && (
              <GroupedRow
                title={m(msg("Create separately"))}
                disabled={!draftReady}
                onPress={() => insertInChat(true)}
              />
            )}
        </GroupedSection>
      )}
      {canChat && destination && destination.id !== item.projectId && item.kind !== "command" && (
        <Note>
          {m(
            msg`Create separately asks the agent to save a copy in ${{ project: destination.title }} and leave the original unchanged.`,
          )}
        </Note>
      )}
      <LibraryManagement
        environmentId={environmentId}
        result={result.value}
        latestVersion={latest}
        onVersionChange={onVersionChange}
      />
      {comparing && compare !== undefined ? (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          <View layout={{ flex: 1, gap: 8 }}>
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {versionLabel(item.version)}
            </Text>
            <RevisionBody environmentId={environmentId} result={result.value} />
          </View>
          <View layout={{ flex: 1, gap: 8 }}>
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {versionLabel(compare)}
            </Text>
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
  if (AsyncResult.isInitial(result)) return <Note>{m(msg("Loading…"))}</Note>;
  if (AsyncResult.isFailure(result))
    return <Retry text={m(msg("Could not load the Library"))} retry={retry} />;
  return <RevisionBody environmentId={environmentId} result={result.value} />;
}

function RevisionBody({
  environmentId,
  result,
}: {
  environmentId: EnvironmentId;
  result: ArtifactLibraryReadResult;
}) {
  const theme = useTheme();
  const { item, markdown } = result;
  return (
    <>
      <LibraryFile
        key={JSON.stringify([environmentId, item.id, item.version])}
        environmentId={environmentId}
        item={item}
      />
      {markdown.length > 0 && (
        <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
          {markdown}
        </Text>
      )}
    </>
  );
}
