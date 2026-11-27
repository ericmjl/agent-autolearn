"""Memory registry — durable, unbounded store for autolearn memories.

Replaces the static, character-capped ``memory.md`` with a JSONL registry where
each record carries its own reinforcement history and (computed elsewhere)
Ebbinghaus retention state. This module is the foundation imported by
``retention.py``, ``composer.py``, ``shift.py`` and ``inspector_server.py``.

It is deliberately self-contained (no imports from ``autolearn.py``) to avoid
circular imports; the legacy markdown parsing logic is reproduced locally for
one-time migration.

Spec: docs/designs/memory-insight/LLD.md, registry-EARS.md (MI-REG-*).
"""
from __future__ import annotations

import json
import os
import re
import hashlib
import tempfile
import threading
import time
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Iterator

from slugify import slugify as python_slugify

# @spec MI-REG-001
REGISTRY_FILE = "memories.jsonl"
CORRUPT_FILE = "memories.jsonl.corrupt"
LEGACY_MARKER = ".registry_migrated"  # idempotency marker for migrate_from_legacy
ID_MAX_LEN = 60
TEXT_MAX_LEN = 500  # C1 cap
LOCK_NAME = ".memories.lock"
# Must exceed LOCK_STALE_S so stale reclaim always happens before a waiter
# gives up; a timeout is a hard error, never an unlocked write.
LOCK_TIMEOUT_S = 75.0
LOCK_STALE_S = 60.0
DIR_MODE = 0o700
FILE_MODE = 0o600

# C1: ANSI CSI/OSC escapes, then every remaining C0 control except \n and \t,
# plus zero-width/invisible format characters that can smuggle layout.
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")
_C0_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u2060\ufeff]")
# C1: space, newline, tab, NBSP and Unicode line/paragraph separators collapse
# to one ASCII space.
_WS_RE = re.compile(r"[ \n\t\xa0\u2028\u2029]+")
# C2: a leading ordered-list marker ("1. " / "1) ").
_ORDERED_MARKER_RE = re.compile(r"^\d+[.)]\s")
_FENCE_RE = re.compile(r"`{3,}")

# Minimal English stopword set — no external dependency for topic extraction.
STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "at",
    "by", "for", "with", "about", "against", "between", "into", "through",
    "during", "before", "after", "above", "below", "to", "from", "up", "down",
    "in", "out", "on", "off", "over", "under", "again", "further", "is", "are",
    "was", "were", "be", "been", "being", "have", "has", "had", "do", "does",
    "did", "will", "would", "should", "could", "can", "may", "might", "must",
    "of", "as", "it", "its", "this", "that", "these", "those", "i", "you",
    "he", "she", "we", "they", "me", "him", "her", "us", "them", "my", "your",
    "their", "our", "not", "no", "so", "than", "too", "very", "s", "t",
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# @spec MI-REG-002 (C1)
def normalize_text(text: str, max_len: int = TEXT_MAX_LEN) -> str:
    """C1: one safe line — no ANSI/control chars, collapsed whitespace, capped.

    Idempotent: ``normalize_text(normalize_text(x)) == normalize_text(x)``.
    Empty input (or input that normalizes to nothing) stays ``""``.
    """
    value = str(text).replace("\r\n", "\n").replace("\r", "\n")
    value = _ANSI_RE.sub("", value)
    value = _C0_RE.sub("", value)
    value = _WS_RE.sub(" ", value).strip()
    return value[:max_len].rstrip()


# @spec MI-REG-003 (C2)
def escape_markdown_line(text: str) -> str:
    """Render markdown-hostile text as a single literal line (never a heading,
    quote, list item, or code fence)."""
    value = normalize_text(text)
    if value.startswith(("#", ">", "-", "+", "*")) or _ORDERED_MARKER_RE.match(value):
        value = "\\" + value
    value = _FENCE_RE.sub(lambda m: " ".join(m.group(0)), value)
    return value[:TEXT_MAX_LEN]


