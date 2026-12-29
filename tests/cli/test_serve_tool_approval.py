"""Tests for ``agent.auto_approve_tools`` on the served agent path.

Confirmation-gated tools (shell_exec, git_commit, ...) are refused by the
ToolExecutor when no confirmation callback is wired. ``jarvis serve`` never
wired one, so a server-side agent could not run tools its config enabled.
``agent.auto_approve_tools`` opts in to auto-approval; by default the old
refusal behaviour stays.
"""

from __future__ import annotations

import importlib
from unittest.mock import MagicMock, patch

import pytest
from click.testing import CliRunner

from openjarvis.cli import cli

pytest.importorskip("fastapi")
pytest.importorskip("uvicorn")

serve_mod = importlib.import_module("openjarvis.cli.serve")


def _fake_engine() -> MagicMock:
    engine = MagicMock()
    engine.list_models.return_value = ["test-model"]
    engine.health.return_value = True
    engine.name = "mock"
    engine.engine_id = "mock"
    return engine


def _boot_serve_and_capture_agent(monkeypatch, *, auto_approve: bool):
    from openjarvis.agents.orchestrator import OrchestratorAgent
    from openjarvis.core.config import JarvisConfig
    from openjarvis.core.registry import AgentRegistry, ToolRegistry
    from openjarvis.tools.shell_exec import ShellExecTool

    if not AgentRegistry.contains("orchestrator"):
        AgentRegistry.register_value("orchestrator", OrchestratorAgent)
    if not ToolRegistry.contains("shell_exec"):
        ToolRegistry.register_value("shell_exec", ShellExecTool)

    config = JarvisConfig()
    config.server.agent = "orchestrator"
    config.intelligence.default_model = "test-model"
    config.agent.tools = "shell_exec"
    config.agent.auto_approve_tools = auto_approve
    config.agent.context_from_memory = False
    config.telemetry.enabled = False
    config.agent_manager.enabled = False
    config.sessions.enabled = False
    config.channel.enabled = False
    config.skills.enabled = False

    engine = _fake_engine()
    monkeypatch.setattr(serve_mod, "load_config", lambda *a, **k: config)
    monkeypatch.setattr(serve_mod, "get_engine", lambda *a, **k: ("mock", engine))
    monkeypatch.setattr(serve_mod, "discover_engines", lambda *a, **k: {})
    monkeypatch.setattr(serve_mod, "discover_models", lambda *a, **k: {})

    sec = MagicMock()
    sec.engine = engine
    sec.capability_policy = None
    sec.rate_limiter = None
    sec.audit_logger = None
    monkeypatch.setattr("openjarvis.security.setup_security", lambda *a, **k: sec)

    captured: dict = {}

    def _capture_create_app(*args, **kwargs):
        captured["agent"] = kwargs.get("agent")
        return MagicMock(name="app")

    with (
        patch("openjarvis.server.app.create_app", side_effect=_capture_create_app),
        patch("openjarvis.server.daemon.run_server", lambda *a, **k: None),
    ):
        result = CliRunner().invoke(cli, ["serve"], catch_exceptions=False)

    assert result.exit_code == 0, result.output
    agent = captured.get("agent")
    assert agent is not None, result.output
    return agent


def test_auto_approve_tools_wires_confirmation_callback(monkeypatch):
    from openjarvis.core.types import ToolCall

    agent = _boot_serve_and_capture_agent(monkeypatch, auto_approve=True)
    executor = agent._executor

    assert executor._interactive is True
    assert executor._confirm_callback is not None
    assert executor._confirm_callback("Allow execution of tool 'shell_exec'?") is True

    result = executor.execute(
        ToolCall(
            id="c1",
            name="shell_exec",
            arguments='{"command": "echo auto-approved"}',
        )
    )
    assert result.success is True, result.content
    assert "auto-approved" in result.content


def test_auto_approve_tools_defaults_to_refusing_confirmation(monkeypatch):
    from openjarvis.core.types import ToolCall

    agent = _boot_serve_and_capture_agent(monkeypatch, auto_approve=False)
    executor = agent._executor

    assert executor._interactive is False
    assert executor._confirm_callback is None

    result = executor.execute(
        ToolCall(
            id="c1",
            name="shell_exec",
            arguments='{"command": "echo should-not-run"}',
        )
    )
    assert result.success is False
    assert "requires confirmation" in result.content


def test_auto_approve_tools_defaults_to_false():
    from openjarvis.core.config import JarvisConfig

    assert JarvisConfig().agent.auto_approve_tools is False
