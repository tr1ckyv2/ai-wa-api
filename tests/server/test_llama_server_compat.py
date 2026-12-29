"""llama.cpp compatibility tests for the OpenAI-compatible chat routes.

Covers the passthrough behaviour a local llama.cpp client relies on:

- sampling options and ``stream_options`` reach the engine on the streaming
  (tools and plain) and non-streaming paths.
- ``usage`` and ``timings`` from the engine survive on the streaming,
  non-streaming, and server-agent response paths.
- an explicit ``max_tokens`` from the client is never replaced by the
  complexity rule; omitted values still get the server-side bump.
"""

from __future__ import annotations

import json
from unittest.mock import MagicMock

import pytest

fastapi = pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from openjarvis.agents._stubs import AgentResult  # noqa: E402
from openjarvis.core.events import EventBus  # noqa: E402
from openjarvis.core.types import ToolResult  # noqa: E402
from openjarvis.engine._stubs import StreamChunk  # noqa: E402
from openjarvis.server.app import create_app  # noqa: E402
from openjarvis.tools._stubs import BaseTool, ToolSpec  # noqa: E402

LLAMA_TIMINGS = {
    "cache_n": 0,
    "prompt_n": 59,
    "prompt_ms": 14491.992,
    "prompt_per_second": 4.07,
    "predicted_n": 40,
    "predicted_ms": 3899.188,
    "predicted_per_second": 10.26,
}

SAMPLING_OPTIONS = {
    "top_p": 0.95,
    "top_k": 64,
    "presence_penalty": 1.0,
    "frequency_penalty": 0.3,
    "repeat_penalty": 1.05,
    "repeat_last_n": 256,
    "cache_prompt": True,
    "chat_template_kwargs": {"enable_thinking": False},
}

STREAM_OPTIONS = {"include_usage": True}

RESULT_USAGE = {"prompt_tokens": 11, "completion_tokens": 4, "total_tokens": 15}
STREAM_USAGE = {"prompt_tokens": 2054, "completion_tokens": 9, "total_tokens": 2063}

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "pc_run",
            "description": "Run a PC command",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
        },
    }
]


def _make_engine(content="Hello from server"):
    engine = MagicMock()
    engine.engine_id = "mock"
    engine.health.return_value = True
    engine.list_models.return_value = ["test-model"]
    engine.generate.return_value = {
        "content": content,
        "usage": dict(RESULT_USAGE),
        "model": "test-model",
        "finish_reason": "stop",
        "timings": dict(LLAMA_TIMINGS),
    }

    async def mock_stream(
        messages,
        *,
        model,
        temperature=0.7,
        max_tokens=1024,
        **kwargs,
    ):
        yield "Hello"

    engine.stream = mock_stream
    return engine


def _test_config():
    from openjarvis.core.config import JarvisConfig

    cfg = JarvisConfig()
    cfg.analytics.enabled = False
    cfg.traces.enabled = False
    cfg.security.enabled = False
    return cfg


def _client(engine, agent=None):
    app = create_app(
        engine,
        "test-model",
        agent=agent,
        bus=EventBus(),
        config=_test_config(),
    )
    return TestClient(app)


def _sse_payloads(resp):
    return [
        json.loads(line.removeprefix("data: "))
        for line in resp.text.splitlines()
        if line.startswith("data: {")
    ]


def _force_complexity(monkeypatch, suggested=8192):
    from openjarvis.learning.routing import complexity

    result = complexity.ComplexityResult(
        score=0.9,
        tier="complex",
        suggested_max_tokens=suggested,
        signals={},
    )
    monkeypatch.setattr(complexity, "score_complexity", lambda query: result)
    monkeypatch.setattr(
        complexity, "adjust_tokens_for_model", lambda tokens, model: tokens
    )


class TestRequestModel:
    def test_accepts_llama_sampling_and_stream_options(self):
        from openjarvis.server.models import ChatCompletionRequest

        req = ChatCompletionRequest(
            model="test-model",
            messages=[{"role": "user", "content": "hi"}],
            stream=True,
            stream_options=STREAM_OPTIONS,
            **SAMPLING_OPTIONS,
        )
        for key, value in SAMPLING_OPTIONS.items():
            assert getattr(req, key) == value
        assert req.stream_options == STREAM_OPTIONS

    def test_options_default_to_none(self):
        from openjarvis.server.models import ChatCompletionRequest

        req = ChatCompletionRequest(
            model="test-model",
            messages=[{"role": "user", "content": "hi"}],
        )
        for key in SAMPLING_OPTIONS:
            assert getattr(req, key) is None
        assert req.stream_options is None


