import { validateRemoteSshHostDraft } from "@t3tools/client-runtime/remote-ssh-host";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Input } from "../ui/input";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function RemoteSshHostSettingRow(props: {
  readonly environmentKey: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly managed?: string | undefined;
  readonly onSave: (value: string) => Promise<void> | void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const [draft, setDraft] = useState<{
    readonly environmentKey: string;
    readonly over: string;
    readonly text: string;
  } | null>(null);

  const activeDraft =
    draft !== null && draft.environmentKey === props.environmentKey && draft.over === props.value
      ? draft.text
      : null;
  const displayValue = activeDraft ?? props.value;
  const validation = validateRemoteSshHostDraft(displayValue);
  const errorMessage =
    activeDraft !== null && !validation.valid ? m(validation.message) : undefined;

  const commit = () => {
    if (activeDraft === null) return;
    if (!validation.valid) return;
    setDraft(null);
    if (validation.normalized !== props.value) {
      void props.onSave(validation.normalized);
    }
  };

  return (
    <SettingsRow
      title={searchableSetting("remote-ssh-host").title}
      description={gt`SSH destination used by Remote-SSH editors when opening projects on this machine. Leave empty for automatic discovery.`}
      managed={props.managed}
      status={
        errorMessage !== undefined ? (
          <span role="alert" className="text-destructive">
            {errorMessage}
          </span>
        ) : undefined
      }
      resetAction={
        !props.disabled && props.value.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Clear remote SSH host`}
            onClick={() => {
              setDraft(null);
              void props.onSave("");
            }}
          />
        ) : null
      }
      control={
        <Input
          dir="ltr"
          className="w-full sm:w-80"
          aria-label={gt`Remote SSH host`}
          aria-invalid={errorMessage !== undefined}
          autoCapitalize="none"
          spellCheck={false}
          disabled={props.disabled}
          placeholder="agent@ssh.example.com"
          value={displayValue}
          onChange={(event) =>
            setDraft({
              environmentKey: props.environmentKey,
              over: props.value,
              text: event.target.value,
            })
          }
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              commit();
            } else if (event.key === "Escape") {
              setDraft(null);
            }
          }}
        />
      }
    />
  );
}
