"""Engine-level tests for llama.cpp timings and option passthrough.

``_OpenAICompatibleEngine.generate`` and ``stream_full`` must forward
sampling options and ``stream_options`` into the upstream request body, and
must carry the server's ``timings`` block back to callers.
"""

from __future__ import annotations

import json

import httpx
import pytest

from openjarvis.core.types import Message, Role
from openjarvis.engine._stubs import StreamChunk
from openjarvis.engine.openai_compat_engines import VLLMEngine

TIMINGS = {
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


def _sse_transport(lines: list[str], seen: dict | None = None) -> httpx.MockTransport:
    body = "\n".join(lines) + "\n"

    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.update(json.loads(request.content))
        return httpx.Response(200, text=body)

    return httpx.MockTransport(handler)


class TestStreamChunkTimings:
    def test_defaults_to_none(self):
        assert StreamChunk().timings is None

    def test_carries_timings(self):
        chunk = StreamChunk(finish_reason="stop", timings=dict(TIMINGS))
        assert chunk.timings == TIMINGS


class TestGenerateTimings:
    def test_generate_forwards_options_and_returns_timings(self):
        seen: dict = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen.update(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {"message": {"content": "ok"}, "finish_reason": "stop"}
                    ],
                    "usage": {
                        "prompt_tokens": 5,
                        "completion_tokens": 2,
                        "total_tokens": 7,
                    },
                    "model": "test-model",
                    "timings": TIMINGS,
                },
            )

        engine = VLLMEngine(host="http://testhost:8000")
        engine._client.close()
        engine._client = httpx.Client(
            base_url="http://testhost:8000", transport=httpx.MockTransport(handler)
        )
        try:
            result = engine.generate(
                [Message(role=Role.USER, content="hi")],
                model="test-model",
                **SAMPLING_OPTIONS,
                stream_options=STREAM_OPTIONS,
            )
        finally:
            engine.close()

        for key, value in SAMPLING_OPTIONS.items():
            assert seen[key] == value
        assert seen["stream_options"] == STREAM_OPTIONS
        assert result["content"] == "ok"
        assert result["timings"] == TIMINGS

    def test_generate_omits_timings_when_upstream_has_none(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": "ok"}}]},
            )

        engine = VLLMEngine(host="http://testhost:8000")
        engine._client.close()
        engine._client = httpx.Client(
            base_url="http://testhost:8000", transport=httpx.MockTransport(handler)
        )
        try:
            result = engine.generate(
                [Message(role=Role.USER, content="hi")], model="test-model"
            )
        finally:
            engine.close()

        assert result["content"] == "ok"
        assert "timings" not in result


class TestStreamFullTimings:
    @pytest.mark.asyncio
    async def test_stream_full_forwards_options_and_emits_usage_timings(self):
        seen: dict = {}
        lines = [
            "data: "
            + json.dumps({"choices": [{"delta": {"content": "Hi"}}]}),
            "data: "
            + json.dumps(
                {
                    "choices": [{"delta": {}, "finish_reason": "stop"}],
                    "usage": {
                        "prompt_tokens": 2054,
                        "completion_tokens": 9,
                        "total_tokens": 2063,
                    },
                    "timings": TIMINGS,
                }
            ),
            "data: [DONE]",
        ]
        engine = VLLMEngine(host="http://testhost:8000")
        engine._async_transport = _sse_transport(lines, seen)
        chunks = []
        async for chunk in engine.stream_full(
            [Message(role=Role.USER, content="hi")],
            model="test-model",
            tools=[{"type": "function", "function": {"name": "pc_run"}}],
            stream_options=STREAM_OPTIONS,
            **SAMPLING_OPTIONS,
        ):
            chunks.append(chunk)
        engine.close()

        for key, value in SAMPLING_OPTIONS.items():
            assert seen[key] == value
        assert seen["stream_options"] == STREAM_OPTIONS
        assert seen["stream"] is True
        assert seen["tool_choice"] == "auto"

        assert chunks[0].content == "Hi"
        finish = chunks[-1]
        assert finish.finish_reason == "stop"
        assert finish.usage == {
            "prompt_tokens": 2054,
            "completion_tokens": 9,
            "total_tokens": 2063,
        }
        assert finish.timings == TIMINGS

    @pytest.mark.asyncio
    async def test_stream_full_emits_timings_on_usage_only_chunk(self):
        lines = [
            "data: " + json.dumps({"choices": [{"delta": {"content": "Hi"}}]}),
            "data: "
            + json.dumps(
                {
                    "choices": [],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 1},
                    "timings": TIMINGS,
                }
            ),
            "data: [DONE]",
        ]
        engine = VLLMEngine(host="http://testhost:8000")
        engine._async_transport = _sse_transport(lines)
        chunks = [
            chunk
            async for chunk in engine.stream_full(
                [Message(role=Role.USER, content="hi")], model="test-model"
            )
        ]
        engine.close()

        assert chunks[0].content == "Hi"
        assert chunks[-1].timings == TIMINGS
        assert chunks[-1].usage == {"prompt_tokens": 5, "completion_tokens": 1}
