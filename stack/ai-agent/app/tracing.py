"""Lightweight non-blocking Langfuse v2 ingestion client (/api/public/ingestion)."""

from __future__ import annotations

import base64
import logging
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

import httpx

from .config import Settings

log = logging.getLogger("cahy_ai.tracing")


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp accepted by Langfuse v2 ingestion."""
    return datetime.now(UTC).isoformat()


async def emit_langfuse_trace(
    settings: Settings,
    *,
    name: str,
    input_data: Any,
    output_data: Any,
    start_time: str,
    end_time: str,
    session_id: str | None = None,
    user_id: str | None = None,
    model: str | None = None,
    tags: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    error: str | None = None,
    usage: dict[str, int] | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> bool:
    """Emit a Langfuse v2 trace + generation batch. Never raises on failure."""
    if not settings.langfuse_configured:
        return False

    trace_id = str(uuid4())
    gen_id = str(uuid4())
    auth_raw = f"{settings.langfuse_public_key}:{settings.langfuse_secret_key}".encode("utf-8")
    auth_b64 = base64.b64encode(auth_raw).decode("ascii")

    trace_body: dict[str, Any] = {
        "id": trace_id,
        "timestamp": start_time,
        "name": name,
        "input": input_data,
        "output": output_data,
    }
    if session_id:
        trace_body["sessionId"] = session_id
    if user_id:
        trace_body["userId"] = user_id
    if tags:
        trace_body["tags"] = tags
    if metadata is not None:
        trace_body["metadata"] = metadata

    gen_body: dict[str, Any] = {
        "id": gen_id,
        "traceId": trace_id,
        "name": f"{name}-llm",
        "startTime": start_time,
        "endTime": end_time,
        "model": model or settings.llm_model,
        "input": input_data,
        "output": output_data,
        "level": "ERROR" if error else "DEFAULT",
    }
    if error:
        gen_body["statusMessage"] = error
    if usage:
        gen_body["usage"] = usage

    payload = {
        "batch": [
            {
                "id": str(uuid4()),
                "type": "trace-create",
                "timestamp": start_time,
                "body": trace_body,
            },
            {
                "id": str(uuid4()),
                "type": "generation-create",
                "timestamp": end_time,
                "body": gen_body,
            },
        ]
    }

    try:
        client_kwargs: dict[str, Any] = {"timeout": 5.0}
        if transport is not None:
            client_kwargs["transport"] = transport
        async with httpx.AsyncClient(**client_kwargs) as client:
            res = await client.post(
                f"{settings.langfuse_base_url}/api/public/ingestion",
                headers={
                    "Authorization": f"Basic {auth_b64}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
        if res.status_code >= 400:
            log.warning("Langfuse ingestion HTTP %s: %s", res.status_code, res.text[:200])
            return False
        return True
    except Exception as exc:
        log.warning("Langfuse ingestion failed: %s", exc)
        return False
