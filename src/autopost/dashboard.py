"""Data for the web dashboard (GitHub Pages) and the actions it can start.

`build_status` reads the state, the Drive folders and the Takwin sheet and returns one JSON-ready dict:
what is left in every stream, what goes out next (slot by slot), the sheet rows, and what was published.
It never calls a model, never sends a Telegram message and never writes anything.

`apply_action` carries out one change asked from the dashboard (through the dashboard-action workflow):
edit or add a sheet row, skip / unskip a video, pause / resume automatic publishing.
"""

from __future__ import annotations

import logging
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

from .config import AppConfig, FilenameTextSource, SheetTextSource
from .content.drive_source import ContentError, DriveContent, choose_next_row
from .content.google_api import GoogleError
from .state import REPOST_SUFFIX, State, from_utc_str

log = logging.getLogger(__name__)

PAUSED = "ctl:paused"
SKIP = "ctl:skip:"
QUEUE_SHOWN = 12            # videos listed per stream
RECENT_DAYS = 30            # deliveries kept in the export
FAILED = {"failed", "gave_up", "skipped_deadline"}


class ActionError(Exception):
    pass


def _iso(dt: datetime | None, tz) -> str | None:
    return dt.astimezone(tz).strftime("%Y-%m-%dT%H:%M") if dt else None


def _sheet_url(src: SheetTextSource) -> str:
    return f"https://docs.google.com/spreadsheets/d/{src.sheet_id}/edit"


def _video_title(app: AppConfig, content: DriveContent, brand: str, video) -> str:
    """The title the video would be posted with, from cached checks only (never calls a model)."""
    from .control import Controller
    return Controller(app, content.state, content, None, None)._title_of(brand, video)


def _checked(app: AppConfig, content: DriveContent, brand: str, stream: str, video) -> bool | None:
    cfg = app.brands[brand].title_guard
    if cfg is None or not cfg.enabled or not isinstance(app.brands[brand].text_source, FilenameTextSource):
        return None
    try:
        return content.checked(brand, stream, video)
    except Exception:  # noqa: BLE001 - a cosmetic flag must never break the export
        return False


def build_status(app: AppConfig, state: State, content: DriveContent | None, now: datetime) -> dict:
    tz = app.settings.tz
    now = now.astimezone(tz)
    today = now.date()
    out: dict = {
        "generated_at": _iso(now, tz),
        "generated_utc": now.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "timezone": str(tz),
        "paused": bool(state.kv_get(PAUSED)),
        "brands": [],
        "slots": [],
        "posts": [],
        "buffer": [],
        "problems": [],
    }

    queues: dict[tuple[str, str], list[dict]] = {}
    for brand in app.enabled_brands():
        fb = brand.platforms.get("facebook")
        b = {"id": brand.id, "name": brand.name, "streams": [], "sheet": None, "slots": list(brand.slots),
             "page": (fb.page_id if fb is not None and fb.page_id else brand.id)}
        src = brand.text_source
        if isinstance(src, SheetTextSource) and content is not None:
            b["sheet"] = _sheet_status(src, state, content, brand.id, tz, out["problems"])
        for name, stream in brand.streams.items():
            s = {"name": name, "slots": list(stream.slots), "fallback": stream.fallback,
                 "platforms": brand.enabled_platforms(name), "per_day": brand.slots_per_day(name),
                 "folder": f"https://drive.google.com/drive/folders/{stream.drive_folder_id}",
                 "total": None, "used": None, "left": None, "days_left": None, "queue": [], "skipped": []}
            used_ids = state.used_source_ids(brand.id, name)
            s["posted_count"] = len(used_ids)
            if content is not None:
                try:
                    listing = content.listing(brand.id, name)
                    unused = content.unused(brand.id, name)
                except ContentError as exc:
                    out["problems"].append(f"{brand.name}/{name}: {exc}")
                    unused, listing = None, None
                if listing is not None:
                    s["total"] = len(listing)
                    s["used"] = sum(1 for v in listing if v.id in used_ids)
                    s["left"] = len(unused)
                    s["days_left"] = round(len(unused) / s["per_day"], 1) if s["per_day"] else None
                    q = []
                    for i, v in enumerate(unused):
                        item = {"id": v.id, "name": v.name, "link": v.web_link,
                                "created": _iso(v.created, tz)}
                        if i < QUEUE_SHOWN:
                            item["title"] = _video_title(app, content, brand.id, v)
                            item["checked"] = _checked(app, content, brand.id, name, v)
                            info = content.probe(v)
                            item["seconds"] = round(info.duration_s) if info and info.duration_s else None
                        q.append(item)
                    queues[(brand.id, name)] = q
                    s["queue"] = q[:QUEUE_SHOWN]
                    s["skipped"] = [{"id": v.id, "name": v.name, "link": v.web_link} for v in listing
                                    if v.id not in used_ids and state.kv_get(SKIP + v.id)]
            if brand.facebook_repost is not None and name in brand.streams:
                before = brand.facebook_repost.before
                s["fb_repost_left"] = len(state.facebook_repost_candidates(brand.id, name, before))
            b["streams"].append(s)
        out["brands"].append(b)

    out["slots"] = _upcoming(app, state, queues, out["brands"], now)
    out["posts"], out["stats"] = _published(app, state, now)
    for acct in app.settings.buffer_accounts:
        out["buffer"].append({"account": acct,
                              "last_24h": state.buffer_requests_since(acct, now - timedelta(days=1))})
    out["today"] = today.isoformat()
    return out


