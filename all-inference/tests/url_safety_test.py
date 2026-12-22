import socket
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from url_safety import get_public_url, validate_public_http_url


def _public_resolver(_hostname, _port, type):
    return [(socket.AF_INET, type, socket.IPPROTO_TCP, "", ("1.1.1.1", 0))]


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1/image.jpg",
        "http://10.0.0.1/image.jpg",
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]/image.jpg",
        "http://[fc00::1]/image.jpg",
    ],
)
def test_rejects_non_public_ip_literals(url):
    with pytest.raises(ValueError, match="public"):
        validate_public_http_url(url)


def test_rejects_public_hostname_that_resolves_to_private_address():
    def private_resolver(_hostname, _port, type):
        return [(socket.AF_INET, type, socket.IPPROTO_TCP, "", ("192.168.1.5", 0))]

    with pytest.raises(ValueError, match="public IP"):
        validate_public_http_url("https://media.example/image.jpg", private_resolver)


def test_revalidates_redirect_destination_before_requesting_it():
    class FakeResponse:
        status_code = 302
        headers = {"Location": "http://127.0.0.1/admin"}

        def __init__(self):
            self.closed = False

        def close(self):
            self.closed = True

    response = FakeResponse()
    requests_made = []

    def fake_get(url, **kwargs):
        requests_made.append((url, kwargs))
        return response

    with pytest.raises(ValueError, match="public"):
        get_public_url(
            "https://media.example/image.jpg",
            fake_get,
            resolver=_public_resolver,
            timeout=10,
        )

    assert len(requests_made) == 1
    assert requests_made[0][1]["allow_redirects"] is False
    assert response.closed


def test_allows_public_urls_and_requests_without_automatic_redirects():
    class FakeResponse:
        status_code = 200
        headers = {}

    requests_made = []

    def fake_get(url, **kwargs):
        requests_made.append((url, kwargs))
        return FakeResponse()

    response = get_public_url(
        "https://media.example/image.jpg",
        fake_get,
        resolver=_public_resolver,
        timeout=10,
    )

    assert response.status_code == 200
    assert requests_made[0][1]["allow_redirects"] is False