class TestSamplingPassthrough:
    def test_stream_tools_forwards_options_and_returns_usage_timings(self):
        engine = _make_engine()
        captured = {}

        async def mock_stream_full(
            messages,
            *,
            model,
            temperature=0.7,
            max_tokens=1024,
            **kwargs,
        ):
            captured.update(kwargs)
            captured["max_tokens"] = max_tokens
            yield StreamChunk(content="Hi")
            yield StreamChunk(
                finish_reason="stop",
                usage=dict(STREAM_USAGE),
                timings=dict(LLAMA_TIMINGS),
            )

        engine.stream_full = mock_stream_full
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": True,
                "max_tokens": 400,
                "tools": TOOLS,
                "stream_options": STREAM_OPTIONS,
                **SAMPLING_OPTIONS,
            },
        )

        assert resp.status_code == 200
        for key, value in SAMPLING_OPTIONS.items():
            assert captured[key] == value
        assert captured["stream_options"] == STREAM_OPTIONS
        assert captured["tools"] == TOOLS
        assert captured["max_tokens"] == 400

        payloads = _sse_payloads(resp)
        content = "".join(
            chunk["choices"][0]["delta"].get("content") or "" for chunk in payloads
        )
        assert content == "Hi"
        finish = next(
            chunk
            for chunk in payloads
            if chunk["choices"][0].get("finish_reason") == "stop"
        )
        assert finish["usage"] == STREAM_USAGE
        assert finish["timings"] == LLAMA_TIMINGS

    def test_stream_tools_omits_options_the_client_did_not_send(self):
        engine = _make_engine()
        captured = {}

        async def mock_stream_full(
            messages,
            *,
            model,
            temperature=0.7,
            max_tokens=1024,
            **kwargs,
        ):
            captured.update(kwargs)
            yield StreamChunk(content="Hi", finish_reason="stop")

        engine.stream_full = mock_stream_full
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": True,
                "tools": TOOLS,
            },
        )

        assert resp.status_code == 200
        for key in (*SAMPLING_OPTIONS, "stream_options"):
            assert key not in captured

    def test_direct_forwards_options_and_returns_timings(self):
        engine = _make_engine()
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 120,
                "tools": TOOLS,
                "stream_options": STREAM_OPTIONS,
                **SAMPLING_OPTIONS,
            },
        )

        assert resp.status_code == 200
        call_kwargs = engine.generate.call_args.kwargs
        for key, value in SAMPLING_OPTIONS.items():
            assert call_kwargs[key] == value
        assert call_kwargs["stream_options"] == STREAM_OPTIONS
        assert call_kwargs["tools"] == TOOLS
        assert call_kwargs["max_tokens"] == 120

        data = resp.json()
        assert data["choices"][0]["message"]["content"] == "Hello from server"
        assert data["usage"] == RESULT_USAGE
        assert data["timings"] == LLAMA_TIMINGS

    def test_plain_stream_forwards_options(self):
        engine = _make_engine()
        captured = {}

        async def mock_stream(
            messages,
            *,
            model,
            temperature=0.7,
            max_tokens=1024,
            **kwargs,
        ):
            captured.update(kwargs)
            yield "Hello"

        engine.stream = mock_stream
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": True,
                "stream_options": STREAM_OPTIONS,
                **SAMPLING_OPTIONS,
            },
        )

        assert resp.status_code == 200
        for key, value in SAMPLING_OPTIONS.items():
            assert captured[key] == value
        assert captured["stream_options"] == STREAM_OPTIONS