def _sheet_status(src: SheetTextSource, state: State, content: DriveContent, brand: str, tz,
                  problems: list[str]) -> dict:
    sheet = {"url": _sheet_url(src), "rows": [], "next_row": None, "start_row": src.start_row,
             "columns": dict(src.columns), "posted_at_column": src.posted_at_column}
    try:
        rows = content.sheet_rows(brand)
    except ContentError as exc:
        problems.append(f"{brand} sheet: {exc}")
        return sheet
    for r in rows:
        sheet["rows"].append({"row": r.number, "caption": r.values.get("caption", ""),
                              "title": r.values.get("title", ""), "posted_at": _iso(r.posted_at, tz)})
    try:
        sheet["next_row"] = choose_next_row(rows, state.caption_cursor(brand), src.start_row).number
    except ContentError as exc:
        problems.append(f"{brand} sheet: {exc}")
    usable = [r for r in rows if all(r.values.values())]
    sheet["usable"] = len(usable)
    sheet["never_posted"] = sum(1 for r in usable if r.posted_at is None)
    return sheet


def _upcoming(app: AppConfig, state: State, queues: dict, brands: list[dict], now: datetime) -> list[dict]:
    """Today's and tomorrow's slots, each with the video (and sheet text) that is next in line for it."""
    tz = app.settings.tz
    today = now.date()
    taken: Counter = Counter()
    sheets = {b["id"]: b["sheet"] for b in brands if b.get("sheet")}
    sheet_next: dict[str, int | None] = {k: v.get("next_row") for k, v in sheets.items()}
    rows_by_brand = {k: [r for r in v["rows"] if r["caption"] and r["title"]] for k, v in sheets.items()}
    slots = []
    for s in state.slots(days=[today, today + timedelta(days=1)]):
        if s.brand not in app.brands:
            continue
        brand = app.brands[s.brand]
        item = {"brand": s.brand, "brand_name": brand.name, "slot": s.slot, "date": s.slot_date.isoformat(),
                "time": _iso(s.target, tz), "deadline": _iso(s.deadline, tz), "status": s.status, "note": s.note,
                "videos": [], "deliveries": []}
        for p in state.posts_for_slot(s.brand, s.slot_date, s.slot):
            for d in state.deliveries(p["id"]):
                item["deliveries"].append({"stream": p["stream"], "platform": d.platform, "status": d.status,
                                           "url": d.url})
            if not p["stream"].endswith(REPOST_SUFFIX):
                item["videos"].append({"stream": p["stream"], "name": p["source_name"], "done": True,
                                       "title": _title_from_vars(p["variables_json"]) or p["source_name"]})
        if s.status in ("scheduled", "in_progress") and not item["videos"]:
            for stream in brand.streams_for_slot(s.slot):
                pick, used_stream = _take(brand, stream, queues, taken)
                if pick:
                    item["videos"].append({"stream": used_stream, "name": pick["name"], "done": False,
                                           "title": pick.get("title") or pick["name"], "id": pick["id"]})
            if s.brand in sheet_next and sheet_next[s.brand] is not None:
                rows = rows_by_brand[s.brand]
                row = next((r for r in rows if r["row"] == sheet_next[s.brand]), None)
                if row:
                    item["text_row"] = row["row"]
                    item["caption"] = row["caption"]
                    item["title"] = row["title"]
                    later = [r for r in rows if r["row"] > row["row"]]
                    sheet_next[s.brand] = (later[0] if later else rows[0])["row"] if rows else None
        slots.append(item)
    return slots


def _take(brand, stream: str, queues: dict, taken: Counter):
    seen = set()
    while stream and stream not in seen:
        seen.add(stream)
        q = queues.get((brand.id, stream), [])
        i = taken[(brand.id, stream)]
        if i < len(q):
            taken[(brand.id, stream)] += 1
            return q[i], stream
        stream = brand.streams[stream].fallback
    return None, None


