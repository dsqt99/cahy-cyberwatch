from datetime import datetime

from langchain_core.messages import AIMessage

from app.graphs.chat import build_chat_graph, chat_messages, run_chat, system_prompt
from app.graphs.rebuttal import build_daily_graph, build_rebuttal_graph
from app.graphs.trend import build_trend_graph, period_window
from app.tools import make_tools
from tests.conftest import FakeRepo, ScriptedModel

LONG = "Nội dung phản bác đủ dài để vượt ngưỡng kiểm tra tối thiểu tám mươi ký tự của bước kiểm định đầu ra."


async def test_chat_agent_calls_tool_then_answers():
    repo = FakeRepo()
    model = ScriptedModel(
        replies=[
            AIMessage(content="", tool_calls=[{"name": "search_news", "args": {"sentiment": "Tiêu cực", "date_from": "2026-12-01"}, "id": "c1"}]),
            AIMessage(content="Có 1 bài tiêu cực: BEAT HƯNG HÀ đăng tin mất tích (https://www.facebook.com/beathungha/posts/1)."),
        ],
        calls=[],
    )
    graph = build_chat_graph(model, make_tools(repo, "ANTT"))
    events = [e async for e in run_chat(graph, chat_messages("ANTT", [{"role": "user", "content": "trước"}, {"role": "assistant", "content": "sau"}], "Hôm nay có bài tiêu cực nào?", "Asia/Ho_Chi_Minh"))]
    kinds = [e.kind for e in events]
    assert ("tool", "search_news") in [(e.kind, e.text) for e in events]
    assert kinds[-1] == "final" and "BEAT HƯNG HÀ" in events[-1].text
    assert "".join(e.text for e in events if e.kind == "token").strip() == events[-1].text
    # tool ran with the model's filters and the default channel
    assert repo.search_calls[0]["sentiment"] == "Tiêu cực" and repo.search_calls[0]["channel"] == "ANTT"
    # second model call saw the tool output; history was replayed before the question
    second = model.calls[1]
    assert any("Thanh niên mất tích" in str(m.content) for m in second)
    assert [type(m).__name__ for m in model.calls[0]][:4] == ["SystemMessage", "HumanMessage", "AIMessage", "HumanMessage"]


async def test_chat_agent_answers_after_max_tool_rounds_instead_of_looping():
    repo = FakeRepo()
    looping = [
        AIMessage(content="", tool_calls=[{"name": "news_stats", "args": {}, "id": f"c{i}"}]) for i in range(2)
    ]
    model = ScriptedModel(replies=[*looping, AIMessage(content="Tổng 3 bài, 2 tiêu cực.")], calls=[])
    graph = build_chat_graph(model, make_tools(repo, "ANTT"), max_tool_rounds=2)
    events = [e async for e in run_chat(graph, chat_messages("ANTT", [], "Tình hình thế nào?", "Asia/Ho_Chi_Minh"))]
    assert [e.text for e in events if e.kind == "tool"] == ["news_stats", "news_stats"]
    assert events[-1].kind == "final" and events[-1].text == "Tổng 3 bài, 2 tiêu cực."
    # the forced-answer call carried the nudge, which is not kept in the conversation
    assert "Đã đủ lượt tra cứu" in str(model.calls[-1][-1].content)


async def test_news_stats_tool_compares_periods_and_filters_platform():
    calls = []

    class Repo(FakeRepo):
        async def news_stats(self, *, group_by="sentiment", **kw):
            calls.append(kw)
            if kw["date_from"] == "2026-11-01":
                return {"total": 4, "group_by": group_by, "groups": [{"key": "Tiêu cực", "count": 4}]}
            return {"total": 3, "group_by": group_by, "groups": [{"key": "Tiêu cực", "count": 2}, {"key": "Trung lập", "count": 1}]}

    tool = {t.name: t for t in make_tools(Repo(), "ANTT")}["news_stats"]
    out = await tool.ainvoke({
        "date_from": "2026-12-01", "date_to": "2026-12-01", "compare_from": "2026-11-01", "compare_to": "2026-11-30",
        "platform": "facebook",
    })
    assert [c["date_from"] for c in calls] == ["2026-12-01", "2026-11-01"]
    assert all(c["platform"] == "facebook" and c["channel"] == "ANTT" for c in calls)
    assert "Tổng số bài: 3 | kỳ so sánh 2026-11-01 → 2026-11-30: 4 | thay đổi -1, -25%" in out
    assert "- Tiêu cực: 2 | 4 | -2, -50%" in out and "- Trung lập: 1 | 0 | +1" in out
    assert "nền tảng facebook" in out


def test_system_prompt_has_vietnam_date_and_channel():
    text = system_prompt("PhanDong", now=datetime(2026, 12, 1, 10, 0))
    assert "Thứ Ba 01/12/2026" in text and "2026-12-01" in text and "Phản động" in text
    assert "năm nay: date_from=2026-01-01, date_to=2026-12-01" in text
    assert "năm ngoái: date_from=2025-01-01, date_to=2025-12-31" in text
    assert "tháng trước: date_from=2026-11-01, date_to=2026-11-30" in text
    assert "quý này: date_from=2026-10-01, date_to=2026-12-01" in text