# @spec MI-REG-003
def slugify_text(text: str) -> str:
    """Stable id slug for a memory text (python-slugify, truncated)."""
    slug = python_slugify(normalize_text(text).lower().strip())
    slug = slug[:ID_MAX_LEN].rstrip("-")
    return slug or "memory"


# ---------------------------------------------------------------------------
# Durable write primitives (C10)
# ---------------------------------------------------------------------------

_HELD_LOCKS: dict[str, tuple[int, int]] = {}  # path -> (owning thread, depth)
_HELD_GUARD = threading.Lock()


@contextmanager
def _dir_lock(persona_dir: Path, name: str = LOCK_NAME) -> Iterator[None]:
    """Directory lock with a deadline and stale reclaim (no third-party dep).

    Reentrant for the owning thread so a nested ``load()`` →
    ``migrate_from_legacy()`` call cannot deadlock on its own lock.
    """
    persona_dir = Path(persona_dir)
    lock = persona_dir / name
    key = str(lock)
    tid = threading.get_ident()
    with _HELD_GUARD:
        held = _HELD_LOCKS.get(key)
        if held is not None and held[0] == tid:
            _HELD_LOCKS[key] = (tid, held[1] + 1)
            reentrant = True
        else:
            reentrant = False
    if reentrant:
        try:
            yield
        finally:
            with _HELD_GUARD:
                owner, depth = _HELD_LOCKS[key]
                if depth <= 1:
                    del _HELD_LOCKS[key]
                else:
                    _HELD_LOCKS[key] = (owner, depth - 1)
        return

    deadline = time.monotonic() + LOCK_TIMEOUT_S
    acquired = False
    while True:
        try:
            os.mkdir(lock)
            acquired = True
            break
        except FileExistsError:
            try:
                age = time.time() - lock.stat().st_mtime
            except OSError:
                age = 0.0
            if age > LOCK_STALE_S:
                try:
                    os.rmdir(lock)  # stale: owner crashed between mkdir/rmdir
                except OSError:
                    pass
                continue
            if time.monotonic() >= deadline:
                # Never fall through to an unlocked write: a lost update is
                # worse than a failed mutation.
                raise TimeoutError(
                    f"could not acquire memory lock {lock} within "
                    f"{LOCK_TIMEOUT_S:g}s (stale threshold {LOCK_STALE_S:g}s)"
                )
            time.sleep(0.005)
    if acquired:
        with _HELD_GUARD:
            _HELD_LOCKS[key] = (tid, 1)
    try:
        yield
    finally:
        if acquired:
            with _HELD_GUARD:
                _HELD_LOCKS.pop(key, None)
            try:
                os.rmdir(lock)
            except OSError:
                pass


def _atomic_write(path: Path, data: str) -> None:
    """Temp file in the target dir → write → fsync → replace → 0600 (C10)."""
    path = Path(path)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent),
                               prefix=f".{path.name}-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        try:
            os.chmod(path, FILE_MODE)
        except OSError:
            pass
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _records_to_jsonl(records: list[dict]) -> str:
    return "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records)


def tokenize(text: str) -> list[str]:
    """Lowercase alphanumeric tokens (>=2 chars)."""
    return [t for t in re.findall(r"[a-z0-9]+", text.lower()) if len(t) >= 2]


# @spec MI-REG-004
def extract_topics(text: str) -> list[str]:
    """Topic tokens: lowercased, punctuation/stopword-stripped, de-duplicated, order-preserving."""
    out: list[str] = []
    seen: set[str] = set()
    for tok in tokenize(text):
        if tok in STOPWORDS:
            continue
        if tok in seen:
            continue
        seen.add(tok)
        out.append(tok)
    return out


def topic_signature(text: str) -> tuple[str, list[str]]:
    """Stable signature for shift-detector clustering: (sha1 of sorted topic tokens, tokens).

    Lexical, embedding-free. Two utterances cluster together when their
    topic-token sets are equal.
    """
    topics = sorted(extract_topics(text))
    sig = hashlib.sha1("|".join(topics).encode("utf-8")).hexdigest()[:16]
    return sig, topics


