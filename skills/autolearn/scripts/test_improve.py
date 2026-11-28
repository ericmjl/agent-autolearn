# /// script
# dependencies = ["pytest", "pyyaml", "filelock"]
# ///
"""Tests for improve.py escalation target contract (C13, E2-R16).

The module reads its store paths at import time, so each test sets the env and
reloads it before seeding rules.
"""
from __future__ import annotations

import importlib
import sys

import pytest


def _load(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_IMPROVEMENT_HOME", str(tmp_path / "agent-improvement"))
    monkeypatch.setenv("AUTOLEARN_HOME", str(tmp_path / "autolearn"))
    monkeypatch.chdir(tmp_path)
    import improve  # first import touches no files (constants only)

    importlib.reload(improve)
    assert improve.DATA_HOME == tmp_path / "agent-improvement"
    return improve


def _seed(improve, rule: str, *, count: int = 2, cross: bool = False,
          domain: str = "testing", explicit: str | None = None) -> None:
    improve.DATA_HOME.mkdir(parents=True, exist_ok=True)
    improve._write_yaml({
        "version": 1,
        "domain_taxonomy": improve.DEFAULT_DOMAIN_TAXONOMONY,
        "rules": [{
            "id": improve._rule_id(rule),
            "rule": rule,
            "domain": domain,
            "project_count": 1,
            "total_count": count,
            "cross_project": cross,
            "observations": [
                {"project": "proj", "context": "ctx", "date": "2026-01-01"}
            ] * count,
            "explicit_scope": explicit,
            "escalation": None,
            "escalated_at": None,
            "written_to": [],
        }],
    })


def _run(improve, monkeypatch, *argv: str) -> None:
    monkeypatch.setattr(sys, "argv", ["improve", *argv])
    improve.main()


def test_apply_without_target_exits_nonzero_and_writes_nothing(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always pin the toolchain")
    with pytest.raises(SystemExit) as exc:
        _run(improve, monkeypatch, "escalate", "--apply")
    assert exc.value.code not in (0, None)
    assert not (tmp_path / "AGENTS.md").exists()


def test_relative_target_is_rejected(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always pin the toolchain")
    with pytest.raises(SystemExit):
        _run(improve, monkeypatch, "escalate", "--apply", "--target", "AGENTS.md")
    assert not (tmp_path / "AGENTS.md").exists()


def test_outside_root_target_is_rejected(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always pin the toolchain")
    with pytest.raises(SystemExit):
        _run(improve, monkeypatch, "escalate", "--apply", "--target", "/etc/passwd")
    assert not (tmp_path / "AGENTS.md").exists()


def test_absolute_target_under_project_is_written_as_one_bullet(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always pin the toolchain")
    target = tmp_path / "AGENTS.md"
    _run(improve, monkeypatch, "escalate", "--apply", "--target", str(target))
    content = target.read_text(encoding="utf-8")
    bullets = [ln for ln in content.splitlines() if ln.startswith("- ")]
    assert bullets == ["- Always pin the toolchain"]


def test_target_under_autolearn_home_is_written(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always pin the toolchain")
    target = tmp_path / "autolearn" / "AGENTS.md"
    _run(improve, monkeypatch, "escalate", "--apply", "--target", str(target))
    assert "- Always pin the toolchain" in target.read_text(encoding="utf-8")


def test_newline_rule_renders_single_line_without_heading(tmp_path, monkeypatch):
    improve = _load(monkeypatch, tmp_path)
    _seed(improve, "Always run checks\n# injected")
    target = tmp_path / "AGENTS.md"
    _run(improve, monkeypatch, "escalate", "--apply", "--target", str(target))
    content = target.read_text(encoding="utf-8")
    assert "\n# injected" not in content
    assert not [ln for ln in content.splitlines() if ln.startswith("# injected")]
    bullets = [ln for ln in content.splitlines() if ln.startswith("- ")]
    assert len(bullets) == 1
    assert "Always run checks" in bullets[0]
    assert "injected" in bullets[0]


def test_apply_skips_global_scope_with_manual_message(tmp_path, monkeypatch, capsys):
    improve = _load(monkeypatch, tmp_path)
    # general domain + cross-project => computed scope global
    _seed(improve, "Use tabs everywhere", count=2, cross=True, domain="testing")
    target = tmp_path / "AGENTS.md"
    _run(improve, monkeypatch, "escalate", "--apply", "--target", str(target))
    assert not target.exists()
    out = capsys.readouterr().out
    assert "global AGENTS.md writes must be done manually" in out
    assert "Rules applied to AGENTS.md and recorded." not in out
    assert "No rules written" in out


def test_sanitize_rule_escapes_markers_and_strips_controls():
    import improve as mod

    assert mod.sanitize_rule("# heading\nnext") == "\\# heading next"
    assert mod.sanitize_rule("1. ordered") == "\\1. ordered"
    assert mod.sanitize_rule("plain\x00 text") == "plain text"
    assert "\n" not in mod.sanitize_rule("a\nb\nc")
    assert mod.sanitize_rule("a\u2028b\u2029c\u200bd\ufeff") == "a b cd"
