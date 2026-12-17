"""Static text extraction from a web page (replaces the n8n get-post-content webhook)."""

from __future__ import annotations

import ipaddress
import re
import socket
from datetime import datetime
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

import httpx
from bs4 import BeautifulSoup

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


class ExtractError(ValueError):
    pass


def assert_public_url(url: str) -> None:
    """Refuse non-http(s) URLs and hosts that resolve to private/loopback addresses (no SSRF into the stack)."""
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ExtractError("URL phải bắt đầu bằng http:// hoặc https://")
    try:
        infos = socket.getaddrinfo(parsed.hostname, None)
    except socket.gaierror as exc:
        raise ExtractError(f"Không phân giải được tên miền {parsed.hostname}") from exc
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ExtractError("Không cho phép truy cập địa chỉ nội bộ.")


def _jsonld_date(soup: BeautifulSoup) -> str:
    for tag in soup.find_all("script", attrs={"type": "application/ld+json"}):
        match = re.search(r'"datePublished"\s*:\s*"([^"]+)"', tag.string or tag.get_text() or "")
        if match:
            return match.group(1).strip()
    return ""


def extract_text(html: str, url: str = "") -> dict:
    soup = BeautifulSoup(html or "", "html.parser")

    def meta(*names: str) -> str:
        for name in names:
            tag = (
                soup.find("meta", attrs={"property": name})
                or soup.find("meta", attrs={"name": name})
                or soup.find("meta", attrs={"itemprop": name})
            )
            if tag and tag.get("content"):
                return " ".join(str(tag["content"]).split())
        return ""

    title = meta("og:title") or (" ".join(soup.title.get_text().split()) if soup.title else "")
    desc = meta("og:description", "description")
    published = meta("article:published_time", "datePublished", "pubdate", "publishdate", "og:published_time") or _jsonld_date(soup)
    if not published:
        time_tag = soup.find("time", attrs={"datetime": True})
        published = str(time_tag["datetime"]).strip() if time_tag else ""
    for tag in soup(["script", "style", "noscript", "header", "footer", "nav", "aside", "form", "iframe"]):
        tag.decompose()
    # Article body = the parent holding the most paragraph text (same idea as the screenshot cropper);
    # the first <article> on many sites is a related-news card, not the story.
    blocks: dict[int, tuple[object, int]] = {}
    for p in soup.find_all("p"):
        n = len(" ".join(p.get_text(" ").split()))
        if n >= 35 and p.parent is not None:
            el, total = blocks.get(id(p.parent), (p.parent, 0))
            blocks[id(p.parent)] = (el, total + n)
    best = max(blocks.values(), key=lambda b: b[1], default=(None, 0))
    root = best[0] if best[1] >= 300 else (soup.find("article") or soup.find("main") or soup.body or soup)
    paragraphs: list[str] = []
    for el in root.find_all(["h2", "h3", "p", "li"]):
        text = " ".join(el.get_text(" ").split())
        if len(text) >= 35 and text not in paragraphs:
            paragraphs.append(text)
    body = "\n\n".join(paragraphs[:40])
    content = "\n\n".join(p for p in [f"Tiêu đề: {title}" if title else "", f"Tóm tắt: {desc}" if desc else "", body] if p)
    return {
        "ok": bool(content),
        "url": url,
        "title": title,
        "description": desc,
        "body": body,
        "published_time": published,
        "content": content or desc or title,
        "text": content or desc or title,
    }


def parse_published(value: str, tz: str = "Asia/Ho_Chi_Minh"):
    """Article publish time -> Vietnam wall-clock naive datetime (news.publish_date convention), or None."""
    text = (value or "").strip()
    if not text:
        return None
    text = text.replace("Z", "+00:00")
    text = re.sub(r"([+-]\d{2})(\d{2})$", r"\1:\2", text)  # +0700 -> +07:00
    for candidate in (text, text.replace(" ", "T", 1)):
        try:
            dt = datetime.fromisoformat(candidate)
            break
        except ValueError:
            dt = None
    if dt is None:
        for fmt in ("%d/%m/%Y %H:%M", "%d/%m/%Y"):
            try:
                dt = datetime.strptime(text[:16], fmt)
                break
            except ValueError:
                continue
    if dt is None:
        return None
    if dt.tzinfo is not None:
        dt = dt.astimezone(ZoneInfo(tz)).replace(tzinfo=None)
    return dt


_COOKIE_CHALLENGE = re.compile(r'document\.cookie\s*=\s*"([A-Za-z0-9_\-]+=[A-Za-z0-9_\-]+)', re.I)


def js_cookie_challenge(html: str) -> str | None:
    """'name=value' when the page is only a script that sets a cookie and reloads itself."""
    if not html or len(html) > 2000 or "reload" not in html:
        return None
    match = _COOKIE_CHALLENGE.search(html)
    return match.group(1) if match else None


async def _check_hop(request: httpx.Request) -> None:
    assert_public_url(str(request.url))  # every redirect hop too


async def fetch_and_extract(url: str, timeout: float = 30.0) -> dict:
    assert_public_url(url)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, event_hooks={"request": [_check_hop]}, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
    }) as client:
        res = await client.get(url)
        cookie = js_cookie_challenge(res.text)
        if cookie:  # e.g. laodong.vn: tiny page that sets a cookie and reloads
            name, _, value = cookie.partition("=")
            client.cookies.set(name, value)
            res = await client.get(url)
    if res.status_code >= 400:
        raise ExtractError(f"Trang đích trả về HTTP {res.status_code}")
    result = extract_text(res.text, url)
    if not result["content"]:
        result["content"] = f"Không trích xuất được văn bản tĩnh từ {url}"
    return result
