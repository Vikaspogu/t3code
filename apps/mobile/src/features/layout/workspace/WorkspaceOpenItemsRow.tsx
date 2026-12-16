import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import {
  agentsWaiting,
  nextThreadWake,
  openItemsBadge,
} from "@t3tools/client-runtime/state/open-items";

import { useVisibleThreadShells } from "../../../state/entities";
import { openItemsAtom, openItemsEnvironmentIdsAtom } from "../../open-items/open-items-state";
import { useOpenItemsClock } from "../../open-items/useOpenItemsClock";

export function WorkspaceOpenItemsRow() {
  const gt = useGT();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const { items } = useAtomValue(openItemsAtom);
  const environmentIds = useAtomValue(openItemsEnvironmentIdsAtom);
  const threads = useVisibleThreadShells().filter((thread) =>
    environmentIds.includes(thread.environmentId),
  );
  const now = useOpenItemsClock(items, (clock) => nextThreadWake(threads, clock));
  const count = openItemsBadge(items, now).count + agentsWaiting(threads, now).length;
  return (
    <View className="overflow-hidden rounded-xl">
      <ListRow
        icon="checkmark.circle"
        label={gt`Open items`}
        detail={environmentIds.length > 0 ? count.toLocaleString(locale) : gt`Unavailable`}
        onPress={() => navigation.dispatch(StackActions.push("OpenItemsSheet"))}
      />
    </View>
  );
}
