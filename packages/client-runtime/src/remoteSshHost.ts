import { parseRemoteSshHost } from "@t3tools/contracts";
import { msg, type Msg } from "gt-i18n";

export type RemoteSshHostDraftValidation =
  | { readonly valid: true; readonly normalized: string }
  | { readonly valid: false; readonly message: string | Msg };

const INVALID_REMOTE_SSH_HOST_MESSAGE = msg(
  "Enter a hostname, IP address, or user@host (for example, ssh.example.com or agent@ssh.example.com).",
);

/**
 * Validates a user-entered `remoteSshHost` draft before writing to server settings.
 * Empty input is valid and clears the override so automatic discovery resumes.
 */
export function validateRemoteSshHostDraft(raw: string): RemoteSshHostDraftValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, normalized: "" };
  }
  const parsed = parseRemoteSshHost(trimmed);
  if (parsed === undefined) {
    return { valid: false, message: INVALID_REMOTE_SSH_HOST_MESSAGE };
  }
  return {
    valid: true,
    normalized: parsed.username === undefined ? parsed.host : `${parsed.username}@${parsed.host}`,
  };
}
