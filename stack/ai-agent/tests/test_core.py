import json
import subprocess
import time

import pytest

from app.auth import sign_token, verify_token
from app.db import map_channel
from app.extract import ExtractError, assert_public_url, extract_text
from app.llm import parse_json_object, strip_thinking

SECRET = "test-secret"


def test_token_roundtrip_and_tamper():
    tok = sign_token({"sub": "u1", "email": "a@b.c", "role": "admin"}, SECRET)
    claims = verify_token(tok, SECRET)
    assert claims["sub"] == "u1" and claims["role"] == "admin"
    assert verify_token(tok, "other-secret") is None
    body, sig = tok.split(".")
    assert verify_token(body + "x." + sig, SECRET) is None
    assert verify_token(tok, SECRET, now_ms=int(time.time() * 1000) + 2 * 86_400_000) is None  # expired
    assert verify_token("", SECRET) is None and verify_token("garbage", SECRET) is None


def test_verifies_tokens_signed_by_postgres_api_node_code():
    """The dashboard token comes from stack/postgres-api/src/auth.js: sign it with that exact code."""
    script = (
        "process.env.AUTH_TOKEN_SECRET='test-secret';"
        "const {signToken}=require('../postgres-api/src/auth.js');"
        "process.stdout.write(signToken({sub:'7f1c',email:'admin@cahy.gov.vn',role:'admin'}));"
    )
    try:
        tok = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True, timeout=30).stdout
    except (FileNotFoundError, subprocess.CalledProcessError) as exc:  # node not on PATH
        pytest.skip(f"node unavailable: {exc}")
    claims = verify_token(tok, SECRET)
    assert claims == {**claims, "sub": "7f1c", "email": "admin@cahy.gov.vn", "role": "admin"}


def test_map_channel():
    assert map_channel("Phản Động") == "PhanDong"
    assert map_channel("PhanDong") == "PhanDong"
    assert map_channel("ANTT") == "ANTT"
    assert map_channel("all") is None and map_channel("") is None


def test_parse_json_object_handles_qwen_output():
    raw = '<think>đang nghĩ...</think>\n```json\n{"relevance": true, "keywords": ["a"]}\n```'
    assert parse_json_object(raw) == {"relevance": True, "keywords": ["a"]}
    assert parse_json_object('Kết quả: {"title": "T", "content": "C"} xong.') == {"title": "T", "content": "C"}
    assert strip_thinking("<think>unfinished reasoning") == ""
    with pytest.raises(ValueError):
        parse_json_object("không có json")


def test_extract_text_keeps_article_drops_chrome():
    html = """<html><head><title>Fallback</title><meta property="og:title" content="Nước kênh ở Hưng Yên chuyển màu trắng">
    <meta name="description" content="Một dòng kênh ở xã Kiến Xương chuyển màu trắng."></head><body>
    <header><p>Menu chuyên mục thời sự, xã hội, pháp luật, kinh doanh</p></header>
    <article><h1>Nước kênh ở Hưng Yên bất ngờ chuyển màu trắng</h1>
    <p>Sáng 30.11, lãnh đạo UBND xã Kiến Xương cho biết chính quyền đang phối hợp xử lý sự cố.</p>
    <p>ngắn</p><script>var x = 'Sáng 30.11 script content should never appear here at all';</script></article>
    <footer><p>Bản quyền thuộc về báo Lao Động, ghi rõ nguồn khi phát hành lại</p></footer></body></html>"""
    out = extract_text(html, "https://laodong.vn/x")
    assert out["title"] == "Nước kênh ở Hưng Yên chuyển màu trắng"
    assert "Tóm tắt: Một dòng kênh" in out["content"]
    assert "Sáng 30.11, lãnh đạo UBND" in out["content"]
    assert "Menu chuyên mục" not in out["content"] and "Bản quyền" not in out["content"] and "script" not in out["content"]


def test_extract_refuses_internal_addresses():
    for url in ["http://127.0.0.1:5434/api/users", "http://localhost/x", "file:///etc/passwd", "http://10.0.0.5/"]:
        with pytest.raises(ExtractError):
            assert_public_url(url)


def test_chat_rows_shape_matches_dashboard_parser():
    from datetime import UTC, datetime

    from app.main import _as_rows

    rows = _as_rows([{"id": 1, "session_id": "s", "role": "assistant", "content": "Chào", "created_at": datetime(2026, 12, 1, tzinfo=UTC)}])
    assert rows == [{"id": 1, "session_id": "s", "created_at": "2026-12-01T00:00:00+00:00",
                     "message": {"role": "assistant", "type": "ai", "content": "Chào"}}]
    json.dumps(rows)


