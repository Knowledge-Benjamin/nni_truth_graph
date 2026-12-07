import os
import re
import time
from typing import Any, Iterable
from urllib.parse import urlsplit

import requests


def _extract_results(response: requests.Response) -> list[Any] | None:
    try:
        payload = response.json()
    except (ValueError, AttributeError):
        return None
    if not isinstance(payload, dict):
        return None

    results = payload.get("results") or payload.get("data") or payload.get("hits") or []
    if isinstance(results, dict):
        results = results.get("results") or results.get("data") or []
    return results if isinstance(results, list) else None


def _has_empty_json_results(response: requests.Response, params: dict[str, Any] | None) -> bool:
    if response.status_code != 200 or not params:
        return False
    results = _extract_results(response)
    return results == []


def _should_retry_without_time_range(response: requests.Response, params: dict[str, Any] | None) -> bool:
    if response.status_code != 200:
        return False
    if not params:
        return False
    if params.get("time_range") is None:
        return False
    return _has_empty_json_results(response, params)


DEFAULT_TIMEOUT_SECONDS = int(os.getenv("SEARXNG_TIMEOUT_SECONDS", "10"))
DEFAULT_RETRIES = int(os.getenv("SEARXNG_RETRIES", "2"))


class SearXNGUnavailable(requests.RequestException):
    """Raised when every configured SearXNG endpoint failed."""


def get_searxng_urls() -> list[str]:
    """Return the configured SearXNG endpoints in deterministic env order."""
    configured: list[tuple[int, str]] = []
    for key, value in os.environ.items():
        if key == "SEARXNG_URL":
            index = 0
        else:
            match = re.fullmatch(r"SEARXNG_URL_(\d+)", key)
            if not match:
                continue
            index = int(match.group(1))
        endpoint = value.strip().split(" #", 1)[0].strip().rstrip("/")
        if endpoint:
            configured.append((index, endpoint))

    return list(dict.fromkeys(endpoint for _, endpoint in sorted(configured)))


def request_searxng_rotating(
    urls: Iterable[str] | None = None,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    method: str = "get",
    timeout: int | None = None,
    retries: int | None = None,
    backoff_seconds: float = 0.5,
) -> tuple[requests.Response, str]:
    """Query configured endpoints and fail over when one is rate-limited or down."""
    endpoints = list(urls) if urls is not None else get_searxng_urls()
    failures: list[str] = []
    empty_response: tuple[requests.Response, str] | None = None
    for endpoint in endpoints:
        try:
            response = request_searxng(
                f"{endpoint.rstrip('/')}/search",
                params=params,
                headers=headers,
                method=method,
                timeout=timeout,
                retries=retries,
                backoff_seconds=backoff_seconds,
            )
            if _has_empty_json_results(response, params):
                empty_response = (response, endpoint)
                continue
            return response, endpoint
        except requests.RequestException as exc:
            status = getattr(exc.response, "status_code", None)
            host = urlsplit(endpoint).hostname or "configured endpoint"
            failures.append(f"{host} ({status or type(exc).__name__})")

    if empty_response:
        return empty_response
    if not endpoints:
        raise SearXNGUnavailable("No SEARXNG_URL endpoints are configured")
    raise SearXNGUnavailable("All SearXNG endpoints failed: " + ", ".join(failures))


def request_searxng(
    url: str,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    method: str = "get",
    timeout: int | None = None,
    retries: int | None = None,
    backoff_seconds: float = 0.5,
) -> requests.Response:
    """Send a SearXNG request with timeout-aware retry behavior."""
    timeout_value = timeout if timeout is not None else DEFAULT_TIMEOUT_SECONDS
    retry_count = retries if retries is not None else DEFAULT_RETRIES
    method_name = (method or "get").lower()
    last_error: Exception | None = None

    for attempt in range(retry_count + 1):
        try:
            if method_name == "post":
                response = requests.post(url, data=params, headers=headers, timeout=timeout_value)
            else:
                response = requests.get(url, params=params, headers=headers, timeout=timeout_value)
            response.raise_for_status()
            if _should_retry_without_time_range(response, params):
                fallback_params = dict(params or {})
                fallback_params.pop("time_range", None)
                if attempt < retry_count:
                    time.sleep(backoff_seconds * (attempt + 1))
                    if method_name == "post":
                        response = requests.post(url, data=fallback_params, headers=headers, timeout=timeout_value)
                    else:
                        response = requests.get(url, params=fallback_params, headers=headers, timeout=timeout_value)
                    response.raise_for_status()
                    return response
            return response
        except requests.Timeout as exc:
            last_error = exc
            if attempt < retry_count:
                time.sleep(backoff_seconds * (attempt + 1))
                continue
            raise
        except requests.ConnectionError as exc:
            last_error = exc
            if attempt < retry_count:
                time.sleep(backoff_seconds * (attempt + 1))
                continue
            raise
        except requests.HTTPError as exc:
            status_code = exc.response.status_code if exc.response is not None else None
            if status_code in {429, 500, 502, 503, 504} and attempt < retry_count:
                time.sleep(backoff_seconds * (attempt + 1))
                continue
            raise

    if last_error is not None:
        raise last_error
    raise requests.RequestException("SearXNG request failed")
