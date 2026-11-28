"""Read-only Juliang adapter. Media requests never pass through this module."""
import asyncio
import hashlib
import http.client
import ipaddress
import json
import re
import socket
import ssl
import time
from html.parser import HTMLParser
from urllib.parse import urlsplit

from app.core.exceptions import BadRequestError, ConflictError, NotFoundError
from .client import fetch_json
from .cache import MetadataCache


class TextOnly(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)


def plain(value, limit):
    parser = TextOnly()
    parser.feed(str(value or ""))
    return " ".join(parser.parts).strip()[:limit]


cache = MetadataCache()

ENDPOINT = "https://api.juliang.live/api/provide/vod/"
PAGE_SIZE = 20
_requests = asyncio.Semaphore(2)
_identifier = re.compile(r"[1-9][0-9]{0,18}\Z")


def identifier(value) -> str:
    # Python's JSON parser preserves large integers; send string IDs to JavaScript.
    text = str(value)
    if isinstance(value, bool) or not _identifier.fullmatch(text):
        raise BadRequestError("Invalid Juliang data", reason="juliang_probe_payload")
    return text


def public_url(value) -> str:
    if not isinstance(value, str):
        return ""
    url = value.strip()
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        if (parsed.scheme not in ("http", "https") or not host or "." not in host
                or parsed.username is not None or parsed.password is not None
                or "\\" in url or any(ord(c) < 33 or ord(c) == 127 for c in url)
                or host.endswith((".localhost", ".local"))):
            return ""
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            return url
        return url if address.is_global else ""
    except ValueError:
        return ""


def summary(row: dict) -> dict:
    return {
        "id": identifier(row.get("vod_id")),
        "title": plain(row.get("vod_name"), 255),
        "category": plain(row.get("type_name"), 100),
        "year": plain(row.get("vod_year"), 32),
        "area": plain(row.get("vod_area"), 100),
        "remarks": plain(row.get("vod_remarks"), 255),
        "updated_at": plain(row.get("vod_time"), 64),
        "poster": public_url(row.get("vod_pic")),
    }


def share_url(value) -> str:
    url = public_url(value)
    if not url:
        return ""
    parsed = urlsplit(url)
    try:
        if (parsed.scheme == "https" and parsed.port in (None, 443)
                and re.fullmatch(r"jimaoys[0-9]{1,3}\.com", parsed.hostname or "")
                and re.fullmatch(r"/s/[0-9a-f]{32}", parsed.path) and not parsed.fragment):
            return url
    except ValueError:
        pass
    return ""


def parse_detail(row: dict, *, include_share_urls: bool = False) -> dict:
    result = {**summary(row), "description": plain(row.get("vod_content"), 4000),
              "director": plain(row.get("vod_director"), 500), "cast": plain(row.get("vod_actor"), 1000)}
    groups = str(row.get("vod_play_from") or "").split("$$$")
    playlists = str(row.get("vod_play_url") or "").split("$$$")
    if len(groups) != len(playlists) or len(groups) > 32:
        raise BadRequestError("Invalid Juliang playback groups", reason="juliang_probe_payload")
    shares: dict[str, list[str]] = {}
    for group, playlist in zip(groups, playlists):
        if group != "jlplayer":
            continue
        for entry in playlist.split("#"):
            label, separator, raw_url = entry.partition("$")
            url = share_url(raw_url)
            if separator and url:
                shares.setdefault(label.strip(), []).append(url)
    lines, ignored = [], []
    for index, (group, playlist) in enumerate(zip(groups, playlists)):
        episodes = []
        entries = playlist.split("#") if playlist else []
        if len(entries) > 5000:
            raise BadRequestError("Juliang playlist is too large", reason="juliang_probe_payload")
        for position, entry in enumerate(entries):
            label, separator, raw_url = entry.partition("$")
            url = public_url(raw_url if separator else entry)
            if not url or not urlsplit(url).path.lower().endswith(".m3u8"):
                continue
            # Keep the entire upstream label; season 1 episode 1 and season 2
            # episode 1 must remain separate entries in this diagnostic page.
            key = hashlib.sha256(f"{result['id']}\0{index}\0{position}\0{entry}".encode()).hexdigest()
            matching_shares = shares.get(label.strip(), []) if separator else []
            episode = {"key": key, "label": plain(label, 255) if separator else str(position + 1),
                       "url": url, "can_expand": len(matching_shares) == 1}
            if include_share_urls and len(matching_shares) == 1:
                episode["_share_url"] = matching_shares[0]
            episodes.append(episode)
        if episodes:
            lines.append({"key": f"{index}:{group}", "name": plain(group, 100), "episodes": episodes})
        elif group:
            ignored.append(plain(group, 100))
    return {**result, "lines": lines, "ignored_groups": ignored}