def test_js_cookie_challenge_detection():
    from app.extract import js_cookie_challenge

    page = '<html><body><script>document.cookie="D1N=5f3b2bf718ee7b8183"+"; expires=Fri, 31 Dec 2099 23:59:59 GMT; path=/";window.location.reload(true);</script></body></html>'
    assert js_cookie_challenge(page) == "D1N=5f3b2bf718ee7b8183"
    assert js_cookie_challenge("<html><p>bài báo bình thường</p></html>") is None


def test_require_admin_or_service(monkeypatch):
    from fastapi import HTTPException
    from starlette.requests import Request

    from app.auth import require_admin_or_service
    from app.config import get_settings

    monkeypatch.setenv("WEBHOOK_TOKEN", "internal-secret-token")
    monkeypatch.setenv("AUTH_TOKEN_SECRET", SECRET)
    get_settings.cache_clear()

    def make_req(headers: list[tuple[bytes, bytes]]) -> Request:
        return Request({"type": "http", "headers": headers})

    try:
        # Valid internal service token
        svc_user = require_admin_or_service(make_req([(b"x-cahy-token", b"internal-secret-token")]))
        assert svc_user.id == "system" and svc_user.role == "admin"

        # Invalid x-cahy-token and no Bearer JWT -> 401
        with pytest.raises(HTTPException) as exc_info:
            require_admin_or_service(make_req([(b"x-cahy-token", b"wrong-token")]))
        assert exc_info.value.status_code == 401

        # Valid admin Bearer JWT fallback
        tok = sign_token({"sub": "admin-1", "email": "admin@cahy.gov.vn", "role": "admin"}, SECRET)
        admin_user = require_admin_or_service(make_req([(b"authorization", f"Bearer {tok}".encode("ascii"))]))
        assert admin_user.id == "admin-1" and admin_user.role == "admin"
    finally:
        get_settings.cache_clear()


def test_emit_langfuse_trace_noop_and_payload(monkeypatch):
    import asyncio
    import base64

    import httpx

    from app.config import get_settings
    from app.tracing import emit_langfuse_trace, utc_now_iso

    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    get_settings.cache_clear()
    try:
        disabled = get_settings()
        assert disabled.langfuse_configured is False
        sent_noop = asyncio.run(
            emit_langfuse_trace(
                disabled,
                name="noop-test",
                input_data={"q": "hi"},
                output_data={"a": "ok"},
                start_time=utc_now_iso(),
                end_time=utc_now_iso(),
            )
        )
        assert sent_noop is False

        monkeypatch.setenv("LANGFUSE_BASE_URL", "http://langfuse:3000/")
        monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf-test")
        monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf-secret")
        get_settings.cache_clear()
        enabled = get_settings()
        assert enabled.langfuse_configured is True

        captured = {}

        def handler(request: httpx.Request) -> httpx.Response:
            captured["url"] = str(request.url)
            captured["auth"] = request.headers.get("authorization")
            captured["ingestion_ver"] = request.headers.get("x-langfuse-ingestion-version")
            captured["body"] = json.loads(request.content.decode("utf-8"))
            return httpx.Response(200, json={"partialSuccess": {}})

        sent = asyncio.run(
            emit_langfuse_trace(
                enabled,
                name="cahy-cyberwatch-rag-chat",
                input_data={"query": "ANTT"},
                output_data={"answer": "OK"},
                start_time="2026-12-17T13:00:00+00:00",
                end_time="2026-12-17T13:00:01+00:00",
                session_id="sess-1",
                user_id="admin@cahy.gov.vn",
                tags=["cahy-cyberwatch", "ANTT"],
                transport=httpx.MockTransport(handler),
            )
        )
        assert sent is True
        assert captured["url"] == "http://langfuse:3000/api/public/otel/v1/traces"
        assert captured["ingestion_ver"] == "4"
        expected_auth = "Basic " + base64.b64encode(b"pk-lf-test:sk-lf-secret").decode("ascii")
        assert captured["auth"] == expected_auth
        span = captured["body"]["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
        assert span["name"] == "cahy-cyberwatch-rag-chat"
        assert len(span["traceId"]) == 32 and len(span["spanId"]) == 16
        attrs = {a["key"]: a["value"] for a in span["attributes"]}
        assert attrs["langfuse.observation.type"]["stringValue"] == "generation"
        assert attrs["langfuse.session.id"]["stringValue"] == "sess-1"
        assert attrs["langfuse.user.id"]["stringValue"] == "admin@cahy.gov.vn"
        assert [v["stringValue"] for v in attrs["langfuse.trace.tags"]["arrayValue"]["values"]] == ["cahy-cyberwatch", "ANTT"]
    finally:
        get_settings.cache_clear()
