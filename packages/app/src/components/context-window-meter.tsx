import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Keyboard,
  Pressable,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import Svg, { Circle } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { svgHiddenFromAccessibility } from "@/components/svg-accessibility";
import { useHostReportsUsage } from "@/usage";
import { useToolbarSpareWidth } from "@/composer/input/toolbar-space";
import type { Theme } from "@/styles/theme";
import { TOOLBAR_DISC_SIZE, type ToolbarRing } from "@/components/ui/control-geometry";
import { ContextWindowDetails } from "./context-window-details";
import { DetailsSheet } from "./details-sheet";
import { formatContextPercentage } from "./context-window-meter.utils";

interface ContextWindowMeterProps {
  serverId: string;
  agentId: string;
  maxTokens: number | null;
  usedTokens: number | null;
  totalCostUsd?: number | null;
  /** What the provider reports about the session, shown in the details. */
  sessionMetrics?: AgentMetric[];
  showPercentage?: boolean;
  /** The ring's box and stroke when it sits in an icon toolbar. */
  toolbarRing?: ToolbarRing;
}

const EMPTY_METRICS: AgentMetric[] = [];
const SVG_SIZE = 14;
const USAGE_POPOVER_WIDTH = 300;
const COMPACT_SVG_SIZE = 12;
const COMPACT_RADIUS = 5;
const STROKE_WIDTH = 2;
const COMPACT_STROKE_WIDTH = 1.75;

function isValidMaxTokens(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isValidUsedTokens(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function getUsagePercentage(maxTokens: number | null, usedTokens: number | null): number | null {
  if (
    maxTokens === null ||
    usedTokens === null ||
    !isValidMaxTokens(maxTokens) ||
    !isValidUsedTokens(usedTokens)
  ) {
    return null;
  }
  return (usedTokens / maxTokens) * 100;
}

function clampPercentage(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function formatSessionCost(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  if (value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  return `$${value.toFixed(2)}`;
}

/** The label's short form when the toolbar is out of room: rounded whole dollars. */
function formatWholeDollars(value: number): string {
  const dollars = Math.round(value);
  return dollars < 1 ? "<$1" : `$${dollars}`;
}

/**
 * Drops the cents once the toolbar's left controls have no room to spare, and brings them back
 * once the slack covers the width they add. Comparing measured label widths keeps it from
 * flipping back and forth.
 */
function useCostLabelPrecision(showsCost: boolean) {
  const spareWidth = useToolbarSpareWidth();
  const [wholeDollars, setWholeDollars] = useState(false);
  const [widths, setWidths] = useState<{ cents: number | null; dollars: number | null }>({
    cents: null,
    dollars: null,
  });
  const onCostLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = event.nativeEvent.layout.width;
      setWidths((current) =>
        wholeDollars ? { ...current, dollars: width } : { ...current, cents: width },
      );
    },
    [wholeDollars],
  );
  useEffect(() => {
    if (!showsCost || spareWidth === null) return;
    if (!wholeDollars && spareWidth < 0.5) {
      setWholeDollars(true);
    } else if (
      wholeDollars &&
      widths.cents !== null &&
      widths.dollars !== null &&
      spareWidth >= widths.cents - widths.dollars + 0.5
    ) {
      setWholeDollars(false);
    }
  }, [showsCost, spareWidth, wholeDollars, widths]);
  return { wholeDollars, onCostLayout };
}

function getProgressColor(percentage: number, theme: Theme): string {
  if (percentage > 90) {
    return theme.colors.destructive;
  }
  if (percentage >= 70) {
    return theme.colors.palette.amber[500];
  }
  return theme.colors.foregroundMuted;
}

function getMeterGeometry(showPercentage: boolean, ring?: ToolbarRing) {
  if (showPercentage) {
    return {
      svgSize: COMPACT_SVG_SIZE,
      radius: COMPACT_RADIUS,
      strokeWidth: COMPACT_STROKE_WIDTH,
      containerStyle: styles.containerWithLabel,
    };
  }
  const resolvedSize = ring?.size ?? SVG_SIZE;
  const resolvedStrokeWidth = ring?.strokeWidth ?? STROKE_WIDTH;
  return {
    svgSize: resolvedSize,
    radius: (resolvedSize - resolvedStrokeWidth) / 2,
    strokeWidth: resolvedStrokeWidth,
    containerStyle: styles.container,
  };
}

// Wrap the whole SVG: withUnistyles adds a div on web, which cannot sit inside an SVG.
const ContextWindowRing = withUnistyles(function ContextWindowRing({
  size,
  radius,
  strokeWidth,
  percentage,
  trackColor,
  progressColor,
}: {
  size: number;
  radius: number;
  strokeWidth: number;
  percentage: number | null;
  trackColor: string;
  progressColor: string;
}) {
  const center = size / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} {...svgHiddenFromAccessibility}>
      <Circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={trackColor}
        strokeWidth={strokeWidth}
      />
      {percentage !== null ? (
        <Circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={progressColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference - (clampPercentage(percentage) / 100) * circumference}
          // SVG strokes start at three o'clock; the ring reads clockwise from twelve.
          transform={`rotate(-90 ${center} ${center})`}
        />
      ) : null}
    </Svg>
  );
});

