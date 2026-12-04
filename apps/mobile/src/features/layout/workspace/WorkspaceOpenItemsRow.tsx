import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { openItemsCountAtom } from "../../open-items/open-items-state";

export function WorkspaceOpenItemsRow() {
  const gt = useGT();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const count = useAtomValue(openItemsCountAtom);
  return (
    <View className="overflow-hidden rounded-xl">
      <ListRow
        label={gt("Open items")}
        detail={count.toLocaleString(locale)}
        onPress={() => navigation.dispatch(StackActions.push("OpenItems"))}
      />
    </View>
  );
}
