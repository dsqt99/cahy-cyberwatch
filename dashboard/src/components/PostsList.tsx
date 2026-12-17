import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  ImageIcon,
  ImageOff,
  LayoutGrid,
  LayoutList,
  RotateCcw,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import {
  newsService,
  sourcesService,
  NEWS_TOPICS,
  type NewsItem,
  type ChannelType,
} from "@/lib/supabase";

import { cleanArticleSnippet } from "@/components/dashboard/types";

const triggerClass =
  "h-9 rounded-xl border border-input/80 bg-background/70 backdrop-blur-sm px-3 text-xs font-medium focus:ring-1 focus:ring-primary/40";
const validDate = (value?: string) =>
  value && !Number.isNaN(new Date(value).getTime()) ? new Date(value) : null;
const timeText = (value?: string) =>
  validDate(value)?.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) ?? "--:--";
const dayText = (value?: string) =>
  validDate(value)?.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" }) ?? "Chưa rõ";
/** Page numbers with "…" gaps, e.g. 1 … 4 5 6 … 20 */
const pageList = (page: number, total: number): (number | "…")[] => {
  const want = new Set([1, total, page - 1, page, page + 1].filter((p) => p >= 1 && p <= total));
  const sorted = [...want].sort((a, b) => a - b);
  const out: (number | "…")[] = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1] > 1) out.push("…");
    out.push(p);
  });
  return out;
};
const dropdownContentClass =
  "rounded-2xl border border-white/80 dark:border-white/15 bg-popover/95 backdrop-blur-2xl shadow-2xl max-h-72";
const dateText = (value?: string) =>
  value && !Number.isNaN(new Date(value).getTime())
    ? new Date(value).toLocaleString("vi-VN", {
        dateStyle: "short",
        timeStyle: "short",
      })
    : "Chưa có";
/** Screenshot links are saved either absolute (older rows) or as a same-origin path
 * like "/webhook/screenshot-file?path=..." (served by nginx -> cahy_agent, local file or MinIO). */
