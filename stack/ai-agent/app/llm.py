"""LLM access through any OpenAI-compatible endpoint (OpenAI, or vLLM serving Qwen)."""

from __future__ import annotations

import json
import re
from typing import Any

import httpx
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_openai import ChatOpenAI

from .config import Settings


class LLMUnavailable(RuntimeError):
    """No model configured: callers fall back to deterministic text."""


def make_chat_model(settings: Settings, *, temperature: float = 0.3, max_tokens: int = 2048) -> BaseChatModel:
    if not settings.llm_configured:
        raise LLMUnavailable("Chưa cấu hình OPENAI_API_KEY / OPENAI_MODEL.")
    extra_body: dict[str, Any] = {}
    if settings.llm_disable_thinking:
        extra_body["chat_template_kwargs"] = {"enable_thinking": False}
    return ChatOpenAI(
        model=settings.llm_model,
        base_url=settings.llm_base_url,
        api_key=settings.llm_api_key,
        temperature=temperature,
        max_tokens=max_tokens,
        timeout=settings.llm_timeout,
        max_retries=1,
        stream_usage=True,
        extra_body=extra_body or None,
    )


_THINK = re.compile(r"<think>.*?</think>", re.S | re.I)
_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.I)


def strip_thinking(text: str) -> str:
    text = _THINK.sub("", text or "")
    # An unclosed <think> (truncated output) hides everything after it
    return re.sub(r"<think>.*", "", text, flags=re.S | re.I).strip()


def parse_json_object(text: str) -> dict:
    """Parse a JSON object out of model output that may carry <think>, ``` fences or chatter around it."""
    cleaned = _FENCE.sub("", strip_thinking(text).strip())
    try:
        value = json.loads(cleaned)
        if isinstance(value, dict):
            return value
    except json.JSONDecodeError:
        pass
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            value = json.loads(cleaned[start : end + 1])
            if isinstance(value, dict):
                return value
        except json.JSONDecodeError:
            pass
    raise ValueError("model output is not a JSON object")


def message_text(message: Any) -> str:
    content = getattr(message, "content", message)
    if isinstance(content, list):  # content blocks
        content = "".join(part.get("text", "") if isinstance(part, dict) else str(part) for part in content)
    return strip_thinking(str(content or ""))


async def generate_image(settings: Settings, prompt: str) -> str:
    """Return a base64 PNG/JPEG from the /images/generations endpoint (dall-e-3 on OpenAI, z-image-turbo on vLLM)."""
    if not settings.llm_api_key:
        raise LLMUnavailable("Chưa cấu hình OPENAI_API_KEY.")
    async with httpx.AsyncClient(timeout=settings.llm_timeout) as client:
        res = await client.post(
            f"{settings.llm_base_url}/images/generations",
            headers={"Authorization": f"Bearer {settings.llm_api_key}"},
            json={
                "model": settings.image_model,
                "prompt": prompt,
                "n": 1,
                "size": settings.image_size,
                "response_format": "b64_json",
            },
        )
    if res.status_code >= 400:
        raise RuntimeError(f"Image API HTTP {res.status_code}: {res.text[:200]}")
    data = (res.json().get("data") or [{}])[0]
    b64 = data.get("b64_json")
    if not b64:
        raise RuntimeError("Image API returned no b64_json")
    return b64