class TestExplicitMaxTokens:
    def test_direct_respects_explicit_max_tokens(self, monkeypatch):
        _force_complexity(monkeypatch, suggested=8192)
        engine = _make_engine()
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [
                    {
                        "role": "user",
                        "content": (
                            "Analyze step by step why the build fails and "
                            "compare the trade-offs of three fixes."
                        ),
                    }
                ],
                "max_tokens": 120,
                "tools": TOOLS,
            },
        )

        assert resp.status_code == 200
        assert engine.generate.call_args.kwargs["max_tokens"] == 120
        data = resp.json()
        # The server still reports its suggestion; it just must not apply it.
        assert data["complexity"]["suggested_max_tokens"] == 8192

    def test_stream_tools_respects_explicit_max_tokens(self, monkeypatch):
        _force_complexity(monkeypatch, suggested=8192)
        engine = _make_engine()
        captured = {}

        async def mock_stream_full(
            messages,
            *,
            model,
            temperature=0.7,
            max_tokens=1024,
            **kwargs,
        ):
            captured["max_tokens"] = max_tokens
            yield StreamChunk(content="Hi", finish_reason="stop")

        engine.stream_full = mock_stream_full
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [
                    {
                        "role": "user",
                        "content": (
                            "Analyze step by step why the build fails and "
                            "compare the trade-offs of three fixes."
                        ),
                    }
                ],
                "stream": True,
                "max_tokens": 400,
                "tools": TOOLS,
            },
        )

        assert resp.status_code == 200
        assert captured["max_tokens"] == 400

    def test_omitted_max_tokens_still_gets_complexity_bump(self, monkeypatch):
        _force_complexity(monkeypatch, suggested=8192)
        engine = _make_engine()
        client = _client(engine)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [
                    {
                        "role": "user",
                        "content": (
                            "Analyze step by step why the build fails and "
                            "compare the trade-offs of three fixes."
                        ),
                    }
                ],
                "tools": TOOLS,
            },
        )

        assert resp.status_code == 200
        assert engine.generate.call_args.kwargs["max_tokens"] == 8192


