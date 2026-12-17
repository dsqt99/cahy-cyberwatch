"""Environment configuration (same variable names as the rest of the stack)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache


def _bool(value: str | None, default: bool) -> bool:
    if value is None or value.strip() == "":
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    pg_host: str
    pg_port: int
    pg_user: str
    pg_password: str
    pg_database: str
    auth_secret: str
    llm_base_url: str
    llm_api_key: str
    llm_model: str
    llm_disable_thinking: bool
    llm_timeout: float
    image_model: str
    image_size: str
    tz: str
    agent_url: str = "http://cahy_agent:5680"
    webhook_token: str = ""
    queue_enabled: bool = True
    queue_poll_seconds: float = 30.0
    queue_batch: int = 3
    langfuse_base_url: str = "http://langfuse:3000"
    langfuse_public_key: str = ""
    langfuse_secret_key: str = ""

    @property
    def dsn(self) -> str:
        return (
            f"host={self.pg_host} port={self.pg_port} user={self.pg_user} "
            f"password={self.pg_password} dbname={self.pg_database}"
        )

    @property
    def llm_configured(self) -> bool:
        return bool(self.llm_api_key and self.llm_model)

    @property
    def langfuse_configured(self) -> bool:
        return bool(self.langfuse_base_url and self.langfuse_public_key and self.langfuse_secret_key)


@lru_cache
def get_settings() -> Settings:
    base_url = (os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    # Qwen3 on vLLM thinks by default (slow, eats max_tokens, breaks JSON); OpenAI rejects the switch.
    thinking_default = "api.openai.com" not in base_url
    return Settings(
        pg_host=os.getenv("PG_HOST", "n8n_postgres"),
        pg_port=int(os.getenv("PG_PORT", "5432")),
        pg_user=os.getenv("PG_USER", "postgres"),
        pg_password=os.getenv("PG_PASSWORD", "postgres"),
        pg_database=os.getenv("PG_DATABASE", "cahy_cyberwatch"),
        # Must match stack/postgres-api/src/config.js so dashboard tokens verify here too
        auth_secret=os.getenv("AUTH_TOKEN_SECRET") or "cahy-cyberwatch-pg-hmac-secret-2026",
        llm_base_url=base_url,
        llm_api_key=os.getenv("OPENAI_API_KEY", ""),
        llm_model=os.getenv("OPENAI_MODEL", "gpt-4o-mini"),
        llm_disable_thinking=_bool(os.getenv("LLM_DISABLE_THINKING"), thinking_default),
        llm_timeout=float(os.getenv("LLM_TIMEOUT_SECONDS", "180")),
        image_model=os.getenv("IMAGE_MODEL", "dall-e-3"),
        image_size=os.getenv("IMAGE_SIZE", "1024x1024"),
        tz=os.getenv("TZ", "Asia/Ho_Chi_Minh"),
        # news_queue worker: screenshots go through cahy_agent (same token as the n8n workflows use)
        agent_url=(os.getenv("CAHY_AGENT_URL") or "http://cahy_agent:5680").rstrip("/"),
        webhook_token=os.getenv("WEBHOOK_TOKEN", ""),
        queue_enabled=_bool(os.getenv("NEWS_QUEUE_ENABLED"), True),
        queue_poll_seconds=max(5.0, float(os.getenv("NEWS_QUEUE_POLL_SECONDS", "30"))),
        queue_batch=max(1, min(10, int(os.getenv("NEWS_QUEUE_BATCH", "3")))),
        langfuse_base_url=(os.getenv("LANGFUSE_BASE_URL") or "http://langfuse:3000").strip().strip('"').strip("'").rstrip("/"),
        langfuse_public_key=os.getenv("LANGFUSE_PUBLIC_KEY", "").strip().strip('"').strip("'"),
        langfuse_secret_key=os.getenv("LANGFUSE_SECRET_KEY", "").strip().strip('"').strip("'"),
    )