def extract_md_entries(md: str) -> list[str]:
    """Reproduced legacy markdown-entry parser (self-contained; no autolearn import).

    Skips HTML comments and headings, strips ``- `` / ``* `` list prefixes.
    """
    entries: list[str] = []
    in_comment = False
    for line in md.splitlines():
        stripped = line.strip()
        if stripped.startswith("<!--"):
            in_comment = True
        if in_comment:
            if "-->" in stripped:
                in_comment = False
            continue
        if stripped.startswith("#") or not stripped:
            continue
        if stripped.startswith("- ") or stripped.startswith("* "):
            entries.append(stripped[2:].strip())
        else:
            entries.append(stripped)
    return entries


def today() -> str:
    return date.today().isoformat()


def new_record(
    text: str,
    type_: str,
    *,
    pinned: bool = False,
    topics: list[str] | None = None,
    created_at: str | None = None,
    reinforcements: list[str] | None = None,
    record_id: str | None = None,
) -> dict:
    normalized = normalize_text(text)
    created = created_at or today()
    reinf = list(reinforcements or [])
    return {
        "id": record_id if record_id is not None else slugify_text(normalized),
        "text": normalized,
        "type": type_,
        "created_at": created,
        "reinforcements": reinf,
        "last_reinforced": reinf[-1] if reinf else created,
        "pinned": bool(pinned),
        "topics": topics if topics is not None else extract_topics(normalized),
        "status": "active",
        "evicted_at": None,
        "retention_score": None,
        "tier": None,
        "scored_at": None,
    }


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------