function formatMeterCost(cost: number | null, wholeDollars: boolean, formattedCost: string | null) {
  return wholeDollars && cost !== null ? formatWholeDollars(cost) : formattedCost;
}

export function ContextWindowMeter({
  serverId,
  agentId,
  maxTokens,
  usedTokens,
  totalCostUsd,
  sessionMetrics = EMPTY_METRICS,
  showPercentage = false,
  toolbarRing,
}: ContextWindowMeterProps) {
  const { t, i18n } = useTranslation();
  const { width } = useWindowDimensions();
  // Usage cards and session metrics need a wider popover; without them it keeps the plain tooltip
  // shape.
  const showsUsage = useHostReportsUsage(serverId);
  const isWide = showsUsage || sessionMetrics.length > 0;
  const popoverWidth = Math.min(USAGE_POPOVER_WIDTH, width - 24);
  // Compact screens and touch-first browsers open the details in a sheet, which can hold a
  // pressable Refresh.
  const isCompact = useIsCompactFormFactor();
  const { finePointer } = usePointerCapabilities();
  const opensSheet = isCompact || (isWeb && !finePointer);
  const [isSheetOpen, setIsSheetOpen] = useState(false);
  const openSheet = useCallback(() => {
    if (isNative) Keyboard.dismiss();
    setIsSheetOpen(true);
  }, []);
  const closeSheet = useCallback(() => setIsSheetOpen(false), []);
  const percentage = getUsagePercentage(maxTokens, usedTokens);
  const geometry = getMeterGeometry(showPercentage, toolbarRing);

  const context = useMemo(
    () =>
      percentage !== null && maxTokens !== null && usedTokens !== null
        ? { percentage: Math.round(percentage), maxTokens, usedTokens }
        : null,
    [percentage, maxTokens, usedTokens],
  );
  const meterColors = useCallback(
    (theme: Theme) => ({
      progressColor: getProgressColor(percentage ?? 0, theme),
      trackColor: theme.colors.surface3,
    }),
    [percentage],
  );
  const cost = totalCostUsd ?? null;
  const formattedSessionCost = cost === null ? null : formatSessionCost(cost);
  // The cost sits left of the ring inside the same trigger, so pressing it opens the details too.
  const showsCost = formattedSessionCost !== null && !showPercentage;
  const { wholeDollars, onCostLayout } = useCostLabelPrecision(showsCost);
  const containerStyle = showsCost ? styles.containerWithCost : geometry.containerStyle;
  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [containerStyle, pressed && styles.pressed],
    [containerStyle],
  );
  const ringGlyph = (
    <ContextWindowRing
      size={geometry.svgSize}
      radius={geometry.radius}
      strokeWidth={geometry.strokeWidth}
      percentage={percentage}
      uniProps={meterColors}
    />
  );
  // Keep the ring in its usual square so it stays on the toolbar's icon rail.
  const ring = showsCost ? <View style={styles.container}>{ringGlyph}</View> : ringGlyph;
  const costLabel = showsCost ? (
    <Text style={styles.costLabel} testID="context-window-cost" onLayout={onCostLayout}>
      {formatMeterCost(cost, wholeDollars, formattedSessionCost)}
    </Text>
  ) : null;
  const percentageLabel =
    showPercentage && context ? (
      <Text style={styles.percentageLabel}>
        {formatContextPercentage(context.percentage, i18n.resolvedLanguage)}
      </Text>
    ) : null;
  const contextLabel = context
    ? t("contextWindow.accessibility", { percentage: context.percentage })
    : t("contextWindow.accessibilityNoData");
  const accessibilityLabel = formattedSessionCost
    ? `${contextLabel}, ${t("contextWindow.sessionCost", { cost: formattedSessionCost })}`
    : contextLabel;

  if (opensSheet) {
    return (
      <>
        <Pressable
          style={pressableStyle}
          testID="context-window-meter"
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          onPress={openSheet}
        >
          {costLabel}
          {ring}
          {percentageLabel}
        </Pressable>
        <DetailsSheet open={isSheetOpen} onClose={closeSheet} title={t("contextWindow.title")}>
          <ContextWindowDetails
            serverId={serverId}
            agentId={agentId}
            context={context}
            sessionCost={formattedSessionCost}
            sessionMetrics={sessionMetrics}
            showTitle={false}
            refreshable
          />
        </DetailsSheet>
      </>
    );
  }

  const popoverStyle = isWide
    ? [styles.usagePopover, { width: popoverWidth }]
    : styles.plainPopover;

  // Wide touch screens have no hover, so the details open in a tooltip on press. The tooltip
  // takes no presses, so its usage cards have no Refresh.
  if (!finePointer) {
    return (
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile>
        <TooltipTrigger asChild triggerRefProp="ref">
          <Pressable
            style={pressableStyle}
            testID="context-window-meter"
            accessibilityRole="image"
            accessibilityLabel={accessibilityLabel}
          >
            {costLabel}
            {ring}
            {percentageLabel}
          </Pressable>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="center"
          offset={8}
          maxWidth={isWide ? popoverWidth : undefined}
          style={popoverStyle}
          testID="context-window-meter-tooltip"
        >
          <ContextWindowDetails
            serverId={serverId}
            agentId={agentId}
            context={context}
            sessionCost={formattedSessionCost}
            sessionMetrics={sessionMetrics}
            showTitle
            refreshable={false}
          />
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <HoverCard>
      <HoverCardTrigger focusable accessibilityLabel={accessibilityLabel}>
        <View
          style={containerStyle}
          testID="context-window-meter"
          accessibilityRole="image"
          accessibilityLabel={accessibilityLabel}
        >
          {costLabel}
          {ring}
          {percentageLabel}
        </View>
      </HoverCardTrigger>
      <HoverCardContent
        placement="top"
        offset={8}
        role="dialog"
        accessibilityLabel={t("contextWindow.title")}
        testID="context-window-details"
        style={popoverStyle}
      >
        <ContextWindowDetails
          serverId={serverId}
          agentId={agentId}
          context={context}
          sessionCost={formattedSessionCost}
          sessionMetrics={sessionMetrics}
          showTitle
          refreshable
        />
      </HoverCardContent>
    </HoverCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  containerWithLabel: {
    height: TOOLBAR_DISC_SIZE,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
  },
  pressed: {
    backgroundColor: theme.colors.surface2,
  },
  containerWithCost: {
    height: TOOLBAR_DISC_SIZE,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[1.5],
    borderRadius: theme.borderRadius.full,
  },
  costLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  percentageLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  // Plain details use a small inset; account usage cards have their own content density.
  plainPopover: { paddingVertical: theme.spacing[1], paddingHorizontal: theme.spacing[2] },
  usagePopover: { padding: theme.spacing[3], gap: theme.spacing[3] },
}));
