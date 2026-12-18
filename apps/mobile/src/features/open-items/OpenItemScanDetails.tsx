import {
  customOpenItemKey,
  OPEN_ITEM_SOURCE_LABELS,
  openItemSourceRefKey,
  scheduledTaskOpenItemsSources,
  type OpenItemSourceHealth,
  type ScheduledTask,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useFormattingLocale } from "../../i18n/formattingLocale";

export function OpenItemScanDetails({
  task,
  health,
  onRecover,
}: {
  readonly task: ScheduledTask;
  readonly health: readonly OpenItemSourceHealth[];
  readonly onRecover: ((title: string) => void) | undefined;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [expanded, setExpanded] = useState(false);
  const reasons = {
    informational: gt`For information`,
    duplicate: gt`Duplicate`,
    irrelevant: gt`Not relevant`,
    uncertain: gt`Uncertain`,
    other: gt`Other`,
  };
  const sources = [
    ...scheduledTaskOpenItemsSources(task).map((key) => ({
      key,
      label: OPEN_ITEM_SOURCE_LABELS[key],
    })),
    ...(task.openItemsCustomSources ?? []).map(({ id, label }) => ({
      key: customOpenItemKey(id),
      label,
    })),
  ];
  if (!sources.length) return null;
  return (
    <View className="gap-2 px-4 pb-3">
      <View className="-mx-4">
        <ListActionRow
          icon={expanded ? "chevron.up" : "chevron.down"}
          label={expanded ? gt`Hide scan details` : gt`Scan details`}
          onPress={() => setExpanded(!expanded)}
        />
      </View>
      {expanded
        ? sources.map(({ key, label }) => {
            const status = health.find(
              (entry) => entry.scheduledTaskId === task.id && openItemSourceRefKey(entry) === key,
            );
            const scan = status?.scan;
            const samples = new Map(
              scan?.samples?.map((sample) => [JSON.stringify(sample), sample]),
            );
            return (
              <View key={key} className="gap-1 border-t border-border-subtle pt-2">
                <Text className="font-t3-medium text-foreground">{label}</Text>
                {status?.lastAttemptAt ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Last check`} <RelativeTime timestamp={status.lastAttemptAt} />
                  </Text>
                ) : null}
                {status?.lastSuccessAt ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Last success`} <RelativeTime timestamp={status.lastSuccessAt} />
                  </Text>
                ) : null}
                {status?.consecutiveFailures ? (
                  <Text
                    textRole="footnote"
                    className="text-danger-foreground"
                  >{gt`Last check failed`}</Text>
                ) : null}
                <Text textRole="footnote" className="text-foreground-muted">
                  {scan
                    ? gt`${{ examined: scan.examined.toLocaleString(locale) }} examined / ${{ excluded: scan.excluded.toLocaleString(locale) }} excluded / ${{ uncertain: scan.uncertain.toLocaleString(locale) }} uncertain`
                    : gt`Scan counts unavailable`}
                </Text>
                {scan?.partial ? (
                  <Text
                    textRole="footnote"
                    className="text-warning-foreground"
                  >{gt`Partial scan`}</Text>
                ) : null}
                {scan && scan.excluded > 0 ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Showing ${{ shown: samples.size.toLocaleString(locale) }} of ${{ count: scan.excluded.toLocaleString(locale) }} excluded records`}
                  </Text>
                ) : null}
                {Array.from(samples, ([id, sample]) => (
                  <View key={id} className="flex-row flex-wrap items-center gap-2 py-1">
                    <View className="min-w-36 flex-1">
                      <Text className="text-foreground">{sample.title}</Text>
                      <Text textRole="caption" className="text-foreground-muted">
                        {reasons[sample.reason]}
                      </Text>
                    </View>
                    {onRecover ? (
                      <Button
                        size="compact"
                        label={gt`Add as item`}
                        accessibilityLabel={gt`Add ${{ title: sample.title }} as an open item`}
                        onPress={() => onRecover(sample.title)}
                      />
                    ) : null}
                  </View>
                ))}
              </View>
            );
          })
        : null}
    </View>
  );
}
