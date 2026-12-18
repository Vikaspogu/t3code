import IconBrandJira from "@tabler/icons-react-native/IconBrandJira";
import type { OpenItem } from "@t3tools/contracts";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { Image, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { SOURCE_CONTROL_LINK_ICON_SOURCES } from "../../lib/markdownLinkIcons.generated";

export function OpenItemSourceMark({ source }: { readonly source?: OpenItem["source"] }) {
  const { colors } = useControlTheme();
  const kind = source?.kind;
  return (
    <View
      aria-hidden
      className={`mt-0.5 size-6 shrink-0 items-center justify-center rounded-md ${kind ? "bg-subtle-strong" : "bg-primary/15"}`}
    >
      {kind === "github" || kind === "gitlab" ? (
        <Image
          source={SOURCE_CONTROL_LINK_ICON_SOURCES[kind]}
          className="size-4"
          tintColor={kind === "github" ? colors["--color-foreground"] : undefined}
        />
      ) : kind === "slack" ? (
        <Svg width={16} height={16} viewBox="0 0 24 24" strokeWidth={4} strokeLinecap="round">
          <Path stroke="#36C5F0" d="M4 9.3h5.3m0-5.3v.1" />
          <Path stroke="#2EB67D" d="M14.7 4v5.3M20 9.3h-.1" />
          <Path stroke="#ECB22E" d="M20 14.7h-5.3m0 5.3v-.1" />
          <Path stroke="#E01E5A" d="M9.3 20v-5.3M4 14.7h.1" />
        </Svg>
      ) : kind === "jira" ? (
        <IconBrandJira size={16} color={colors["--color-primary-text"]} />
      ) : kind === "outlook" ? (
        <SymbolView name="envelope.badge" size={14} tintColorClassName="accent-primary-text" />
      ) : (
        <Text textRole="micro" className="font-t3-bold text-primary-text" numberOfLines={1}>
          {source?.kind === "custom" ? projectMonogram(source.label) : "T3"}
        </Text>
      )}
    </View>
  );
}