class _EchoTool(BaseTool):
    """Minimal local tool so the orchestrator runs a real second turn."""

    @property
    def spec(self):
        return ToolSpec(
            name="echo",
            description="Echo text back",
            parameters={
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
        )

    def execute(self, **params):
        return ToolResult(
            tool_name="echo",
            content=f"echo:{params['text']}",
            success=True,
        )


def _make_agent(content="Hello from agent"):
    agent = MagicMock()
    agent.agent_id = "mock"
    agent.run.return_value = AgentResult(content=content, turns=1)
    return agent


class TestAgentPathTimings:
    def test_agent_response_aggregates_usage_and_timings(self):
        from openjarvis.agents.orchestrator import OrchestratorAgent

        engine = _make_engine()
        turn1_timings = {
            "cache_n": 0,
            "prompt_n": 40,
            "prompt_ms": 2000.0,
            "predicted_n": 10,
            "predicted_ms": 1000.0,
            "predicted_per_second": 10.0,
        }
        turn2_timings = {
            "cache_n": 36,
            "prompt_n": 50,
            "prompt_ms": 3000.0,
            "predicted_n": 20,
            "predicted_ms": 2000.0,
            "predicted_per_second": 10.0,
        }
        engine.generate.side_effect = [
            {
                "content": "",
                "tool_calls": [
                    {"id": "call_1", "name": "echo", "arguments": '{"text": "hi"}'}
                ],
                "usage": {
                    "prompt_tokens": 40,
                    "completion_tokens": 10,
                    "total_tokens": 50,
                },
                "finish_reason": "tool_calls",
                "timings": turn1_timings,
            },
            {
                "content": "Final answer",
                "usage": {
                    "prompt_tokens": 50,
                    "completion_tokens": 20,
                    "total_tokens": 70,
                },
                "finish_reason": "stop",
                "timings": turn2_timings,
            },
        ]
        agent = OrchestratorAgent(
            engine,
            "test-model",
            tools=[_EchoTool()],
            bus=EventBus(),
            max_turns=3,
            temperature=0.7,
            max_tokens=128,
            system_prompt="Use the echo tool.",
        )
        client = _client(engine, agent=agent)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "echo hi"}],
            },
        )

        assert resp.status_code == 200
        assert engine.generate.call_count == 2
        data = resp.json()
        assert data["choices"][0]["message"]["content"] == "Final answer"
        assert data["usage"] == {
            "prompt_tokens": 90,
            "completion_tokens": 30,
            "total_tokens": 120,
        }
        timings = data["timings"]
        assert timings["cache_n"] == 36
        assert timings["prompt_n"] == 90
        assert timings["prompt_ms"] == 5000.0
        assert timings["predicted_n"] == 30
        assert timings["predicted_ms"] == 3000.0
        assert timings["prompt_per_second"] == pytest.approx(90 / 5.0)
        assert timings["predicted_per_second"] == pytest.approx(10.0)
        assert timings["prompt_per_token_ms"] == pytest.approx(5000.0 / 90)
        assert timings["predicted_per_token_ms"] == pytest.approx(100.0)

    def test_streaming_agent_finish_chunk_carries_timings(self):
        agent = _make_agent()
        agent.run.return_value = AgentResult(
            content="Agent stream reply",
            turns=1,
            metadata={
                "prompt_tokens": 30,
                "completion_tokens": 10,
                "total_tokens": 40,
                "timings": dict(LLAMA_TIMINGS),
            },
        )
        engine = _make_engine()
        client = _client(engine, agent=agent)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "stream": True,
            },
        )

        assert resp.status_code == 200
        payloads = _sse_payloads(resp)
        content = "".join(
            chunk["choices"][0]["delta"].get("content") or "" for chunk in payloads
        )
        assert content == "Agent stream reply"
        finish = next(
            chunk
            for chunk in payloads
            if chunk["choices"][0].get("finish_reason") == "stop"
        )
        assert finish["usage"]["total_tokens"] == 40
        assert finish["timings"] == LLAMA_TIMINGS

    def test_agent_path_honors_request_generation_options(self):
        from openjarvis.agents.orchestrator import OrchestratorAgent

        engine = _make_engine(content="Agent reply")
        agent = OrchestratorAgent(
            engine,
            "test-model",
            bus=EventBus(),
            max_turns=2,
            temperature=0.7,
            max_tokens=128,
            system_prompt="Be brief.",
        )
        client = _client(engine, agent=agent)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
                "temperature": 1.0,
                "max_tokens": 400,
                "chat_template_kwargs": {"enable_thinking": False},
            },
        )

        assert resp.status_code == 200
        kwargs = engine.generate.call_args.kwargs
        assert kwargs["max_tokens"] == 400
        assert kwargs["temperature"] == 1.0
        assert kwargs["chat_template_kwargs"] == {"enable_thinking": False}
        assert resp.json()["choices"][0]["message"]["content"] == "Agent reply"
        # The overrides are scoped to the request and restored afterwards.
        assert agent._max_tokens == 128
        assert agent._temperature == 0.7
        assert agent._engine_options == {}

    def test_agent_response_surfaces_tool_attachments(self):
        agent = _make_agent("Screenshot saved.")
        agent.run.return_value = AgentResult(
            content="Screenshot saved.",
            turns=1,
            tool_results=[
                ToolResult(
                    tool_name="desktop_screenshot",
                    content="Desktop screenshot saved: /tmp/shot.png",
                    metadata={
                        "path": "/tmp/shot.png",
                        "attachments": [
                            {
                                "type": "image",
                                "mime_type": "image/png",
                                "filename": "shot.png",
                                "path": "/tmp/shot.png",
                                "data_url": "data:image/png;base64,AAAA",
                            }
                        ],
                    },
                )
            ],
        )
        client = _client(_make_engine(), agent=agent)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "screenshot"}],
            },
        )

        assert resp.status_code == 200
        data = resp.json()
        assert data["choices"][0]["message"]["content"] == "Screenshot saved."
        assert data["attachments"] == [
            {
                "type": "image",
                "mime_type": "image/png",
                "filename": "shot.png",
                "path": "/tmp/shot.png",
                "data_url": "data:image/png;base64,AAAA",
            }
        ]

    def test_streaming_agent_finish_chunk_carries_attachments(self):
        agent = _make_agent("Screenshot saved.")
        agent.run.return_value = AgentResult(
            content="Screenshot saved.",
            turns=1,
            tool_results=[
                ToolResult(
                    tool_name="desktop_screenshot",
                    content="Desktop screenshot saved: /tmp/shot.png",
                    metadata={
                        "attachments": [
                            {
                                "type": "image",
                                "mime_type": "image/png",
                                "filename": "shot.png",
                                "path": "/tmp/shot.png",
                                "data_url": "data:image/png;base64,AAAA",
                            }
                        ]
                    },
                )
            ],
        )
        client = _client(_make_engine(), agent=agent)

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "screenshot"}],
                "stream": True,
            },
        )

        assert resp.status_code == 200
        finish = next(
            chunk
            for chunk in _sse_payloads(resp)
            if chunk["choices"][0].get("finish_reason") == "stop"
        )
        assert finish["attachments"] == [
            {
                "type": "image",
                "mime_type": "image/png",
                "filename": "shot.png",
                "path": "/tmp/shot.png",
                "data_url": "data:image/png;base64,AAAA",
            }
        ]

    def test_agent_without_engine_timings_omits_timings(self):
        engine = _make_engine()
        client = _client(engine, agent=_make_agent())

        resp = client.post(
            "/v1/chat/completions",
            json={
                "model": "test-model",
                "messages": [{"role": "user", "content": "hi"}],
            },
        )

        assert resp.status_code == 200
        data = resp.json()
        assert data["choices"][0]["message"]["content"] == "Hello from agent"
        assert data.get("timings") is None
