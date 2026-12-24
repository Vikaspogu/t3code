import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ToggleRow } from "../settings/controls.tsx";

export function LibrarySettings() {
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const supported = [...environments.values()].filter(
    (entry) =>
      entry.connection.phase === "connected" && entry.serverConfig?.artifactLibrary === true,
  );
  if (supported.length === 0) return null;
  return (
    <GroupedSection
      title={m(msg("Enable Artifact Library"))}
      footer={[
        m(
          msg(
            "Save plans, files, published visuals, confirmed agent commands and their requests on this server. Import past work where available. Older visuals missing from chat cannot be recovered. Authorized agents can search the Library. Turning it off keeps saved data.",
          ),
        ),
        m(msg("Some agents need a new session to receive Library instructions.")),
      ].join(" ")}
      separated
    >
      {supported.map(({ entry: { target } }) => (
        <LibrarySwitch
          key={target.environmentId}
          environmentId={target.environmentId}
          label={target.label}
        />
      ))}
    </GroupedSection>
  );
}

function LibrarySwitch({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canConfigure = useAtomValue(
    serverEnvironment.artifactLibrary.canConfigureAtom(environmentId),
  );
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <ToggleRow
      title={label}
      value={config?.settings.enableArtifactLibrary === true}
      disabled={!canConfigure || saving}
      {...(failed ? { description: m(msg("Could not save settings")) } : {})}
      onChange={async (enableArtifactLibrary) => {
        setSaving(true);
        const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
          environmentId,
          input: { patch: { enableArtifactLibrary } },
        });
        setFailed(result._tag === "Failure");
        setSaving(false);
      }}
    />
  );
}
