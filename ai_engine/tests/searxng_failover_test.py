from unittest.mock import Mock, patch

from ai_engine.core.searxng_client import request_searxng_rotating


def _json_response(results):
    response = Mock()
    response.status_code = 200
    response.headers = {"Content-Type": "application/json"}
    response.json.return_value = {"results": results}
    return response


@patch("ai_engine.core.searxng_client.request_searxng")
def test_rotates_after_successful_empty_json_response(request):
    empty_response = _json_response([])
    results_response = _json_response([{"url": "https://example.com/story"}])
    request.side_effect = [empty_response, results_response]

    response, endpoint = request_searxng_rotating(
        ["https://empty.example", "https://healthy.example"],
        params={"q": "target", "format": "json"},
    )

    assert response is results_response
    assert endpoint == "https://healthy.example"
    assert request.call_count == 2


@patch("ai_engine.core.searxng_client.request_searxng")
def test_returns_an_empty_response_when_every_endpoint_is_empty(request):
    first_response = _json_response([])
    second_response = _json_response([])
    request.side_effect = [first_response, second_response]

    response, endpoint = request_searxng_rotating(
        ["https://first.example", "https://second.example"],
        params={"q": "target", "format": "json"},
    )

    assert response is second_response
    assert endpoint == "https://second.example"


def test_search_retry_plan_uses_bounded_backoff_and_terminal_state():
    from ai_engine.orchestrator.lead_agent import _search_retry_plan

    assert [_search_retry_plan(attempt) for attempt in range(1, 6)] == [
        ("PENDING", 30),
        ("PENDING", 60),
        ("PENDING", 120),
        ("PENDING", 240),
        ("IRRELEVANT", 0),
    ]
