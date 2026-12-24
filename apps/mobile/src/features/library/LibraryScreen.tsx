import { LibraryFile, LibraryManagement, LibraryStorage, libraryStatus } from "./LibraryControls";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  artifactLibraryDraftReference,
  formatArtifactBytes,
  artifactLibraryFilterFrom,
  artifactLibraryHistory,
  artifactLibraryListInput,
  artifactLibraryPreviewInput,
  artifactLibraryPreviewTarget,
  artifactLibraryRevisionPicker,
  type ArtifactLibraryPreviewTarget,
  type ArtifactLibraryScope,
  type ArtifactLibraryTarget,
} from "@t3tools/client-runtime/state/artifact-library";
import {
  ARTIFACT_LIBRARY_QUERY_MAX_LENGTH,
  AuthOrchestrationOperateScope,
  MessageId,
  type ArtifactLibraryListInput,
  type ArtifactLibraryReadResult,
  type ProjectId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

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
  const gt = useGT();
  const initial = route.params;
  const [target, setTarget] = useState(initial);
  const { environmentId, projectId, threadId } = target;
  const [scope, setScope] = useState<ArtifactLibraryScope>(initial.query ? "all" : "project");
  const [kind, setKind] = useState<"all" | "artifact" | "command">(initial.kind ?? "all");
  const [days, setDays] = useState<0 | 7 | 30 | 90>(0);
  const [agent, setAgent] = useState("");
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
      <SettingsScreen title={gt`Library`}>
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
          setScope(initial.query ? "all" : "project");
        },
      })),
  };
  return (
    <SettingsScreen
      title={gt`Library`}
      menus={ids.length > 1 || (!enabled && ids.length > 0) ? [environmentMenu] : undefined}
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
        {environment && (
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
            <SegmentedControl<"all" | "artifact" | "command">
              selected={kind}
              onSelect={setKind}
              options={[
                { value: "all", label: gt`All` },
                { value: "artifact", label: gt`Artifacts` },
                { value: "command", label: gt`Agent commands` },
              ]}
            />
            <SegmentedControl<0 | 7 | 30 | 90>
              selected={days}
              onSelect={setDays}
              options={[
                { value: 0, label: gt`Any time` },
                { value: 7, label: gt`7 days` },
                { value: 30, label: gt`30 days` },
                { value: 90, label: gt`90 days` },
              ]}
            />
            <SettingsSection>
              <AppTextInput
                accessibilityLabel={gt`Agent`}
                placeholder={gt`All agents`}
                value={agent}
                onChangeText={setAgent}
                autoCapitalize="none"
                autoCorrect={false}
                className="min-h-11 px-4 py-2 text-base text-foreground"
              />
            </SettingsSection>
            {scope === "project" && project && (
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

function Results({
  environmentId,
  input,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ArtifactLibraryListInput;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const projects = useProjects();
  const [cursor, setCursor] = useState<string | null>(null);
  const atom = library.list({
    environmentId,
    input: cursor === null ? input : { ...input, cursor },
  });
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  if (AsyncResult.isInitial(result)) return <Notice text={gt`Loading…`} />;
  if (AsyncResult.isFailure(result))
    return <Notice text={gt`Could not load the Library`} retry={retry} />;
  const { items, indexing, nextCursor } = result.value;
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
      {items.length > 0 && (
        <SettingsSection separated>
          {items.map((item) => (
            <ListRow
              key={item.id}
              label={item.title}
              description={[
                libraryStatus(item, m),
                item.redacted ? gt`Redacted` : null,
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
      )}
      {input.query && <Notice text={gt`Narrow your search to find older matches.`} />}
      {(cursor !== null || nextCursor !== null) && (
        <SettingsSection separated>
          {cursor !== null && <ListRow label={gt`First page`} onPress={() => setCursor(null)} />}
          {nextCursor !== null && (
            <ListRow label={gt`Next page`} onPress={() => setCursor(nextCursor)} />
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
  const outcome =
    item.outcome === "succeeded"
      ? gt`Succeeded`
      : item.outcome === "failed"
        ? gt`Failed`
        : item.outcome === "interrupted"
          ? gt`Interrupted`
          : gt`Unknown`;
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
