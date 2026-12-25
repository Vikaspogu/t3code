// Keep the native drawing inset out of the visible size and edge margins.
export const FLOATING_TABS = { edge: 16, bottom: 6, gap: 12, shadow: 8 };
export const MIN_TAB_SIZE = 48;

export function floatingTabsComposePosition(
  bottomInset: number,
  size: number,
  paneWidth?: number,
  edge = FLOATING_TABS.edge,
) {
  const bottom = bottomInset + FLOATING_TABS.bottom;
  return paneWidth === undefined
    ? ({ right: edge, bottom } as const)
    : ({
        left: 0,
        width: Math.max(56, size, paneWidth - edge),
        bottom,
      } as const);
}

export function floatingTabsMetrics(
  count: number,
  scale: number,
  fabSize: number,
  {
    paneWidth,
    leftInset = 0,
    fillWidth = false,
  }: {
    readonly paneWidth?: number | undefined;
    readonly leftInset?: number;
    readonly fillWidth?: boolean | undefined;
  } = {},
) {
  const unit = Math.max(1, scale);
  // Tighten the two margins and the compose gap before shrinking 48dp touch targets.
  const spare =
    paneWidth === undefined ? Infinity : Math.max(0, paneWidth - (count + 1) * MIN_TAB_SIZE);
  const edge = Math.min(FLOATING_TABS.edge, spare / 3, Math.max(0, (spare - leftInset) / 2));
  const left = Math.max(leftInset, edge);
  const spacing = left + edge + Math.min(FLOATING_TABS.gap, edge);
  const height =
    paneWidth === undefined
      ? fabSize
      : Math.max(MIN_TAB_SIZE, Math.min(fabSize, (paneWidth - spacing) / (count + 1)));
  const beside = spacing + height;
  const room = paneWidth === undefined ? count * 60 * unit : paneWidth - beside;
  return {
    edge,
    left,
    // Reserve the compose slot even while its button is hidden.
    pill: Math.max(0, fillWidth ? room : Math.min(count * 72 * unit, room)),
    height,
    row: beside + count * 60 * unit,
  };
}
