import React, { useEffect, useRef, useState } from "react";
import { CalendarRange, Check, ChevronDown, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  formatViCompact,
  formatViShort,
  getCurrentReportingMonth,
  getCurrentReportingWeek,
  getPreviousReportingMonth,
  getPreviousReportingWeek,
  getRollingRange,
  toInputDate,
} from "@/lib/reportingRanges";
import { type CustomDateRange, TIME_RANGE_LABELS, type TimeRangeValue } from "./types";

interface TimeRangeFilterBarProps {
  timeRange: TimeRangeValue;
  customRange: CustomDateRange;
  onSelectTimeRange: (range: TimeRangeValue) => void;
  onApplyCustomRange: (range: CustomDateRange) => void;
  onResetDefault: () => void;
}

const TimeRangeFilterBar: React.FC<TimeRangeFilterBarProps> = ({
  timeRange,
  customRange,
  onSelectTimeRange,
  onApplyCustomRange,
  onResetDefault,
}) => {
  const [open, setOpen] = useState(false);
  const now = new Date();
  const todayStr = toInputDate(now);
  const wk = getCurrentReportingWeek(now);
  const mo = getCurrentReportingMonth(now);
  const prevWk = getPreviousReportingWeek(now);
  const prevMo = getPreviousReportingMonth(now);
  const r7 = getRollingRange(7, now);
  const r30 = getRollingRange(30, now);

  const getActiveBounds = (): CustomDateRange => {
    if (timeRange === "day") return { startDate: todayStr, endDate: todayStr };
    if (timeRange === "week") return { startDate: wk.startDate, endDate: wk.endDate };
    if (timeRange === "month") return { startDate: mo.startDate, endDate: mo.endDate };
    if (timeRange === "custom" && customRange.startDate && customRange.endDate) {
      return customRange;
    }
    return { startDate: wk.startDate, endDate: wk.endDate };
  };

  const activeBounds = getActiveBounds();
  const [draftStart, setDraftStart] = useState(activeBounds.startDate);
  const [draftEnd, setDraftEnd] = useState(activeBounds.endDate);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const bounds = getActiveBounds();
    setDraftStart(bounds.startDate);
    setDraftEnd(bounds.endDate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeRange, customRange.startDate, customRange.endDate]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  let displayRange = TIME_RANGE_LABELS[timeRange];
  let cycleBadge = TIME_RANGE_LABELS[timeRange];
  let cycleTooltip = "";

  if (timeRange === "day") {
    displayRange = formatViShort(todayStr);
    cycleBadge = "Hôm nay";
  } else if (timeRange === "week") {
    displayRange = `${formatViShort(wk.startDate)} – ${formatViShort(wk.endDate)}`;
    cycleBadge = "Kỳ tuần T4–T3";
    cycleTooltip = `Chu kỳ báo cáo tuần chuẩn: ${formatViCompact(wk.startDate)} – ${formatViCompact(wk.cycleEndDate)}`;
  } else if (timeRange === "month") {
    displayRange = `${formatViShort(mo.startDate)} – ${formatViShort(mo.endDate)}`;
    cycleBadge = "Kỳ tháng 14–13";
    cycleTooltip = `Chu kỳ báo cáo tháng chuẩn: ${formatViCompact(mo.startDate)} – ${formatViCompact(mo.cycleEndDate)}`;
  } else if (timeRange === "custom") {
    displayRange = `${formatViShort(customRange.startDate)} – ${formatViShort(customRange.endDate)}`;
    cycleBadge = "Tùy chọn";
  }

  const quickSegments: { value: TimeRangeValue; label: string; title: string }[] = [
    { value: "day", label: "Hôm nay", title: `Chỉ hôm nay (${formatViShort(todayStr)})` },
    {
      value: "week",
      label: "Tuần này",
      title: `Kỳ báo cáo tuần (Thứ 4 – Thứ 3: ${formatViCompact(wk.startDate)} – ${formatViCompact(wk.cycleEndDate)})`,
    },
    {
      value: "month",
      label: "Tháng này",
      title: `Kỳ báo cáo tháng (14 – 13: ${formatViCompact(mo.startDate)} – ${formatViCompact(mo.cycleEndDate)})`,
    },
  ];

  const popoverPresets: { label: string; sublabel: string; range: CustomDateRange }[] = [
    {
      label: "Tuần trước",
      sublabel: `${formatViCompact(prevWk.startDate)}–${formatViCompact(prevWk.endDate)}`,
      range: { startDate: prevWk.startDate, endDate: prevWk.endDate },
    },
    {
      label: "Tháng trước",
      sublabel: `${formatViCompact(prevMo.startDate)}–${formatViCompact(prevMo.endDate)}`,
      range: { startDate: prevMo.startDate, endDate: prevMo.endDate },
    },
    {
      label: "7 ngày qua",
      sublabel: `${formatViCompact(r7.startDate)}–${formatViCompact(r7.endDate)}`,
      range: r7,
    },
    {
      label: "30 ngày qua",
      sublabel: `${formatViCompact(r30.startDate)}–${formatViCompact(r30.endDate)}`,
      range: r30,
    },
  ];

  const handleApply = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftStart || !draftEnd) {
      toast.error("Vui lòng chọn đầy đủ ngày bắt đầu và ngày kết thúc.");
      return;
    }
    if (draftStart > draftEnd) {
      toast.error("Ngày bắt đầu không được lớn hơn ngày kết thúc.");
      return;
    }
    onApplyCustomRange({ startDate: draftStart, endDate: draftEnd });
    setOpen(false);
  };

  const handleSelectPreset = (range: CustomDateRange) => {
    setDraftStart(range.startDate);
    setDraftEnd(range.endDate);
    onApplyCustomRange(range);
    setOpen(false);
  };

  const handleReset = () => {
    setDraftStart(wk.startDate);
    setDraftEnd(wk.endDate);
    onResetDefault();
    setOpen(false);
  };

  const isCustomActive = timeRange === "custom";

  return (
    <div className="relative z-30 mb-4 flex flex-wrap items-center justify-between gap-3">
      {/* Left: Active date window & cycle badge */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground min-w-0">
        <span className="font-medium text-foreground">Khoảng thống kê:</span>
        <span className="font-medium text-foreground/90 tabular-nums">{displayRange}</span>
        <span
          title={cycleTooltip || cycleBadge}
          className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-primary/10 text-primary border border-primary/20 whitespace-nowrap"
        >
          {cycleBadge}
        </span>
      </div>

      {/* Right: Quick-select segmented control + Custom range popover */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label="Chọn nhanh khoảng thống kê"
          className="liquid-pill p-1 rounded-xl inline-flex items-center gap-0.5"
        >
          {quickSegments.map((seg) => {
            const active = timeRange === seg.value;
            return (
              <button
                key={seg.value}
                type="button"
                title={seg.title}
                aria-pressed={active}
                onClick={() => {
                  onSelectTimeRange(seg.value);
                  setOpen(false);
                }}
                className={`h-7 px-2.5 sm:px-3 rounded-lg text-xs transition-all cursor-pointer tactile-press whitespace-nowrap ${
                  active
                    ? "bg-primary text-primary-foreground shadow-sm font-semibold"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/60 font-medium"
                }`}
              >
                {seg.label}
              </button>
            );
          })}
        </div>

        <div className="relative" ref={popoverRef}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className={`h-9 px-3 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 liquid-pill hover:brightness-105 tactile-press cursor-pointer whitespace-nowrap ${
              isCustomActive || open
                ? "border-primary/45 bg-primary/10 text-primary"
                : "text-foreground"
            }`}
          >
            <CalendarRange className="w-3.5 h-3.5 text-primary shrink-0" strokeWidth={1.75} />
            <span className="tabular-nums">
              {isCustomActive
                ? `${formatViCompact(customRange.startDate)} – ${formatViCompact(customRange.endDate)}`
                : "Tùy chọn"}
            </span>
            <ChevronDown
              className={`w-3.5 h-3.5 opacity-70 transition-transform duration-150 ${open ? "rotate-180" : ""}`}
              strokeWidth={1.75}
            />
          </button>

          {open && (
            <form
              onSubmit={handleApply}
              className="absolute right-0 mt-2 w-[340px] max-w-[calc(100vw-2rem)] rounded-2xl border border-white/80 dark:border-white/15 bg-popover/98 backdrop-blur-2xl shadow-[0_24px_60px_-15px_rgba(0,0,0,0.45)] p-4 space-y-3.5 z-50 animate-in fade-in zoom-in-95 duration-150"
            >
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-xs font-semibold text-foreground">Chọn khoảng thời gian</div>
                <div className="text-[10px] text-muted-foreground">Tuần T4–T3 · Tháng 14–13</div>
              </div>

              {/* Quick preset grid */}
              <div className="grid grid-cols-2 gap-1.5">
                {popoverPresets.map((preset) => {
                  const isCurrentPreset =
                    isCustomActive &&
                    customRange.startDate === preset.range.startDate &&
                    customRange.endDate === preset.range.endDate;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => handleSelectPreset(preset.range)}
                      className={`px-2.5 py-2 rounded-xl border text-left transition-all cursor-pointer tactile-press ${
                        isCurrentPreset
                          ? "border-primary/50 bg-primary/10 text-primary"
                          : "border-border/60 bg-background/55 hover:bg-muted/70 text-foreground"
                      }`}
                    >
                      <div className="text-xs font-medium leading-tight">{preset.label}</div>
                      <div className="text-[11px] text-muted-foreground tabular-nums mt-0.5">
                        {preset.sublabel}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="border-t border-border/50 pt-3 grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor="filter-start-date" className="text-[11px] font-medium text-muted-foreground">
                    Từ ngày
                  </label>
                  <Input
                    id="filter-start-date"
                    type="date"
                    value={draftStart}
                    max={draftEnd || todayStr}
                    onChange={(e) => setDraftStart(e.target.value)}
                    className="h-8 text-xs rounded-xl bg-background/70"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="filter-end-date" className="text-[11px] font-medium text-muted-foreground">
                    Đến ngày
                  </label>
                  <Input
                    id="filter-end-date"
                    type="date"
                    value={draftEnd}
                    min={draftStart || undefined}
                    max={todayStr}
                    onChange={(e) => setDraftEnd(e.target.value)}
                    className="h-8 text-xs rounded-xl bg-background/70"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-border/50">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleReset}
                  className="h-7 px-2 text-xs rounded-lg text-muted-foreground hover:text-foreground"
                >
                  <RotateCcw className="w-3 h-3 mr-1" />
                  Mặc định (Tuần này)
                </Button>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setOpen(false)}
                    className="h-7 px-2.5 text-xs rounded-lg"
                  >
                    Hủy
                  </Button>
                  <Button type="submit" size="sm" className="h-7 px-3 text-xs rounded-lg">
                    <Check className="w-3.5 h-3.5 mr-1" />
                    Áp dụng
                  </Button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};

export default TimeRangeFilterBar;
