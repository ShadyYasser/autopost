"""Web dashboard: the status export and the actions it can ask for."""

import json
from datetime import datetime, timedelta

import pytest

from autopost.dashboard import PAUSED, SKIP, ActionError, apply_action, build_status
from datetime import timezone
UTC = timezone.utc

from test_drive_source import make


def at(day, hh, mm=0):
    return datetime(2026, 10, day, hh, mm, tzinfo=UTC)


def test_export_counts_what_is_left_and_who_is_next(app, tmp_path):
    content, state, client = make(app, tmp_path)
    state.create_post("takwin", "main", at(27, 0).date(), "fajr", "v1", "1.mp4", None, 3, {"title": "t3"},
                      [("facebook", "direct")], at(27, 2))
    state.insert_slot("takwin", at(28, 0).date(), "maghrib", at(28, 14, 30), None, None, at(27, 3))
    state.insert_slot("takwin", at(28, 0).date(), "third", at(28, 19), None, "night", at(27, 3))
    status = build_status(app, state, content, at(28, 10))
    json.dumps(status, ensure_ascii=False)                          # JSON-ready

    takwin = next(b for b in status["brands"] if b["id"] == "takwin")
    main = takwin["streams"][0]
    assert (main["total"], main["used"], main["left"]) == (3, 1, 2)
    assert [v["id"] for v in main["queue"]] == ["v2", "v3"]
    assert main["days_left"] == round(2 / 3, 1)
    sheet = takwin["sheet"]
    assert [r["row"] for r in sheet["rows"]] == [2, 3, 4]
    assert sheet["next_row"] == 4                                  # after the last posted row (3)

    slots = [s for s in status["slots"] if s["brand"] == "takwin"]
    assert [s["slot"] for s in slots] == ["maghrib", "third"]
    assert [s["videos"][0]["id"] for s in slots] == ["v2", "v3"]   # each slot takes the next video in line
    assert [s["text_row"] for s in slots] == [4, 2]                # and the next sheet row, wrapping around
    assert status["paused"] is False and status["problems"] == []


def test_export_without_google_still_reports_the_state(app, tmp_path):
    content, state, _ = make(app, tmp_path)
    status = build_status(app, state, None, at(28, 10))
    assert status["brands"][0]["streams"][0]["left"] is None


def test_skip_unskip_and_pause(app, tmp_path):
    content, state, _ = make(app, tmp_path)
    apply_action(app, state, content, "skip", video="v2")
    assert state.kv_get(SKIP + "v2") == "1"
    assert [v.id for v in content.unused("takwin", "main")] == ["v1", "v3"]
    apply_action(app, state, content, "unskip", video="v2")
    assert not state.kv_get(SKIP + "v2")
    apply_action(app, state, content, "pause")
    assert state.kv_get(PAUSED) == "1"
    apply_action(app, state, content, "resume")
    assert not state.kv_get(PAUSED)
    with pytest.raises(ActionError):
        apply_action(app, state, content, "skip", video="bad id;rm")


def test_sheet_edit_and_add_write_both_text_columns(app, tmp_path):
    content, state, client = make(app, tmp_path)
    apply_action(app, state, content, "sheet-update", brand="takwin", row=3, caption="دعاء جديد", title="عنوان")
    assert client.writes == [("'Untitled'!A3", "دعاء جديد"), ("'Untitled'!B3", "عنوان")]
    client.writes.clear()
    apply_action(app, state, content, "sheet-add", brand="takwin", caption="دعاء", title="ع")
    assert client.writes == [("'Untitled'!A5", "دعاء"), ("'Untitled'!B5", "ع")]
    with pytest.raises(ActionError):
        apply_action(app, state, content, "sheet-update", brand="takwin", row=99, caption="x", title="y")
    with pytest.raises(ActionError):
        apply_action(app, state, content, "sheet-update", brand="takwin", row=3, caption="x", title="y" * 101)
    with pytest.raises(ActionError):
        apply_action(app, state, content, "sheet-add", brand="kalima_sawaa", caption="x", title="y")
