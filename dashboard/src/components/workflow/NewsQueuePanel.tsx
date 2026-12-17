import React, { useCallback, useEffect, useState } from "react";
import { ExternalLink, ListChecks, Play, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { aiRequest } from "@/lib/supabase";

type QueueStatus = "pending" | "processing" | "done" | "duplicate" | "failed";

interface QueueItem {
  id: string;
  url: string;
  status: QueueStatus;
  channel?: string;
  attempts?: number;
  error_message?: string | null;
  news_id?: string | null;
  created_at?: string;
  processed_at?: string | null;
}

interface QueueOverview {
  worker: { running: boolean; poll_seconds: number; batch: number; screenshots: boolean };
  counts: Partial<Record<QueueStatus, number>>;
  items: QueueItem[];
}

const STATUS: Record<QueueStatus, { label: string; cls: string }> = {
  pending: { label: "Chờ xử lý", cls: "bg-muted text-muted-foreground border-border" },
  processing: { label: "Đang xử lý", cls: "bg-primary/10 text-primary border-primary/25" },
  done: { label: "Đã lưu", cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25" },
  duplicate: { label: "Đã có", cls: "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25" },
  failed: { label: "Lỗi", cls: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25" },
};

const ORDER: QueueStatus[] = ["pending", "processing", "done", "duplicate", "failed"];

const shortUrl = (url: string) => {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 48 ? `${u.pathname.slice(0, 48)}…` : u.pathname;
    return `${u.hostname.replace(/^www\./, "")}${path}`;
  } catch {
    return url;
  }
};

const timeText = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : "";

interface NewsQueuePanelProps {
  isAdmin: boolean;
  /** Bumped by the parent after it queues links, to refresh right away. */
  refreshKey?: number;
}

/** Links queued by admins, processed by the cahy_ai news_queue worker (AI analysis + screenshot -> news). */
const NewsQueuePanel: React.FC<NewsQueuePanelProps> = ({ isAdmin, refreshKey = 0 }) => {
  const [data, setData] = useState<QueueOverview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setData(await aiRequest<QueueOverview>("/news-queue?limit=15"));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không tải được hàng đợi");
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Poll faster while something is waiting, slowly otherwise
  const active = Boolean((data?.counts.pending || 0) + (data?.counts.processing || 0));
  useEffect(() => {
    if (!isAdmin) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, active ? 5000 : 30000);
    return () => window.clearInterval(timer);
  }, [isAdmin, active, load]);

  const processNow = async () => {
    setBusy("process");
    try {
      const res = await aiRequest<{ message: string }>("/news-queue/process", {
        method: "POST",
        body: JSON.stringify({ batch: 10 }),
        signal: AbortSignal.timeout(600000),
      });
      toast.success(res.message);
    } catch (e) {
      toast.error(`Không xử lý được hàng đợi: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(null);
      void load();
    }
  };

  const retry = async (id: string) => {
    setBusy(id);
    try {
      const res = await aiRequest<{ message: string }>(`/news-queue/${id}/retry`, { method: "POST" });
      toast.success(res.message);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Không thử lại được");
    } finally {
      setBusy(null);
      void load();
    }
  };

  if (!isAdmin) return null;

  return (
    <div className="surface-panel p-5 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
            <ListChecks className="w-4 h-4 text-primary" strokeWidth={1.75} />
            <span>Hàng đợi link đã nạp</span>
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Dịch vụ AI tự lấy link chờ mỗi {data?.worker.poll_seconds ?? 30} giây: đọc bài, đánh giá sắc thái, tóm tắt,
            {data && !data.worker.screenshots ? " (chưa bật chụp ảnh: thiếu WEBHOOK_TOKEN)" : " chụp ảnh bằng chứng"} rồi
            lưu vào danh sách bài viết.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="h-8 w-8 p-0"
            aria-label="Làm mới hàng đợi"
            onClick={() => void load()}
          >
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.75} />
          </Button>
          <Button
            size="sm"
            className="h-8 text-xs gap-1.5 tactile-press"
            disabled={busy === "process" || !data?.counts.pending}
            onClick={() => void processNow()}
          >
            {busy === "process" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" strokeWidth={1.75} />}
            <span>{busy === "process" ? "Đang xử lý..." : "Xử lý ngay"}</span>
          </Button>
        </div>
      </div>

      {data && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {ORDER.map((s) => (
            <span key={s} className={`px-2 py-0.5 rounded-md border tabular-nums ${STATUS[s].cls}`}>
              {STATUS[s].label}: {data.counts[s] || 0}
            </span>
          ))}
          {!data.worker.running && (
            <span className="px-2 py-0.5 rounded-md border bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25">
              Tiến trình nền đang tắt
            </span>
          )}
        </div>
      )}

      {error ? (
        <div className="text-xs text-rose-600 dark:text-rose-300 py-3">{error}</div>
      ) : !data ? (
        <div className="text-xs text-muted-foreground py-3">Đang tải hàng đợi...</div>
      ) : data.items.length === 0 ? (
        <div className="text-xs text-muted-foreground py-6 text-center bg-muted/30 rounded-lg border border-dashed border-border">
          Chưa có link nào được nạp.
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border max-h-72 overflow-y-auto">
          {data.items.map((item) => (
            <li key={item.id} className="flex items-start gap-3 px-3 py-2 text-xs">
              <span className={`shrink-0 mt-0.5 px-2 py-0.5 rounded-md border text-[11px] ${STATUS[item.status]?.cls || STATUS.pending.cls}`}>
                {STATUS[item.status]?.label || item.status}
              </span>
              <div className="min-w-0 flex-1">
                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-foreground hover:text-primary inline-flex items-center gap-1 max-w-full"
                  title={item.url}
                >
                  <span className="truncate">{shortUrl(item.url)}</span>
                  <ExternalLink className="w-3 h-3 shrink-0 opacity-60" />
                </a>
                {item.error_message && (
                  <p className={`mt-0.5 ${item.status === "failed" ? "text-rose-600 dark:text-rose-300" : "text-muted-foreground"}`}>
                    {item.error_message}
                  </p>
                )}
              </div>
              <span className="shrink-0 text-muted-foreground tabular-nums">{timeText(item.processed_at || item.created_at)}</span>
              {item.status === "failed" && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] gap-1 shrink-0"
                  disabled={busy === item.id}
                  onClick={() => void retry(item.id)}
                >
                  <RotateCcw className="w-3 h-3" />
                  Thử lại
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default NewsQueuePanel;