class MemoryRegistry:
    """JSONL-backed memory registry for one persona directory.

    The persona dir is the same directory that holds ``memory.md`` /
    ``config.yaml`` (e.g. ``~/.autolearn/personas/default/``).
    """

    def __init__(self, persona_dir: Path):
        self.persona_dir = Path(persona_dir)
        self.path = self.persona_dir / REGISTRY_FILE
        self.corrupt_path = self.persona_dir / CORRUPT_FILE
        self.persona_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.persona_dir, DIR_MODE)
        except OSError:
            pass  # windows / fs without POSIX modes

    # -- loading -----------------------------------------------------------
    # @spec MI-REG-005, MI-REG-017
    def load(self) -> list[dict]:
        """All records (active + evicted). Triggers lazy migration if absent.

        Unparsable lines are quarantined to ``memories.jsonl.corrupt`` so the
        next full rewrite cannot drop them silently (B-09).
        """
        if not self.path.exists():
            migrate_from_legacy(self.persona_dir)
        if not self.path.exists():
            return []
        records: list[dict] = []
        with self.path.open("r", encoding="utf-8") as fh:
            for lineno, line in enumerate(fh, 1):
                raw = line.rstrip("\n")
                if not raw.strip():
                    continue
                try:
                    records.append(json.loads(raw))
                except json.JSONDecodeError:
                    self._quarantine(raw)
                    debug_log(self.persona_dir, f"quarantined corrupt line {lineno}")
        return records

    def _quarantine(self, line: str) -> None:
        # Repeated read-only loads must not grow .corrupt on every compose
        # tick: skip a line that is already quarantined.
        if self.corrupt_path.exists():
            try:
                if line in self.corrupt_path.read_text(
                        encoding="utf-8", errors="replace").splitlines():
                    return
            except OSError:
                pass
        try:
            fd = os.open(self.corrupt_path,
                         os.O_CREAT | os.O_APPEND | os.O_WRONLY, FILE_MODE)
            try:
                os.write(fd, (line + "\n").encode("utf-8"))
            finally:
                os.close(fd)
        except OSError:
            debug_log(self.persona_dir, "could not quarantine corrupt line")

    def load_active(self) -> list[dict]:
        return [r for r in self.load() if r.get("status") == "active"]

    # -- lookup ------------------------------------------------------------
    def get(self, id: str) -> dict | None:
        for r in self.load():
            if r.get("id") == id:
                return r
        return None

    def find_by_text(self, text: str) -> dict | None:
        """Find the record whose id slug (or collision-suffixed id) matches.

        Returns a slug match even when its text differs (the caller
        disambiguates collisions); falls back to normalized-text equality so
        collision-suffixed ids stay findable.
        """
        return self._find_in(self.load(), text)

    @staticmethod
    def _find_in(records: list[dict], text: str) -> dict | None:
        normalized = normalize_text(text)
        target = slugify_text(normalized)
        for r in records:
            if r.get("id") == target:
                return r
        for r in records:
            if normalize_text(r.get("text", "")) == normalized:
                return r
        return None

    # -- mutation ----------------------------------------------------------
    # @spec MI-REG-006
    def add(self, text: str, type: str = "memory", pinned: bool = False,
            topics: list[str] | None = None) -> dict:
        self.load()  # materialize / migrate outside the mutation lock
        normalized = normalize_text(text)
        with _dir_lock(self.persona_dir):
            records = self.load()
            existing = self._find_in(records, normalized)
            if existing is not None and \
                    normalize_text(existing.get("text", "")) == normalized:
                return existing
            rec_id = None
            if existing is not None:
                # Same 60-char slug, different text: suffix a content hash so
                # neither memory is silently overwritten (B-09/B-16 style).
                slug = slugify_text(normalized)
                digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
                rec_id = f"{slug}-{digest[:8]}"
                clash = next((r for r in records if r.get("id") == rec_id), None)
                if clash is not None:
                    if normalize_text(clash.get("text", "")) == normalized:
                        return clash  # same text re-added: idempotent
                    rec_id = f"{slug}-{digest[:16]}"
            rec = new_record(normalized, type, pinned=pinned, topics=topics,
                             record_id=rec_id)
            records.append(rec)
            self._write(records)
            return rec

    # @spec MI-REG-007
    def reinforce(self, id: str, when: str | None = None) -> dict | None:
        self.load()
        with _dir_lock(self.persona_dir):
            records = self.load()
            rec = next((r for r in records if r.get("id") == id), None)
            if rec is None:
                return None
            when = when or today()
            reinf = rec.setdefault("reinforcements", [])
            if not reinf or reinf[-1] != when:
                reinf.append(when)
            rec["last_reinforced"] = reinf[-1]
            if rec.get("status") == "evicted":  # a lesson came back
                rec["status"] = "active"
                rec["evicted_at"] = None
            self._write(records)
            return rec

    # @spec MI-REG-008
    def update(self, record: dict) -> None:
        self.load()
        with _dir_lock(self.persona_dir):
            records = self.load()
            for i, r in enumerate(records):
                if r.get("id") == record.get("id"):
                    records[i] = record
                    self._write(records)
                    return
            # not found: treat as add
            records.append(record)
            self._write(records)

    def remove(self, id: str) -> bool:
        self.load()
        with _dir_lock(self.persona_dir):
            records = self.load()
            new = [r for r in records if r.get("id") != id]
            if len(new) == len(records):
                return False
            self._write(new)
            return True

    def set_pinned(self, id: str, value: bool) -> None:
        rec = self.get(id)
        if rec is not None:
            rec["pinned"] = bool(value)
            self.update(rec)

    def set_status(self, id: str, status: str, when: str | None = None) -> None:
        rec = self.get(id)
        if rec is not None:
            rec["status"] = status
            rec["evicted_at"] = when if status == "evicted" else None
            self.update(rec)

    # @spec MI-REG-009
    def _write(self, records: list[dict]) -> None:
        """Caller holds the persona-dir lock."""
        _atomic_write(self.path, _records_to_jsonl(records))

    def save(self, records: list[dict]) -> None:
        with _dir_lock(self.persona_dir):
            self._write(records)


# ---------------------------------------------------------------------------
# Migration
# ---------------------------------------------------------------------------

