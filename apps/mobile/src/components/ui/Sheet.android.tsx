import { useGT } from "gt-react-native";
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
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(true);
  if (props.expandedOnly) return <ExpandedSheet {...props} />;
  const { confirm, page } = props;
  const close = props.dismissDisabled ? undefined : () => setIsOpen(false);
  return (
    <FormSheet
      isOpen={isOpen}
      detents={props.fullHeight ? [0.9] : [0.5, 0.9]}
      prefersGrabberVisible={false}
      // Back and a swipe leave the pushed page first.
      preventNativeDismiss={props.dismissDisabled || page !== undefined}
      onNativeDismissPrevented={page?.onBack}
      nativeContainerStyle={containerStyle}
      onDismiss={props.onClose}
      onNativeDismiss={props.onClose}
    >
      <BottomSheetContext value>
        <RoutedFormSheetContext value={false}>
          {/* Android FormSheet does not bound flex children. */}
          <View collapsable={false} className="absolute inset-0 bg-header">
            {page ? (
              <AppBar sheet title={page.title} onBack={page.onBack} hideBottomBorder />
            ) : (
              <AppBar
                sheet
                title={props.title}
                hideBottomBorder
                {...(confirm
                  ? { confirm, onClose: close, closeAccessibilityLabel: gt`Cancel` }
                  : { onBack: close })}
              />
            )}
            <ScreenContent avoidsKeyboard={confirm !== undefined}>
              <SheetOpenContext value={isOpen}>
                {/* Stays mounted under a page, so the form keeps its scroll position. */}
                <View collapsable={false} className={page ? "hidden" : "flex-1"}>
                  {props.children}
                </View>
                {page?.children}
              </SheetOpenContext>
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
