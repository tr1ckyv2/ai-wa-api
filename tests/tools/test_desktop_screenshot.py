"""Tests for the desktop_screenshot tool."""

from __future__ import annotations

import base64
import subprocess
from pathlib import Path

from openjarvis.tools.desktop_screenshot import DesktopScreenshotTool

# Minimal PNG signature + IHDR chunk carrying a 3x2 size.
_PNG_HEAD = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR"
    + (3).to_bytes(4, "big")
    + (2).to_bytes(4, "big")
    + b"\x08\x02\x00\x00\x00"
    + b"\x00\x00\x00\x00"
)


def _dest_from_cmd(cmd: list[str]) -> Path:
    if cmd[0] == "powershell.exe":
        script = cmd[-1]
        start = script.index("Save('") + len("Save('")
        end = script.index("'", start)
        return Path(script[start:end])
    return Path(cmd[-1])


def test_spec_exposes_optional_path():
    spec = DesktopScreenshotTool().spec
    assert spec.name == "desktop_screenshot"
    assert spec.category == "system"
    assert spec.parameters["required"] == []
    assert "path" in spec.parameters["properties"]


def test_execute_windows_command_saves_png(tmp_path):
    out = tmp_path / "shot.png"

    def runner(cmd, timeout):
        assert cmd[0] == "powershell.exe"
        _dest_from_cmd(cmd).write_bytes(_PNG_HEAD)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute(path=str(out))

    assert result.success is True, result.content
    assert str(out) in result.content
    assert "3x2" in result.content
    assert result.metadata["path"] == str(out)
    assert result.metadata["width"] == 3
    assert result.metadata["height"] == 2
    assert out.exists()
    expected_url = "data:image/png;base64," + base64.b64encode(_PNG_HEAD).decode(
        "ascii"
    )
    assert result.metadata["mime_type"] == "image/png"
    assert result.metadata["filename"] == "shot.png"
    assert result.metadata["attachments"] == [
        {
            "type": "image",
            "mime_type": "image/png",
            "filename": "shot.png",
            "path": str(out),
            "width": 3,
            "height": 2,
            "bytes": len(_PNG_HEAD),
            "data_url": expected_url,
        }
    ]
    # The model-visible content stays small; only metadata carries the image.
    assert "base64" not in result.content


def test_execute_default_path_uses_temp_dir(tmp_path, monkeypatch):
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(tmp_path))

    def runner(cmd, timeout):
        _dest_from_cmd(cmd).write_bytes(_PNG_HEAD)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute()

    assert result.success is True, result.content
    saved = Path(result.metadata["path"])
    assert saved.parent == tmp_path
    assert saved.name.startswith("oj-desktop-screenshot-")


def test_execute_relative_path_lands_in_screenshot_folder(tmp_path, monkeypatch):
    shots = tmp_path / "shots"
    work = tmp_path / "work"
    shots.mkdir()
    work.mkdir()
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(shots))
    monkeypatch.chdir(work)

    def runner(cmd, timeout):
        _dest_from_cmd(cmd).write_bytes(_PNG_HEAD)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute(path="shot.png")

    assert result.success is True, result.content
    expected = (shots / "shot.png").resolve()
    assert Path(result.metadata["path"]).is_absolute()
    assert Path(result.metadata["path"]) == expected
    assert result.metadata["attachments"][0]["path"] == str(expected)
    # The server's working directory is left untouched.
    assert not (work / "shot.png").exists()


def test_execute_linux_uses_available_command(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "shutil.which",
        lambda name: "/usr/bin/scrot" if name == "scrot" else None,
    )

    def runner(cmd, timeout):
        assert cmd == ["scrot", str(tmp_path / "shot.png")]
        (tmp_path / "shot.png").write_bytes(_PNG_HEAD)
        return subprocess.CompletedProcess(cmd, 0, "", "")

    tool = DesktopScreenshotTool(runner=runner, platform="linux")
    result = tool.execute(path=str(tmp_path / "shot.png"))
    assert result.success is True, result.content


def test_execute_reports_command_failure(tmp_path):
    def runner(cmd, timeout):
        return subprocess.CompletedProcess(cmd, 1, "", "access denied")

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute(path=str(tmp_path / "shot.png"))

    assert result.success is False
    assert "access denied" in result.content


def test_execute_reports_missing_output(tmp_path):
    def runner(cmd, timeout):
        return subprocess.CompletedProcess(cmd, 0, "", "")

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute(path=str(tmp_path / "shot.png"))

    assert result.success is False
    assert "no output file" in result.content


def test_execute_reports_timeout(tmp_path):
    def runner(cmd, timeout):
        raise subprocess.TimeoutExpired(cmd, timeout)

    tool = DesktopScreenshotTool(runner=runner, platform="win32")
    result = tool.execute(path=str(tmp_path / "shot.png"))

    assert result.success is False
    assert "timed out" in result.content


def test_execute_fails_when_no_linux_command_available(tmp_path, monkeypatch):
    monkeypatch.setattr("shutil.which", lambda name: None)

    tool = DesktopScreenshotTool(platform="linux")
    result = tool.execute(path=str(tmp_path / "shot.png"))

    assert result.success is False
    assert "No screenshot command found" in result.content


def test_tool_registers_in_tool_registry():
    import importlib

    import openjarvis.tools.desktop_screenshot as mod
    from openjarvis.core.registry import ToolRegistry

    importlib.reload(mod)
    assert ToolRegistry.contains("desktop_screenshot")
    assert ToolRegistry.get("desktop_screenshot") is mod.DesktopScreenshotTool
