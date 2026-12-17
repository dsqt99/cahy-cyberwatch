"""Lightweight non-blocking Langfuse v4 OpenTelemetry OTLP/HTTP tracing client."""

from __future__ import annotations

import base64
import json
import logging
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

import httpx

from .config import Settings

log = logging.getLogger("cahy_ai.tracing")


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp string."""
    return datetime.now(UTC).isoformat()


def _iso_to_unix_nano(ts: str) -> str:
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
    except Exception:
        dt = datetime.now(UTC)
    return str(int(dt.timestamp() * 1_000_000_000))


def _str_attr(key: str, value: str) -> dict[str, Any]:
    return {"key": key, "value": {"stringValue": value}}


def _json_str(value: Any) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, default=str)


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
    """Emit a Langfuse v4 OTLP/HTTP trace span to /api/public/otel/v1/traces. Never raises."""
    if not settings.langfuse_configured:
        return False

    trace_id = uuid4().hex
    span_id = uuid4().hex[:16]
    auth_raw = f"{settings.langfuse_public_key}:{settings.langfuse_secret_key}".encode("utf-8")
    auth_b64 = base64.b64encode(auth_raw).decode("ascii")

    model_name = model or settings.llm_model
    attributes: list[dict[str, Any]] = [
        _str_attr("langfuse.observation.type", "generation"),
        _str_attr("langfuse.trace.name", name),
        _str_attr("langfuse.observation.input", json.dumps(input_data, ensure_ascii=False, default=str)),
        _str_attr("langfuse.observation.output", json.dumps(output_data, ensure_ascii=False, default=str)),
        _str_attr("langfuse.observation.model.name", model_name),
        _str_attr("gen_ai.request.model", model_name),
        _str_attr("langfuse.observation.level", "ERROR" if error else "DEFAULT"),
    ]
    if error:
        attributes.append(_str_attr("langfuse.observation.status_message", error))
    if session_id:
        attributes.append(_str_attr("langfuse.session.id", session_id))
    if user_id:
        attributes.append(_str_attr("langfuse.user.id", user_id))
    if tags:
        attributes.append({
            "key": "langfuse.trace.tags",
            "value": {"arrayValue": {"values": [{"stringValue": str(t)} for t in tags]}},
        })
    if metadata:
        for key, val in metadata.items():
            if val is not None:
                attributes.append(_str_attr(f"langfuse.observation.metadata.{key}", _json_str(val)))
    if usage:
        if "input" in usage:
            attributes.append({"key": "gen_ai.usage.input_tokens", "value": {"intValue": int(usage["input"])}})
        if "output" in usage:
            attributes.append({"key": "gen_ai.usage.output_tokens", "value": {"intValue": int(usage["output"])}})

    payload = {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [_str_attr("service.name", "cahy-ai")],
                },
                "scopeSpans": [
                    {
                        "scope": {"name": "cahy_ai.tracing"},
                        "spans": [
                            {
                                "traceId": trace_id,
                                "spanId": span_id,
                                "name": name,
                                "kind": 1,
                                "startTimeUnixNano": _iso_to_unix_nano(start_time),
                                "endTimeUnixNano": _iso_to_unix_nano(end_time),
                                "attributes": attributes,
                                "status": {"code": 2, "message": error} if error else {"code": 1},
                            }
                        ],
                    }
                ],
            }
        ]
    }

    try:
        client_kwargs: dict[str, Any] = {"timeout": 5.0}
        if transport is not None:
            client_kwargs["transport"] = transport
        async with httpx.AsyncClient(**client_kwargs) as client:
            res = await client.post(
                f"{settings.langfuse_base_url}/api/public/otel/v1/traces",
                headers={
                    "Authorization": f"Basic {auth_b64}",
                    "Content-Type": "application/json",
                    "x-langfuse-ingestion-version": "4",
                },
                json=payload,
            )
        if res.status_code >= 400:
            log.warning("Langfuse OTLP HTTP %s: %s", res.status_code, res.text[:200])
            return False
        return True
    except Exception as exc:
        log.warning("Langfuse OTLP export failed: %s", exc)
        return False