const screenshotUrl = (value?: string) => {
  const v = (value || "").trim();
  if (!v || v === "unavailable") return undefined;
  if (v.startsWith("/") && !v.startsWith("//")) {
    try {
      return new URL(v, window.location.origin).href;
    } catch {
      return undefined;
    }
  }
  return safeUrl(v);
};
const safeUrl = (value?: string) => {
  try {
    const u = new URL(value || "");
    return ["http:", "https:"].includes(u.protocol) ? u.href : undefined;
  } catch {
    return undefined;
  }
};
function Sentiment({ post }: { post: NewsItem }) {
  const name = ["Tích cực", "Trung lập", "Tiêu cực"].includes(
    post.sentiment?.name,
  )
    ? post.sentiment.name
    : "Chưa phân loại";
  const tone =
    name === "Tiêu cực"
      ? "bg-rose-500/10 text-rose-600 dark:text-rose-400"
      : name === "Tích cực"
        ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        : name === "Trung lập"
          ? "bg-slate-500/10 text-slate-600 dark:text-slate-300"
          : "bg-muted text-muted-foreground";
  const dot =
    name === "Tiêu cực" ? "bg-rose-500" : name === "Tích cực" ? "bg-emerald-500" : "bg-slate-400";
  return (
    <Badge
      variant="outline"
      className={`whitespace-nowrap gap-1.5 border-transparent font-medium ${tone}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} aria-hidden />
      {name}
    </Badge>
  );
}

export default function PostsList({
  channel,
  refreshVersion = 0,
}: {
  channel: ChannelType;
  refreshVersion?: number;
}) {
  const [params, setParams] = useSearchParams();
  const get = (key: string, fallback = "") =>
    params.get(`articles_${key}`) ?? fallback;
  const search = get("search"),
    sentiment = get("sentiment", "all"),
    source = get("source", "all"),
    topic = get("topic", "all");
  const start = get("start"),
    end = get("end"),
    view = get("view", "table");
  const sort = get("sort") === "oldest" ? "oldest" : "newest";
  const requestedPage = Number(get("page", "1"));
  const page = Number.isFinite(requestedPage)
    ? Math.max(1, Math.floor(requestedPage) || 1)
    : 1;
  const requestedSize = Number(get("size", "20")),
    size = [20, 50, 100].includes(requestedSize) ? requestedSize : 20;
  const [posts, setPosts] = useState<NewsItem[]>([]),
    [count, setCount] = useState(0);
  const [sources, setSources] = useState<string[]>([]),
    [loading, setLoading] = useState(true);
  const [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<NewsItem | null>(null);
  const invalidDates = Boolean(start && end && start > end);
  const requestScope = JSON.stringify([
    page,
    size,
    search,
    sentiment,
    source,
    topic,
    start,
    end,
    channel,
    sort,
  ]);
  const previousScope = useRef(requestScope);
  const tableScroll = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const previousPage = useRef(page);
  useEffect(() => {
    // Paging from the sticky footer: bring the top of the list back into view
    if (previousPage.current !== page)
      sectionRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    previousPage.current = page;
  }, [page]);
  const successfulScope = useRef<string | null>(null);
  const update = (key: string, value: string) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set("articles_channel", channel);
        if (value) next.set(`articles_${key}`, value);
        else next.delete(`articles_${key}`);
        if (!["page", "view"].includes(key)) next.delete("articles_page");
        return next;
      },
      { replace: true },
    );
  const clear = () =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set("articles_channel", channel);
        [
          "search",
          "sentiment",
          "source",
          "topic",
          "start",
          "end",
          "page",
        ].forEach((k) => next.delete(`articles_${k}`));
        return next;
      },
      { replace: true },
    );
  useEffect(() => {
    let active = true;
    setSources([]);
    sourcesService
      .getAllSources(channel)
      .then((data) => {
        if (active)
          setSources(
            [...new Set(data.map((s) => s.name).filter(Boolean))].sort(),
          );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [channel]);
  useEffect(() => {
    let active = true;
    setSelected(null);
    setLoading(true);
    setError("");
    if (previousScope.current !== requestScope) {
      setPosts([]);
      setCount(0);
      successfulScope.current = null;
      tableScroll.current?.scrollTo({ left: 0 });
      previousScope.current = requestScope;
    }
    if (invalidDates) {
      setLoading(false);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const result = await newsService.getPaginatedNews(
          page,
          size,
          search,
          sentiment === "all" ? undefined : sentiment,
          source === "all" ? undefined : source,
          "custom",
          channel,
          topic === "all" ? undefined : topic,
          start,
          end,
          sort,
        );
        if (!active) return;
        const last = Math.max(1, Math.ceil(result.count / size));
        if (page > last)
          setParams(
            (previous) => {
              const next = new URLSearchParams(previous);
              next.set("articles_page", String(last));
              return next;
            },
            { replace: true },
          );
        setPosts(result.data);
        setCount(result.count);
        successfulScope.current = requestScope;
      } catch {
        if (active)
          setError(
            successfulScope.current === requestScope
              ? "Không tải được bài viết. Dữ liệu bên dưới chưa được cập nhật; hãy thử lại."
              : "Không tải được bài viết cho bộ lọc này. Hãy thử lại.",
          );
      } finally {
        if (active) setLoading(false);
      }
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    page,
    size,
    search,
    sentiment,
    source,
    topic,
    start,
    end,
    channel,
    sort,
    requestScope,
    retry,
    refreshVersion,
    invalidDates,
    setParams,
  ]);
  const totalPages = Math.max(1, Math.ceil(count / size));
  const activeFilters = [
    search,
    sentiment !== "all",
    source !== "all",
    topic !== "all",
    start,
    end,
  ].filter(Boolean).length;
  const firstShown = count ? (page - 1) * size + 1 : 0;
  const lastShown = Math.min(count, page * size);
  const headline = (post: NewsItem) =>
    cleanArticleSnippet(post.content) || cleanArticleSnippet(post.summary) || "Chưa có nội dung";
  const summaryText = (post: NewsItem) =>
    post.summary?.trim() ? cleanArticleSnippet(post.summary) : "";
  const sourceLink = (post: NewsItem) =>
    safeUrl(post.link) && (
      <a
        href={safeUrl(post.link)}
        target="_blank"
        rel="noopener noreferrer"
        className="text-xs text-primary hover:underline"
      >
        Nguồn ↗
      </a>
    );
  const shotIcon = (post: NewsItem) => {
    const url = screenshotUrl(post.screenshot);
    return url ? (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        aria-label="Xem ảnh chụp bằng chứng"
        title="Xem ảnh chụp bằng chứng"
        className="inline-flex w-8 h-8 items-center justify-center rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
      >
        <ImageIcon className="w-4 h-4" strokeWidth={1.75} />
      </a>
    ) : (
      <span
        title={post.screenshot === "unavailable" ? "Không chụp được ảnh" : "Chưa có ảnh chụp"}
        className="inline-flex w-8 h-8 items-center justify-center text-muted-foreground/30"
      >
        <ImageOff className="w-4 h-4" strokeWidth={1.75} />
      </span>
    );
  };
  const sourceIcon = (post: NewsItem) =>
    safeUrl(post.link) && (
      <a
        href={safeUrl(post.link)}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        aria-label="Mở bài gốc"
        title="Mở bài gốc"
        className="inline-flex w-8 h-8 items-center justify-center rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
      >
        <ExternalLink className="w-4 h-4" strokeWidth={1.75} />
      </a>
    );
  const cards = (
    <div className="grid gap-3">
      {posts.map((post) => (
        <article key={post.id} className="surface-panel p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground/80 truncate">
              {post.source?.name || "Nguồn chưa định danh"}
            </span>
            <span className="tabular-nums">
              {timeText(post.publish_date)} · {dayText(post.publish_date)}
            </span>
          </div>
          <button
            className="w-full text-left text-sm font-semibold leading-snug line-clamp-2 [overflow-wrap:anywhere] hover:text-primary"
            onClick={() => setSelected(post)}
          >
            {headline(post)}
          </button>
          {summaryText(post) && (
            <p className="text-xs text-muted-foreground line-clamp-2 [overflow-wrap:anywhere]">{summaryText(post)}</p>
          )}
          <div className="flex items-center justify-between gap-2">
            <Sentiment post={post} />
            {sourceLink(post)}
          </div>
        </article>
      ))}
    </div>
  );
  const viewToggle = (
    <div className="hidden md:inline-flex items-center gap-0.5 p-0.5 rounded-xl bg-black/[0.04] dark:bg-white/[0.04] border border-border/50">
      {(
        [
          ["table", "Bảng", LayoutList],
          ["cards", "Thẻ", LayoutGrid],
        ] as const
      ).map(([key, label, Icon]) => (
        <button
          key={key}
          type="button"
          aria-pressed={view === key}
          aria-label={`Xem dạng ${label.toLowerCase()}`}
          title={`Xem dạng ${label.toLowerCase()}`}
          onClick={() => update("view", key)}
          className={`h-8 w-8 rounded-lg inline-flex items-center justify-center transition-all cursor-pointer ${
            view === key
              ? "bg-white text-foreground shadow-sm border border-black/[0.06] dark:bg-primary/20 dark:text-white dark:border-primary/40"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Icon className="w-4 h-4" strokeWidth={1.75} />
        </button>
      ))}
    </div>
  );
  // "No results" panel replaces the table; while loading the (dimmed) table and its pager stay on screen
  const isEmpty = !loading && !error && !invalidDates && posts.length === 0;

  // Pagination bar: attached to the bottom of the table card (sticks to the viewport bottom while the
  // table scrolls, ends flush with the table), or a standalone bar under the card list.
  const pager = (attached: boolean, extra = "") => (
        <div
          className={`${
            attached
              ? "sticky bottom-0 z-20 rounded-b-2xl border-t border-border/60 bg-white dark:bg-slate-900 shadow-[0_-8px_16px_-12px_rgba(15,23,42,0.18)]"
              : "sticky bottom-3 z-20 surface-panel"
          } ${extra} px-4 py-2.5 pr-20 lg:pr-24 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground`}
        >
          <div className="flex items-center gap-3">
            <p role="status" className="font-medium tabular-nums">
              {loading
                ? "Đang tải…"
                : count
                  ? `${firstShown.toLocaleString("vi-VN")}–${lastShown.toLocaleString("vi-VN")} / ${count.toLocaleString("vi-VN")} bài · ${channel}`
                  : `0 bài · ${channel}`}
            </p>
            <Select value={String(size)} onValueChange={(val) => update("size", val)}>
              <SelectTrigger aria-label="Số bài mỗi trang" className={`${triggerClass} h-8 w-[112px]`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start" className={dropdownContentClass}>
                {[20, 50, 100].map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n} / trang
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <nav aria-label="Phân trang" className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 rounded-lg"
              aria-label="Trang trước"
              disabled={page <= 1 || loading}
              onClick={() => update("page", String(page - 1))}
            >
              <ChevronLeft className="w-4 h-4" />
            </Button>
            {pageList(page, totalPages).map((p, i) =>
              p === "…" ? (
                <span key={`gap-${i}`} className="w-6 text-center">
                  …
                </span>
              ) : (
                <button
                  key={p}
                  type="button"
                  aria-current={p === page ? "page" : undefined}
                  disabled={loading}
                  onClick={() => update("page", String(p))}
                  className={`h-8 min-w-8 px-2 rounded-lg tabular-nums font-medium transition-colors ${
                    p === page
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "hover:bg-muted text-foreground/80"
                  }`}
                >
                  {p.toLocaleString("vi-VN")}
                </button>
              ),
            )}
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 rounded-lg"
              aria-label="Trang sau"
              disabled={page >= totalPages || loading}
              onClick={() => update("page", String(page + 1))}
            >
              <ChevronRight className="w-4 h-4" />
            </Button>
          </nav>
        </div>
  );

  return (
    <section ref={sectionRef} className="space-y-3 scroll-mt-20" aria-label="Danh sách bài viết">
      {/* Compact filter toolbar: one row on wide screens */}
      <div className="surface-panel p-2.5 flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[170px]">
          <Search
            className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            strokeWidth={1.75}
          />
          <Input
            aria-label="Tìm nội dung, tóm tắt hoặc từ khóa"
            className="h-9 pl-9 rounded-xl bg-background/70 text-sm"
            value={search}
            onChange={(e) => update("search", e.target.value)}
            placeholder="Tìm nội dung, tóm tắt, từ khóa…"
          />
        </div>
        <Select value={sentiment} onValueChange={(val) => update("sentiment", val)}>
          <SelectTrigger aria-label="Lọc theo sắc thái" className={`${triggerClass} w-[136px]`}>
            <SelectValue placeholder="Sắc thái" />
          </SelectTrigger>
          <SelectContent className={dropdownContentClass}>
            <SelectItem value="all">Tất cả sắc thái</SelectItem>
            {["Tích cực", "Trung lập", "Tiêu cực"].map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
            <SelectItem value="Unknown">Chưa phân loại</SelectItem>
          </SelectContent>
        </Select>
        <Select value={source} onValueChange={(val) => update("source", val)}>
          <SelectTrigger aria-label="Lọc theo nguồn" className={`${triggerClass} w-[168px]`}>
            <SelectValue placeholder="Nguồn" />
          </SelectTrigger>
          <SelectContent className={dropdownContentClass}>
            <SelectItem value="all">Tất cả nguồn</SelectItem>
            {source !== "all" && !sources.includes(source) && (
              <SelectItem value={source}>{source}</SelectItem>
            )}
            {sources.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={topic} onValueChange={(val) => update("topic", val)}>
          <SelectTrigger aria-label="Lọc theo chủ đề" className={`${triggerClass} w-[148px]`}>
            <SelectValue placeholder="Chủ đề" />
          </SelectTrigger>
          <SelectContent className={dropdownContentClass}>
            <SelectItem value="all">Tất cả chủ đề</SelectItem>
            {NEWS_TOPICS.map((t) => (
              <SelectItem value={t.id} key={t.id}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div
          className={`h-9 inline-flex items-center gap-1 rounded-xl border bg-background/70 px-2 text-xs text-muted-foreground ${
            invalidDates ? "border-destructive/60" : "border-input/80"
          }`}
        >
          <input
            type="date"
            aria-label="Ngày đăng từ"
            title="Ngày đăng từ"
            value={start}
            onChange={(e) => update("start", e.target.value)}
            className="bg-transparent text-xs text-foreground outline-none w-[104px] tabular-nums"
          />
          <span aria-hidden>–</span>
          <input
            type="date"
            aria-label="Ngày đăng đến"
            title="Ngày đăng đến"
            value={end}
            min={start || undefined}
            onChange={(e) => update("end", e.target.value)}
            className="bg-transparent text-xs text-foreground outline-none w-[104px] tabular-nums"
          />
        </div>
        <Select value={sort} onValueChange={(val) => update("sort", val)}>
          <SelectTrigger aria-label="Sắp xếp theo thời gian đăng" className={`${triggerClass} w-[112px]`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" className={dropdownContentClass}>
            <SelectItem value="newest">Mới nhất</SelectItem>
            <SelectItem value="oldest">Cũ nhất</SelectItem>
          </SelectContent>
        </Select>
        {activeFilters > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={clear}
            className="h-9 px-2.5 rounded-xl text-xs text-muted-foreground hover:text-foreground gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
            Xóa lọc ({activeFilters})
          </Button>
        )}
        {viewToggle}
      </div>
      {invalidDates && (
        <p role="alert" className="text-sm text-destructive">
          Ngày kết thúc phải bằng hoặc sau ngày bắt đầu.
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 p-3 text-sm"
        >
          {error}
          <Button
            variant="outline"
            size="sm"
            className="ml-3"
            onClick={() => setRetry((n) => n + 1)}
          >
            Thử lại
          </Button>
        </div>
      )}
      <div
        aria-busy={loading}
        className={
          loading || invalidDates ? "opacity-50 pointer-events-none" : ""
        }
      >
        {isEmpty ? (
          <div className="surface-panel p-10 text-center text-muted-foreground">
            Không có bài viết phù hợp. Thử đổi hoặc xóa bộ lọc.
          </div>
        ) : (
          <>
            <div className={view === "cards" ? "" : "md:hidden"}>{cards}</div>
            {view !== "cards" && (
              <div
                ref={tableScroll}
                className="hidden md:block surface-panel overflow-x-clip"
              >
                <table className="w-full table-fixed text-sm">
                  <colgroup>
                    <col className="w-[104px]" />
                    <col />
                    <col className="w-[180px]" />
                    <col className="w-[124px]" />
                    <col className="w-[88px]" />
                  </colgroup>
                  <thead className="sticky top-14 z-10 bg-white dark:bg-slate-900 shadow-[0_8px_16px_-12px_rgba(15,23,42,0.18)]">
                    <tr className="border-b border-border/60 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                      <th className="px-4 py-2.5 font-semibold">Đăng lúc</th>
                      <th className="px-3 py-2.5 font-semibold">Nội dung</th>
                      <th className="px-3 py-2.5 font-semibold">Nguồn</th>
                      <th className="px-3 py-2.5 font-semibold">Sắc thái</th>
                      <th className="px-2 py-2.5">
                        <span className="sr-only">Bài gốc</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {posts.map((post) => (
                      <tr
                        key={post.id}
                        onClick={() => setSelected(post)}
                        className="group border-b border-border/40 last:border-0 hover:bg-primary/[0.04] cursor-pointer transition-colors"
                      >
                        <td className="px-4 py-3 align-top tabular-nums">
                          <div className="text-sm font-semibold text-foreground">
                            {timeText(post.publish_date)}
                          </div>
                          <div className="text-xs text-muted-foreground mt-0.5">
                            {dayText(post.publish_date)}
                          </div>
                        </td>
                        {/* overflow-wrap:anywhere: long links/hashtags in a post must wrap, not widen the cell */}
                        <td className="px-3 py-3 align-top overflow-hidden">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelected(post);
                            }}
                            className="w-full text-left font-medium leading-snug line-clamp-2 [overflow-wrap:anywhere] group-hover:text-primary"
                          >
                            {headline(post)}
                          </button>
                          {summaryText(post) && (
                            <p className="mt-1 text-xs text-muted-foreground line-clamp-1 [overflow-wrap:anywhere]">
                              {summaryText(post)}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top text-[13px] text-foreground/80">
                          <span className="line-clamp-2 [overflow-wrap:anywhere]">
                            {post.source?.name || "Chưa định danh"}
                          </span>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Sentiment post={post} />
                        </td>
                        <td className="px-2 py-2 align-top text-right whitespace-nowrap">
                          {shotIcon(post)}
                          {sourceIcon(post)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {pager(true)}
              </div>
            )}
          </>
        )}
      </div>
      {/* Table view on md+ carries its pager inside the table card; phones (cards) and empty lists use this one */}
      {view === "cards" || isEmpty ? pager(false) : pager(false, "md:hidden")}
      <Sheet
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent className="w-full sm:max-w-2xl overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Chi tiết bài viết</SheetTitle>
            <SheetDescription>
              {selected?.source?.name || "Nguồn chưa định danh"}
            </SheetDescription>
          </SheetHeader>
          {selected && (
            <div className="space-y-5 mt-5">
              <div className="flex justify-between items-center">
                <Sentiment post={selected} />
                {sourceLink(selected)}
              </div>
              <div className="text-xs text-muted-foreground space-y-1">
                <p>Ngày đăng: {dateText(selected.publish_date)}</p>
                <p>Ngày thu thập: {dateText(selected.created_at)}</p>
              </div>
              <section>
                <h3 className="font-semibold mb-2">Tóm tắt</h3>
                <p className="text-sm whitespace-pre-wrap">
                  {selected.summary || "Chưa có tóm tắt"}
                </p>
              </section>
              <section>
                <h3 className="font-semibold mb-2">Nội dung gốc</h3>
                <p className="text-sm whitespace-pre-wrap break-words leading-relaxed">
                  {selected.content || "Chưa có nội dung"}
                </p>
              </section>
              {selected.keywords && (
                <p className="text-xs text-muted-foreground">
                  Từ khóa: {selected.keywords}
                </p>
              )}
              <section>
                <h3 className="font-semibold mb-2">Ảnh chụp bằng chứng</h3>
                {screenshotUrl(selected.screenshot) ? (
                  <a
                    href={screenshotUrl(selected.screenshot)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <img
                      loading="lazy"
                      src={screenshotUrl(selected.screenshot)}
                      alt="Ảnh chụp bài viết"
                      className="rounded-lg border"
                    />
                  </a>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {selected.screenshot === "unavailable"
                      ? "Không chụp được ảnh (bài đã bị xóa hoặc không truy cập được)."
                      : "Chưa có ảnh chụp. Hệ thống sẽ chụp ở lượt kế tiếp."}
                  </p>
                )}
              </section>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </section>
  );
}