async def test_rebuttal_graph_retries_bad_json_then_succeeds():
    model = ScriptedModel(
        replies=[
            AIMessage(content='{"claims": ["Công an đuổi dân"], "distortions": ["suy diễn"], "audience": "người dân", "risk": "cao"}'),
            AIMessage(content="xin lỗi, không phải JSON"),
            AIMessage(content='```json\n{"rebuttals": [' + ",".join(f'{{"title": "PA {i}", "content": "{LONG}"}}' for i in range(3)) + "]}\n```"),
        ],
        calls=[],
    )
    state = await build_rebuttal_graph(model).ainvoke({"source_text": "CÔNG AN: VUA MỌI NGHỀ ..."})
    assert [r["title"] for r in state["rebuttals"]] == ["PA 0", "PA 1", "PA 2"]
    assert state["attempts"] == 2
    assert "Công an đuổi dân" in str(model.calls[1][-1].content)  # analysis fed into the draft prompt


async def test_rebuttal_graph_falls_back_after_max_attempts():
    model = ScriptedModel(replies=[AIMessage(content="{}"), AIMessage(content="no"), AIMessage(content="no")], calls=[])
    state = await build_rebuttal_graph(model, max_attempts=2).ainvoke({"source_text": "Tin xuyên tạc"})
    assert len(state["rebuttals"]) == 3 and state["rebuttals"][0]["title"].startswith("Phương án 1")


async def test_daily_graph_saves_draft():
    repo = FakeRepo()
    model = ScriptedModel(replies=[AIMessage(content='{"title": "Tỉnh táo trước tin đồn", "content": "' + LONG + '"}')], calls=[])
    state = await build_daily_graph(repo, model).ainvoke({})
    assert state["id"] == "reb-1" and repo.rebuttals == [("Tỉnh táo trước tin đồn", LONG, "draft")]
    assert repo.search_calls[0]["sentiment"] == "Tiêu cực"


async def test_trend_graph_collects_writes_saves():
    repo = FakeRepo()
    model = ScriptedModel(replies=[AIMessage(content="## 1. Đánh giá tổng quan\nỔn định.")], calls=[])
    state = await build_trend_graph(repo, model).ainvoke({"period": "week", "channel": "ANTT"})
    assert state["report_id"] == "rep-1"
    assert state["stats"] == {**state["stats"], "total": 3, "negative": 2, "positive": 0, "neutral": 1}
    saved = repo.reports[0]
    assert saved["period"] == "week" and saved["content"].startswith("## 1.")
    assert (saved["end"] - saved["start"]).days == 7
    assert "BEAT HƯNG HÀ (2)" in str(model.calls[0][-1].content)


def test_period_window_is_naive_vietnam_time():
    start, end = period_window("day", "Asia/Ho_Chi_Minh")
    assert start.tzinfo is None and (end - start).days == 1


async def test_list_sources_and_search_rebuttals_tools():
    tools = {t.name: t for t in make_tools(FakeRepo(), "ANTT")}
    assert {"search_news", "news_stats", "get_article", "latest_trend_report", "list_sources", "search_rebuttals"} == set(tools)

    src_out = await tools["list_sources"].ainvoke({"platform": "facebook"})
    assert "BEAT HƯNG HÀ" in src_out and "Báo Hưng Yên" not in src_out

    reb_out = await tools["search_rebuttals"].ainvoke({"status": "approved", "query": "thất thiệt"})
    assert "approved" in reb_out and "thất thiệt" in reb_out


async def test_run_chat_forwards_callbacks_to_langgraph():
    from langchain_core.callbacks import BaseCallbackHandler

    class Recorder(BaseCallbackHandler):
        def __init__(self) -> None:
            self.tools: list[str] = []
            self.chains: list[str] = []

        def on_chain_start(self, serialized, inputs, **kwargs):
            name = (serialized or {}).get("name") or kwargs.get("name") or ""
            if name:
                self.chains.append(str(name))

        def on_tool_start(self, serialized, input_str, **kwargs):
            self.tools.append(str((serialized or {}).get("name") or ""))

    repo = FakeRepo()
    model = ScriptedModel(
        replies=[
            AIMessage(content="", tool_calls=[{"name": "list_sources", "args": {"platform": "facebook"}, "id": "c1"}]),
            AIMessage(content="Đang theo dõi BEAT HƯNG HÀ."),
        ],
        calls=[],
    )
    rec = Recorder()
    graph = build_chat_graph(model, make_tools(repo, "ANTT"))
    events = [e async for e in run_chat(graph, chat_messages("ANTT", [], "Có những nguồn FB nào?", "Asia/Ho_Chi_Minh"), callbacks=[rec])]
    assert events[-1].text == "Đang theo dõi BEAT HƯNG HÀ."
    assert "list_sources" in rec.tools
    assert "cahy-analyst-agent" in rec.chains