def _title_from_vars(raw: str | None) -> str | None:
    import json
    try:
        v = json.loads(raw or "{}")
    except ValueError:
        return None
    return v.get("title")


def _published(app: AppConfig, state: State, now: datetime) -> tuple[list[dict], dict]:
    tz = app.settings.tz
    since = (now - timedelta(days=RECENT_DAYS)).date().isoformat()
    rows = state._exec(
        "SELECT p.id, p.brand, p.stream, p.slot_date, p.slot, p.source_name, p.variables_json, p.status AS pstatus,"
        " d.platform, d.status, d.url, d.last_error, d.updated_utc"
        " FROM posts p JOIN deliveries d ON d.post_id=p.id WHERE p.slot_date>=? ORDER BY p.id DESC, d.position",
        (since,)).fetchall()
    posts: dict[int, dict] = {}
    for r in rows:
        p = posts.setdefault(r["id"], {
            "id": r["id"], "brand": r["brand"], "stream": r["stream"].split("~")[0],
            "repost": r["stream"].endswith(REPOST_SUFFIX), "date": r["slot_date"], "slot": r["slot"],
            "title": _title_from_vars(r["variables_json"]) or r["source_name"], "status": r["pstatus"],
            "deliveries": [], "when": None})
        when = _iso(from_utc_str(r["updated_utc"]), tz)
        p["when"] = max(p["when"] or "", when or "")
        url = r["url"] if (r["url"] or "").startswith("http") else None
        p["deliveries"].append({"platform": r["platform"], "status": r["status"], "url": url,
                                "error": (r["last_error"] or "")[:240] or None, "when": when})

    # totals over the whole history, per brand and platform
    totals: dict = defaultdict(lambda: defaultdict(Counter))
    for r in state._exec("SELECT p.brand, d.platform, d.status FROM posts p JOIN deliveries d ON d.post_id=p.id"):
        bucket = "sent" if r["status"] == "sent" else "manual" if r["status"] == "manual" else \
            "failed" if r["status"] in FAILED else "pending"
        totals[r["brand"]][r["platform"]][bucket] += 1
    daily: dict = defaultdict(Counter)
    for p in posts.values():
        for d in p["deliveries"]:
            if d["status"] == "sent":
                daily[p["date"]][f'{p["brand"]}|{d["platform"]}'] += 1
    stats = {"totals": {b: {pl: dict(c) for pl, c in v.items()} for b, v in totals.items()},
             "daily": [{"date": day, "counts": dict(c)} for day, c in sorted(daily.items())]}
    return list(posts.values()), stats


# ---------------------------------------------------------------- actions


def apply_action(app: AppConfig, state: State, content: DriveContent | None, action: str, *, brand: str = "",
                 row: int | None = None, caption: str = "", title: str = "", video: str = "",
                 now: datetime | None = None) -> str:
    """One change asked from the dashboard. Returns a short report; raises ActionError when refused."""
    if action in ("pause", "resume"):
        state.kv_set(PAUSED, "1" if action == "pause" else "")
        return "paused" if action == "pause" else "resumed"
    if action in ("skip", "unskip"):
        if not video or len(video) > 128 or not all(c.isalnum() or c in "-_" for c in video):
            raise ActionError("a Drive file id is required")
        state.kv_set(SKIP + video, "1" if action == "skip" else "")
        return f"{action} {video}"
    if action in ("sheet-update", "sheet-add"):
        if brand not in app.brands or not isinstance(app.brands[brand].text_source, SheetTextSource):
            raise ActionError(f"{brand!r} has no sheet")
        if content is None:
            raise ActionError("Google credentials are missing")
        caption, title = caption.strip(), title.strip()
        if not caption or not title:
            raise ActionError("both the dua (caption) and the title are required")
        if len(title) > 100:
            raise ActionError(f"the title is {len(title)} characters; YouTube allows 100")
        src: SheetTextSource = app.brands[brand].text_source
        rows = content.sheet_rows(brand)
        if action == "sheet-add":
            row = (max((r.number for r in rows), default=src.header_rows) + 1)
        elif row is None or row <= src.header_rows or row not in {r.number for r in rows}:
            raise ActionError(f"row {row} is not a data row of the sheet")
        tab = content.sheet_tab(brand)
        try:
            content.client.write_cell(src.sheet_id, f"{tab}!{src.columns['caption']}{row}", caption)
            content.client.write_cell(src.sheet_id, f"{tab}!{src.columns['title']}{row}", title)
        except GoogleError as exc:
            raise ActionError(f"could not write the sheet: {exc}") from exc
        return f"{'added' if action == 'sheet-add' else 'updated'} sheet row {row}"
    raise ActionError(f"unknown action {action!r}")


def now_utc() -> datetime:
    return datetime.now(timezone.utc)
