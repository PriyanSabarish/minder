"""Unified Sarvam upstream error translation and Retry-After propagation."""

from __future__ import annotations

import json
from typing import Any, Mapping

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse
from sarvamai.core.api_error import ApiError


class SarvamUpstreamError(Exception):
    """Structured error raised when an upstream Sarvam API call fails."""

    def __init__(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        request_id: str | None = None,
        param: str | None = None,
        retry_after: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.request_id = request_id
        self.param = param
        self.retry_after = retry_after

    def to_payload(self) -> dict[str, Any]:
        error: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
        }
        if self.request_id:
            error["request_id"] = self.request_id
        if self.param:
            error["param"] = self.param
        if self.retry_after:
            error["retry_after"] = self.retry_after
        return {"error": error}


def _extract_retry_after(headers: Mapping[str, str] | None) -> str | None:
    if not headers:
        return None
    for key, value in headers.items():
        if key.lower() == "retry-after" and value:
            return str(value).strip()
    return None


def _parse_error_body(body: Any) -> tuple[str | None, str | None, str | None, str | None]:
    """Return (code, message, request_id, param) from a Sarvam error payload."""
    data = body
    if isinstance(body, (bytes, bytearray)):
        body = body.decode("utf-8", errors="replace")
    if isinstance(body, str):
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            return None, body.strip() or None, None, None

    if isinstance(data, dict):
        inner = data.get("error") if isinstance(data.get("error"), dict) else data
        code = inner.get("code")
        message = inner.get("message") or data.get("detail")
        request_id = inner.get("request_id") or data.get("request_id")
        param = inner.get("param")
        return (
            str(code) if code is not None else None,
            str(message) if message is not None else None,
            str(request_id) if request_id is not None else None,
            str(param) if param is not None else None,
        )
    return None, None, None, None


def _default_code_for_status(status_code: int) -> str:
    return {
        400: "invalid_request_error",
        402: "insufficient_quota_error",
        403: "invalid_api_key_error",
        404: "not_found_error",
        422: "unprocessable_entity_error",
        429: "rate_limit_exceeded_error",
        500: "internal_server_error",
        502: "model_call_failed",
        503: "model_overloaded",
        504: "upstream_timeout",
    }.get(status_code, "sarvam_upstream_error")


def translate_sarvam_error(exc: Exception) -> SarvamUpstreamError:
    """Convert SDK ApiError / httpx exceptions into SarvamUpstreamError."""
    if isinstance(exc, SarvamUpstreamError):
        return exc

    if isinstance(exc, ApiError):
        status = int(exc.status_code or 502)
        code, message, request_id, param = _parse_error_body(exc.body)
        retry_after = _extract_retry_after(exc.headers)
        return SarvamUpstreamError(
            status_code=status,
            code=code or _default_code_for_status(status),
            message=message or f"Sarvam API request failed with HTTP {status}.",
            request_id=request_id,
            param=param,
            retry_after=retry_after,
        )

    if isinstance(exc, httpx.HTTPStatusError):
        resp = exc.response
        status = resp.status_code
        code, message, request_id, param = _parse_error_body(resp.text)
        retry_after = _extract_retry_after(resp.headers)
        return SarvamUpstreamError(
            status_code=status,
            code=code or _default_code_for_status(status),
            message=message or f"Sarvam API request failed with HTTP {status}.",
            request_id=request_id,
            param=param,
            retry_after=retry_after,
        )

    if isinstance(exc, httpx.TimeoutException):
        return SarvamUpstreamError(
            status_code=504,
            code="upstream_timeout",
            message="Sarvam API request timed out.",
        )

    if isinstance(exc, httpx.RequestError):
        return SarvamUpstreamError(
            status_code=502,
            code="upstream_connection_error",
            message=f"Could not reach Sarvam API: {exc}",
        )

    return SarvamUpstreamError(
        status_code=502,
        code="sarvam_upstream_error",
        message=str(exc) or "Unexpected upstream error.",
    )


async def sarvam_error_handler(_request: Request, exc: SarvamUpstreamError) -> JSONResponse:
    headers: dict[str, str] = {}
    if exc.retry_after:
        headers["Retry-After"] = exc.retry_after
    return JSONResponse(
        status_code=exc.status_code,
        content=exc.to_payload(),
        headers=headers,
    )
