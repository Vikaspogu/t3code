import { validateRemoteSshHostDraft } from "@t3tools/client-runtime/remote-ssh-host";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { ListActionRow as SettingsActionRow } from "../../../components/ui/ListActionRow";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

export function RemoteSshHostSection(props: {
  readonly environmentId: EnvironmentId;
  readonly config: ServerConfig;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const savedValue = props.config.settings.remoteSshHost;
  const policy = props.config.managedPolicy;
  const managedNotice =
    policy !== undefined && isManagedSettingPath(policy, "remoteSshHost")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : null;
  const disabled = !canWriteSettings || managedNotice !== null;

  const [draft, setDraft] = useState<{ readonly over: string; readonly text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const activeDraft = draft !== null && draft.over === savedValue ? draft.text : null;
  const displayValue = activeDraft ?? savedValue;
  const validation = validateRemoteSshHostDraft(displayValue);
  const validationError =
    activeDraft !== null && !validation.valid ? messages(validation.message) : null;

  async function saveValue(nextValue: string) {
    if (disabled || saving || nextValue === savedValue) return;
    setSaving(true);
    setSaveError(null);
    const result = await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { remoteSshHost: nextValue } },
    });
    setSaving(false);
    if (AsyncResult.isFailure(result)) {
      const failure = squashAtomCommandFailure(result);
      setSaveError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, messages) ?? failure.message)
          : gt`Could not save remote SSH host.`,
      );
      return;
    }
    setDraft(null);
  }

  function commitDraft() {
    if (activeDraft === null || !validation.valid) return;
    if (validation.normalized === savedValue) {
      setDraft(null);
      return;
    }
    void saveValue(validation.normalized);
  }

  const errorMessage = validationError ?? saveError;

  return (
    <SettingsSection title={gt`Remote SSH host`}>
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">
          {gt`SSH destination used by Remote-SSH editors when opening projects on this machine. Leave empty for automatic discovery.`}
        </Text>
        <AppTextInput
          accessibilityLabel={gt`Remote SSH host`}
          value={displayValue}
          onChangeText={(text) => {
            setSaveError(null);
            setDraft({ over: savedValue, text });
          }}
          onEndEditing={commitDraft}
          onSubmitEditing={commitDraft}
          placeholder="agent@ssh.example.com"
          editable={!disabled && !saving}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
        />
        {managedNotice !== null ? (
          <Text className="text-xs text-foreground-muted">{managedNotice}</Text>
        ) : null}
        {errorMessage !== null ? (
          <Text className="text-xs text-danger-foreground">{errorMessage}</Text>
        ) : null}
      </View>
      {!disabled && savedValue.length > 0 ? (
        <SettingsActionRow
          icon="xmark"
          label={gt`Clear remote SSH host`}
          disabled={saving}
          onPress={() => void saveValue("")}
        />
      ) : null}
    </SettingsSection>
  );
}
