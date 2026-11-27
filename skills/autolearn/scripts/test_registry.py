# /// script
# dependencies = ["pytest", "python-slugify"]
# ///
"""Tests for registry.py — run via `uv run pytest test_registry.py -q`."""
import json
import os
import re
import stat
import sys
import threading
import time
from pathlib import Path

import pytest

import registry as R


def _proc_add(persona_dir: str, text: str, start, queue) -> None:
    """Subprocess worker: two processes must serialize through the dir lock."""
    import registry as _R

    reg = _R.MemoryRegistry(Path(persona_dir))
    start.wait(10)
    try:
        reg.add(text)
        queue.put("ok")
    except BaseException as exc:  # noqa: BLE001 - reported to the parent test
        queue.put(repr(exc))


def persona(tmp_path: Path) -> Path:
    p = tmp_path / "default"
    p.mkdir()
    return p


def test_slugify_and_topics():
    assert R.slugify_text("Use uv tool for Python CLI tools!!") == "use-uv-tool-for-python-cli-tools"
    topics = R.extract_topics("Use uv tool for Python CLI tools, never pip3")
    assert "python" in topics and "uv" in topics and "the" not in topics
    assert len(set(topics)) == len(topics)  # dedup


def test_topic_signature_stable():
    sig1, t1 = R.topic_signature("use uv tool for python")
    sig2, t2 = R.topic_signature("python tool uv use for")  # same tokens, diff order
    assert sig1 == sig2


