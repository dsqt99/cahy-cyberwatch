"""FastAPI entry point: /api/ai/* (served behind the dashboard nginx).

Auth: dashboard bearer token from postgres-api. Chat needs a logged-in user; everything that writes content or
spends heavy model time (rebuttals, images, reports, page extraction) needs an admin.
"""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import asynccontextmanager
from typing import Any
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from langchain_core.messages import HumanMessage, SystemMessage
from psycopg_pool import AsyncConnectionPool
from pydantic import BaseModel, Field

from .auth import User, current_user, require_admin, require_admin_or_service
from .config import get_settings
from .db import Repo, map_channel
from .extract import ExtractError, fetch_and_extract
from .graphs.chat import build_chat_graph, chat_messages, run_chat
from .graphs.rebuttal import build_daily_graph, build_rebuttal_graph, fallback_rebuttals
from .graphs.trend import build_trend_graph, normalize_trend_input
from .llm import LLMUnavailable, generate_image, make_chat_model, message_text
from .news_queue import QueueWorker
from .tools import make_tools
from .tracing import langfuse_trace_context, shutdown_langfuse

log = logging.getLogger("cahy_ai")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    pool = AsyncConnectionPool(settings.dsn, min_size=1, max_size=8, open=False)
    await pool.open(wait=False)
    repo = Repo(pool)
    for attempt in range(30):  # postgres may still be starting with the rest of the stack
        try:
            await repo.ensure_schema()
            break
        except Exception as exc:
            log.warning("schema not ready (%s/30): %s", attempt + 1, exc)
            await asyncio.sleep(2)
    app.state.repo = repo
    worker = QueueWorker(repo, settings)
    app.state.queue_worker = worker
    worker.start()
    log.info("cahy_ai ready: model=%s base=%s thinking_off=%s", settings.llm_model, settings.llm_base_url, settings.llm_disable_thinking)
    yield
    await worker.stop()
    await pool.close()
    shutdown_langfuse()


app = FastAPI(title="CAHY CyberWatch AI", version="1.0.0", lifespan=lifespan, docs_url="/api/ai/docs", openapi_url="/api/ai/openapi.json")


@app.exception_handler(HTTPException)
async def http_error(_: Request, exc: HTTPException) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"ok": False, "error": exc.detail})


def repo_of(request: Request) -> Repo:
    return request.app.state.repo


def model_or_none(**kwargs: Any):
    try:
        return make_chat_model(get_settings(), **kwargs)
    except LLMUnavailable:
        return None


# ------------------------------------------------------------------ health


@app.get("/api/ai/health")
async def health() -> dict:
    s = get_settings()
    return {
        "ok": True,
        "service": "cahy_ai",
        "model": s.llm_model,
        "llm_configured": s.llm_configured,
        "image_model": s.image_model,
        "langfuse_configured": s.langfuse_configured,
    }


# ------------------------------------------------------------------ chat


class ChatRequest(BaseModel):
    session_id: str = Field(default="default-session", max_length=120)
    input: str = Field(default="", max_length=8000)
    source: str = "ANTT"


def _line(content: str, kind: str = "item") -> bytes:
    return (json.dumps({"type": kind, "content": content}, ensure_ascii=False) + "\n").encode("utf-8")


