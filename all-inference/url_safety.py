"""HTTP fetching helpers that reject non-public destinations and redirects."""

import ipaddress
import socket
from typing import Callable
from urllib.parse import urljoin, urlsplit


_REDIRECT_STATUSES = {301, 302, 303, 307, 308}
_MAX_REDIRECTS = 5


def validate_public_http_url(url: str, resolver: Callable = socket.getaddrinfo) -> None:
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Invalid media URL") from exc

    if parsed.scheme not in {"http", "https"} or not hostname:
        raise ValueError("Media URLs must use HTTP or HTTPS and include a hostname")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Media URLs must not contain credentials")

    normalized_host = hostname.rstrip(".").lower()
    if normalized_host == "localhost" or normalized_host.endswith(
        (".localhost", ".local", ".internal")
    ):
        raise ValueError("Media URL host is not public")

    try:
        address = ipaddress.ip_address(hostname.split("%", 1)[0])
        addresses = [address]
    except ValueError:
        try:
            results = resolver(hostname, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ValueError("Media URL host could not be resolved") from exc
        addresses = []
        for result in results:
            try:
                addresses.append(ipaddress.ip_address(result[4][0].split("%", 1)[0]))
            except (IndexError, ValueError) as exc:
                raise ValueError("Media URL returned an invalid address") from exc

    if not addresses or any(not address.is_global for address in addresses):
        raise ValueError("Media URL must resolve only to public IP addresses")


def get_public_url(
    url: str,
    request_get: Callable,
    resolver: Callable = socket.getaddrinfo,
    **request_kwargs,
):
    """Fetch a URL without automatic redirects, validating every destination."""
    current_url = url
    for _ in range(_MAX_REDIRECTS + 1):
        validate_public_http_url(current_url, resolver=resolver)
        response = request_get(
            current_url,
            allow_redirects=False,
            **request_kwargs,
        )
        if response.status_code not in _REDIRECT_STATUSES:
            return response

        location = response.headers.get("Location")
        response.close()
        if not location:
            raise ValueError("Media URL redirect is missing a location")
        current_url = urljoin(current_url, location)

    raise ValueError("Media URL exceeded the redirect limit")