def test_add_find_reinforce(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    rec = reg.add("Never use pip3; use uv tool", type="memory")
    assert reg.find_by_text("Never use pip3; use uv tool")["id"] == rec["id"]
    # distinct days each count as a reinforcement
    reg.reinforce(rec["id"], when="2026-06-01")
    reg.reinforce(rec["id"], when="2026-06-10")
    got = reg.get(rec["id"])
    assert len(got["reinforcements"]) == 2
    assert got["last_reinforced"] == "2026-06-10"
    assert got["status"] == "active"


def test_reinforce_same_day_dedup(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    rec = reg.add("dedup me")
    reg.reinforce(rec["id"], when="2026-06-01")
    reg.reinforce(rec["id"], when="2026-06-01")  # same day → deduped
    assert len(reg.get(rec["id"])["reinforcements"]) == 1


def test_reinforce_revives_evicted(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    rec = reg.add("prefers concise responses")
    reg.set_status(rec["id"], "evicted", "2026-01-01")
    assert reg.get(rec["id"])["status"] == "evicted"
    reg.reinforce(rec["id"])  # @spec MI-REG-007
    got = reg.get(rec["id"])
    assert got["status"] == "active" and got["evicted_at"] is None


def test_save_atomic_and_load_active(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    a = reg.add("active one")
    b = reg.add("to evict")
    reg.set_status(b["id"], "evicted", "2026-01-01")
    active = reg.load_active()
    assert len(active) == 1 and active[0]["id"] == a["id"]
    # no leftover tmp file
    assert not (reg.path.with_suffix(reg.path.suffix + ".tmp")).exists()


def test_corrupt_line_skipped(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    reg.add("good entry")
    with reg.path.open("a", encoding="utf-8") as fh:
        fh.write("{not valid json\n")
    records = reg.load()  # must not raise
    assert len(records) == 1


def test_migration_from_legacy(tmp_path):
    p = persona(tmp_path)
    (p / "memory.md").write_text(
        "# Autolearn Memory\n\n<!-- Managed by autolearn. -->\n\n"
        "- Always use uv for python tools\n"
        "- Never commit secrets\n",
        encoding="utf-8",
    )
    (p / "user-profile.md").write_text(
        "# User Profile\n\n<!-- Managed by autolearn. -->\n\n"
        "- Prefers concise responses\n",
        encoding="utf-8",
    )
    slug = R.slugify_text("Always use uv for python tools")
    (p / "strengths.json").write_text(json.dumps({
        slug: {"count": 4, "first_seen": "2026-06-01", "last_seen": "2026-06-10"},
    }), encoding="utf-8")

    reg = R.MemoryRegistry(p)
    records = reg.load()  # triggers migration
    by_text = {r["text"]: r for r in records}
    assert "Always use uv for python tools" in by_text
    uv = by_text["Always use uv for python tools"]
    assert uv["type"] == "memory"
    assert uv["created_at"] == "2026-06-01"
    assert len(uv["reinforcements"]) == 3  # count-1
    assert by_text["Prefers concise responses"]["type"] == "user"
    # legacy memory.md renamed
    assert not (p / "memory.md").exists()
    assert (p / "memory.md.legacy").exists()
    # idempotent: second load does not re-migrate / duplicate
    n1 = len(reg.load())
    assert n1 == len(reg.load())


def test_update_and_remove(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    rec = reg.add("a rule")
    rec["retention_score"] = 0.9
    rec["tier"] = "hot"
    reg.update(rec)
    assert reg.get(rec["id"])["tier"] == "hot"
    assert reg.remove(rec["id"]) is True
    assert reg.get(rec["id"]) is None


def test_migration_with_zero_records_materializes_registry(tmp_path):
    # Regression: a fresh install seeds memory.md / user-profile.md with headers
    # only (no entries). Migration must still create an empty memories.jsonl so
    # the installer's verification step passes and subsequent load() calls don't
    # rely on lazy creation being re-triggered (the .registry_migrated marker
    # would short-circuit migrate_from_legacy on every later call).
    p = persona(tmp_path)
    (p / "memory.md").write_text(
        "# Autolearn Memory\n\n<!-- Managed by autolearn. -->\n\n",
        encoding="utf-8",
    )
    (p / "user-profile.md").write_text(
        "# User Profile\n\n<!-- Managed by autolearn. -->\n\n",
        encoding="utf-8",
    )

    reg = R.MemoryRegistry(p)
    records = reg.load()  # triggers migration
    assert records == []
    assert reg.path.exists()  # memories.jsonl materialized even though empty
    assert reg.load() == []   # readable, still empty


# ---------------------------------------------------------------------------
# Normalization (C1) and identity/durability (C10, E2-R12)
# ---------------------------------------------------------------------------

def test_normalization_on_write_is_single_line_and_idempotent(tmp_path):
    reg = R.MemoryRegistry(persona(tmp_path))
    raw = "  line one\nline two\x00\t  " + "x" * 600
    rec = reg.add(raw)
    assert "\n" not in rec["text"] and "\x00" not in rec["text"]
    assert len(rec["text"]) <= 500
    assert rec["text"].startswith("line one line two")
    assert R.normalize_text(R.normalize_text(raw)) == R.normalize_text(raw)
    assert reg.add(raw)["id"] == rec["id"]  # normalized-text dedupe


def test_slug_collision_gets_deterministic_hash_id(tmp_path):
    p = persona(tmp_path)
    prefix = ("use the project wide convention of always running every check "
              "before any commit and never skip validation ")
    t1, t2 = prefix + "alpha", prefix + "beta"
    assert R.slugify_text(t1) == R.slugify_text(t2)  # 60-char slug collides
    reg = R.MemoryRegistry(p)
    r1 = reg.add(t1)
    r2 = reg.add(t2)
    assert r1["id"] != r2["id"]
    assert re.search(r"-[0-9a-f]{8}$", r2["id"]), r2["id"]
    assert reg.add(t1)["id"] == r1["id"]   # idempotent
    assert reg.add(t2)["id"] == r2["id"]   # idempotent (no duplicate append)
    assert len(reg.load()) == 2
    # ids stable across a reload (never re-slugged on read)
    ids = {r["text"]: r["id"] for r in R.MemoryRegistry(p).load()}
    assert ids[t1] == r1["id"] and ids[t2] == r2["id"]
    assert len(ids) == 2


def test_save_leaves_no_temp_or_lock_and_sets_modes(tmp_path):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("mode and leftovers check")
    assert not list(p.glob("*.tmp"))
    assert not list(p.glob(".*.tmp"))
    assert not (p / ".memories.lock").exists()
    if sys.platform != "win32":
        assert stat.S_IMODE(p.stat().st_mode) == 0o700
        assert stat.S_IMODE(reg.path.stat().st_mode) == 0o600


def test_corrupt_line_is_quarantined_not_dropped(tmp_path):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("good entry")
    with reg.path.open("a", encoding="utf-8") as fh:
        fh.write('{"broken": \n')
    records = reg.load()  # must not raise and must keep the good record
    assert len(records) == 1
    corrupt = p / "memories.jsonl.corrupt"
    assert corrupt.exists()
    assert '{"broken": ' in corrupt.read_text(encoding="utf-8")


def test_debug_log_honors_autolearn_home(tmp_path, monkeypatch):
    home = tmp_path / "custom-autolearn"
    monkeypatch.setenv("AUTOLEARN_HOME", str(home))
    R.debug_log(tmp_path, "hello-log-line")
    text = (home / "debug.log").read_text(encoding="utf-8")
    assert "hello-log-line" in text


def test_lock_serializes_two_concurrent_threads(tmp_path):
    p = persona(tmp_path)
    a, b = R.MemoryRegistry(p), R.MemoryRegistry(p)
    a.load()  # materialize before racing
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def work(reg, text):
        try:
            barrier.wait(5)
            reg.add(text)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(a, "concurrent one")),
               threading.Thread(target=work, args=(b, "concurrent two"))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(15)
    assert not errors
    texts = sorted(r["text"] for r in a.load())
    assert texts == ["concurrent one", "concurrent two"]
    assert not (p / ".memories.lock").exists()


def test_lock_serializes_two_processes(tmp_path):
    if sys.platform == "win32":
        pytest.skip("fork-based multiprocessing lock test is POSIX-only")
    import multiprocessing as mp

    p = persona(tmp_path)
    R.MemoryRegistry(p).load()  # materialize before racing
    ctx = mp.get_context("fork")
    start, queue = ctx.Event(), ctx.Queue()
    procs = [ctx.Process(target=_proc_add, args=(str(p), f"proc memory {i}", start, queue))
             for i in (1, 2)]
    for proc in procs:
        proc.start()
    start.set()
    for proc in procs:
        proc.join(20)
    results = [queue.get(timeout=5) for _ in procs]
    assert results == ["ok", "ok"], results
    texts = sorted(r["text"] for r in R.MemoryRegistry(p).load())
    assert texts == ["proc memory 1", "proc memory 2"]
    assert not (p / ".memories.lock").exists()


def test_stale_lock_is_reclaimed_without_losing_records(tmp_path):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("first")
    reg.add("second")
    lock = p / ".memories.lock"
    lock.mkdir()
    old = time.time() - (R.LOCK_STALE_S + 30)
    os.utime(lock, (old, old))

    reg.add("third")  # stale reclaim must win, no unlocked fallback

    assert sorted(r["text"] for r in reg.load()) == ["first", "second", "third"]
    assert not lock.exists()


def test_lock_timeout_fails_closed_without_unlocked_write(tmp_path, monkeypatch):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("kept")
    monkeypatch.setattr(R, "LOCK_TIMEOUT_S", 0.05)
    lock = p / ".memories.lock"
    lock.mkdir()  # fresh lock, not stale: no reclaim possible
    with pytest.raises(TimeoutError):
        reg.add("must-not-be-written")
    assert [r["text"] for r in reg.load()] == ["kept"]
    assert lock.exists()  # another owner's lock is left intact
    lock.rmdir()


def test_repeated_loads_do_not_grow_corrupt_file(tmp_path):
    p = persona(tmp_path)
    reg = R.MemoryRegistry(p)
    reg.add("good entry")
    with reg.path.open("a", encoding="utf-8") as fh:
        fh.write("{bad-line\n")
    for _ in range(3):
        assert len(reg.load()) == 1
    lines = (p / "memories.jsonl.corrupt").read_text(encoding="utf-8").splitlines()
    assert lines == ["{bad-line"]