# @spec MI-REG-010, MI-REG-011, MI-REG-012, MI-REG-013, MI-REG-014
def migrate_from_legacy(persona_dir: Path) -> int:
    """One-time, idempotent migration from memory.md + user-profile.md + strengths.json.

    Returns the number of records written. No-op (returns 0) if already migrated
    or if the registry already exists.
    """
    persona_dir = Path(persona_dir)
    registry_path = persona_dir / REGISTRY_FILE
    marker = persona_dir / LEGACY_MARKER
    if registry_path.exists() or marker.exists():
        return 0

    memory_md = persona_dir / "memory.md"
    user_md = persona_dir / "user-profile.md"
    strengths_path = persona_dir / "strengths.json"

    strengths = {}
    if strengths_path.exists():
        try:
            strengths = json.loads(strengths_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            strengths = {}

    # Build a lookup from slug-prefix → strength record (handle truncation variance)
    strength_by_slug: dict[str, dict] = {}
    strength_prefixes: list[tuple[str, dict]] = []
    for slug, rec in strengths.items():
        strength_by_slug[slug] = rec
        if len(slug) >= 20:
            strength_prefixes.append((slug[:20], rec))

    def match_strength(text: str) -> dict | None:
        slug = slugify_text(text)
        if slug in strength_by_slug:
            return strength_by_slug[slug]
        # try full python-slugify of the lowercased text (legacy key format)
        legacy_key = python_slugify(text.lower().strip())[:ID_MAX_LEN].rstrip("-")
        if legacy_key in strength_by_slug:
            return strength_by_slug[legacy_key]
        for prefix, rec in strength_prefixes:  # @spec MI-REG-013 fallback
            if legacy_key.startswith(prefix):
                return rec
        return None

    records: list[dict] = []
    skips = 0
    mtime_fallback = None

    def resolve_mtime_fallback() -> str | None:
        nonlocal mtime_fallback
        if mtime_fallback is None and memory_md.exists():
            ts = memory_md.stat().st_mtime
            mtime_fallback = datetime.fromtimestamp(ts).date().isoformat()
        return mtime_fallback

    seen_ids: set[str] = set()
    for source_file, type_ in ((memory_md, "memory"), (user_md, "user")):
        if not source_file.exists():
            continue
        for entry in extract_md_entries(source_file.read_text(encoding="utf-8")):
            if not entry.strip():
                continue
            rec = new_record(entry, type_)
            if rec["id"] in seen_ids:
                continue
            s = match_strength(entry)
            if s is not None:
                first = s.get("first_seen") or resolve_mtime_fallback() or today()
                rec["created_at"] = first
                count = int(s.get("count", 1))
                last = s.get("last_seen") or first
                # synthesize reinforcement timestamps from count/last (best-effort)
                rec["reinforcements"] = [last] * max(0, count - 1)
                rec["last_reinforced"] = last or first
            else:
                rec["created_at"] = resolve_mtime_fallback() or today()
            seen_ids.add(rec["id"])
            records.append(rec)

    # @spec MI-REG-019: always materialize the registry file, even when zero
    # records were migrated. Without this, a fresh install (or a persona whose
    # legacy files contain only headers) leaves no memories.jsonl but still
    # writes the .registry_migrated marker — so migrate_from_legacy short-
    # circuits on every subsequent call and the file is never created. An empty
    # JSONL file is the valid representation of an empty registry.
    with _dir_lock(persona_dir):
        if not registry_path.exists():
            _atomic_write(registry_path, _records_to_jsonl(records))

        # @spec MI-REG-014: preserve legacy memory.md, stop loading it
        if memory_md.exists():
            legacy = persona_dir / "memory.md.legacy"
            try:
                if not legacy.exists():
                    os.replace(memory_md, legacy)
            except OSError:
                pass  # leave original in place rather than risk data loss

        _atomic_write(
            marker,
            today() + f"\n# migrated {len(records)} records, skipped {skips} orphans\n",
        )
    return len(records)


def debug_log(persona_dir: Path, msg: str) -> None:
    """Best-effort debug log under the autolearn store root."""
    try:
        home = Path(os.environ.get("AUTOLEARN_HOME", Path.home() / ".autolearn"))
        home.mkdir(parents=True, exist_ok=True)
        with (home / "debug.log").open("a", encoding="utf-8") as fh:
            fh.write(f"[registry] {msg}\n")
    except OSError:
        pass