async def request_metadata(params: dict) -> dict:
    async with _requests:
        try:
            return await asyncio.to_thread(fetch_json, ENDPOINT, params)
        except BadRequestError as exc:
            raise BadRequestError("Juliang metadata request failed", reason="juliang_probe_unavailable") from exc
        except (OSError, http.client.HTTPException, ValueError, UnicodeError) as exc:
            raise BadRequestError("Juliang metadata request failed", reason="juliang_probe_unavailable") from exc


def count(value, default=0) -> int:
    try:
        return max(0, int(value))
    except (ValueError, TypeError, OverflowError):
        return default


async def search(q: str, category: int, hours: int, page: int) -> dict:
    params = {"ac": "list", "pg": page, "pagesize": PAGE_SIZE}
    if q.strip():
        params["wd"] = q.strip()
    if category:
        params["t"] = category
    if hours:
        params["h"] = hours
    data = await request_metadata(params)
    rows, categories = data.get("list"), data.get("class", [])
    if not isinstance(rows, list) or not isinstance(categories, list) or any(not isinstance(row, dict) for row in rows + categories):
        raise BadRequestError("Invalid Juliang list", reason="juliang_probe_payload")
    return {
        "page": count(data.get("page"), page), "page_count": count(data.get("pagecount")),
        "total": count(data.get("total")), "page_size": PAGE_SIZE,
        "categories": [{"id": identifier(row.get("type_id")), "parent_id": str(row.get("type_pid") or "0"),
                        "name": plain(row.get("type_name"), 100)} for row in categories],
        "items": [summary(row) for row in rows],
    }


async def detail_row(content_id: str) -> dict:
    content_id = identifier(content_id)
    data = await request_metadata({"ac": "detail", "ids": content_id, "plot": 0})
    rows = data.get("list")
    if not isinstance(rows, list):
        raise BadRequestError("Invalid Juliang detail", reason="juliang_probe_payload")
    if not rows:
        raise NotFoundError("Juliang title not found", reason="juliang_probe_missing")
    if len(rows) != 1 or not isinstance(rows[0], dict) or identifier(rows[0].get("vod_id")) != content_id:
        raise BadRequestError("Juliang content identity mismatch", reason="juliang_probe_payload")
    return rows[0]


async def detail(content_id: str) -> dict:
    return parse_detail(await detail_row(content_id))


class ShareBootParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.inside = False
        self.parts: list[str] = []
        self.matches = 0

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.inside = dict(attrs).get("id") == "share-boot"
            if self.inside:
                self.matches += 1

    def handle_data(self, data):
        if self.inside:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == "script":
            self.inside = False


def parse_share_sources(html: str, content_id: str) -> list[dict]:
    parser = ShareBootParser()
    parser.feed(html)
    try:
        boot = json.loads("".join(parser.parts))
        if parser.matches != 1 or not isinstance(boot, dict) or identifier(boot.get("contentId")) != content_id:
            raise ValueError()
        sources = boot.get("sources")
        if not isinstance(sources, list) or len(sources) > 64:
            raise ValueError()
        lines = []
        for index, source in enumerate(sources):
            if not isinstance(source, dict) or source.get("targetKind", "HLS_MANIFEST") != "HLS_MANIFEST":
                continue
            url = public_url(source.get("url"))
            if not url or not urlsplit(url).path.lower().endswith(".m3u8"):
                continue
            lines.append({"key": str(index), "name": plain(source.get("label") or source.get("id"), 100),
                          "source_id": plain(source.get("id"), 128),
                          "url": url, "smart": source.get("id") == "smart" or urlsplit(url).path.endswith("/smart.m3u8")})
        if not lines:
            raise ValueError()
        return lines
    except (ValueError, TypeError) as exc:
        raise BadRequestError("Invalid Juliang line data", reason="juliang_probe_payload") from exc


def fetch_share_page(url: str) -> str:
    """Fetch only an API-provided public share page, never a media playlist."""
    if not share_url(url):
        raise ValueError("Unsupported share page")
    parsed = urlsplit(url)
    addresses = socket.getaddrinfo(parsed.hostname, 443, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(row[4][0]).is_global for row in addresses):
        raise ValueError("Share page address is not public")
    conn = http.client.HTTPSConnection(parsed.hostname, timeout=12)
    raw = socket.create_connection((addresses[0][4][0], 443), timeout=12)
    try:
        conn.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=parsed.hostname)
        path = parsed.path + ("?" + parsed.query if parsed.query else "")
        conn.request("GET", path, headers={"Accept": "text/html", "Accept-Encoding": "identity", "User-Agent": "iCinema/1.0"})
        response = conn.getresponse()
        # No redirects, scripts, cookies, player runtime or video requests.
        limit = 512 * 1024
        if (response.status != 200 or response.getheader("Content-Encoding", "identity").lower() != "identity"
                or int(response.getheader("Content-Length", "0")) > limit):
            raise ValueError("Unexpected share page response")
        chunks, size, deadline = [], 0, time.monotonic() + 12
        while size <= limit:
            if time.monotonic() >= deadline:
                raise TimeoutError("Share page read deadline exceeded")
            chunk = response.read1(min(65536, limit + 1 - size))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
        if size > limit:
            raise ValueError("Share page is too large")
        return b"".join(chunks).decode("utf-8-sig")
    finally:
        conn.close()
        raw.close()


