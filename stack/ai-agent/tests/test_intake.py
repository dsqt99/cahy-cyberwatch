from datetime import datetime

from langchain_core.messages import AIMessage

from app.extract import ExtractError, extract_text, parse_published
from app.graphs.intake import build_intake_graph, match_source, normalize_analysis, platform_of
from tests.conftest import FakeRepo, ScriptedModel

URL = "https://laodong.vn/phap-luat/bat-doi-tuong-trom-cap-o-hung-yen-1234.ldo"
PAGE = {
    "title": "Bắt đối tượng trộm cắp tài sản ở Hưng Yên",
    "description": "Công an xã Kiến Xương bắt giữ đối tượng trộm cắp.",
    "body": "Ngày 30.11, Công an xã Kiến Xương (Hưng Yên) đã bắt giữ đối tượng Nguyễn Văn A về hành vi trộm cắp tài sản.",
    "published_time": "2026-11-30T08:15:00+07:00",
}
ANALYSIS = AIMessage(content='```json\n{"relevance": true, "sentiment": "tiêu cực", "summary": "Công an bắt đối tượng trộm cắp.", "keywords": ["Hưng Yên", " trộm cắp "]}\n```')


def make_fetcher(page=PAGE, error=None):
    calls = []

    async def fetch(url):
        calls.append(url)
        if error:
            raise error
        return dict(page)

    fetch.calls = calls
    return fetch


async def shoot_ok(url, platform):
    return {"previewUrl": "/webhook/screenshot-file?path=news%2Fa.png"}


async def test_intake_saves_analysed_article_with_screenshot_and_source():
    repo = FakeRepo()
    graph = build_intake_graph(repo, ScriptedModel(replies=[ANALYSIS], calls=[]), make_fetcher(), shoot_ok)
    state = await graph.ainvoke({"queue_id": "q1", "url": URL, "channel": "ANTT"})

    assert state["status"] == "done" and state["news_id"] == "news-1"
    row = repo.inserted[0]
    assert row["source_id"] == "src-laodong"  # matched by domain, not the generic 'Báo' group
    assert row["sentiment"] == "Tiêu cực" and row["keywords"] == "Hưng Yên, trộm cắp"
    assert row["publish_date"] == datetime(2026, 11, 30, 8, 15)
    assert row["screenshot"].startswith("/webhook/screenshot-file?path=")
    assert row["content"].startswith("Tiêu đề: Bắt đối tượng") and row["channel"] == "ANTT"
    assert row["metadata"]["relevance"] is True and row["metadata"]["queue_id"] == "q1"
    assert not state.get("warnings")


async def test_intake_skips_duplicate_without_calling_model():
    repo = FakeRepo()
    repo.existing_links.add(URL)
    model = ScriptedModel(replies=[ANALYSIS], calls=[])
    state = await build_intake_graph(repo, model, make_fetcher(), shoot_ok).ainvoke({"url": URL + "/"})
    assert state["status"] == "duplicate" and state["news_id"] == "old-1"
    assert model.calls == [] and repo.inserted == []


async def test_intake_fails_cleanly_on_fetch_error_and_unreadable_social_post():
    repo = FakeRepo()
    state = await build_intake_graph(repo, None, make_fetcher(error=ExtractError("Không cho phép truy cập địa chỉ nội bộ.")), shoot_ok).ainvoke({"url": "http://10.0.0.1/x"})
    assert state["status"] == "failed" and "nội bộ" in state["error"]

    login_wall = {"title": "Facebook", "description": "", "body": "", "published_time": ""}
    state = await build_intake_graph(repo, None, make_fetcher(login_wall), shoot_ok).ainvoke({"url": "https://www.facebook.com/x/posts/1"})
    assert state["status"] == "failed" and "Nguồn theo dõi" in state["error"]
    assert state["error"].startswith("Không đọc được nội dung bài viết. Bài Facebook")

    state = await build_intake_graph(repo, None, make_fetcher(error=ExtractError("Trang đích trả về HTTP 400")), shoot_ok).ainvoke({"url": "https://www.facebook.com/x/posts/2"})
    assert state["error"].startswith("Trang đích trả về HTTP 400. Bài Facebook")
    assert repo.inserted == []


async def test_intake_still_saves_when_model_and_screenshot_fail():
    async def shoot_broken(url, platform):
        raise RuntimeError("cahy_agent HTTP 500")

    repo = FakeRepo()
    bad = ScriptedModel(replies=[AIMessage(content="không phải json"), AIMessage(content="vẫn không")], calls=[])
    state = await build_intake_graph(repo, bad, make_fetcher(), shoot_broken).ainvoke({"url": URL, "channel": "PhanDong"})
    assert state["status"] == "done"
    row = repo.inserted[0]
    assert row["sentiment"] is None and row["summary"] == PAGE["description"] and row["screenshot"] == ""
    assert row["channel"] == "PhanDong"
    assert any("Phân tích AI lỗi" in w for w in state["warnings"]) and any("chụp" in w for w in state["warnings"])


def test_helpers():
    assert platform_of("https://m.facebook.com/a") == "facebook" and platform_of("https://www.tiktok.com/@a/video/1") == "tiktok"
    assert platform_of("https://vnexpress.net/a") == "news"
    assert match_source("https://www.vnexpress.net/a", [{"id": "v", "name": "VnExpress", "link": "https://vnexpress.net/rss/x.rss", "parent_id": "b"}]) == "v"
    nested = [{"id": "plus", "name": "Pháp Luật Plus", "link": "https://phapluatplus.baophapluat.vn/sitemaps/a.xml", "parent_id": "b"},
              {"id": "bpl", "name": "Báo Pháp Luật", "link": "https://baophapluat.vn/sitemaps/google-news.xml", "parent_id": "b"}]
    assert match_source("https://baophapluat.vn/a.html", nested) == "bpl"
    assert match_source("https://phapluatplus.baophapluat.vn/a.html", nested) == "plus"
    assert match_source("https://unknown.vn/a", [{"id": "b", "name": "Báo", "link": "", "parent_id": None}]) == "b"
    assert match_source("https://www.facebook.com/a", [{"id": "b", "name": "Báo", "link": "", "parent_id": None}]) is None
    assert normalize_analysis({"relevance": "false", "sentiment": "Khác", "keywords": "a, b"}) == {
        "relevance": False, "sentiment": None, "summary": "", "keywords": ["a", "b"]}
    assert parse_published("2026-11-30T01:15:00Z") == datetime(2026, 11, 30, 8, 15)
    assert parse_published("2026-11-30T08:15:00+0700") == datetime(2026, 11, 30, 8, 15)
    assert parse_published("30/11/2026 08:15") == datetime(2026, 11, 30, 8, 15)
    assert parse_published("") is None and parse_published("hôm qua") is None


def test_extract_reads_publish_time_from_meta_jsonld_and_time_tag():
    base = '<html><head>{head}</head><body><p>' + "Nội dung bài viết đủ dài để được giữ lại trong phần thân bài. " * 3 + "</p></body></html>"
    assert extract_text(base.format(head='<meta property="article:published_time" content="2026-11-30T08:15:00+07:00">'))["published_time"] == "2026-11-30T08:15:00+07:00"
    assert extract_text(base.format(head='<script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-11-29T10:00:00+07:00"}</script>'))["published_time"] == "2026-11-29T10:00:00+07:00"
    assert extract_text(base.format(head="") .replace("<body>", '<body><time datetime="2026-11-28T07:00:00+07:00">x</time>'))["published_time"] == "2026-11-28T07:00:00+07:00"
