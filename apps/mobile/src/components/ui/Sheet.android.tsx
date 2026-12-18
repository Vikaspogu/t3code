import { useState } from "react";
import { Modal, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { AppBar } from "./AppBar";
import { BottomSheetContext } from "./BottomSheetContext";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { ScreenContent } from "./ScreenContent";
import { SheetOpenContext } from "./SheetOpenContext";
import type { SheetProps } from "./Sheet.types";
export type { SheetProps } from "./Sheet.types";

// A Material sheet can consume a downward fling from the scroll view and dismiss mid-read.
function ExpandedSheet(props: SheetProps) {
  const insets = useSafeAreaInsets();
  const close = () => {
    if (!props.dismissDisabled) props.onClose();
  };
  return (
    <Modal
      animationType="slide"
      onRequestClose={close}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View className="flex-1 bg-header" style={{ paddingTop: insets.top }}>
        <AppBar
          sheet
          title={props.title}
          onClose={props.dismissDisabled ? undefined : close}
          hideBottomBorder
        />
        <ScreenContent>{props.children}</ScreenContent>
      </View>
    </Modal>
  );
}

export function Sheet(props: SheetProps) {
  const containerStyle = useResolveClassNames("bg-header");
  const [isOpen, setIsOpen] = useState(true);
  if (props.expandedOnly) return <ExpandedSheet {...props} />;
  return (
    <FormSheet
      isOpen={isOpen}
      detents={[0.5, 0.9]}
      prefersGrabberVisible={false}
      preventNativeDismiss={props.dismissDisabled}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Android FormSheet does not bound flex children. */}
          <View collapsable={false} className="absolute inset-0 bg-header">
            <AppBar
              sheet
              title={props.title}
              onClose={props.dismissDisabled ? undefined : () => setIsOpen(false)}
              hideBottomBorder
            />
            <ScreenContent>
              <SheetOpenContext value={isOpen}>{props.children}</SheetOpenContext>
            </ScreenContent>
            <View
              pointerEvents="none"
              className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
            />
          </View>
        </RoutedFormSheetContext>
      </BottomSheetContext>
    </FormSheet>
  );
}
