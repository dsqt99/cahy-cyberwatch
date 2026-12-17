"""Tools the analyst agent may call. Each returns compact text so the context stays small."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from langchain_core.tools import BaseTool, tool

from .db import Repo


def _fmt_date(value) -> str:
    if isinstance(value, datetime):
        return value.strftime("%d/%m/%Y %H:%M")
    return str(value or "")[:16]


def _clip(text: str | None, n: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[: n - 1] + "…"


def engagement_text(meta) -> str:
    if not isinstance(meta, dict):
        return ""
    parts = [
        f"{meta[k]} {label}"
        for k, label in (("reactions", "cảm xúc"), ("comments", "bình luận"), ("shares", "chia sẻ"), ("views", "lượt xem"))
        if isinstance(meta.get(k), int | float)
    ]
    return ", ".join(parts)


def format_article_row(i: int, row: dict) -> str:
    engagement = engagement_text(row.get("metadata"))
    return (
        f"{i}. [id {row['id']}] {_fmt_date(row.get('publish_date'))} | {row.get('sentiment') or 'Chưa phân loại'} | "
        f"{row.get('platform') or ''} | Nguồn: {row.get('source') or 'N/A'} | Kênh: {row.get('channel') or ''}\n"
        f"   Tóm tắt: {_clip(row.get('summary') or row.get('content'), 280)}\n"
        f"   Từ khóa: {_clip(row.get('keywords'), 120)} | Tương tác: {engagement or 'không có số liệu'} | "
        f"Link: {row.get('link') or ''}"
    )


def describe_filters(**f) -> str:
    """Echo the applied filters so the model reports the real period instead of guessing dates."""
    parts = []
    if f.get("date_from") or f.get("date_to"):
        parts.append(f"thời gian {f.get('date_from') or '…'} → {f.get('date_to') or 'nay'}")
    for key, label in (
        ("channel", "kênh"),
        ("platform", "nền tảng"),
        ("sentiment", "sắc thái"),
        ("source", "nguồn"),
        ("query", "từ khóa"),
    ):
        if f.get(key):
            parts.append(f"{label} {f[key]}")
    return "Bộ lọc đã áp dụng: " + ("; ".join(parts) if parts else "không có (toàn bộ dữ liệu)")


def _delta(now: int, before: int) -> str:
    diff = now - before
    pct = f", {diff / before * 100:+.0f}%" if before else ""
    return f"{diff:+d}{pct}"


def format_stats(stats: dict, group_by: str, compare: dict | None = None, compare_label: str = "") -> list[str]:
    """Counts per group; with `compare`, each line also shows the comparison period and the change."""
    if compare is None:
        lines = [f"Tổng số bài: {stats['total']} (nhóm theo {group_by})"]
        return lines + [f"- {g['key']}: {g['count']}" for g in stats["groups"]]
    total_line = (
        f"Tổng số bài: {stats['total']} | {compare_label}: {compare['total']} | thay đổi {_delta(stats['total'], compare['total'])}"
    )
    if group_by in {"day", "month"}:  # different dates in each period: list them separately
        return [
            total_line,
            f"Kỳ này theo {group_by}:",
            *(f"- {g['key']}: {g['count']}" for g in stats["groups"]),
            f"Kỳ so sánh theo {group_by}:",
            *(f"- {g['key']}: {g['count']}" for g in compare["groups"]),
        ]
    before = {g["key"]: g["count"] for g in compare["groups"]}
    lines = [total_line, f"Nhóm theo {group_by} (kỳ này | kỳ so sánh | thay đổi):"]
    keys = [g["key"] for g in stats["groups"]] + [k for k in before if k not in {g["key"] for g in stats["groups"]}]
    now = {g["key"]: g["count"] for g in stats["groups"]}
    for key in keys:
        lines.append(f"- {key}: {now.get(key, 0)} | {before.get(key, 0)} | {_delta(now.get(key, 0), before.get(key, 0))}")
    return lines


def make_tools(repo: Repo, default_channel: str) -> list[BaseTool]:
    """Tools bound to the channel the user is looking at; the model may pass channel='all' to widen."""

    @tool
    async def search_news(
        query: str = "",
        sentiment: Literal["Tích cực", "Trung lập", "Tiêu cực", ""] = "",
        source: str = "",
        date_from: str = "",
        date_to: str = "",
        channel: Literal["ANTT", "PhanDong", "all", ""] = "",
        platform: Literal["facebook", "tiktok", "bao", ""] = "",
        order_by: Literal["newest", "oldest", "engagement"] = "newest",
        limit: int = 10,
    ) -> str:
        """Tìm bài viết/bài đăng đã thu thập (báo điện tử, Facebook, TikTok) trong CSDL.

        query: từ khóa (cách nhau bởi dấu cách, mọi từ đều phải xuất hiện). sentiment: lọc sắc thái.
        source: một phần tên nguồn (vd 'Beat Hưng Hà', 'Dân Trí'). date_from/date_to: YYYY-MM-DD theo giờ VN.
        channel: ANTT (an ninh trật tự), PhanDong (phản động) hoặc all.
        platform: facebook, tiktok hoặc bao (báo điện tử); để trống = mọi nền tảng.
        order_by: newest (mới nhất), oldest, engagement (nhiều cảm xúc+bình luận+chia sẻ nhất; chỉ bài mạng xã hội có số liệu).
        limit: tối đa 30.
        """
        filters = dict(
            query=query,
            sentiment=sentiment or None,
            source=source or None,
            date_from=date_from or None,
            date_to=date_to or None,
            channel=channel or default_channel,
            platform=platform or None,
        )
        rows = await repo.search_news(order_by=order_by, limit=limit, **filters)
        header = f"{describe_filters(**filters)}; sắp xếp: {order_by}"
        if not rows:
            return f"{header}\nKhông tìm thấy bài viết phù hợp."
        return header + "\n" + "\n".join(format_article_row(i + 1, r) for i, r in enumerate(rows))

    @tool
    async def news_stats(
        group_by: Literal["sentiment", "source", "day", "month", "channel", "platform"] = "sentiment",
        query: str = "",
        sentiment: Literal["Tích cực", "Trung lập", "Tiêu cực", ""] = "",
        source: str = "",
        date_from: str = "",
        date_to: str = "",
        channel: Literal["ANTT", "PhanDong", "all", ""] = "",
        platform: Literal["facebook", "tiktok", "bao", ""] = "",
        compare_from: str = "",
        compare_to: str = "",
    ) -> str:
        """Đếm số bài viết theo nhóm, kèm từ khóa nổi bật; có thể so sánh với một kỳ khác trong cùng một lần gọi.

        group_by: sentiment, source (40 nguồn nhiều bài nhất), day / month (diễn biến theo thời gian, tối đa 40 mốc gần nhất,
        cũ → mới; dùng month cho kỳ dài như cả năm), channel, platform (Báo điện tử / Facebook / TikTok).
        date_from/date_to: YYYY-MM-DD theo giờ VN. platform: facebook, tiktok hoặc bao để chỉ đếm một nền tảng.
        compare_from/compare_to: kỳ so sánh (vd tháng trước) với cùng bộ lọc; kết quả có cột kỳ so sánh và mức thay đổi.
        """
        filters = dict(
            query=query,
            sentiment=sentiment or None,
            source=source or None,
            date_from=date_from or None,
            date_to=date_to or None,
            channel=channel or default_channel,
            platform=platform or None,
        )
        stats = await repo.news_stats(group_by=group_by, **filters)
        keywords = await repo.top_keywords(limit=10, **filters)
        compare = None
        compare_label = ""
        if compare_from or compare_to:
            cmp_filters = {**filters, "date_from": compare_from or None, "date_to": compare_to or None}
            compare = await repo.news_stats(group_by=group_by, **cmp_filters)
            compare_label = f"kỳ so sánh {compare_from or '…'} → {compare_to or 'nay'}"
        lines = [describe_filters(**filters), *format_stats(stats, group_by, compare, compare_label)]
        if keywords:
            lines.append("Từ khóa nổi bật (kỳ này): " + ", ".join(f"{k['keyword']} ({k['count']})" for k in keywords))
        return "\n".join(lines)

    @tool
    async def get_article(article_id: str) -> str:
        """Xem toàn văn một bài theo id (lấy từ kết quả search_news), kèm số tương tác nếu có."""
        row = await repo.get_article(article_id.strip())
        if not row:
            return "Không có bài viết với id này."
        return f"{format_article_row(1, row)}\nNội dung: {_clip(row.get('content'), 3000)}"

    @tool
    async def latest_trend_report(
        period: Literal["day", "week", "month", ""] = "",
        channel: Literal["ANTT", "PhanDong", "all", ""] = "",
    ) -> str:
        """Đọc báo cáo xu hướng gần nhất (ngày/tuần/tháng) đã được hệ thống tổng hợp."""
        rep = await repo.latest_trend_report(channel or default_channel, period or None)
        if not rep:
            return "Chưa có báo cáo xu hướng."
        return (
            f"Báo cáo {rep['period']} ({_fmt_date(rep['period_start'])} → {_fmt_date(rep['period_end'])}, kênh {rep['channel']}):\n"
            f"{_clip(rep['content'], 2500)}"
        )

    @tool
    async def list_sources(
        search: str = "",
        platform: Literal["facebook", "tiktok", "bao", ""] = "",
        limit: int = 30,
    ) -> str:
        """Liệt kê danh sách các nguồn tin/kênh/trang đang theo dõi cùng loại nguồn và số bài đã thu thập.

        search: lọc theo một phần tên hoặc đường dẫn nguồn (để trống = tất cả).
        platform: facebook, tiktok hoặc bao (báo điện tử); để trống = mọi nền tảng.
        limit: tối đa 50.
        """
        rows = await repo.list_sources(search=search or None, platform=platform or None, limit=limit)
        if not rows:
            return "Không tìm thấy nguồn theo dõi phù hợp."
        lines = [f"Tìm thấy {len(rows)} nguồn theo dõi:"]
        for i, r in enumerate(rows, start=1):
            lines.append(
                f"{i}. {r['name']} | {r.get('platform') or ''} ({r.get('source_type') or 'Khác'}) | "
                f"{r.get('article_count', 0)} bài | {r.get('link') or 'N/A'}"
            )
        return "\n".join(lines)

    @tool
    async def search_rebuttals(
        query: str = "",
        status: Literal["draft", "approved", "published", ""] = "",
        limit: int = 10,
    ) -> str:
        """Tìm kiếm các bài viết phản bác / định hướng dư luận đã soạn thảo trong CSDL.

        query: từ khóa trong tiêu đề hoặc nội dung.
        status: draft (nháp), approved (đã duyệt), published (đã đăng), hoặc để trống = tất cả.
        limit: tối đa 30.
        """
        rows = await repo.search_rebuttals(query=query, status=status or None, limit=limit)
        if not rows:
            return "Chưa có bài phản bác phù hợp."
        lines = [f"Tìm thấy {len(rows)} bài phản bác:"]
        for i, r in enumerate(rows, start=1):
            lines.append(
                f"{i}. [{r.get('status') or 'draft'}] {_fmt_date(r.get('created_at'))} | {r.get('title') or 'Không tiêu đề'}\n"
                f"   Nội dung: {_clip(r.get('content'), 280)}"
                + (f"\n   Link đăng: {r['post_url']}" if r.get("post_url") else "")
            )
        return "\n".join(lines)

    return [search_news, news_stats, get_article, latest_trend_report, list_sources, search_rebuttals]
