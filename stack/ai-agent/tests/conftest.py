from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult


class ScriptedModel(BaseChatModel):
    """Returns the scripted AIMessages in order; records every prompt it was given."""

    replies: list[AIMessage]
    calls: list[list[BaseMessage]] = []

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: Sequence[Any], **kwargs: Any):  # tools are ignored: replies are scripted
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs) -> ChatResult:
        self.calls.append(list(messages))
        reply = self.replies.pop(0) if self.replies else AIMessage(content="(hết kịch bản)")
        return ChatResult(generations=[ChatGeneration(message=reply)])


ROWS = [
    {
        "id": "a1",
        "publish_date": datetime(2026, 12, 1, 9, 5),
        "channel": "ANTT",
        "link": "https://www.facebook.com/beathungha/posts/1",
        "summary": "Thanh niên mất tích sau ngày cưới tại Hưng Hà.",
        "keywords": "mất tích, Hưng Hà",
        "content": "HƯNG HÀ: MỚI LẤY VỢ HÔM QUA HÔM NAY MẤT TÍCH",
        "metadata": {"reactions": 514, "comments": 91},
        "source": "BEAT HƯNG HÀ",
        "sentiment": "Tiêu cực",
    }
]


class FakeRepo:
    def __init__(self) -> None:
        self.search_calls: list[dict] = []
        self.rebuttals: list[tuple] = []
        self.reports: list[dict] = []
        self.existing_links: set[str] = set()
        self.inserted: list[dict] = []

    async def search_news(self, **kw):
        self.search_calls.append(kw)
        return ROWS if kw.get("sentiment") in (None, "", "Tiêu cực") else []

    async def news_stats(self, *, group_by="sentiment", **kw):
        if group_by == "source":
            return {"total": 3, "group_by": group_by, "groups": [{"key": "BEAT HƯNG HÀ", "count": 2}]}
        return {"total": 3, "group_by": group_by, "groups": [{"key": "Tiêu cực", "count": 2}, {"key": "Trung lập", "count": 1}]}

    async def top_keywords(self, **kw):
        return [{"keyword": "Hưng Hà", "count": 2}]

    async def get_article(self, article_id):
        return ROWS[0] if article_id == "a1" else None

    async def latest_trend_report(self, channel, period=None):
        return None

    async def insert_rebuttal(self, title, content, status="draft"):
        self.rebuttals.append((title, content, status))
        return "reb-1"

    async def insert_trend_report(self, **kw):
        self.reports.append(kw)
        return "rep-1"

    # news_queue intake (existing_links / inserted are set in __init__)

    async def find_news_by_link(self, url):
        return "old-1" if url.rstrip("/") in self.existing_links else None

    async def news_sources(self):
        return [
            {"id": "src-bao", "name": "Báo", "link": "", "parent_id": None},
            {"id": "src-laodong", "name": "Lao Động - Pháp luật", "link": "https://laodong.vn/sitemap/phapluat.xml",
             "parent_id": "src-bao"},
        ]

    async def insert_news(self, **kw):
        self.inserted.append(kw)
        return "news-1"

    async def list_sources(self, *, search=None, platform=None, limit=30):
        rows = [
            {
                "id": "src-fb-1",
                "name": "BEAT HƯNG HÀ",
                "link": "https://www.facebook.com/beathungha",
                "source_type": "Facebook",
                "platform": "Facebook",
                "article_count": 12,
            },
            {
                "id": "src-bao-1",
                "name": "Báo Hưng Yên",
                "link": "https://baohungyen.vn",
                "source_type": "Báo điện tử",
                "platform": "Báo điện tử",
                "article_count": 8,
            },
        ]
        if search:
            rows = [r for r in rows if search.lower() in r["name"].lower() or search.lower() in r["link"].lower()]
        if platform == "facebook":
            rows = [r for r in rows if r["platform"] == "Facebook"]
        return rows[:limit]

    async def search_rebuttals(self, *, query="", status=None, limit=10):
        rows = [
            {
                "id": "reb-10",
                "title": "Làm rõ thông tin thất thiệt trên mạng xã hội",
                "content": "Cơ quan chức năng đã xác minh và xử lý theo quy định.",
                "status": "approved",
                "post_url": "https://congan.hungyen.gov.vn/bai-1",
                "created_at": datetime(2026, 12, 1, 14, 0),
            }
        ]
        if status:
            rows = [r for r in rows if r["status"] == status]
        if query:
            rows = [r for r in rows if query.lower() in (r["title"] + " " + r["content"]).lower()]
        return rows[:limit]
