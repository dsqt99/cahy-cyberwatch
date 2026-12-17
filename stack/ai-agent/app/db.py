"""PostgreSQL access (cahy_cyberwatch DB). Read queries back the agent tools; writes store AI output.

news.publish_date / trend_reports.period_* are Vietnam wall-clock TIMESTAMP WITHOUT TIME ZONE.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

SENTIMENTS = ("Tích cực", "Trung lập", "Tiêu cực")

CHAT_SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_chat_messages (
  id BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_chat_session ON ai_chat_messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_ai_chat_user ON ai_chat_messages(user_id, id DESC);
"""

# news_queue predates this service; the worker needs a few more columns (idempotent).
QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS news_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  url TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT now(),
  processed_at TIMESTAMPTZ,
  error_message TEXT
);
ALTER TABLE news_queue ADD COLUMN IF NOT EXISTS channel TEXT DEFAULT 'ANTT';
ALTER TABLE news_queue ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;
ALTER TABLE news_queue ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE news_queue ADD COLUMN IF NOT EXISTS news_id UUID;
CREATE INDEX IF NOT EXISTS idx_news_queue_status ON news_queue(status, created_at DESC);
"""

QUEUE_STALE_MINUTES = 15
QUEUE_MAX_ATTEMPTS = 3

def _metric(key: str) -> str:
    # Older rows store metadata as a JSON string, and counters may be null: count only real numbers
    return f"(CASE WHEN jsonb_typeof(n.metadata->'{key}') = 'number' THEN (n.metadata->>'{key}')::numeric ELSE 0 END)"


ENGAGEMENT_SQL = f"({_metric('reactions')} + {_metric('comments')} + {_metric('shares')})"

# Platform from the article link: crawled social posts keep their facebook.com / tiktok.com URL.
PLATFORM_SQL = (
    "(CASE WHEN n.link ~* '^https?://([a-z0-9-]+\\.)*(facebook\\.com|fb\\.watch|fb\\.com)/' THEN 'Facebook' "
    "WHEN n.link ~* '^https?://([a-z0-9-]+\\.)*tiktok\\.com/' THEN 'TikTok' ELSE 'Báo điện tử' END)"
)
SOURCE_PLATFORM_SQL = PLATFORM_SQL.replace("n.link", "s.link")
PLATFORMS = {"facebook": "Facebook", "tiktok": "TikTok", "bao": "Báo điện tử", "báo": "Báo điện tử", "news": "Báo điện tử"}

NEWS_SELECT = f"""
SELECT n.id::text AS id, n.publish_date, n.channel, n.link, n.summary, n.keywords, n.content,
       n.metadata, s.name AS source, st.name AS sentiment, {PLATFORM_SQL} AS platform
