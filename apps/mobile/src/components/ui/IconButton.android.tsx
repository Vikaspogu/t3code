import type { IconButtonProps } from "./IconButton.types";
import { NativeThemeHost } from "./NativeThemeHost.android";
import {
  FilledIconButton,
  FilledTonalIconButton,
  IconButton as ComposeIconButton,
} from "@expo/ui/jetpack-compose";
import { semantics, size } from "@expo/ui/jetpack-compose/modifiers";
import { Pressable, View } from "react-native";

import { useControlTheme } from "./useControlTheme";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { SymbolView } from "./AppSymbol";

export function IconButton(props: IconButtonProps) {
  const { colors } = useControlTheme();
  const { iconSize, buttonSize } = useAndroidControlSizing();
  const variant = props.variant ?? "standard";
  const Component =
    variant === "standard"
      ? ComposeIconButton
      : variant === "tonal"
        ? FilledTonalIconButton
        : FilledIconButton;
  const containerColor =
    variant === "primary"
      ? colors["--color-primary"]
      : variant === "danger"
        ? colors["--color-danger"]
        : colors["--color-secondary"];
  const iconTint = props.disabled
    ? "accent-icon-subtle"
    : variant === "primary"
      ? "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : variant === "tonal"
          ? "accent-secondary-foreground"
          : (props.tintColorClassName ?? "accent-foreground");
  const icon = (
    <SymbolView
      name={props.icon === "ellipsis" ? { ios: "ellipsis", android: "more_vert" } : props.icon}
      size={iconSize * (props.iconScale ?? 1)}
      tintColorClassName={iconTint}
      type="monochrome"
    />
  );
  const dimensions = { width: buttonSize, height: buttonSize };
  // A clickable Compose child creates a second, unnamed focus stop inside a selected RN button.
  if (props.selected !== undefined) {
    return (
      <Pressable
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }}
        disabled={props.disabled}
        onPress={props.onPress}
        className="items-center justify-center overflow-hidden rounded-full"
        style={[
          dimensions,
          variant !== "standard" && {
            backgroundColor: props.disabled ? colors["--color-subtle-strong"] : containerColor,
          },
        ]}
        android_ripple={{ foreground: true }}
      >
        {icon}
      </Pressable>
    );
  }
  return (
    <View style={dimensions}>
      <NativeThemeHost ignoreSafeAreaKeyboardInsets style={dimensions}>
        <Component
          onClick={props.onPress}
          enabled={!props.disabled}
          modifiers={[
            size(buttonSize, buttonSize),
            semantics({ contentDescription: props.accessibilityLabel }),
          ]}
          colors={
            variant === "standard"
              ? undefined
              : { containerColor, disabledContainerColor: colors["--color-subtle-strong"] }
          }
        >
          {null}
        </Component>
      </NativeThemeHost>
      {/* Keep RN SVG measurement outside Compose; the native button owns touch and ripple. */}
      <View
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        className="absolute inset-0 items-center justify-center"
      >
        {icon}
      </View>
    </View>
  );
}
