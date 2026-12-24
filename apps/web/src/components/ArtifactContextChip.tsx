import { LibraryIcon } from "lucide-react";
import { ContextChip, ContextChipLabel } from "./ContextChip";

export function ArtifactContextChip({
  label,
  copyMarkdown,
}: {
  label: string;
  copyMarkdown?: string;
}) {
  return (
    <ContextChip kind="file" data-markdown-copy={copyMarkdown}>
      <LibraryIcon />
      <ContextChipLabel>{label}</ContextChipLabel>
    </ContextChip>
  );
}
