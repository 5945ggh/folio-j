"""Restrict local machine operations to loopback peers and the app origin."""

from ipaddress import IPv6Address, ip_address
from urllib.parse import urlsplit

from fastapi import HTTPException, Request


def _is_loopback(address: str) -> bool:
    try:
        ip = ip_address(address)
    except ValueError:
        return False
    if isinstance(ip, IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _is_local_host(host: str) -> bool:
    try:
        parsed = urlsplit(f"//{host}")
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        return False
    return (
        parsed.netloc == host
        and parsed.username is None
        and not host.endswith(":")
        and (port is None or port > 0)
        and hostname is not None
        and (hostname == "localhost" or _is_loopback(hostname))
    )


async def require_local_request(request: Request) -> None:
    peer = request.client
    hosts = request.headers.getlist("host")
    origins = request.headers.getlist("origin")
    fetch_site = request.headers.get("sec-fetch-site")
    if (
        peer is None
        or not _is_loopback(peer.host)
        or len(hosts) != 1
        or not _is_local_host(hosts[0])
        or (origins and origins != [f"{request.scope['scheme']}://{hosts[0]}"])
        or fetch_site not in (None, "same-origin", "none")
    ):
        raise HTTPException(
            status_code=403,
            detail="请从 Folio-J 本机页面操作。",
            headers={"Cache-Control": "no-store"},
        )
