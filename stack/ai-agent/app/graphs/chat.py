"""Analyst chat: a tool-calling agent over the CyberWatch database.

    START -> agent --(tool calls?)--> tools -> agent ... -> END
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.tools import BaseTool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from ..llm import message_text

CHANNEL_LABEL = {"ANTT": "An ninh trật tự (ANTT)", "PhanDong": "Phản động", "all": "tất cả kênh"}


def system_prompt(channel: str, tz: str = "Asia/Ho_Chi_Minh", now: datetime | None = None) -> str:
    now = now or datetime.now(ZoneInfo(tz))
    weekday = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ Nhật"][now.weekday()]
    day = now.date()
    iso = lambda d: d.isoformat()  # noqa: E731
    month_start = day.replace(day=1)
    last_month_end = month_start - timedelta(days=1)
    quarter_start = day.replace(month=(day.month - 1) // 3 * 3 + 1, day=1)
    ranges = {
        "hôm nay": (day, day),
        "hôm qua": (day - timedelta(days=1), day - timedelta(days=1)),
        "tuần này (từ Thứ Hai)": (day - timedelta(days=day.weekday()), day),
        "7 ngày qua": (day - timedelta(days=6), day),
        "tháng này": (month_start, day),
        "tháng trước": (last_month_end.replace(day=1), last_month_end),
        "30 ngày qua": (day - timedelta(days=29), day),
        "quý này": (quarter_start, day),
        "năm nay": (date(day.year, 1, 1), day),
        "năm ngoái": (date(day.year - 1, 1, 1), date(day.year - 1, 12, 31)),
    }
    range_lines = "\n".join(f"  · {name}: date_from={iso(a)}, date_to={iso(b)}" for name, (a, b) in ranges.items())
    return (
        "Bạn là Trợ lý Phân tích Không gian mạng CAHY CyberWatch của Công an tỉnh Hưng Yên.\n"
        f"Hôm nay là {weekday} {now.strftime('%d/%m/%Y %H:%M')} (giờ Việt Nam, ngày ISO {now.strftime('%Y-%m-%d')}). "
        f"Kênh dữ liệu người dùng đang xem: {CHANNEL_LABEL.get(channel, channel)} (mã '{channel}').\n\n"
        "Nguyên tắc:\n"
        "- Mọi số liệu, sự việc, nguồn tin phải lấy từ công cụ (search_news, news_stats, get_article, "
        "latest_trend_report, list_sources, search_rebuttals). Không bịa số liệu hay bài viết. Công cụ không trả kết quả thì nói rõ là không có dữ liệu.\n"
        "- Câu hỏi có mốc thời gian thì BẮT BUỘC truyền date_from/date_to (YYYY-MM-DD). Các mốc đã tính sẵn:\n"
        f"{range_lines}\n"
        "  Năm/tháng cụ thể (vd 'năm 2025', 'tháng 3') thì lấy trọn kỳ đó (2025-01-01 → 2025-12-31).\n"
        "  Câu hỏi không nêu thời gian thì không lọc theo ngày và nói rõ là số liệu toàn bộ.\n"
        "- Câu hỏi đếm/xu hướng dùng news_stats; câu hỏi về sự việc cụ thể dùng search_news rồi get_article nếu cần chi tiết; "
        "câu hỏi về danh sách nguồn theo dõi dùng list_sources; câu hỏi về bài phản bác/định hướng dùng search_rebuttals.\n"
        "- Gọi các công cụ độc lập với nhau trong CÙNG MỘT lượt (nhiều lệnh gọi song song), tối đa 3 lượt gọi công cụ "
        "cho mỗi câu hỏi; đủ dữ liệu thì trả lời ngay.\n"
        "- Câu hỏi tổng quan 'tình hình … thế nào' trong một kỳ, gọi song song trong một lượt: news_stats theo sentiment, "
        "news_stats theo month (kỳ dài hơn 2 tháng) hoặc day (kỳ ngắn), và search_news sentiment='Tiêu cực' "
        "order_by='engagement' để nêu vụ việc tiêu biểu; cùng date_from/date_to.\n"
        "- So sánh hai kỳ (vd tháng này với tháng trước): MỘT lần news_stats với date_from/date_to là kỳ này và "
        "compare_from/compare_to là kỳ kia; không tự trừ số giữa hai lần gọi.\n"
        "- Câu hỏi theo nền tảng (báo chí / Facebook / TikTok): dùng platform='bao'|'facebook'|'tiktok' để lọc, "
        "hoặc news_stats group_by='platform' để so sánh các nền tảng.\n"
        "- Số bài là số tin hệ thống thu thập được, phụ thuộc số nguồn đang theo dõi và lịch quét. Khi số bài tăng/giảm, "
        "nói rõ đó là lượng tin thu thập, không kết luận tình hình ANTT tốt lên hay xấu đi chỉ từ số bài.\n"
        "- Nói 'N vụ việc' thì phải liệt kê đúng N mục.\n"
        "- Khi nêu một bài viết: ghi nguồn, thời gian đăng, sắc thái và đường link gốc.\n"
        "- Nêu khoảng thời gian đúng như dòng 'Bộ lọc đã áp dụng' mà công cụ trả về, không tự suy ra ngày/năm.\n"
        "- Chỉ nói 'nhiều tương tác nhất' khi đã tìm với order_by='engagement' và kết quả có số liệu tương tác.\n"
        "- Trả lời bằng tiếng Việt, ngắn gọn, chuyên nghiệp, định dạng Markdown (gạch đầu dòng, bảng khi so sánh)."
    )


MAX_TOOL_ROUNDS = 4
ANSWER_NOW = (
    "Đã đủ lượt tra cứu. Trả lời câu hỏi ngay bằng các kết quả công cụ đã có ở trên, không gọi thêm công cụ; "
    "phần nào chưa có dữ liệu thì nói rõ."
)


def tool_rounds_since_question(messages: list[BaseMessage]) -> int:
    """Number of agent turns that called tools after the latest user question."""
    rounds = 0
    for msg in reversed(messages):
        if isinstance(msg, HumanMessage):
            break
        if isinstance(msg, AIMessage) and msg.tool_calls:
            rounds += 1
    return rounds


def looked_up_since_question(messages: list[BaseMessage]) -> bool:
    """True once a tool result exists after the latest user question."""
    for msg in reversed(messages):
        if isinstance(msg, ToolMessage):
            return True
        if isinstance(msg, HumanMessage):
            return False
    return False


def build_chat_graph(model: BaseChatModel, tools: list[BaseTool], max_tool_rounds: int = MAX_TOOL_ROUNDS):
    # Qwen sometimes answers "from memory" (made-up counts, placeholder links) instead of querying.
    # Force one database lookup per question; afterwards the model decides freely, and after
    # max_tool_rounds it must answer with what it has (instead of looping into the recursion limit).
    must_lookup = model.bind_tools(tools, tool_choice="required")
    free = model.bind_tools(tools)
    no_tools = model.bind_tools(tools, tool_choice="none")

    async def agent(state: MessagesState) -> dict:
        messages = state["messages"]
        if tool_rounds_since_question(messages) >= max_tool_rounds:
            # The nudge goes to the model only; it is not kept in the conversation state
            reply = await no_tools.ainvoke([*messages, HumanMessage(content=ANSWER_NOW)])
            if reply.tool_calls:  # endpoint ignored tool_choice="none": drop the calls, keep the text
                reply = AIMessage(content=reply.content)
            return {"messages": [reply]}
        runnable = free if looked_up_since_question(messages) else must_lookup
        return {"messages": [await runnable.ainvoke(messages)]}

    graph = StateGraph(MessagesState)
    graph.add_node("agent", agent)
    graph.add_node("tools", ToolNode(tools, handle_tool_errors=True))
    graph.add_edge(START, "agent")
    graph.add_conditional_edges("agent", tools_condition)
    graph.add_edge("tools", "agent")
    return graph.compile()


def history_messages(rows: list[dict]) -> list[BaseMessage]:
    out: list[BaseMessage] = []
    for row in rows:
        content = str(row.get("content") or "")
        if not content:
            continue
        out.append(AIMessage(content=content) if row.get("role") == "assistant" else HumanMessage(content=content))
    return out


@dataclass
class ChatEvent:
    kind: str  # "token" | "tool" | "final"
    text: str = ""


async def run_chat(
    graph,
    messages: list[BaseMessage],
    recursion_limit: int = 20,
    callbacks: list[Any] | None = None,
) -> AsyncIterator[ChatEvent]:
    """Stream tokens of the agent's answer, announce tool calls, and finish with the final answer text."""
    final = ""
    streamed = False
    config: dict[str, Any] = {"recursion_limit": recursion_limit, "run_name": "cahy-analyst-agent"}
    if callbacks:
        config["callbacks"] = callbacks
    async for mode, payload in graph.astream(
        {"messages": messages}, stream_mode=["messages", "updates"], config=config
    ):
        if mode == "messages":
            chunk, meta = payload
            if meta.get("langgraph_node") == "agent" and isinstance(chunk, AIMessageChunk):
                text = chunk.content if isinstance(chunk.content, str) else message_text(chunk)
                if text and not chunk.tool_call_chunks:
                    streamed = True
                    yield ChatEvent("token", text)
        elif mode == "updates":
            for node, update in (payload or {}).items():
                if node != "agent" or not update:
                    continue
                msg = update["messages"][-1]
                if getattr(msg, "tool_calls", None):
                    for call in msg.tool_calls:
                        yield ChatEvent("tool", call["name"])
                else:
                    final = message_text(msg)
    if not streamed and final:
        yield ChatEvent("token", final)
    yield ChatEvent("final", final)


def chat_messages(channel: str, history: list[dict], question: str, tz: str) -> list[BaseMessage]:
    return [SystemMessage(content=system_prompt(channel, tz)), *history_messages(history), HumanMessage(content=question)]


__all__ = ["END", "ChatEvent", "build_chat_graph", "chat_messages", "run_chat", "system_prompt"]
