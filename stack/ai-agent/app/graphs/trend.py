"""Trend report graph: START -> collect -> write -> save -> END.

Statistics come from SQL aggregates over the whole period (not a capped sample of rows).
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TypedDict
from zoneinfo import ZoneInfo

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph

from ..db import Repo, map_channel
from ..llm import message_text

PERIOD_DAYS = {"day": 1, "week": 7, "month": 30}
PERIOD_LABEL = {"day": "ngày", "week": "tuần", "month": "tháng"}

REPORT_PROMPT = (
    "Bạn là chuyên gia phân tích thông tin không gian mạng của Công an tỉnh Hưng Yên. Viết báo cáo xu hướng chuyên "
    "nghiệp bằng tiếng Việt, định dạng Markdown rõ ràng, súc tích, không dùng emoji, chỉ dựa trên số liệu và tin bài "
    "được cung cấp (không bịa thêm). Trình bày 4 mục:\n1. Đánh giá tổng quan tình hình\n2. Chủ đề & điểm nóng đáng chú ý\n"
    "3. Phân tích sắc thái thông tin\n4. Kiến nghị công tác nắm tình hình & tham mưu xử lý."
)


class TrendState(TypedDict, total=False):
    period: str
    channel: str
    start: datetime
    end: datetime
    stats: dict
    samples: list[str]
    content: str
    report_id: str | None
    error: str


def period_window(period: str, tz: str, now: datetime | None = None) -> tuple[datetime, datetime]:
    """Naive Vietnam wall-clock window [now - N days, now] matching news.publish_date."""
    now = (now or datetime.now(ZoneInfo(tz))).replace(tzinfo=None, microsecond=0)
    return now - timedelta(days=PERIOD_DAYS.get(period, 1)), now


def fallback_report(state: TrendState) -> str:
    s = state["stats"]
    kws = ", ".join(f"{k['keyword']} ({k['count']})" for k in s.get("top_keywords", [])) or "Chưa phát sinh từ khóa mới"
    return (
        f"### Báo cáo Tổng hợp Xu hướng ({state['period'].upper()} - {state['channel']})\n\n"
        f"- **Tổng số tin bài**: {s['total']} (Tích cực: {s['positive']}, Trung lập: {s['neutral']}, Tiêu cực: {s['negative']})\n"
        f"- **Từ khóa trọng tâm**: {kws}"
    )


def build_trend_graph(repo: Repo, model: BaseChatModel | None, tz: str = "Asia/Ho_Chi_Minh"):
    async def collect(state: TrendState) -> dict:
        start, end = period_window(state["period"], tz)
        filters = {
            "channel": state["channel"],
            "date_from": start.strftime("%Y-%m-%dT%H:%M:%S"),
            "date_to": end.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        by_sentiment = await repo.news_stats(group_by="sentiment", **filters)
        by_source = await repo.news_stats(group_by="source", **filters)
        keywords = await repo.top_keywords(limit=12, **filters)
        counts = {g["key"]: g["count"] for g in by_sentiment["groups"]}
        stats = {
            "total": by_sentiment["total"],
            "positive": counts.get("Tích cực", 0),
            "negative": counts.get("Tiêu cực", 0),
            "neutral": by_sentiment["total"] - counts.get("Tích cực", 0) - counts.get("Tiêu cực", 0),
            "top_keywords": keywords,
            "top_sources": by_source["groups"][:8],
        }
        negative = await repo.search_news(sentiment="Tiêu cực", limit=12, **filters)
        others = await repo.search_news(limit=8, **filters)
        seen, samples = set(), []
        for r in [*negative, *others]:
            if r["id"] in seen or not r.get("summary"):
                continue
            seen.add(r["id"])
            samples.append(f"[{r.get('sentiment') or 'Trung lập'}] {r.get('source') or ''}: {r['summary']}")
        return {"start": start, "end": end, "stats": stats, "samples": samples[:18]}

    async def write(state: TrendState) -> dict:
        if model is None:
            return {"content": fallback_report(state)}
        s = state["stats"]
        facts = (
            f"Kỳ báo cáo {PERIOD_LABEL.get(state['period'], state['period'])} "
            f"({state['start']:%d/%m/%Y %H:%M} → {state['end']:%d/%m/%Y %H:%M}), kênh {state['channel']}.\n"
            f"Tổng {s['total']} bài (Tích cực: {s['positive']}, Tiêu cực: {s['negative']}, Trung lập/chưa phân loại: {s['neutral']}).\n"
            "Từ khóa nổi bật: " + (", ".join(f"{k['keyword']} ({k['count']})" for k in s["top_keywords"]) or "Không có") + "\n"
            "Nguồn đăng nhiều nhất: " + (", ".join(f"{g['key']} ({g['count']})" for g in s["top_sources"]) or "Không có") + "\n\n"
            "Tóm tắt tin bài tiêu biểu:\n" + ("\n".join(f"{i + 1}. {t}" for i, t in enumerate(state["samples"])) or "Không phát sinh bài viết mới.")
        )
        try:
            msg = await model.ainvoke([SystemMessage(content=REPORT_PROMPT), HumanMessage(content=facts)])
            text = message_text(msg)
            return {"content": text or fallback_report(state)}
        except Exception as exc:
            return {"content": fallback_report(state), "error": f"write: {exc}"}

    async def save(state: TrendState) -> dict:
        title = f"Báo cáo xu hướng {PERIOD_LABEL.get(state['period'], state['period'])} {state['end']:%d/%m/%Y} - {state['channel']}"
        report_id = await repo.insert_trend_report(
            period=state["period"],
            start=state["start"],
            end=state["end"],
            channel=state["channel"],
            title=title,
            content=state["content"],
            stats=state["stats"],
        )
        return {"report_id": report_id}

    graph = StateGraph(TrendState)
    graph.add_node("collect", collect)
    graph.add_node("write", write)
    graph.add_node("save", save)
    graph.add_edge(START, "collect")
    graph.add_edge("collect", "write")
    graph.add_edge("write", "save")
    graph.add_edge("save", END)
    return graph.compile()


def normalize_trend_input(period: str | None, channel: str | None) -> tuple[str, str]:
    p = period if period in PERIOD_DAYS else "day"
    return p, map_channel(channel) or "ANTT"
