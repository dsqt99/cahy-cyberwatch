"""Manual URL intake (news_queue): one queued link -> one row in `news`.

    START -> fetch --(failed)--> END
               |
             dedupe --(already in news)--> END
               |
             classify -> screenshot -> save -> END

The link was chosen by an admin, so it is saved even when the AI judges it unrelated to Hưng Yên / Thái Bình;
that judgement is kept in news.metadata.relevance.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any, TypedDict
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph

from ..db import SENTIMENTS, Repo
from ..extract import ExtractError, parse_published
from ..llm import message_text, parse_json_object

Fetcher = Callable[[str], Awaitable[dict]]
Shooter = Callable[[str, str], Awaitable[dict]]

CLASSIFY_PROMPT = (
    "Bạn là chuyên gia phân tích tin bài về an ninh trật tự (ANTT) của Công an tỉnh Hưng Yên.\n"
    "Đọc bài viết và trả về đúng JSON:\n"
    '{"relevance": true|false, "sentiment": "Tích cực|Tiêu cực|Trung lập", "summary": "...", "keywords": ["..."]}\n'
    "- relevance: true nếu bài liên quan đến tình hình an ninh trật tự tại tỉnh Hưng Yên hoặc tỉnh Thái Bình (cũ).\n"
    "- sentiment: sắc thái của bài đối với tình hình an ninh trật tự (Tiêu cực: tội phạm, vi phạm, sự cố, thông tin "
    "xấu độc; Tích cực: thành tích, kết quả đấu tranh, tuyên truyền; còn lại Trung lập).\n"
    "- summary: tóm tắt nội dung chính trong 3-5 câu, chỉ dựa vào bài viết, không bịa thêm.\n"
    "- keywords: 3-6 từ khóa ngắn (địa danh, hành vi, đối tượng)."
)


_LOGIN_WALL = " Bài {} thường cần đăng nhập mới xem được: hãy thêm trang/kênh đó vào Nguồn theo dõi để hệ thống tự thu thập."
SOCIAL_HINT = {"facebook": _LOGIN_WALL.format("Facebook"), "tiktok": _LOGIN_WALL.format("TikTok")}


def with_hint(message: str, kind: str) -> str:
    return message.rstrip(". ") + "." + SOCIAL_HINT.get(kind, "")


def platform_of(url: str) -> str:
    host = (urlparse(url).hostname or "").lower()
    if host == "fb.com" or host.endswith("facebook.com") or host.endswith("fb.watch"):
        return "facebook"
    if host.endswith("tiktok.com"):
        return "tiktok"
    return "news"


def _bare_host(url: str) -> str:
    host = (urlparse(url or "").hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def match_source(url: str, sources: list[dict]) -> str | None:
    """Source whose link is on the same site as the article, else the top-level 'Báo' group (news only)."""
    host = _bare_host(url)
    if host:
        hosts = [(src, _bare_host(src.get("link") or "")) for src in sources]
        # Exact site first: baophapluat.vn must not land on phapluatplus.baophapluat.vn
        for src, src_host in hosts:
            if src_host == host:
                return src["id"]
        for src, src_host in hosts:
            if src_host and (host.endswith("." + src_host) or src_host.endswith("." + host)):
                return src["id"]
    if platform_of(url) == "news":
        for src in sources:
            if not src.get("parent_id") and (src.get("name") or "").strip().lower() == "báo":
                return src["id"]
    return None


def normalize_analysis(data: Any) -> dict:
    data = data if isinstance(data, dict) else {}
    sentiment = str(data.get("sentiment") or "").strip()
    sentiment = next((s for s in SENTIMENTS if s.lower() == sentiment.lower()), None)
    keywords = data.get("keywords") or []
    if isinstance(keywords, str):
        keywords = [k for k in keywords.split(",")]
    relevance = data.get("relevance")
    if isinstance(relevance, str):
        relevance = relevance.strip().lower() in {"true", "có", "yes", "1"}
    return {
        "relevance": bool(relevance),
        "sentiment": sentiment,
        "summary": " ".join(str(data.get("summary") or "").split()),
        "keywords": [k for k in (" ".join(str(k).split()) for k in keywords) if k][:8],
    }


class IntakeState(TypedDict, total=False):
    queue_id: str
    url: str
    channel: str
    platform: str
    page: dict
    analysis: dict
    screenshot: str
    warnings: list[str]
    status: str  # done | duplicate | failed
    error: str
    news_id: str | None


def build_intake_graph(
    repo: Repo,
    model: BaseChatModel | None,
    fetcher: Fetcher,
    shooter: Shooter | None,
    tz: str = "Asia/Ho_Chi_Minh",
):
    async def fetch(state: IntakeState) -> dict:
        url, kind = state["url"].strip(), platform_of(state["url"])
        try:
            page = await fetcher(url)
        except ExtractError as exc:
            return {"platform": kind, "status": "failed", "error": with_hint(str(exc), kind)}
        except Exception as exc:
            return {"platform": kind, "status": "failed", "error": with_hint(f"Không tải được trang: {exc}", kind)}
        text = " ".join(str(page.get("body") or page.get("description") or "").split())
        if len(text) < 40:
            return {"platform": kind, "page": page, "status": "failed",
                    "error": with_hint("Không đọc được nội dung bài viết", kind)}
        return {"platform": kind, "page": page, "warnings": []}

    async def dedupe(state: IntakeState) -> dict:
        existing = await repo.find_news_by_link(state["url"].strip())
        if existing:
            return {"status": "duplicate", "news_id": existing, "error": "Bài viết đã có trong hệ thống."}
        return {}

    async def classify(state: IntakeState) -> dict:
        page = state["page"]
        fallback = {
            "relevance": None,
            "sentiment": None,
            "summary": (page.get("description") or page.get("body") or "")[:500],
            "keywords": [],
        }
        if model is None:
            return {"analysis": fallback, "warnings": [*state.get("warnings", []), "Chưa cấu hình mô hình AI"]}
        article = f"Tiêu đề: {page.get('title') or ''}\n\nNội dung: {(page.get('body') or page.get('description') or '')[:7000]}"
        last_error = ""
        for _ in range(2):  # one retry on malformed JSON
            try:
                msg = await model.ainvoke([SystemMessage(content=CLASSIFY_PROMPT), HumanMessage(content=article)])
                analysis = normalize_analysis(parse_json_object(message_text(msg)))
                if analysis["summary"]:
                    return {"analysis": analysis}
                last_error = "AI không trả về tóm tắt"
            except Exception as exc:
                last_error = str(exc)
        return {"analysis": fallback, "warnings": [*state.get("warnings", []), f"Phân tích AI lỗi: {last_error}"]}

    async def screenshot(state: IntakeState) -> dict:
        if shooter is None:
            return {"screenshot": "", "warnings": [*state.get("warnings", []), "Chưa cấu hình chụp ảnh (WEBHOOK_TOKEN)"]}
        try:
            shot = await shooter(state["url"].strip(), state.get("platform") or "news")
            return {"screenshot": str(shot.get("previewUrl") or "")}
        except Exception as exc:  # evidence is best-effort; the article is still worth saving
            return {"screenshot": "", "warnings": [*state.get("warnings", []), f"Không chụp được ảnh: {exc}"]}

    async def save(state: IntakeState) -> dict:
        page, analysis = state["page"], state["analysis"]
        title = page.get("title") or ""
        published = parse_published(page.get("published_time") or "", tz)
        source_id = match_source(state["url"], await repo.news_sources())
        news_id = await repo.insert_news(
            source_id=source_id,
            content=f"Tiêu đề: {title}\n\nNội dung: {page.get('body') or page.get('description') or ''}".strip(),
            link=state["url"].strip(),
            publish_date=published or datetime.now(ZoneInfo(tz)).replace(tzinfo=None, microsecond=0),
            sentiment=analysis.get("sentiment"),
            summary=analysis.get("summary") or "",
            keywords=", ".join(analysis.get("keywords") or []),
            screenshot=state.get("screenshot") or "",
            metadata={
                "intake": "news_queue",
                "queue_id": state.get("queue_id"),
                "title": title,
                "relevance": analysis.get("relevance"),
                "published_time_raw": page.get("published_time") or None,
                "publish_time_estimated": published is None,
                "platform": state.get("platform"),
                "warnings": state.get("warnings") or [],
            },
            channel=state.get("channel") or "ANTT",
        )
        return {"status": "done", "news_id": news_id}

    def after_fetch(state: IntakeState) -> str:
        return "stop" if state.get("status") == "failed" else "next"

    def after_dedupe(state: IntakeState) -> str:
        return "stop" if state.get("status") == "duplicate" else "next"

    graph = StateGraph(IntakeState)
    graph.add_node("fetch", fetch)
    graph.add_node("dedupe", dedupe)
    graph.add_node("classify", classify)
    graph.add_node("screenshot", screenshot)
    graph.add_node("save", save)
    graph.add_edge(START, "fetch")
    graph.add_conditional_edges("fetch", after_fetch, {"stop": END, "next": "dedupe"})
    graph.add_conditional_edges("dedupe", after_dedupe, {"stop": END, "next": "classify"})
    graph.add_edge("classify", "screenshot")
    graph.add_edge("screenshot", "save")
    graph.add_edge("save", END)
    return graph.compile()
