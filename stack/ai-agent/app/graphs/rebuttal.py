"""Rebuttal writer graphs.

rebuttal graph:   START -> analyze -> draft -> check --(ok)--> END
                                        ^-------(invalid, retry)
daily graph:      START -> collect -> write -> save -> END
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, TypedDict
from zoneinfo import ZoneInfo

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph

from ..db import Repo
from ..llm import message_text, parse_json_object

ANGLES = [
    "Pháp lý & sự thật khách quan",
    "Cảnh báo người dân & nhận diện thủ đoạn",
    "Bình luận chính luận sắc bén",
]

ANALYZE_PROMPT = (
    "Bạn là chuyên gia phân tích thông tin trên không gian mạng của Công an tỉnh Hưng Yên. "
    "Đọc nội dung được cung cấp và chỉ ra: các luận điệu chính, điểm sai lệch/xuyên tạc hoặc thiếu kiểm chứng, "
    "đối tượng bị nhắm tới và mức độ nguy hại. Chỉ dựa trên nội dung được cung cấp, không bịa thêm sự kiện. "
    'Trả về đúng JSON: {"claims": ["..."], "distortions": ["..."], "audience": "...", "risk": "thấp|trung bình|cao"}'
)

DRAFT_PROMPT = (
    "Bạn là chuyên gia truyền thông định hướng dư luận và đấu tranh phản bác quan điểm sai trái, thông tin xấu độc "
    "trên không gian mạng. Viết 3 phương án bài phản bác bằng tiếng Việt, lập luận chặt chẽ, đúng pháp luật Việt Nam, "
    "giọng văn điềm tĩnh, không xúc phạm cá nhân, không bịa số liệu, tên người hay điều luật cụ thể nếu không chắc chắn. "
    "Mỗi phương án 150-300 chữ, theo đúng 3 góc độ: 1) " + ANGLES[0] + "; 2) " + ANGLES[1] + "; 3) " + ANGLES[2] + ". "
    'Trả về đúng JSON: {"rebuttals": [{"title": "...", "content": "..."}, {"title": "...", "content": "..."}, '
    '{"title": "...", "content": "..."}]}'
)


def fallback_rebuttals(source_text: str) -> list[dict]:
    """Deterministic drafts when no model is reachable (same texts the n8n workflow used)."""
    excerpt = " ".join(source_text.split())[:180]
    return [
        {
            "title": "Phương án 1: Làm rõ sự thật khách quan và căn cứ pháp lý",
            "content": f'Qua rà soát thông tin lan truyền với nội dung: "{excerpt}...", cơ quan chức năng khẳng định cần '
            "tiếp cận thông tin từ nguồn chính thống, đối chiếu quy định pháp luật hiện hành và không chia sẻ thông tin chưa kiểm chứng.",
        },
        {
            "title": "Phương án 2: Cảnh báo nhận diện thông tin sai lệch trên không gian mạng",
            "content": "Người dùng mạng xã hội cần nâng cao cảnh giác trước các nội dung cắt ghép, suy diễn thiếu kiểm chứng gây "
            "hoang mang dư luận, chủ động theo dõi cổng thông tin điện tử chính thức của cơ quan chức năng.",
        },
        {
            "title": "Phương án 3: Định hướng dư luận và khuyến nghị cộng đồng",
            "content": "Mọi hành vi đăng tải, tán phát thông tin sai sự thật xâm phạm quyền và lợi ích hợp pháp của tổ chức, "
            "cá nhân đều bị xử lý nghiêm theo quy định của Luật An ninh mạng.",
        },
    ]


def valid_rebuttals(items: Any) -> list[dict]:
    out = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        title, content = str(item.get("title") or "").strip(), str(item.get("content") or "").strip()
        if len(content) >= 80:
            out.append({"title": title or f"Phương án {len(out) + 1}", "content": content})
    return out[:3]


class RebuttalState(TypedDict, total=False):
    source_text: str
    analysis: dict
    rebuttals: list[dict]
    attempts: int
    error: str


def build_rebuttal_graph(model: BaseChatModel, max_attempts: int = 2):
    async def analyze(state: RebuttalState) -> dict:
        try:
            msg = await model.ainvoke(
                [SystemMessage(content=ANALYZE_PROMPT), HumanMessage(content=state["source_text"][:6000])]
            )
            return {"analysis": parse_json_object(message_text(msg))}
        except Exception as exc:  # analysis is a hint; drafting still works without it
            return {"analysis": {}, "error": f"analyze: {exc}"}

    async def draft(state: RebuttalState) -> dict:
        analysis = state.get("analysis") or {}
        hint = ""
        if analysis:
            hint = (
                "\n\nPhân tích sơ bộ:\n- Luận điệu: " + "; ".join(map(str, analysis.get("claims") or [])) +
                "\n- Điểm sai lệch: " + "; ".join(map(str, analysis.get("distortions") or [])) +
                f"\n- Đối tượng nhắm tới: {analysis.get('audience', '')}\n- Mức độ nguy hại: {analysis.get('risk', '')}"
            )
        retry = ""
        if state.get("attempts"):
            retry = "\n\nLần trước trả về sai định dạng hoặc thiếu nội dung. Bắt buộc trả về đúng JSON với đủ 3 phương án."
        msg = await model.ainvoke(
            [
                SystemMessage(content=DRAFT_PROMPT),
                HumanMessage(
                    content=f"Nội dung cần đấu tranh phản bác / định hướng thông tin:\n\n{state['source_text'][:6000]}{hint}{retry}"
                ),
            ]
        )
        attempts = state.get("attempts", 0) + 1
        try:
            items = valid_rebuttals(parse_json_object(message_text(msg)).get("rebuttals"))
        except ValueError as exc:
            return {"rebuttals": [], "attempts": attempts, "error": f"draft: {exc}"}
        return {"rebuttals": items, "attempts": attempts}

    def check(state: RebuttalState) -> str:
        if len(state.get("rebuttals") or []) == 3:
            return "ok"
        return "retry" if state.get("attempts", 0) < max_attempts else "give_up"

    def give_up(state: RebuttalState) -> dict:
        # Keep whatever valid drafts came back, fill the rest from the templates
        got = state.get("rebuttals") or []
        return {"rebuttals": got + fallback_rebuttals(state["source_text"])[len(got) :]}

    graph = StateGraph(RebuttalState)
    graph.add_node("analyze", analyze)
    graph.add_node("draft", draft)
    graph.add_node("give_up", give_up)
    graph.add_edge(START, "analyze")
    graph.add_edge("analyze", "draft")
    graph.add_conditional_edges("draft", check, {"ok": END, "retry": "draft", "give_up": "give_up"})
    graph.add_edge("give_up", END)
    return graph.compile()


# ---------------------------------------------------------------- daily rebuttal

DAILY_PROMPT = (
    "Biên soạn 1 bài viết chính luận định hướng dư luận, phản bác thông tin tiêu cực/sai lệch trên không gian mạng "
    "bằng tiếng Việt, dựa trên các tin dưới đây. Lập luận chặt chẽ, đúng pháp luật, không bịa số liệu, 300-500 chữ. "
    'Trả về đúng JSON: {"title": "...", "content": "..."}'
)


class DailyState(TypedDict, total=False):
    summaries: list[str]
    title: str
    content: str
    id: str | None
    error: str


def build_daily_graph(repo: Repo, model: BaseChatModel | None, tz: str = "Asia/Ho_Chi_Minh"):
    async def collect(state: DailyState) -> dict:
        since = (datetime.now(ZoneInfo(tz)) - timedelta(days=2)).strftime("%Y-%m-%d")
        rows = await repo.search_news(sentiment="Tiêu cực", date_from=since, channel="all", limit=5)
        if not rows:
            rows = await repo.search_news(channel="all", limit=3)
        summaries = [r.get("summary") or (r.get("content") or "")[:600] for r in rows]
        return {"summaries": [s for s in summaries if s]}

    async def write(state: DailyState) -> dict:
        today = datetime.now(ZoneInfo(tz)).strftime("%d/%m/%Y")
        title = f"Bản tin định hướng thông tin ngày {today}"
        content = (
            "Cơ quan chức năng khuyến cáo người dân tiếp nhận thông tin chính thống, cảnh giác trước các luận điệu "
            "xuyên tạc, chưa kiểm chứng trên không gian mạng."
        )
        if model is None or not state.get("summaries"):
            return {"title": title, "content": content}
        try:
            msg = await model.ainvoke(
                [SystemMessage(content=DAILY_PROMPT), HumanMessage(content="\n\n".join(state["summaries"]))]
            )
            data = parse_json_object(message_text(msg))
            return {"title": str(data.get("title") or title), "content": str(data.get("content") or content)}
        except Exception as exc:
            return {"title": title, "content": content, "error": f"write: {exc}"}

    async def save(state: DailyState) -> dict:
        return {"id": await repo.insert_rebuttal(state["title"], state["content"], "draft")}

    graph = StateGraph(DailyState)
    graph.add_node("collect", collect)
    graph.add_node("write", write)
    graph.add_node("save", save)
    graph.add_edge(START, "collect")
    graph.add_edge("collect", "write")
    graph.add_edge("write", "save")
    graph.add_edge("save", END)
    return graph.compile()
