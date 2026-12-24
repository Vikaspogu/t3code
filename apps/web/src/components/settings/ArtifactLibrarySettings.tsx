import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ArtifactLibrarySettings() {
  const { environments } = useEnvironments();
  const gt = useGT();
  const setting = useSearchableSetting();
  const servers = environments.filter((entry) => entry.serverConfig?.artifactLibrary === true);
  if (servers.length === 0) return null;
  const { id, title } = setting("artifact-library");
  return (
    <SettingsSection id={id} title={gt`Library`}>
      {servers.map((entry) => (
        <LibrarySwitch key={entry.environmentId} environment={entry} label={title} />
      ))}
    </SettingsSection>
  );
}

function LibrarySwitch({
  environment,
  label,
}: {
  environment: EnvironmentPresentation;
  label: string;
}) {
  const { environmentId, serverConfig } = environment;
  const gt = useGT();
  const canConfigure = useAtomValue(
    serverEnvironment.artifactLibrary.canConfigureAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  return (
    <SettingsRow
      title={label}
      status={<bdi>{environment.label}</bdi>}
      description={
        <>
          <T>
            Save plans, files, visuals and confirmed agent commands on this server. Import history
            except visuals missing from chat. Authorized agents can search the Library. Turning it
            off keeps saved data.
          </T>{" "}
          {gt`Some agents need a new session to receive Library instructions.`}
        </>
      }
      control={
        <Switch
          aria-label={gt`Enable Artifact Library on ${{ environment: environment.label }}`}
          checked={serverConfig?.settings.enableArtifactLibrary === true}
          disabled={saving || !canConfigure || environment.connection.phase !== "connected"}
          onCheckedChange={async (checked) => {
            setSaving(true);
            const result = await updateSettings({
              environmentId,
              input: { patch: { enableArtifactLibrary: checked } },
            });
            setSaving(false);
            if (result._tag !== "Success")
              toastManager.add({ type: "error", title: gt`Setting not saved` });
          }}
        />
      }
    />
  );
}
