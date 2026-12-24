import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

export function LibrarySettings() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (entry) =>
      entry.connection.phase === "connected" && entry.serverConfig?.artifactLibrary === true,
  );
  if (supported.length === 0) return null;
  return (
    <View className="gap-2">
      <SettingsSection title={gt`Enable Artifact Library`} separated>
        {supported.map((entry) => (
          <LibrarySwitch
            key={entry.environmentId}
            environmentId={entry.environmentId}
            label={entry.label}
          />
        ))}
      </SettingsSection>
      <AppText className="px-2 text-sm text-foreground-muted">
        {gt`Save plans, files, published visuals, confirmed agent commands and their requests on this server. Import past work where available. Older visuals missing from chat cannot be recovered. Authorized agents can search the Library. Turning it off keeps saved data.`}{" "}
        {gt`Some agents need a new session to receive Library instructions.`}
      </AppText>
    </View>
  );
}

function LibrarySwitch({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canConfigure = useAtomValue(
    serverEnvironment.artifactLibrary.canConfigureAtom(environmentId),
  );
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  return (
    <SettingsSwitchRow
      icon="doc.text"
      label={label}
      value={config?.settings.enableArtifactLibrary === true}
      disabled={!canConfigure || saving}
      {...(failed ? { subtitle: gt`Could not save settings` } : {})}
      onValueChange={async (enableArtifactLibrary) => {
        setSaving(true);
        const result = await updateSettings({
          environmentId,
          input: { patch: { enableArtifactLibrary } },
        });
        setFailed(result._tag === "Failure");
        setSaving(false);
      }}
    />
  );
}
