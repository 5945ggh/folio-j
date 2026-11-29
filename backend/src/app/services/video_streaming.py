"""Descriptor-owned, bounded HTTP byte ranges for registered video files."""

import asyncio
import os
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from app.services.playback_runtime import PlaybackLease
from app.services.video_files import open_bound_video

_CHUNK_BYTES = 256 * 1024
_RANGE = re.compile(r"bytes=([0-9]*)-([0-9]*)", re.ASCII)


def _range(value: str | None, total: int) -> tuple[int, int, int]:
    if value is None:
        return 0, total - 1, 200
    match = _RANGE.fullmatch(value)
    if match is None or not any(match.groups()) or total == 0:
        raise ValueError("invalid range")
    first, last = match.groups()
    # Reject absurd integers before Python's own bounded conversion rejects them.
    if len(first) > 20 or len(last) > 20:
        raise ValueError("invalid range")
    if first:
        start = int(first)
        end = min(int(last), total - 1) if last else total - 1
        if start > end or start >= total:
            raise ValueError("unsatisfiable range")
    else:
        suffix = int(last)
        if suffix == 0:
            raise ValueError("empty suffix")
        start, end = max(0, total - suffix), total - 1
    return start, end, 206


class _VideoResponse(StreamingResponse):
    """Own the descriptor and lease even if sending headers fails before iteration."""

    def __init__(
        self,
        source: BinaryIO,
        lease: PlaybackLease | None,
        start: int,
        length: int,
        status: int,
        headers: dict[str, str],
    ) -> None:
        self._source = source
        self._lease = lease
        super().__init__(self._chunks(start, length), status_code=status, headers=headers)

    async def _chunks(self, start: int, remaining: int) -> AsyncIterator[bytes]:
        await run_in_threadpool(self._source.seek, start)
        while remaining:
            chunk = await run_in_threadpool(self._source.read, min(_CHUNK_BYTES, remaining))
            if not chunk:
                raise OSError("视频文件在读取期间被截断")
            remaining -= len(chunk)
            yield chunk

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # No await between close and lease release: cancellation cannot leak a lease.
            self._source.close()
            if self._lease is not None:
                self._lease.release()


async def stream_file(
    path: Path,
    *,
    content_type: str,
    range_header: str | None,
    head: bool,
    fingerprint: str | None = None,
    lease: PlaybackLease | None = None,
    validate: Callable[[], Awaitable[None]] | None = None,
) -> Response:
    source: BinaryIO | None = None
    opening = asyncio.create_task(asyncio.to_thread(open_bound_video, path, fingerprint))
    try:
        try:
            source = await asyncio.shield(opening)
        except asyncio.CancelledError:
            # A cancelled to_thread open still runs. Retrieve and close its descriptor.
            try:
                source = await opening
            except Exception:
                pass
            raise
        assert source is not None
        info = os.fstat(source.fileno())
        total = info.st_size
        if lease is not None and (
            (info.st_dev, info.st_ino) != lease.identity or total != lease.size
        ):
            raise HTTPException(409, "播放缓存已变化，请重新准备播放")
        if validate is not None:
            await validate()
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Type": content_type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        }
        try:
            start, end, status = _range(range_header, total)
        except ValueError:
            headers.update({"Content-Range": f"bytes */{total}", "Content-Length": "0"})
            return Response(status_code=416, headers=headers)
        length = max(0, end - start + 1)
        headers["Content-Length"] = str(length)
        if status == 206:
            headers["Content-Range"] = f"bytes {start}-{end}/{total}"
        if head:
            return Response(status_code=status, headers=headers)
        response = _VideoResponse(source, lease, start, length, status, headers)
        source, lease = None, None  # Ownership transfers to the ASGI response.
        return response
    except OSError as exc:
        raise HTTPException(404, "视频文件不可读取") from exc
    finally:
        if source is not None:
            source.close()
        if lease is not None:
            lease.release()
