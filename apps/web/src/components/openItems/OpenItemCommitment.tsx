import { type OpenItemRepeat, OPEN_ITEM_COUNTERPARTY_MAX_LENGTH } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function useRepeatLabels() {
  const gt = useGT();
  return {
    none: gt`Doesn’t repeat`,
    daily: gt`Daily`,
    weekly: gt`Weekly`,
    monthly: gt`Monthly`,
    yearly: gt`Yearly`,
  };
}

export function OpenItemCommitment({
  counterparty,
  repeat,
  canRepeat,
  disabled,
  onCounterparty,
  onRepeat,
}: {
  readonly counterparty: string;
  readonly repeat: OpenItemRepeat | null;
  readonly canRepeat: boolean;
  readonly disabled: boolean;
  readonly onCounterparty: (person: string) => void;
  readonly onRepeat: (repeat: OpenItemRepeat | null) => void;
}) {
  const gt = useGT();
  const labels = useRepeatLabels();
  return (
    <>
      <div className="w-36">
        <Input
          size="sm"
          aria-label={gt`Person`}
          placeholder={gt`Person (optional)`}
          value={counterparty}
          maxLength={OPEN_ITEM_COUNTERPARTY_MAX_LENGTH}
          readOnly={disabled}
          onChange={(event) => onCounterparty(event.currentTarget.value)}
        />
      </div>
      {canRepeat ? (
        <div className="w-36">
          <Select
            disabled={disabled}
            value={repeat?.frequency ?? "none"}
            onValueChange={(frequency) => {
              if (frequency === "none") onRepeat(null);
              else if (
                frequency === "daily" ||
                frequency === "weekly" ||
                frequency === "monthly" ||
                frequency === "yearly"
              )
                onRepeat({
                  frequency,
                  timeZone: repeat?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
                });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Repeat`}>
              <SelectValue>{labels[repeat?.frequency ?? "none"]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              {Object.entries(labels).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
    </>
  );
}
