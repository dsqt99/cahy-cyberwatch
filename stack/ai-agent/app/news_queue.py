"""news_queue worker: polls pending links and runs the intake graph on each one.

One worker per process (uvicorn runs a single worker); rows are claimed with FOR UPDATE SKIP LOCKED, so a second
replica would not double-process. "Process now" from the API shares the same lock as the polling loop.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os

import httpx

from .config import Settings
from .db import Repo
from .extract import fetch_and_extract
from .graphs.intake import build_intake_graph
from .llm import LLMUnavailable, make_chat_model

log = logging.getLogger("cahy_ai.queue")

SHOT_TYPES = {"news": "news", "facebook": "fb", "tiktok": "tiktok"}


def make_shooter(settings: Settings):
    """Screenshot through cahy_agent (Camoufox + MinIO), same endpoint the n8n workflows call."""
    if not settings.webhook_token:
        return None
    profiles = {
        "news": "news-antt-01",
        "facebook": os.getenv("FB_CRAWL_PROFILE", ""),
        "tiktok": os.getenv("TIKTOK_CRAWL_PROFILE", ""),
    }

    async def shoot(url: str, platform: str) -> dict:
        kind = SHOT_TYPES.get(platform, "news")
        body = {"url": url, "source": "news_queue"}
        if profiles.get(platform):
            body["profile_id"] = profiles[platform]
        async with httpx.AsyncClient(timeout=240) as client:
            res = await client.post(
                f"{settings.agent_url}/webhook/screenshot_{kind}",
                params={"include_preview": "1"},
                json=body,
                headers={"x-cahy-token": settings.webhook_token},
            )
        if res.status_code >= 400:
            try:
                detail = res.json().get("error")
            except ValueError:
                detail = res.text[:200]
            raise RuntimeError(f"cahy_agent HTTP {res.status_code}: {detail}")
        data = res.json()
        return (data[0] if isinstance(data, list) and data else data) or {}

    return shoot


class QueueWorker:
    def __init__(self, repo: Repo, settings: Settings):
        self.repo = repo
        self.settings = settings
        self.lock = asyncio.Lock()
        self.task: asyncio.Task | None = None

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def _graph(self):
        try:
            model = make_chat_model(self.settings, temperature=0.1, max_tokens=1200)
        except LLMUnavailable:
            model = None
        return build_intake_graph(self.repo, model, fetch_and_extract, make_shooter(self.settings), self.settings.tz)

    async def process_batch(self, batch: int | None = None) -> list[dict]:
        async with self.lock:
            rows = await self.repo.claim_queue(batch or self.settings.queue_batch)
            if not rows:
                return []
            graph = self._graph()
            results = []
            for row in rows:
                try:
                    state = await graph.ainvoke({"queue_id": row["id"], "url": row["url"], "channel": row["channel"]})
                    status, error = state.get("status") or "failed", state.get("error")
                    if status == "done" and state.get("warnings"):
                        error = "; ".join(state["warnings"])  # saved, but say what was missing
                except Exception as exc:
                    log.exception("intake failed for %s", row["url"])
                    state, status, error = {}, "failed", f"Lỗi xử lý: {exc}"
                await self.repo.finish_queue(row["id"], status, error, state.get("news_id"))
                log.info("news_queue %s -> %s %s", row["url"], status, error or "")
                results.append({"id": row["id"], "url": row["url"], "status": status, "error": error,
                                "news_id": state.get("news_id")})
            return results

    async def run_forever(self) -> None:
        log.info("news_queue worker started (every %ss, batch %s)", self.settings.queue_poll_seconds, self.settings.queue_batch)
        while True:
            try:
                results = await self.process_batch()
                if results:
                    continue  # more may be waiting: go again without sleeping
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("news_queue worker iteration failed")
            await asyncio.sleep(self.settings.queue_poll_seconds)

    def start(self) -> None:
        if self.settings.queue_enabled and self.task is None:
            self.task = asyncio.create_task(self.run_forever(), name="news_queue_worker")

    async def stop(self) -> None:
        if self.task:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
            self.task = None
