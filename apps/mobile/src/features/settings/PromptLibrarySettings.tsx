import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ProjectId,
  type PromptLibraryEntry,
  PromptLibrarySlug,
} from "@t3tools/contracts";
import { normalizePromptLibrarySlug } from "@t3tools/shared/promptLibrary";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function PromptLibrarySettings() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter((entry) => entry.connection.phase === "connected");
  if (connected.length === 0) return null;

  return (
    <View className="gap-2">
      <SettingsSection title={gt`Prompt Library`} separated>
        {connected.map((entry) => (
          <EnvironmentPromptLibraryRow
            key={entry.environmentId}
            environmentId={entry.environmentId}
            label={entry.label}
          />
        ))}
      </SettingsSection>
      <AppText className="px-2 text-sm text-foreground-muted">
        {gt`Saved prompt templates for this environment. Type / in the composer to insert one.`}
      </AppText>
    </View>
  );
}

function EnvironmentPromptLibraryRow({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const canSave = useAtomValue(serverEnvironment.promptLibrarySave.permissionAtom(environmentId));
  const canDelete = useAtomValue(
    serverEnvironment.promptLibraryDelete.permissionAtom(environmentId),
  );
  const savePrompt = useAtomCommand(serverEnvironment.promptLibrarySave, { reportFailure: true });
  const deletePrompt = useAtomCommand(serverEnvironment.promptLibraryDelete, {
    reportFailure: true,
  });
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);
  const activeProjectId =
    selectedProjectId && envProjects.some((project) => project.id === selectedProjectId)
      ? selectedProjectId
      : null;
  const listResult = useAtomValue(
    serverEnvironment.promptLibraryList({
      environmentId,
      input: activeProjectId ? { projectId: activeProjectId } : {},
    }),
  );
  const entries = AsyncResult.getOrElse(listResult, () => null)?.prompts ?? [];

  const nextEditSessionIdRef = useRef(0);
  const [editing, setEditing] = useState<{
    readonly sessionId: number;
    readonly mode: "create" | "edit";
    readonly previousSlug?: PromptLibrarySlug;
    readonly title: string;
    readonly slug: string;
    readonly description: string;
    readonly body: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const confirmDelete = (entry: PromptLibraryEntry) => {
    if (entry.readonly) return;
    Alert.alert(
      gt`Delete prompt?`,
      gt`Remove /${{ slug: entry.slug }} (${{ title: entry.title }}) from this environment?`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Delete`,
          style: "destructive",
          onPress: () => {
            void deletePrompt({
              environmentId,
              input: {
                slug: entry.slug,
              },
            });
          },
        },
      ],
    );
  };

  const handleSave = async () => {
    const editingSnapshot = editing;
    if (!editingSnapshot || saving) return;
    const slug = normalizePromptLibrarySlug(editingSnapshot.slug.trim() || editingSnapshot.title);
    if (!slug || !editingSnapshot.title.trim() || !editingSnapshot.body.trim()) return;
    const trimmedDescription = editingSnapshot.description.trim();
    setSaving(true);
    const result = await savePrompt({
      environmentId,
      input: {
        slug: PromptLibrarySlug.make(slug),
        ...(editingSnapshot.previousSlug && editingSnapshot.previousSlug !== slug
          ? { previousSlug: editingSnapshot.previousSlug }
          : {}),
        title: editingSnapshot.title.trim(),
        ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
        body: editingSnapshot.body.trim(),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setEditing((current) => (current?.sessionId === editingSnapshot.sessionId ? null : current));
    }
  };

  return (
    <View className="gap-2 px-4 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <AppText className="text-base font-medium text-foreground">{label}</AppText>
        </View>
        {canSave ? (
          <Pressable
            accessibilityRole="button"
            className="rounded-md bg-surface-elevated px-2.5 py-1"
            onPress={() =>
              setEditing({
                sessionId: ++nextEditSessionIdRef.current,
                mode: "create",
                title: "",
                slug: "",
                description: "",
                body: "",
              })
            }
          >
            <AppText className="text-sm font-medium text-foreground">{gt`New prompt`}</AppText>
          </Pressable>
        ) : null}
      </View>
      {envProjects.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View className="flex-row gap-1.5">
            <Pressable
              accessibilityRole="button"
              className={
                activeProjectId === null
                  ? "rounded-md bg-accent/15 px-2.5 py-1"
                  : "rounded-md bg-surface-elevated px-2.5 py-1"
              }
              onPress={() => setSelectedProjectId(null)}
            >
              <AppText className="text-xs font-medium text-foreground">
                {gt`User prompts only`}
              </AppText>
            </Pressable>
            {envProjects.map((project) => {
              const selected = project.id === activeProjectId;
              return (
                <Pressable
                  key={project.id}
                  accessibilityRole="button"
                  className={
                    selected
                      ? "rounded-md bg-accent/15 px-2.5 py-1"
                      : "rounded-md bg-surface-elevated px-2.5 py-1"
                  }
                  onPress={() => setSelectedProjectId(project.id)}
                >
                  <AppText className="text-xs font-medium text-foreground">{project.title}</AppText>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      ) : null}

      {entries.length === 0 ? (
        <AppText className="text-sm text-foreground-muted">{gt`No saved prompts yet.`}</AppText>
      ) : (
        <View className="gap-2">
          {entries.map((entry) => (
            <View
              key={entry.id}
              className="flex-row items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
            >
              <Pressable
                className="min-w-0 flex-1"
                disabled={!canSave || entry.readonly}
                onPress={() =>
                  setEditing({
                    sessionId: ++nextEditSessionIdRef.current,
                    mode: "edit",
                    previousSlug: entry.slug,
                    title: entry.title,
                    slug: entry.slug,
                    description: entry.description ?? "",
                    body: entry.body,
                  })
                }
              >
                <AppText className="font-mono text-sm font-medium text-foreground">
                  {entry.source === "project" ? `/${entry.slug} · t3.json` : `/${entry.slug}`}
                </AppText>
                <AppText className="text-sm text-foreground-muted" numberOfLines={1}>
                  {entry.description ?? entry.title}
                </AppText>
              </Pressable>
              {canDelete && !entry.readonly ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Delete ${{ title: entry.title }}`}
                  className="px-2 py-1"
                  onPress={() => confirmDelete(entry)}
                >
                  <AppText className="text-sm text-destructive">{gt`Delete`}</AppText>
                </Pressable>
              ) : null}
            </View>
          ))}
        </View>
      )}

      <Modal
        visible={editing !== null}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setEditing(null)}
      >
        {editing !== null ? (
          <ScrollView className="flex-1 bg-background px-5 pt-6">
            <View className="gap-4 pb-10">
              <View className="flex-row items-center justify-between">
                <Pressable onPress={() => setEditing(null)}>
                  <AppText className="text-base text-foreground-muted">{gt`Cancel`}</AppText>
                </Pressable>
                <AppText className="text-base font-semibold text-foreground">
                  {editing.mode === "edit" ? gt`Edit prompt` : gt`New prompt`}
                </AppText>
                <Pressable disabled={saving} onPress={() => void handleSave()}>
                  <AppText className="text-base font-semibold text-accent">
                    {saving ? gt`Saving…` : gt`Save`}
                  </AppText>
                </Pressable>
              </View>

              <View className="gap-1.5">
                <AppText className="text-sm font-medium text-foreground">{gt`Title`}</AppText>
                <TextInput
                  editable={!saving}
                  value={editing.title}
                  placeholder={gt`Code review checklist`}
                  className="rounded-lg border border-border bg-surface px-3 py-2 text-base text-foreground"
                  onChangeText={(title) => setEditing((prev) => (prev ? { ...prev, title } : prev))}
                />
              </View>

              <View className="gap-1.5">
                <AppText className="text-sm font-medium text-foreground">
                  {gt`Slash command`}
                </AppText>
                <TextInput
                  editable={!saving}
                  value={editing.slug}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={normalizePromptLibrarySlug(editing.title) || "review-pr"}
                  className="rounded-lg border border-border bg-surface px-3 py-2 font-mono text-base text-foreground"
                  onChangeText={(slug) => setEditing((prev) => (prev ? { ...prev, slug } : prev))}
                />
              </View>

              <View className="gap-1.5">
                <AppText className="text-sm font-medium text-foreground">{gt`Description`}</AppText>
                <TextInput
                  editable={!saving}
                  value={editing.description}
                  placeholder={gt`Optional short summary`}
                  className="rounded-lg border border-border bg-surface px-3 py-2 text-base text-foreground"
                  onChangeText={(description) =>
                    setEditing((prev) => (prev ? { ...prev, description } : prev))
                  }
                />
              </View>

              <View className="gap-1.5">
                <AppText className="text-sm font-medium text-foreground">{gt`Prompt text`}</AppText>
                <TextInput
                  editable={!saving}
                  value={editing.body}
                  multiline
                  numberOfLines={8}
                  textAlignVertical="top"
                  placeholder={gt`Write the prompt template…`}
                  className="min-h-40 rounded-lg border border-border bg-surface px-3 py-2 text-base text-foreground"
                  onChangeText={(body) => setEditing((prev) => (prev ? { ...prev, body } : prev))}
                />
              </View>
            </View>
          </ScrollView>
        ) : null}
      </Modal>
    </View>
  );
}
