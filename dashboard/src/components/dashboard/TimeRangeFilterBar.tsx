import React, { useEffect, useRef, useState } from "react";
import { CalendarRange, Check, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CustomDateRange, TimeRangeValue } from "./types";

interface TimeRangeFilterBarProps {
  timeRange: TimeRangeValue;
  customRange: CustomDateRange;
  onApplyCustomRange: (range: CustomDateRange) => void;
  onResetToday: () => void;
}

function toInputDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatViShort(dateStr: string): string {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

const TimeRangeFilterBar: React.FC<TimeRangeFilterBarProps> = ({
  timeRange,
  customRange,
  onApplyCustomRange,
  onResetToday,
}) => {
  const [open, setOpen] = useState(false);
  const todayStr = toInputDate(new Date());
  const [draftStart, setDraftStart] = useState(customRange.startDate || todayStr);
  const [draftEnd, setDraftEnd] = useState(customRange.endDate || todayStr);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (timeRange === "day") {
      const today = toInputDate(new Date());
      setDraftStart(today);
      setDraftEnd(today);
    } else {
      setDraftStart(customRange.startDate);
      setDraftEnd(customRange.endDate);
    }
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

  const isTodayOnly =
    timeRange === "day" || (customRange.startDate === todayStr && customRange.endDate === todayStr);

  const displayRange = isTodayOnly
    ? `${formatViShort(todayStr)} (Hôm nay)`
    : `${formatViShort(customRange.startDate)} – ${formatViShort(customRange.endDate)}`;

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

  const handleReset = () => {
    const today = toInputDate(new Date());
    setDraftStart(today);
    setDraftEnd(today);
    onResetToday();
    setOpen(false);
  };

  return (
    <div className="relative z-30 mb-4 flex flex-wrap items-center justify-between gap-3">
      <div className="text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Khoảng thống kê: </span>
        <span className="tabular-nums">{displayRange}</span>
      </div>

      <div className="relative" ref={popoverRef}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="h-9 px-3.5 rounded-xl text-xs font-medium inline-flex items-center gap-2 liquid-pill text-foreground hover:brightness-105 tactile-press cursor-pointer"
        >
          <CalendarRange className="w-3.5 h-3.5 text-primary shrink-0" strokeWidth={1.75} />
          <span className="tabular-nums">{displayRange}</span>
        </button>

        {open && (
          <form
            onSubmit={handleApply}
            className="absolute right-0 mt-2 w-[310px] max-w-[calc(100vw-2rem)] rounded-2xl border border-white/80 dark:border-white/15 bg-popover/98 backdrop-blur-2xl shadow-[0_24px_60px_-15px_rgba(0,0,0,0.45)] p-4 space-y-3.5 z-50 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="text-xs font-semibold text-foreground">Chọn khoảng thời gian</div>

            <div className="grid grid-cols-2 gap-2.5">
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

            <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleReset}
                className="h-7 px-2 text-xs rounded-lg text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="w-3 h-3 mr-1" />
                Hôm nay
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
  );
};

export default TimeRangeFilterBar;