FROM news n
LEFT JOIN sources s ON s.id = n.source_id
LEFT JOIN sentiments st ON st.id = n.sentiment_id
"""


def map_channel(channel: str | None) -> str | None:
    """Same rules as postgres-api mapChannel: 'all'/empty -> no filter, 'Phản Động'/'PhanDong' -> 'PhanDong'."""
    value = (channel or "").strip()
    if not value or value.lower() == "all":
        return None
    if value in {"Phản Động", "Phản động", "PhanDong"}:
        return "PhanDong"
    return "ANTT"


def _parse_when(value: str | None) -> tuple[datetime | None, bool]:
    """'YYYY-MM-DD' (whole day) or 'YYYY-MM-DDTHH:MM[:SS]' (exact instant) -> (datetime, has_time)."""
    if not value:
        return None, False
    text = value.strip().replace(" ", "T")
    for fmt, has_time in (("%Y-%m-%dT%H:%M:%S", True), ("%Y-%m-%dT%H:%M", True), ("%Y-%m-%d", False)):
        try:
            return datetime.strptime(text[: len(datetime(2000, 1, 1).strftime(fmt))], fmt), has_time
        except ValueError:
            continue
    return None, False


class Repo:
    def __init__(self, pool: AsyncConnectionPool):
        self.pool = pool

    async def _all(self, sql: str, params: list[Any] | tuple = ()) -> list[dict]:
        async with self.pool.connection() as conn, conn.cursor(row_factory=dict_row) as cur:
            await cur.execute(sql, params)
            return list(await cur.fetchall())

    async def _one(self, sql: str, params: list[Any] | tuple = ()) -> dict | None:
        rows = await self._all(sql, params)
        return rows[0] if rows else None

    async def ensure_schema(self) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(CHAT_SCHEMA)
            await conn.execute(QUEUE_SCHEMA)

    # ---------- news (agent tools) ----------

    def _filters(
        self,
        *,
        query: str = "",
        channel: str | None = None,
        sentiment: str | None = None,
        source: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        platform: str | None = None,
    ) -> tuple[str, list[Any]]:
        conds, params = ["n.deleted_at IS NULL"], []
        ch = map_channel(channel)
        if ch:
            conds.append("n.channel = %s")
            params.append(ch)
        plat = PLATFORMS.get((platform or "").strip().lower())
        if plat:
            conds.append(f"{PLATFORM_SQL} = %s")
            params.append(plat)
        if sentiment:
            if sentiment in SENTIMENTS:
                conds.append("st.name = %s")
                params.append(sentiment)
            elif sentiment.lower() in {"unknown", "chưa phân loại"}:
                conds.append("(st.name IS NULL OR st.name NOT IN ('Tích cực','Trung lập','Tiêu cực'))")
        if source:
            conds.append("s.name ILIKE %s")
            params.append(f"%{source}%")
        start, _ = _parse_when(date_from)
        end, end_has_time = _parse_when(date_to)
        if start:
            conds.append("n.publish_date >= %s")
            params.append(start)
        if end:
            # A bare date includes that whole day; an exact time is an exclusive upper bound
            conds.append("n.publish_date < %s")
            params.append(end if end_has_time else end + timedelta(days=1))
        for word in [w for w in (query or "").split() if len(w) >= 2][:6]:
            conds.append("(n.content ILIKE %s OR n.summary ILIKE %s OR n.keywords ILIKE %s)")
            params.extend([f"%{word}%"] * 3)
        return " AND ".join(conds), params

    async def search_news(self, *, limit: int = 10, order_by: str = "newest", **filters: Any) -> list[dict]:
        where, params = self._filters(**filters)
        order = {
            "newest": "n.publish_date DESC NULLS LAST",
            "oldest": "n.publish_date ASC NULLS LAST",
            # reactions + comments + shares from crawler metadata (Facebook/TikTok); news articles have none
            "engagement": f"{ENGAGEMENT_SQL} DESC, n.publish_date DESC NULLS LAST",
        }.get(order_by, "n.publish_date DESC NULLS LAST")
        return await self._all(
            f"{NEWS_SELECT} WHERE {where} ORDER BY {order} LIMIT %s",
            [*params, max(1, min(int(limit), 30))],
        )

    async def news_stats(self, *, group_by: str = "sentiment", **filters: Any) -> dict:
        where, params = self._filters(**filters)
        base = f"FROM news n LEFT JOIN sources s ON s.id = n.source_id LEFT JOIN sentiments st ON st.id = n.sentiment_id WHERE {where}"
        total = await self._one(f"SELECT count(*)::int AS total {base}", params)
        key = {
            "sentiment": "COALESCE(st.name, 'Chưa phân loại')",
            "source": "COALESCE(s.name, 'Chưa định danh')",
            "day": "to_char(n.publish_date, 'YYYY-MM-DD')",
            "month": "to_char(n.publish_date, 'YYYY-MM')",
            "channel": "n.channel",
            "platform": PLATFORM_SQL,
        }.get(group_by, "COALESCE(st.name, 'Chưa phân loại')")
        # Time buckets are a trend: the latest 40, oldest first. Other groupings: the 40 largest.
        timeline = group_by in {"day", "month"}
        extra, order = (" AND n.publish_date IS NOT NULL", "1 DESC") if timeline else ("", "2 DESC")
        groups = await self._all(
            f"SELECT {key} AS key, count(*)::int AS count {base}{extra} GROUP BY 1 ORDER BY {order} LIMIT 40", params
        )
        if timeline:
            groups.reverse()
        return {"total": (total or {}).get("total", 0), "group_by": group_by, "groups": groups}

    async def top_keywords(self, *, limit: int = 12, **filters: Any) -> list[dict]:
        where, params = self._filters(**filters)
        return await self._all(
            f"""SELECT kw AS keyword, count(*)::int AS count
                FROM (SELECT trim(unnest(string_to_array(n.keywords, ','))) AS kw
                      FROM news n LEFT JOIN sources s ON s.id = n.source_id
                      LEFT JOIN sentiments st ON st.id = n.sentiment_id WHERE {where}) k
                WHERE kw <> '' GROUP BY kw ORDER BY 2 DESC LIMIT %s""",
            [*params, limit],
        )

    async def get_article(self, article_id: str) -> dict | None:
        return await self._one(f"{NEWS_SELECT} WHERE n.id::text = %s", [article_id])

    async def latest_trend_report(self, channel: str | None, period: str | None = None) -> dict | None:
        conds, params = [], []
        ch = map_channel(channel)
        if ch:
            conds.append("channel = %s")
            params.append(ch)
        if period in {"day", "week", "month"}:
            conds.append("period = %s")
            params.append(period)
        where = f"WHERE {' AND '.join(conds)}" if conds else ""
        return await self._one(
            f"SELECT id::text, period, period_start, period_end, channel, content FROM trend_reports {where} "
            "ORDER BY created_at DESC LIMIT 1",
            params,
        )

    async def list_sources(
        self, *, search: str | None = None, platform: str | None = None, limit: int = 30
    ) -> list[dict]:
        conds, params = ["s.deleted_at IS NULL"], []
        if search:
            conds.append("(s.name ILIKE %s OR s.link ILIKE %s)")
            params.extend([f"%{search}%", f"%{search}%"])
        plat = PLATFORMS.get((platform or "").strip().lower())
        if plat:
            conds.append(f"{SOURCE_PLATFORM_SQL} = %s")
            params.append(plat)
        where = " AND ".join(conds)
        return await self._all(
            f"""SELECT s.id::text AS id, s.name, COALESCE(s.link, '') AS link,
                       COALESCE(t.name, 'Khác') AS source_type, {SOURCE_PLATFORM_SQL} AS platform,
                       count(n.id)::int AS article_count
                FROM sources s
                LEFT JOIN types t ON t.id = s.type_id
                LEFT JOIN news n ON n.source_id = s.id AND n.deleted_at IS NULL
                WHERE {where}
                GROUP BY s.id, s.name, s.link, t.name
                ORDER BY article_count DESC, s.name ASC
                LIMIT %s""",
            [*params, max(1, min(int(limit), 50))],
        )

    async def search_rebuttals(
        self, *, query: str = "", status: str | None = None, limit: int = 10
    ) -> list[dict]:
        conds, params = ["true"], []
        st = (status or "").strip().lower()
        if st in {"draft", "approved", "published"}:
            conds.append("status = %s")
            params.append(st)
        for word in [w for w in (query or "").split() if len(w) >= 2][:6]:
            conds.append("(title ILIKE %s OR content ILIKE %s)")
            params.extend([f"%{word}%", f"%{word}%"])
        return await self._all(
            f"""SELECT id::text AS id, title, content, COALESCE(status, 'draft') AS status,
                       COALESCE(post_url, '') AS post_url, created_at
                FROM rebuttals
                WHERE {' AND '.join(conds)}
                ORDER BY created_at DESC
                LIMIT %s""",
            [*params, max(1, min(int(limit), 30))],
        )

    # ---------- writes ----------

    async def insert_rebuttal(self, title: str, content: str, status: str = "draft") -> str | None:
        row = await self._one(
            "INSERT INTO rebuttals (title, content, status) VALUES (%s, %s, %s) RETURNING id::text",
            [title, content, status],
        )
        return row["id"] if row else None

    async def insert_trend_report(
        self, *, period: str, start: datetime, end: datetime, channel: str, title: str, content: str, stats: dict
    ) -> str | None:
        row = await self._one(
            """INSERT INTO trend_reports (period, period_start, period_end, source, channel, title, content, stats)
               VALUES (%s, %s, %s, 'cahy_ai', %s, %s, %s, %s::jsonb) RETURNING id::text""",
            [period, start, end, channel, title, content, json.dumps(stats, ensure_ascii=False, default=str)],
        )
        return row["id"] if row else None

    # ---------- news_queue (manual URL intake) ----------

    async def claim_queue(self, batch: int) -> list[dict]:
        """Move up to `batch` pending rows to 'processing' (oldest first) and return them."""
        async with self.pool.connection() as conn, conn.cursor(row_factory=dict_row) as cur:
            # Rows stuck in 'processing' (worker restarted mid-job) go back to the queue, or fail after N tries
            await cur.execute(
                f"""UPDATE news_queue SET
                      status = CASE WHEN attempts >= {QUEUE_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
                      error_message = 'Bị gián đoạn khi đang xử lý (lần ' || attempts || ')'
                    WHERE status = 'processing' AND started_at < now() - interval '{QUEUE_STALE_MINUTES} minutes'"""
            )
            await cur.execute(
                """UPDATE news_queue q SET status = 'processing', started_at = now(), attempts = q.attempts + 1,
                          error_message = NULL
                   WHERE q.id IN (SELECT id FROM news_queue WHERE status = 'pending'
                                  ORDER BY created_at LIMIT %s FOR UPDATE SKIP LOCKED)
                   RETURNING q.id::text AS id, q.url, COALESCE(q.channel, 'ANTT') AS channel, q.attempts, q.created_at""",
                [batch],
            )
            rows = list(await cur.fetchall())
        return sorted(rows, key=lambda r: r["created_at"])

    async def finish_queue(self, queue_id: str, status: str, error: str | None = None, news_id: str | None = None) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "UPDATE news_queue SET status = %s, error_message = %s, news_id = %s::uuid, processed_at = now() "
                "WHERE id = %s::uuid",
                [status, (error or None) and error[:1000], news_id, queue_id],
            )

    async def queue_overview(self, limit: int = 50) -> dict:
        counts = await self._all("SELECT COALESCE(status, 'pending') AS status, count(*)::int AS count FROM news_queue GROUP BY 1")
        rows = await self._all(
            """SELECT id::text, url, status, channel, attempts, error_message, news_id::text,
                      created_at, processed_at
               FROM news_queue ORDER BY created_at DESC LIMIT %s""",
            [max(1, min(int(limit), 200))],
        )
        return {"counts": {r["status"]: r["count"] for r in counts}, "items": rows}

    async def retry_queue(self, queue_id: str) -> bool:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "UPDATE news_queue SET status = 'pending', attempts = 0, error_message = NULL, processed_at = NULL "
                "WHERE id = %s::uuid AND status = 'failed'",
                [queue_id],
            )
            return cur.rowcount > 0

    async def find_news_by_link(self, url: str) -> str | None:
        bare = url.rstrip("/")
        row = await self._one(
            "SELECT id::text FROM news WHERE deleted_at IS NULL AND link IN (%s, %s) ORDER BY created_at LIMIT 1",
            [bare, bare + "/"],
        )
        return row["id"] if row else None

    async def news_sources(self) -> list[dict]:
        return await self._all(
            "SELECT id::text, name, link, parent_id::text AS parent_id FROM sources WHERE deleted_at IS NULL"
        )

    async def insert_news(
        self,
        *,
        source_id: str | None,
        content: str,
        link: str,
        publish_date: datetime,
        sentiment: str | None,
        summary: str,
        keywords: str,
        screenshot: str,
        metadata: dict,
        channel: str,
    ) -> str | None:
        row = await self._one(
            """INSERT INTO news (source_id, content, link, publish_date, sentiment_id, summary, keywords, screenshot,
                                 metadata, channel)
               VALUES (%s::uuid, %s, %s, %s,
                       (SELECT id FROM sentiments WHERE deleted_at IS NULL AND name = %s LIMIT 1),
                       %s, %s, %s, %s::jsonb, %s)
               RETURNING id::text""",
            [source_id, content, link, publish_date, sentiment, summary, keywords, screenshot,
             json.dumps(metadata, ensure_ascii=False, default=str), channel],
        )
        return row["id"] if row else None

    # ---------- chat memory ----------

    async def chat_history(self, session_id: str, user_id: str, limit: int = 12) -> list[dict]:
        rows = await self._all(
            "SELECT role, content FROM ai_chat_messages WHERE session_id = %s AND user_id = %s "
            "ORDER BY id DESC LIMIT %s",
            [session_id, user_id, limit],
        )
        return list(reversed(rows))

    async def save_chat_turn(self, session_id: str, user_id: str, question: str, answer: str) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO ai_chat_messages (session_id, user_id, role, content) VALUES (%s,%s,'user',%s),(%s,%s,'assistant',%s)",
                [session_id, user_id, question, session_id, user_id, answer],
            )

    async def chat_messages(self, session_id: str, user_id: str) -> list[dict]:
        return await self._all(
            "SELECT id, session_id, role, content, created_at FROM ai_chat_messages "
            "WHERE session_id = %s AND user_id = %s ORDER BY id",
            [session_id, user_id],
        )

    async def chat_sessions(self, user_id: str, limit: int = 30) -> list[dict]:
        return await self._all(
            """SELECT m.id, m.session_id, m.role, m.content, m.created_at
               FROM ai_chat_messages m
               JOIN (SELECT session_id FROM ai_chat_messages WHERE user_id = %s
                     GROUP BY session_id ORDER BY max(id) DESC LIMIT %s) recent USING (session_id)
               WHERE m.user_id = %s ORDER BY m.id""",
            [user_id, limit, user_id],
        )

    async def delete_chat_session(self, session_id: str, user_id: str) -> int:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "DELETE FROM ai_chat_messages WHERE session_id = %s AND user_id = %s", [session_id, user_id]
            )
            return cur.rowcount