@app.post("/api/ai/chat")
async def chat(body: ChatRequest, request: Request, user: User = Depends(current_user)) -> StreamingResponse:
    """NDJSON stream compatible with dashboard/src/lib/aiChat.ts: {"type":"item","content":...} per chunk;
    tool calls are announced as "Calling <tool>" lines, which the dashboard shows as a status, not as text."""
    settings = get_settings()
    repo = repo_of(request)
    question = body.input.strip()
    channel = map_channel(body.source) or "ANTT"
    session_id = body.session_id.strip() or "default-session"

    async def stream():
        yield _line("", "begin")
        if not question:
            yield _line("Vui lòng nhập nội dung câu hỏi phân tích.")
            yield _line("", "end")
            return
        model = model_or_none(temperature=0.2, max_tokens=2048)
        if model is None:
            yield _line("Chưa cấu hình mô hình AI (OPENAI_API_KEY / OPENAI_MODEL) cho dịch vụ cahy_ai.")
            yield _line("", "end")
            return
        answer = ""
        tools_used: list[str] = []
        trace_error: str | None = None
        with langfuse_trace_context(
            settings,
            name="cahy-cyberwatch-rag-chat",
            as_type="agent",
            session_id=session_id,
            user_id=user.email or user.id,
            tags=["cahy-cyberwatch", channel],
            metadata={"channel": channel, "model": settings.llm_model},
            input_data={"query": question, "channel": channel},
        ) as (callbacks, root_obs):
            try:
                history = await repo.chat_history(session_id, user.id, limit=12)
                graph = build_chat_graph(model, make_tools(repo, channel))
                async for event in run_chat(
                    graph,
                    chat_messages(channel, history, question, settings.tz),
                    callbacks=callbacks,
                ):
                    if event.kind == "tool":
                        tools_used.append(event.text)
                        yield _line(f"Calling {event.text}")
                    elif event.kind == "token":
                        yield _line(event.text)
                    elif event.kind == "final":
                        answer = event.text
            except Exception as exc:  # the stream already started: report inside it
                log.exception("chat failed")
                trace_error = str(exc)
                answer = answer or f"**Lỗi truy vấn AI:** {exc}"
                yield _line(f"\n\n{answer}" if not answer.startswith("**Lỗi") else answer)
            if answer:
                try:
                    await repo.save_chat_turn(session_id, user.id, question, answer)
                except Exception:
                    log.exception("could not save chat turn")
            if root_obs is not None:
                try:
                    root_obs.update(
                        output={"answer": answer, "tools": tools_used},
                        level="ERROR" if trace_error else "DEFAULT",
                        status_message=trace_error,
                    )
                except Exception:
                    pass
        yield _line("", "end")

    return StreamingResponse(
        stream(),
        media_type="application/x-ndjson; charset=utf-8",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _as_rows(rows: list[dict]) -> list[dict]:
    """Same row shape the n8n chat memory used, so the dashboard history parser keeps working."""
    return [
        {
            "id": r["id"],
            "session_id": r["session_id"],
            "created_at": r["created_at"].isoformat() if r.get("created_at") else None,
            "message": {"role": r["role"], "type": "ai" if r["role"] == "assistant" else "human", "content": r["content"]},
        }
        for r in rows
    ]


@app.get("/api/ai/chat/sessions")
async def chat_sessions(request: Request, user: User = Depends(current_user)) -> dict:
    return {"ok": True, "data": _as_rows(await repo_of(request).chat_sessions(user.id))}


@app.get("/api/ai/chat/sessions/{session_id}")
async def chat_session_messages(session_id: str, request: Request, user: User = Depends(current_user)) -> dict:
    return {"ok": True, "messages": _as_rows(await repo_of(request).chat_messages(session_id, user.id))}


@app.delete("/api/ai/chat/sessions/{session_id}")
async def delete_chat_session(session_id: str, request: Request, user: User = Depends(current_user)) -> dict:
    return {"ok": True, "deleted": await repo_of(request).delete_chat_session(session_id, user.id)}


# ------------------------------------------------------------------ content tools (admin)


class UrlRequest(BaseModel):
    url: str = ""
    link: str = ""


@app.post("/api/ai/extract")
async def extract(body: UrlRequest, _: User = Depends(require_admin)) -> dict:
    url = (body.url or body.link).strip()
    if not url:
        raise HTTPException(400, "Thiếu URL bài viết.")
    try:
        return await fetch_and_extract(url)
    except ExtractError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:
        raise HTTPException(502, f"Không thể tải trang đích: {exc}") from exc


class RebuttalRequest(BaseModel):
    summaries: list[str] = []
    content: str = ""
    text: str = ""


@app.post("/api/ai/rebuttals/generate")
async def generate_rebuttals(body: RebuttalRequest, user: User = Depends(require_admin)) -> dict:
    source_text = "\n\n".join(s for s in [*body.summaries, body.content, body.text] if s and s.strip()).strip()
    if not source_text:
        return {"ok": True, "rebuttals": [], "engine": "none"}
    settings = get_settings()
    model = model_or_none(temperature=0.6, max_tokens=3000)
    with langfuse_trace_context(
        settings,
        name="cahy-rebuttal-generate",
        as_type="agent",
        user_id=user.email or user.id,
        tags=["cahy-cyberwatch", "rebuttal"],
        metadata={"model": settings.llm_model},
        input_data={"source_text": source_text[:4000]},
    ) as (callbacks, root_obs):
        if model is None:
            rebuttals = fallback_rebuttals(source_text)
            if root_obs is not None:
                try:
                    root_obs.update(output={"rebuttals": rebuttals, "engine": "template"})
                except Exception:
                    pass
            return {"ok": True, "rebuttals": rebuttals, "engine": "template"}
        try:
            config = {"callbacks": callbacks, "run_name": "cahy-rebuttal-graph"} if callbacks else {}
            state = await build_rebuttal_graph(model).ainvoke({"source_text": source_text}, config=config)
            res = {"ok": True, "rebuttals": state["rebuttals"], "analysis": state.get("analysis") or {}, "engine": "langgraph"}
            if root_obs is not None:
                try:
                    root_obs.update(output={"rebuttals": state["rebuttals"], "analysis": state.get("analysis") or {}})
                except Exception:
                    pass
            return res
        except Exception as exc:
            log.exception("rebuttal graph failed")
            rebuttals = fallback_rebuttals(source_text)
            if root_obs is not None:
                try:
                    root_obs.update(output={"rebuttals": rebuttals, "engine": "template"}, level="ERROR", status_message=str(exc))
                except Exception:
                    pass
            return {"ok": True, "rebuttals": rebuttals, "engine": "template", "warning": str(exc)}


class ImageRequest(BaseModel):
    content: str = ""


IMAGE_STYLE = "Editorial cybersecurity and fact-checking news illustration, clean modern journalistic graphic style, deep navy blue and slate palette, no text, no letters, no watermark."


@app.post("/api/ai/rebuttals/image")
async def rebuttal_image(body: ImageRequest, _: User = Depends(require_admin)) -> dict:
    content = body.content.strip()
    if not content:
        raise HTTPException(400, "Thiếu nội dung để minh họa.")
    settings = get_settings()
    scene = content[:350]
    model = model_or_none(temperature=0.4, max_tokens=200)
    if model is not None:  # image models follow English scene descriptions better than Vietnamese prose
        try:
            msg = await model.ainvoke([
                SystemMessage(content="Write one English sentence (max 40 words) describing a neutral, non-violent visual scene that illustrates the text. No names, no text in the image. Output only the sentence."),
                HumanMessage(content=content[:2000]),
            ])
            scene = message_text(msg)[:400] or scene
        except Exception:
            pass
    try:
        b64 = await generate_image(settings, f"{IMAGE_STYLE} Scene: {scene}")
    except LLMUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except Exception as exc:
        raise HTTPException(502, f"Không tạo được ảnh minh họa: {exc}") from exc
    return {"ok": True, "image_base64": b64, "prompt": scene}


@app.post("/api/ai/rebuttals/daily")
async def daily_rebuttal(request: Request, user: User = Depends(require_admin)) -> dict:
    settings = get_settings()
    with langfuse_trace_context(
        settings,
        name="cahy-daily-rebuttal",
        as_type="agent",
        user_id=user.email or user.id,
        tags=["cahy-cyberwatch", "daily-rebuttal"],
        metadata={"model": settings.llm_model},
    ) as (callbacks, root_obs):
        config = {"callbacks": callbacks, "run_name": "cahy-daily-rebuttal-graph"} if callbacks else {}
        state = await build_daily_graph(
            repo_of(request), model_or_none(temperature=0.6, max_tokens=3000), settings.tz
        ).ainvoke({}, config=config)
        if root_obs is not None:
            try:
                root_obs.update(output={"id": state.get("id"), "title": state.get("title")})
            except Exception:
                pass
    return {"ok": True, "id": state.get("id"), "title": state.get("title"), "status": "draft", "warning": state.get("error")}


# ------------------------------------------------------------------ news_queue (admin)


def _iso_rows(rows: list[dict]) -> list[dict]:
    return [{k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in r.items()} for r in rows]


@app.get("/api/ai/news-queue")
async def news_queue_status(request: Request, limit: int = 50, _: User = Depends(require_admin)) -> dict:
    """Queue counts by status + latest links, and whether the background worker is running."""
    settings = get_settings()
    worker: QueueWorker = request.app.state.queue_worker
    overview = await repo_of(request).queue_overview(limit)
    return {
        "ok": True,
        "worker": {
            "running": worker.running,
            "poll_seconds": settings.queue_poll_seconds,
            "batch": settings.queue_batch,
            "screenshots": bool(settings.webhook_token),
        },
        "counts": overview["counts"],
        "items": _iso_rows(overview["items"]),
    }


class QueueRunRequest(BaseModel):
    batch: int = Field(default=5, ge=1, le=20)


@app.post("/api/ai/news-queue/process")
async def news_queue_process(body: QueueRunRequest, request: Request, _: User = Depends(require_admin)) -> dict:
    """Process pending links now (waits for the worker if it is mid-batch)."""
    results = await request.app.state.queue_worker.process_batch(body.batch)
    done = sum(1 for r in results if r["status"] == "done")
    return {
        "ok": True,
        "processed": len(results),
        "results": results,
        "message": f"Đã xử lý {len(results)} link, lưu mới {done} bài." if results else "Hàng đợi đang trống.",
    }


@app.post("/api/ai/news-queue/{queue_id}/retry")
async def news_queue_retry(queue_id: UUID, request: Request, _: User = Depends(require_admin)) -> dict:
    if not await repo_of(request).retry_queue(str(queue_id)):
        raise HTTPException(404, "Không có link lỗi nào với mã này.")
    return {"ok": True, "message": "Đã đưa link trở lại hàng đợi."}


class TrendRequest(BaseModel):
    period: str = "day"
    channel: str = "ANTT"


@app.post("/api/ai/trend-reports/generate")
async def generate_trend_report(body: TrendRequest, request: Request, user: User = Depends(require_admin_or_service)) -> dict:
    settings = get_settings()
    period, channel = normalize_trend_input(body.period, body.channel)
    with langfuse_trace_context(
        settings,
        name="cahy-trend-report",
        as_type="agent",
        user_id=user.email or user.id,
        tags=["cahy-cyberwatch", "trend-report", period, channel],
        metadata={"period": period, "channel": channel, "model": settings.llm_model},
        input_data={"period": period, "channel": channel},
    ) as (callbacks, root_obs):
        graph = build_trend_graph(repo_of(request), model_or_none(temperature=0.3, max_tokens=3500), settings.tz)
        config = {"callbacks": callbacks, "run_name": "cahy-trend-report-graph"} if callbacks else {}
        state = await graph.ainvoke({"period": period, "channel": channel}, config=config)
        if root_obs is not None:
            try:
                root_obs.update(
                    output={"reportId": state.get("report_id"), "stats": state["stats"]},
                    level="ERROR" if state.get("error") else "DEFAULT",
                    status_message=state.get("error"),
                )
            except Exception:
                pass
    return {
        "ok": True,
        "reportId": state.get("report_id"),
        "period": period,
        "channel": channel,
        "period_start": state["start"].isoformat(),
        "period_end": state["end"].isoformat(),
        "stats": state["stats"],
        "warning": state.get("error"),
        "message": f"Đã tổng hợp và lưu báo cáo xu hướng ({period}) cho kênh {channel} ({state['stats']['total']} tin bài).",
    }
