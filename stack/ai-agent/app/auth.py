"""Bearer tokens issued by postgres-api (/api/auth/login): base64url(JSON payload) + "." + HMAC-SHA256.

Mirrors stack/postgres-api/src/auth.js (signToken / verifyToken) so the dashboard session works here unchanged.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request

from .config import get_settings


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def sign_token(payload: dict, secret: str, ttl_ms: int = 86_400_000) -> str:
    """Same format as postgres-api signToken (used by tests and internal tooling)."""
    claims = {**payload, "exp": int(time.time() * 1000) + ttl_ms}
    body = _b64url(json.dumps(claims, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    sig = _b64url(hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{sig}"


def verify_token(token: str, secret: str, now_ms: int | None = None) -> dict | None:
    if not token or "." not in token:
        return None
    body, _, sig = token.partition(".")
    expected = _b64url(hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest())
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        claims = json.loads(_b64url_decode(body))
    except (ValueError, json.JSONDecodeError):
        return None
    exp = claims.get("exp")
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    if exp and now > exp:
        return None
    return claims


@dataclass(frozen=True)
class User:
    id: str
    email: str
    role: str

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


def current_user(request: Request) -> User:
    auth = request.headers.get("authorization", "")
    token = auth[7:].strip() if auth.startswith("Bearer ") else ""
    claims = verify_token(token, get_settings().auth_secret)
    if not claims or not claims.get("sub"):
        raise HTTPException(status_code=401, detail="Yêu cầu đăng nhập để dùng chức năng AI.")
    return User(id=str(claims["sub"]), email=str(claims.get("email") or ""), role=str(claims.get("role") or "guest"))


def require_admin(user: User = Depends(current_user)) -> User:
    if not user.is_admin:
        raise HTTPException(status_code=403, detail="Chỉ tài khoản Quản trị (Admin) mới có quyền thực hiện thao tác này.")
    return user


def require_admin_or_service(request: Request) -> User:
    token = request.headers.get("x-cahy-token", "").strip()
    expected = get_settings().webhook_token.strip()
    if expected and token and hmac.compare_digest(token, expected):
        return User(id="system", email="system@internal", role="admin")
    return require_admin(current_user(request))
