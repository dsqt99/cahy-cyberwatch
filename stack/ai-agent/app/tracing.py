"""Official Langfuse v5 SDK tracing with LangChain/LangGraph CallbackHandler."""

from __future__ import annotations

import logging
import threading
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from typing import Any

from .config import Settings

log = logging.getLogger("cahy_ai.tracing")

_lock = threading.Lock()
_client: Any = None
_client_key: tuple[str, str, str] | None = None


def _get_langfuse_client(settings: Settings) -> Any | None:
    """Return a lazily initialized Langfuse client singleton, or None if unconfigured/unavailable."""
    global _client, _client_key
    if not settings.langfuse_configured:
        return None
    key = (settings.langfuse_base_url, settings.langfuse_public_key, settings.langfuse_secret_key)
    with _lock:
        if _client is not None and _client_key == key:
            return _client
        if _client is not None:
            try:
                _client.shutdown()
            except Exception:
                pass
            _client = None
        try:
            from langfuse import Langfuse

            _client = Langfuse(
                public_key=settings.langfuse_public_key,
                secret_key=settings.langfuse_secret_key,
                base_url=settings.langfuse_base_url,
            )
            _client_key = key
            return _client
        except Exception as exc:
            log.warning("Langfuse client init failed: %s", exc)
            return None


def flush_langfuse() -> None:
    """Flush buffered spans/traces safely without raising."""
    client = _client
    if client is None:
        return
    try:
        client.flush()
    except Exception as exc:
        log.warning("Langfuse flush failed: %s", exc)


def shutdown_langfuse() -> None:
    """Shut down the Langfuse client cleanly on service exit."""
    global _client, _client_key
    with _lock:
        client = _client
        _client = None
        _client_key = None
    if client is not None:
        try:
            client.shutdown()
        except Exception:
            pass


@contextmanager
def langfuse_trace_context(
    settings: Settings,
    *,
    name: str,
    as_type: str = "agent",
    session_id: str | None = None,
    user_id: str | None = None,
    tags: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    input_data: Any = None,
) -> Iterator[tuple[list[Any], Any]]:
    """Open a root Langfuse observation + propagate_attributes and yield ([CallbackHandler], root_obs).

    Yields ([], None) when Langfuse is not configured or fails to initialize so callers never break.
    """
    client = _get_langfuse_client(settings)
    if client is None:
        yield [], None
        return

    clean_meta = (
        {str(k): str(v)[:200] for k, v in metadata.items() if v is not None}
        if metadata
        else None
    )

    stack = ExitStack()
    try:
        from langfuse import propagate_attributes
        from langfuse.langchain import CallbackHandler

        root_obs = stack.enter_context(
            client.start_as_current_observation(
                as_type=as_type,
                name=name,
                input=input_data,
            )
        )
        stack.enter_context(
            propagate_attributes(
                user_id=user_id,
                session_id=session_id,
                tags=tags,
                metadata=clean_meta,
            )
        )
        handler = CallbackHandler(public_key=settings.langfuse_public_key)
    except Exception as exc:
        log.warning("Langfuse trace context init failed: %s", exc)
        stack.close()
        yield [], None
        return

    try:
        yield [handler], root_obs
    finally:
        try:
            stack.close()
        finally:
            flush_langfuse()