async def playback_lines(content_id: str, episode_key: str, *, row: dict | None = None) -> dict:
    data = parse_detail(row if row is not None else await detail_row(content_id), include_share_urls=True)
    episode = next((episode for line in data["lines"] for episode in line["episodes"] if episode["key"] == episode_key), None)
    if not episode:
        raise BadRequestError("Juliang episodes changed", reason="juliang_probe_changed")
    if not episode.get("_share_url"):
        return {"lines": [{"key": "original", "name": "jlm3u8", "source_id": "jlm3u8", "url": episode["url"], "smart": True}]}
    async with _requests:
        try:
            html = await asyncio.to_thread(fetch_share_page, episode["_share_url"])
        except (OSError, http.client.HTTPException, ValueError, UnicodeError) as exc:
            raise BadRequestError("Juliang line request failed", reason="juliang_probe_lines_unavailable") from exc
    return {"lines": parse_share_sources(html, content_id)}


async def cached_search(q: str, category: int, hours: int, page: int) -> dict:
    q = q.strip()
    result = await cache.get(("search", q, category, hours, page), 60,
                             lambda: search(q, category, hours, page))
    for item in result["items"]:
        cache.put(("summary", item["id"]), 300, item)
    return result


async def cached_categories() -> list[dict]:
    async def load():
        # The upstream includes its taxonomy in list responses. Ask for only
        # one item and return taxonomy alone; opening the dialog is not a search.
        data = await request_metadata({"ac": "list", "pg": 1, "pagesize": 1})
        rows = data.get("class")
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise BadRequestError("Invalid Juliang categories", reason="juliang_probe_payload")
        return [{"id": identifier(row.get("type_id")), "parent_id": str(row.get("type_pid") or "0"),
                 "name": plain(row.get("type_name"), 100)} for row in rows]
    return await cache.get(("categories",), 600, load)


async def cached_row(content_id: str, *, refresh: bool = False) -> dict:
    content_id = identifier(content_id)
    return await cache.get(("detail", content_id), 300, lambda: detail_row(content_id), refresh=refresh)


async def cached_detail(content_id: str) -> dict:
    row = await cached_row(content_id)
    cache.put(("summary", identifier(content_id)), 300, summary(row))
    return parse_detail(row)


async def cached_summary(content_id: str) -> dict:
    content_id = identifier(content_id)
    async def load():
        return summary(await cached_row(content_id))
    return await cache.get(("summary", content_id), 300, load)


async def cached_playback(content_id: str, episode_key: str, *, refresh: bool = False) -> dict:
    content_id = identifier(content_id)
    async def load():
        row = await cached_row(content_id, refresh=refresh)
        result = await playback_lines(content_id, episode_key, row=row)
        detail = parse_detail(row)
        episode = next(ep for group in detail["lines"] for ep in group["episodes"] if ep["key"] == episode_key)
        return {**result, "title": detail["title"], "episode_title": episode["label"]}
    result = await cache.get(("playback", content_id, episode_key), 180, load, refresh=refresh)
    snapshot = {**result, "content_id": content_id, "episode_key": episode_key}
    version = hashlib.sha256(json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    # Keep the exact candidates the user saw briefly selectable, even after a
    # background refresh. Active playback is pinned separately in the room DB.
    cache.put(("selection", version), 600, snapshot)
    return {"lines": result["lines"], "version": version}


def resolve_selection(data: dict) -> tuple[str, dict]:
    allowed = {"source_type", "content_id", "episode_key", "line_key", "version", "expected_source_revision", "anchor_ts_ms"}
    if set(data) - allowed:
        raise BadRequestError(reason="juliang_invalid_selection")
    content_id = identifier(data.get("content_id"))
    episode_key, version, line_key = data.get("episode_key"), data.get("version"), data.get("line_key")
    if (not isinstance(episode_key, str) or not re.fullmatch(r"[0-9a-f]{64}", episode_key)
            or not isinstance(version, str) or not re.fullmatch(r"[0-9a-f]{64}", version)
            or not isinstance(line_key, str) or not 0 < len(line_key) <= 64):
        raise BadRequestError(reason="juliang_invalid_selection")
    snapshot = cache.peek(("selection", version))
    if snapshot is None:
        raise ConflictError(reason="juliang_selection_expired")
    if snapshot["content_id"] != content_id or snapshot["episode_key"] != episode_key:
        raise BadRequestError(reason="juliang_invalid_selection")
    line = next((line for line in snapshot["lines"] if line["key"] == line_key), None)
    if not line:
        raise BadRequestError(reason="juliang_invalid_selection")
    return line["url"], {"content_id": content_id, "episode_key": episode_key, "line_key": line_key,
                         "version": version, "title": snapshot["title"], "episode_title": snapshot["episode_title"],
                         "line_label": line["name"], "line_source_id": line.get("source_id", "")}
