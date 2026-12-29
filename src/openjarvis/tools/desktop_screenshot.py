"""Desktop screenshot tool — capture the user's screen to a PNG file.

Mirrors the WhatsApp assistant's ``pc_screenshot`` tool: on Windows it grabs
the whole virtual desktop (all monitors) with ``System.Drawing`` through
PowerShell, on macOS it uses ``screencapture`` and on Linux it falls back to
``gnome-screenshot`` / ``scrot`` / ``import`` / ``grim``.
"""

from __future__ import annotations

import base64
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, List, Optional, Tuple

from openjarvis.core.registry import ToolRegistry
from openjarvis.core.types import ToolResult
from openjarvis.tools._stubs import BaseTool, ToolSpec

_DEFAULT_TIMEOUT = 20.0

_WINDOWS_SCRIPT = (
    "Add-Type -AssemblyName System.Windows.Forms; "
    "Add-Type -AssemblyName System.Drawing; "
    "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen; "
    "$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height; "
    "$g = [System.Drawing.Graphics]::FromImage($bmp); "
    "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); "
    "$bmp.Save('{path}', [System.Drawing.Imaging.ImageFormat]::Png); "
    "$g.Dispose(); $bmp.Dispose()"
)

Runner = Callable[[List[str], float], subprocess.CompletedProcess]


def _png_dimensions(path: Path) -> Optional[Tuple[int, int]]:
    """Read width/height from a PNG IHDR header; None if not a PNG."""
    try:
        with path.open("rb") as fh:
            head = fh.read(24)
    except OSError:
        return None
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")


def _run_command(cmd: List[str], timeout: float) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


@ToolRegistry.register("desktop_screenshot")
class DesktopScreenshotTool(BaseTool):
    """Capture a PNG screenshot of the whole desktop."""

    tool_id = "desktop_screenshot"
    is_local = True

    def __init__(
        self,
        timeout: float = _DEFAULT_TIMEOUT,
        runner: Optional[Runner] = None,
        platform: Optional[str] = None,
    ) -> None:
        self._timeout = timeout
        self._runner = runner or _run_command
        self._platform = platform or sys.platform

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="desktop_screenshot",
            description=(
                "Take a screenshot of the user's desktop screen (all monitors"
                " on Windows) and save it as a PNG file. Returns the saved"
                " file path. Use this when the user asks for a screenshot of"
                " their screen."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": (
                            "Optional output file path (defaults to a"
                            " temporary folder)."
                        ),
                    },
                },
                "required": [],
            },
            category="system",
            timeout_seconds=30.0,
        )

    def _commands_for(self, dest: str) -> List[List[str]]:
        if self._platform.startswith("win"):
            safe_path = dest.replace("'", "''")
            return [
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    _WINDOWS_SCRIPT.format(path=safe_path),
                ]
            ]
        if self._platform == "darwin":
            return [["screencapture", "-x", dest]]
        candidates = [
            ["gnome-screenshot", "-f", dest],
            ["scrot", dest],
            ["import", "-window", "root", dest],
            ["grim", dest],
        ]
        return [cmd for cmd in candidates if shutil.which(cmd[0])]

    def _fail(self, content: str) -> ToolResult:
        return ToolResult(
            tool_name="desktop_screenshot",
            content=content,
            success=False,
        )

    def execute(self, **params: Any) -> ToolResult:
        default_dir = Path(tempfile.gettempdir()).resolve()
        raw_path = params.get("path")
        if raw_path:
            dest = Path(str(raw_path)).expanduser()
            # A bare filename (or relative path) lands in the screenshot
            # folder instead of the server's working directory, and the
            # exposed path is always absolute so clients can find the file.
            if not dest.is_absolute():
                dest = default_dir / dest
            dest = dest.resolve()
            if dest.exists() and dest.is_dir():
                dest = dest / f"desktop-screenshot-{int(time.time() * 1000)}.png"
        else:
            dest = default_dir / f"oj-desktop-screenshot-{int(time.time() * 1000)}.png"

        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            return self._fail(f"Could not create output directory: {exc}")

        commands = self._commands_for(str(dest))
        if not commands:
            return self._fail(
                "No screenshot command found. Install gnome-screenshot, scrot,"
                " ImageMagick (import) or grim."
            )

        errors: List[str] = []
        for cmd in commands:
            try:
                proc = self._runner(cmd, self._timeout)
            except subprocess.TimeoutExpired:
                return self._fail(
                    f"Screenshot timed out after {self._timeout:g} seconds."
                )
            except OSError as exc:
                errors.append(f"{cmd[0]}: {exc}")
                continue

            detail = (proc.stderr or proc.stdout or "").strip()
            if proc.returncode == 0 and dest.exists() and dest.stat().st_size > 0:
                size = dest.stat().st_size
                dims = _png_dimensions(dest)
                shape = f", {dims[0]}x{dims[1]}" if dims else ""
                # The base64 payload travels in metadata only, never in
                # content, so the model context stays small while API responses
                # can forward the image to the client as an attachment.
                data_url = "data:image/png;base64," + base64.b64encode(
                    dest.read_bytes()
                ).decode("ascii")
                attachment = {
                    "type": "image",
                    "mime_type": "image/png",
                    "filename": dest.name,
                    "path": str(dest),
                    "width": dims[0] if dims else None,
                    "height": dims[1] if dims else None,
                    "bytes": size,
                    "data_url": data_url,
                }
                return ToolResult(
                    tool_name="desktop_screenshot",
                    content=(
                        f"Desktop screenshot saved: {dest} (PNG{shape}, {size} bytes)"
                    ),
                    success=True,
                    metadata={
                        "path": str(dest),
                        "width": dims[0] if dims else None,
                        "height": dims[1] if dims else None,
                        "bytes": size,
                        "mime_type": "image/png",
                        "filename": dest.name,
                        "attachments": [attachment],
                    },
                )
            errors.append(
                f"{cmd[0]}: "
                + (detail[:300] or f"exit code {proc.returncode}, no output file")
            )

        return self._fail("Screenshot failed: " + "; ".join(errors))


__all__ = ["DesktopScreenshotTool"]
