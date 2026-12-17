import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Calendar,
  Check,
  Copy,
  Download,
  FileText,
  Hash,
  Loader2,
  Printer,
  Radio,
  Search,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDateTimeVi } from "@/components/dashboard/types";
import {
  aiRequest,
  channelDbValue,
  newsService,
  trendReportsService,
  type ChannelType,
  type TrendChannel,
  type TrendPeriod,
  type TrendReport,
} from "@/lib/supabase";

interface StatsSummary {
  total: number;
  positive: number;
  neutral: number;
  negative: number;
  keywords: { keyword: string; count: number }[];
  sources: { key: string; count: number }[];
}

const EMPTY_STATS: StatsSummary = {
  total: 0,
  positive: 0,
  neutral: 0,
  negative: 0,
  keywords: [],
  sources: [],
};

const PERIOD_TABS: { value: TrendPeriod; label: string }[] = [
  { value: "day", label: "Ngày" },
  { value: "week", label: "Tuần" },
  { value: "month", label: "Tháng" },
];

const periodLabel = (p: TrendPeriod): string =>
  p === "day" ? "ngày" : p === "week" ? "tuần" : "tháng";

function formatDateVi(d: Date): string {
  return d.toLocaleDateString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function formatTimeVi(d: Date): string {
  return d.toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRange(r: { period_start: string; period_end: string }): string {
  const start = new Date(r.period_start);
  const end = new Date(r.period_end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return `${r.period_start} – ${r.period_end}`;
  }

  const startDay = formatDateVi(start);
  const endDay = formatDateVi(end);
  const isStartMidnight = start.getHours() === 0 && start.getMinutes() === 0 && start.getSeconds() === 0;
  const isEndDayEnd = end.getHours() === 23 && end.getMinutes() === 59;

  if (isStartMidnight && isEndDayEnd) {
    return startDay === endDay ? startDay : `${startDay} – ${endDay}`;
  }
  return `${startDay} ${formatTimeVi(start)} → ${endDay} ${formatTimeVi(end)}`;
}

function formatPct(value: number, total: number): string {
  if (!total) return "0%";
  return `${((value / total) * 100).toLocaleString("vi-VN", { maximumFractionDigits: 1 })}%`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFileSlug(report: TrendReport, reportChannel: TrendChannel): string {
  const datePart = (report.period_end || report.period_start || "").slice(0, 10) || "report";
  return `bao-cao-${report.period}-${reportChannel.toLowerCase()}-${datePart}.md`;
}

const ComprehensiveReport: React.FC<{
  channel: ChannelType;
  refreshVersion?: number;
  isAdmin?: boolean;
}> = ({ channel, refreshVersion = 0, isAdmin = false }) => {
  const reportChannel = (channelDbValue(channel) ?? "ANTT") as TrendChannel;

  const [reportPeriod, setReportPeriod] = useState<TrendPeriod>("day");
  const [reports, setReports] = useState<TrendReport[]>([]);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [loadingReports, setLoadingReports] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);

  const [legacyStats, setLegacyStats] = useState<StatsSummary | null>(null);
  const [loadingLegacyStats, setLoadingLegacyStats] = useState(false);
  const markdownRef = useRef<HTMLDivElement>(null);

  const loadReports = useCallback(
    async (preferredId?: string | null) => {
      setLoadingReports(true);
      try {
        const data = await trendReportsService.getReports({
          period: reportPeriod,
          channel: reportChannel,
          limit: 50,
        });
        setReports(data);
        setSelectedReportId((prev) => {
          const candidate = preferredId ?? prev;
          if (candidate && data.some((r) => r.id === candidate)) return candidate;
          return data[0]?.id ?? null;
        });
      } catch {
        toast.error("Không tải được danh sách báo cáo xu hướng.");
      } finally {
        setLoadingReports(false);
      }
    },
    [reportPeriod, reportChannel]
  );

  useEffect(() => {
    setSearchQuery("");
    void loadReports(null);
  }, [loadReports, refreshVersion]);

  const filteredReports = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return reports;
    return reports.filter((r) => {
      const hay = `${r.title || ""} ${formatRange(r)} ${r.content || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [reports, searchQuery]);

  const selectedReport = useMemo(() => {
    if (!reports.length) return null;
    return (
      reports.find((r) => r.id === selectedReportId) ||
      filteredReports[0] ||
      reports[0] ||
      null
    );
  }, [reports, filteredReports, selectedReportId]);

  useEffect(() => {
    if (!selectedReport || selectedReport.stats) {
      setLegacyStats(null);
      setLoadingLegacyStats(false);
      return;
    }

    let cancelled = false;
    setLoadingLegacyStats(true);
    newsService
      .getPostsBetween(selectedReport.period_start, selectedReport.period_end, channel)
      .then((rows) => {
        if (cancelled) return;
        const kwMap = new Map<string, { keyword: string; count: number }>();
        const srcMap = new Map<string, number>();
        let positive = 0;
        let negative = 0;
        let neutral = 0;

        for (const item of rows) {
          const sName = item.sentiment?.name;
          if (sName === "Tích cực") positive++;
          else if (sName === "Tiêu cực") negative++;
          else if (sName === "Trung lập") neutral++;

          const srcName = item.source?.name;
          if (srcName) srcMap.set(srcName, (srcMap.get(srcName) || 0) + 1);

          if (item.keywords) {
            item.keywords
              .split(",")
              .map((k) => k.trim())
              .filter(Boolean)
              .forEach((kw) => {
                const key = kw.toLowerCase();
                const cur = kwMap.get(key);
                if (cur) cur.count++;
                else kwMap.set(key, { keyword: kw, count: 1 });
              });
          }
        }

        setLegacyStats({
          total: rows.length,
          positive,
          neutral,
          negative,
          keywords: [...kwMap.values()].sort((a, b) => b.count - a.count).slice(0, 12),
          sources: [...srcMap.entries()]
            .map(([key, count]) => ({ key, count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 6),
        });
      })
      .catch(() => {
        if (!cancelled) setLegacyStats(EMPTY_STATS);
      })
      .finally(() => {
        if (!cancelled) setLoadingLegacyStats(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedReport, channel]);

  const activeStats: StatsSummary = useMemo(() => {
    if (!selectedReport) return EMPTY_STATS;
    if (selectedReport.stats) {
      const s = selectedReport.stats;
      return {
        total: s.total || 0,
        positive: s.positive || 0,
        neutral: s.neutral || 0,
        negative: s.negative || 0,
        keywords: (s.top_keywords || []).slice(0, 12),
        sources: (s.top_sources || []).slice(0, 6),
      };
    }
    return legacyStats || EMPTY_STATS;
  }, [selectedReport, legacyStats]);

  const handleGenerateReport = async () => {
    if (!isAdmin || generating) return;
    setGenerating(true);
    try {
      const res = await aiRequest<{ ok?: boolean; reportId?: string; message?: string }>(
        "/trend-reports/generate",
        {
          method: "POST",
          body: JSON.stringify({ period: reportPeriod, channel: reportChannel }),
          signal: AbortSignal.timeout(300000),
        }
      );
      toast.success(res.message || `Đã sinh báo cáo ${periodLabel(reportPeriod)} cho kênh ${channel}.`);
      await loadReports(res.reportId || null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không thể sinh báo cáo xu hướng";
      toast.error(msg);
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!selectedReport?.content) return;
    try {
      await navigator.clipboard.writeText(selectedReport.content);
      setCopied(true);
      toast.success("Đã sao chép nội dung báo cáo.");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Trình duyệt không cho phép sao chép tự động.");
    }
  };

  const handleDownloadMarkdown = () => {
    if (!selectedReport) return;
    const header = `# ${selectedReport.title || `Báo cáo xu hướng ${periodLabel(selectedReport.period)} - ${channel}`}\n\n- Kênh: ${channel}\n- Kỳ dữ liệu: ${formatRange(selectedReport)}\n- Tạo lúc: ${formatDateTimeVi(selectedReport.created_at)}\n\n---\n\n`;
    const blob = new Blob([header + (selectedReport.content || "")], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = safeFileSlug(selectedReport, reportChannel);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handlePrintReport = () => {
    if (!selectedReport) return;
    const title = escapeHtml(
      selectedReport.title || `Báo cáo xu hướng ${periodLabel(selectedReport.period)} - ${channel}`
    );
    const rangeText = escapeHtml(formatRange(selectedReport));
    const channelText = escapeHtml(channel);
    const createdText = escapeHtml(formatDateTimeVi(selectedReport.created_at));
    const bodyHtml = markdownRef.current?.innerHTML || "";

    const win = window.open("", "_blank", "width=920,height=780");
    if (!win) {
      toast.error("Trình duyệt đang chặn cửa sổ in. Hãy cho phép pop-up để in báo cáo.");
      return;
    }

    win.document.write(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>${title}</title>
  <style>
    body { font-family: "Segoe UI", Arial, sans-serif; color: #0f172a; margin: 32px auto; max-width: 820px; line-height: 1.65; font-size: 14px; }
    .meta { color: #475569; font-size: 12.5px; margin-bottom: 16px; border-bottom: 1px solid #cbd5e1; padding-bottom: 12px; }
    .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 16px 0 22px; }
    .kpi { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px; background: #f8fafc; }
    .kpi-label { font-size: 11px; color: #64748b; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 20px; font-weight: 700; margin-top: 2px; }
    h1 { font-size: 20px; margin: 0 0 6px; }
    h2 { font-size: 16px; margin: 18px 0 8px; border-left: 3px solid #2563eb; padding-left: 8px; }
    h3 { font-size: 14.5px; margin: 14px 0 6px; }
    ul, ol { padding-left: 20px; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 12.5px; }
    th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
    th { background: #f1f5f9; }
    @media print { body { margin: 16px; } }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <div class="meta">Kênh: <strong>${channelText}</strong> · Kỳ dữ liệu: <strong>${rangeText}</strong> · Tạo lúc: ${createdText}</div>
  <div class="kpis">
    <div class="kpi"><div class="kpi-label">Tổng bài viết</div><div class="kpi-val">${activeStats.total.toLocaleString("vi-VN")}</div></div>
    <div class="kpi"><div class="kpi-label">Tích cực</div><div class="kpi-val" style="color:#059669">${activeStats.positive.toLocaleString("vi-VN")}</div></div>
    <div class="kpi"><div class="kpi-label">Trung lập</div><div class="kpi-val">${activeStats.neutral.toLocaleString("vi-VN")}</div></div>
    <div class="kpi"><div class="kpi-label">Tiêu cực</div><div class="kpi-val" style="color:#e11d48">${activeStats.negative.toLocaleString("vi-VN")}</div></div>
  </div>
  <div class="content">${bodyHtml}</div>
</body>
</html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 200);
  };

  const posWidth = activeStats.total > 0 ? (activeStats.positive / activeStats.total) * 100 : 0;
  const neuWidth = activeStats.total > 0 ? (activeStats.neutral / activeStats.total) * 100 : 0;
  const negWidth = activeStats.total > 0 ? (activeStats.negative / activeStats.total) * 100 : 0;

  return (
    <div className="space-y-5">
      {/* Top Filter & Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div
            role="group"
            aria-label="Chọn chu kỳ báo cáo"
            className="liquid-pill p-1 rounded-xl inline-flex items-center gap-0.5"
          >
            {PERIOD_TABS.map((tab) => {
              const active = reportPeriod === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setReportPeriod(tab.value)}
                  className={`h-7 px-3 rounded-lg text-xs transition-all cursor-pointer tactile-press whitespace-nowrap ${
                    active
                      ? "bg-primary text-primary-foreground shadow-sm font-semibold"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/60 font-medium"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-muted/60 border border-border/60 font-medium text-foreground tabular-nums">
              <TrendingUp className="w-3.5 h-3.5 text-primary" strokeWidth={1.75} />
              <span>{reports.length} bản báo cáo</span>
            </span>
            <span className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-full bg-primary/10 text-primary border border-primary/20 font-medium">
              Kênh {channel}
            </span>
          </div>
        </div>

        {isAdmin && (
          <Button
            size="sm"
            onClick={() => void handleGenerateReport()}
            disabled={generating}
            className="h-9 px-3.5 rounded-xl text-xs font-medium gap-1.5 tactile-press"
          >
            {generating ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Đang tổng hợp báo cáo...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Sinh báo cáo {periodLabel(reportPeriod)}</span>
              </>
            )}
          </Button>
        )}
      </div>

      {/* Main Content */}
      {loadingReports && reports.length === 0 ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 xl:col-span-3 surface-panel p-4 space-y-2.5">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-20 rounded-xl bg-muted/60 animate-pulse" />
            ))}
          </div>
          <div className="lg:col-span-8 xl:col-span-9 surface-panel p-6 space-y-4">
            <div className="h-6 w-2/3 rounded bg-muted/60 animate-pulse" />
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-20 rounded-xl bg-muted/60 animate-pulse" />
              ))}
            </div>
            <div className="h-44 rounded-xl bg-muted/50 animate-pulse" />
          </div>
        </div>
      ) : reports.length === 0 ? (
        <div className="surface-panel p-12 text-center space-y-3">
          <div className="w-11 h-11 rounded-2xl bg-primary/10 text-primary mx-auto flex items-center justify-center">
            <FileText className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <p className="text-sm font-semibold text-foreground">
              Chưa có bản báo cáo {periodLabel(reportPeriod)} cho kênh {channel}
            </p>
            <p className="text-xs text-muted-foreground">
              Hệ thống tự động tổng hợp báo cáo theo lịch định kỳ hoặc bạn có thể khởi tạo ngay bản mới.
            </p>
          </div>
          {isAdmin && (
            <Button
              size="sm"
              onClick={() => void handleGenerateReport()}
              disabled={generating}
              className="h-9 px-4 rounded-xl text-xs gap-1.5 tactile-press"
            >
              {generating ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Đang tổng hợp...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Sinh báo cáo {periodLabel(reportPeriod)} ngay</span>
                </>
              )}
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left Rail: Archive List */}
          <aside className="lg:col-span-4 xl:col-span-3 surface-panel p-3 space-y-2.5 lg:sticky lg:top-20">
            {reports.length > 4 && (
              <div className="relative">
                <Search
                  className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  strokeWidth={1.75}
                />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Tìm theo ngày hoặc nội dung..."
                  className="h-8 pl-8 text-xs rounded-xl bg-background/70"
                />
              </div>
            )}

            <div className="max-h-[calc(100vh-15rem)] overflow-y-auto pr-1 space-y-1.5">
              {filteredReports.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  Không tìm thấy bản báo cáo phù hợp.
                </div>
              ) : (
                filteredReports.map((rep) => {
                  const isSelected = selectedReport?.id === rep.id;
                  const rs = rep.stats;
                  const rTotal = rs?.total || 0;
                  const rPosPct = rTotal > 0 ? ((rs?.positive || 0) / rTotal) * 100 : 0;
                  const rNeuPct = rTotal > 0 ? ((rs?.neutral || 0) / rTotal) * 100 : 0;
                  const rNegPct = rTotal > 0 ? ((rs?.negative || 0) / rTotal) * 100 : 0;

                  return (
                    <button
                      key={rep.id}
                      type="button"
                      onClick={() => setSelectedReportId(rep.id)}
                      className={`w-full text-left p-3 rounded-xl border transition-all cursor-pointer tactile-press space-y-2 ${
                        isSelected
                          ? "border-primary/45 bg-primary/[0.08] ring-1 ring-primary/15"
                          : "border-border/60 bg-background/45 hover:bg-muted/60"
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="text-xs font-semibold text-foreground line-clamp-2 leading-snug">
                          {rep.title || `Báo cáo định kỳ (${periodLabel(rep.period)})`}
                        </div>
                        <div className="flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
                          <Calendar className="w-3 h-3 shrink-0" strokeWidth={1.75} />
                          <span className="truncate">{formatRange(rep)}</span>
                        </div>
                      </div>

                      {rs && (
                        <div className="space-y-1.5">
                          <div className="h-1.5 w-full rounded-full overflow-hidden flex bg-muted">
                            {rPosPct > 0 && (
                              <div className="bg-emerald-500 h-full" style={{ width: `${rPosPct}%` }} />
                            )}
                            {rNeuPct > 0 && (
                              <div className="bg-slate-400 dark:bg-slate-500 h-full" style={{ width: `${rNeuPct}%` }} />
                            )}
                            {rNegPct > 0 && (
                              <div className="bg-rose-500 h-full" style={{ width: `${rNegPct}%` }} />
                            )}
                          </div>
                          <div className="flex items-center justify-between gap-1 text-[10.5px] tabular-nums">
                            <span className="text-muted-foreground font-medium">
                              {rTotal.toLocaleString("vi-VN")} bài
                            </span>
                            <div className="flex items-center gap-1">
                              <span className="px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                                +{rs.positive.toLocaleString("vi-VN")}
                              </span>
                              <span className="px-1.5 py-0.2 rounded bg-rose-500/10 text-rose-700 dark:text-rose-300">
                                -{rs.negative.toLocaleString("vi-VN")}
                              </span>
                            </div>
                          </div>
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right Workspace: Selected Report */}
          {selectedReport && (
            <section className="lg:col-span-8 xl:col-span-9 space-y-4 min-w-0">
              {/* Header + KPI Summary Card */}
              <div className="surface-panel p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pb-4 border-b border-border/70">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className="rounded-md text-[11px] bg-primary/10 text-primary border-primary/25"
                      >
                        Kỳ {periodLabel(selectedReport.period)}
                      </Badge>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {formatRange(selectedReport)}
                      </span>
                    </div>
                    <h2 className="text-base font-bold text-foreground tracking-tight">
                      {selectedReport.title || `Báo cáo định kỳ (${periodLabel(selectedReport.period)})`}
                    </h2>
                    <p className="text-[11px] text-muted-foreground tabular-nums">
                      Cập nhật lúc {formatDateTimeVi(selectedReport.created_at)}
                    </p>
                  </div>

                  {/* Export & Copy Toolbar */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleCopyMarkdown()}
                      className="h-8 px-2.5 text-xs rounded-xl gap-1.5 tactile-press"
                    >
                      {copied ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                          <span>Đã chép</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />
                          <span>Sao chép</span>
                        </>
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleDownloadMarkdown}
                      className="h-8 px-2.5 text-xs rounded-xl gap-1.5 tactile-press"
                    >
                      <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>Tải .md</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handlePrintReport}
                      className="h-8 px-2.5 text-xs rounded-xl gap-1.5 tactile-press"
                    >
                      <Printer className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>In / PDF</span>
                    </Button>
                  </div>
                </div>

                {/* 4 KPI Strip */}
                <div className="space-y-2.5">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3.5 rounded-xl bg-muted/35 border border-border/60">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-muted-foreground font-medium">Tổng bài viết</span>
                        {loadingLegacyStats && <Loader2 className="w-3 h-3 animate-spin text-primary" />}
                      </div>
                      <div className="text-2xl font-bold tabular-nums text-foreground mt-1">
                        {activeStats.total.toLocaleString("vi-VN")}
                      </div>
                      <div className="text-[11px] text-muted-foreground mt-0.5">Toàn kỳ báo cáo</div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-muted/35 border border-border/60">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-muted-foreground font-medium">Tích cực</span>
                        <span className="w-2 h-2 rounded-full bg-emerald-500" />
                      </div>
                      <div className="text-2xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400 mt-1">
                        {activeStats.positive.toLocaleString("vi-VN")}
                      </div>
                      <div className="text-[11px] text-muted-foreground tabular-nums mt-0.5">
                        {formatPct(activeStats.positive, activeStats.total)} tỷ trọng
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-muted/35 border border-border/60">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-muted-foreground font-medium">Trung lập</span>
                        <span className="w-2 h-2 rounded-full bg-slate-400" />
                      </div>
                      <div className="text-2xl font-bold tabular-nums text-foreground mt-1">
                        {activeStats.neutral.toLocaleString("vi-VN")}
                      </div>
                      <div className="text-[11px] text-muted-foreground tabular-nums mt-0.5">
                        {formatPct(activeStats.neutral, activeStats.total)} tỷ trọng
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-muted/35 border border-border/60">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-muted-foreground font-medium">Tiêu cực</span>
                        <span className="w-2 h-2 rounded-full bg-rose-500" />
                      </div>
                      <div className="text-2xl font-bold tabular-nums text-rose-600 dark:text-rose-400 mt-1">
                        {activeStats.negative.toLocaleString("vi-VN")}
                      </div>
                      <div className="text-[11px] text-muted-foreground tabular-nums mt-0.5">
                        {formatPct(activeStats.negative, activeStats.total)} tỷ trọng
                      </div>
                    </div>
                  </div>

                  {/* Full-width stacked sentiment ratio bar */}
                  <div
                    className="h-2 w-full rounded-full overflow-hidden flex bg-muted/70"
                    title={`Tích cực ${formatPct(activeStats.positive, activeStats.total)} · Trung lập ${formatPct(activeStats.neutral, activeStats.total)} · Tiêu cực ${formatPct(activeStats.negative, activeStats.total)}`}
                  >
                    {posWidth > 0 && (
                      <div className="bg-emerald-500 h-full transition-all" style={{ width: `${posWidth}%` }} />
                    )}
                    {neuWidth > 0 && (
                      <div
                        className="bg-slate-400 dark:bg-slate-500 h-full transition-all"
                        style={{ width: `${neuWidth}%` }}
                      />
                    )}
                    {negWidth > 0 && (
                      <div className="bg-rose-500 h-full transition-all" style={{ width: `${negWidth}%` }} />
                    )}
                  </div>
                </div>

                {/* Keywords & Top Sources Strips */}
                {(activeStats.keywords.length > 0 || activeStats.sources.length > 0) && (
                  <div className="pt-1 space-y-3">
                    {activeStats.keywords.length > 0 && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                          <Hash className="w-3.5 h-3.5 text-primary" strokeWidth={1.75} />
                          <span>Từ khóa trọng tâm</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {activeStats.keywords.map((kw, idx) => (
                            <Badge
                              key={`${kw.keyword}-${idx}`}
                              variant="secondary"
                              className="rounded-lg font-normal text-xs px-2.5 py-0.5 gap-1.5"
                            >
                              <span>{kw.keyword}</span>
                              <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                                {kw.count.toLocaleString("vi-VN")}
                              </span>
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}

                    {activeStats.sources.length > 0 && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                          <Radio className="w-3.5 h-3.5 text-primary" strokeWidth={1.75} />
                          <span>Nguồn tin nổi bật</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {activeStats.sources.map((src, idx) => (
                            <Badge
                              key={`${src.key}-${idx}`}
                              variant="outline"
                              className="rounded-lg font-normal text-xs px-2.5 py-0.5 gap-1.5 bg-background/60"
                            >
                              <span>{src.key}</span>
                              <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                                {src.count.toLocaleString("vi-VN")}
                              </span>
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Editorial Markdown Body */}
              <article className="surface-panel p-5 sm:p-7">
                <div
                  ref={markdownRef}
                  className="max-w-[78ch] font-sans text-[14px] leading-[1.75] text-foreground/90 space-y-3"
                >
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      h1: ({ ...props }) => (
                        <h1
                          className="text-lg font-bold text-foreground tracking-tight border-b border-border/60 pb-2.5 mb-3"
                          {...props}
                        />
                      ),
                      h2: ({ ...props }) => (
                        <h2
                          className="text-[15.5px] font-bold text-foreground tracking-tight mt-5 mb-2 pl-3 border-l-[3px] border-primary"
                          {...props}
                        />
                      ),
                      h3: ({ ...props }) => (
                        <h3 className="text-sm font-semibold text-foreground mt-4 mb-1.5" {...props} />
                      ),
                      h4: ({ ...props }) => (
                        <h4 className="text-[13.5px] font-semibold text-foreground mt-3 mb-1" {...props} />
                      ),
                      p: ({ ...props }) => <p className="leading-[1.75] text-foreground/90 my-2" {...props} />,
                      ul: ({ ...props }) => (
                        <ul className="list-disc pl-5 space-y-1.5 my-2 text-foreground/90" {...props} />
                      ),
                      ol: ({ ...props }) => (
                        <ol className="list-decimal pl-5 space-y-1.5 my-2 text-foreground/90" {...props} />
                      ),
                      li: ({ ...props }) => <li className="leading-[1.7] pl-0.5" {...props} />,
                      strong: ({ ...props }) => <strong className="font-semibold text-foreground" {...props} />,
                      blockquote: ({ ...props }) => (
                        <blockquote
                          className="border-l-2 border-primary/50 pl-3.5 py-0.5 my-3 text-muted-foreground italic"
                          {...props}
                        />
                      ),
                      hr: ({ ...props }) => <hr className="border-border/60 my-4" {...props} />,
                      code: ({ ...props }) => (
                        <code className="px-1.5 py-0.5 rounded bg-muted text-foreground text-xs font-mono" {...props} />
                      ),
                      table: ({ ...props }) => (
                        <div className="overflow-x-auto my-4 border border-border/70 rounded-xl">
                          <table className="w-full text-left border-collapse text-xs" {...props} />
                        </div>
                      ),
                      th: ({ ...props }) => (
                        <th className="p-2.5 border-b border-border bg-muted/60 font-semibold text-foreground" {...props} />
                      ),
                      td: ({ ...props }) => (
                        <td className="p-2.5 border-b border-border/50 text-muted-foreground" {...props} />
                      ),
                      tr: ({ ...props }) => <tr className="hover:bg-muted/40 transition-colors" {...props} />,
                      a: ({ ...props }) => (
                        <a
                          className="text-primary font-medium hover:underline break-all"
                          target="_blank"
                          rel="noopener noreferrer"
                          {...props}
                        />
                      ),
                    }}
                  >
                    {selectedReport.content}
                  </ReactMarkdown>
                </div>
              </article>
            </section>
          )}
        </div>
      )}
    </div>
  );
};

export default ComprehensiveReport;
