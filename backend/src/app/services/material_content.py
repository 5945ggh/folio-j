"""Lightweight material identity and explicit, snapshot-checked content loading.

Public metadata queries never join content tables. Loaders capture immutable bytes;
CPU decoding can run after the database snapshot has been released.
"""

import asyncio
from dataclasses import dataclass
from typing import TypeAlias

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import timed_text_storage
from app.epub_schemas import CompiledBook
from app.epub_storage import decode as decode_epub
from app.material_models import EpubMaterial, Material, TimedTextMaterial
from app.models import Source
from app.services.material_text import MaterialText, TimedTextMaterialText


@dataclass(frozen=True)
class MaterialIdentity:
    id: str
    source_id: str
    source_sha256: str
    version_id: str
    product_sha256: str
    contract_version: str
    material_type: str

    @classmethod
    def from_material(cls, material: Material) -> "MaterialIdentity":
        return cls(
            material.id,
            material.source_id,
            material.source_sha256,
            material.version_id,
            material.product_sha256,
            material.contract_version,
            material.material_type,
        )


async def require_material(session: AsyncSession, material_id: str) -> Material:
    material = await session.scalar(
        select(Material)
        .join(Source, Material.source_id == Source.id)
        .where(
            Material.id == material_id, Material.deleted_at.is_(None), Source.deleted_at.is_(None)
        )
    )
    if material is None:
        raise HTTPException(404, "素材不存在")
    return material


@dataclass(frozen=True)
class EpubContent:
    identity: MaterialIdentity
    compiled_bundle: bytes
    warnings: tuple[str, ...]

    def matches_snapshot(self, other: "EpubContent") -> bool:
        return self.identity == other.identity and self.compiled_bundle == other.compiled_bundle

    def book(self) -> CompiledBook:
        book = decode_epub(self.compiled_bundle)
        if (
            book.product_sha256 != self.identity.product_sha256
            or book.contract != self.identity.contract_version
        ):
            raise HTTPException(409, "书籍内容与当前版本不符，请重新打开本书")
        return book

    def material_text(self) -> MaterialText:
        from app.services.epub_readings import EpubMaterialText

        return EpubMaterialText(self.book())


@dataclass(frozen=True)
class TimedTextContent:
    identity: MaterialIdentity
    compiled_bundle: bytes
    warnings: tuple[str, ...]
    duration_ms: int

    def bundle(self) -> timed_text_storage.TimedTextBundle:
        if self.identity.contract_version != timed_text_storage.CONTRACT:
            raise HTTPException(409, "当前字幕格式不可读取")
        try:
            return timed_text_storage.decode(
                self.compiled_bundle,
                product_sha256=self.identity.product_sha256,
                duration_ms=self.duration_ms,
            )
        except ValueError as exc:
            raise HTTPException(409, "字幕内容与当前版本不符") from exc

    def material_text(self) -> MaterialText:
        return TimedTextMaterialText(self.bundle())


MaterialContent: TypeAlias = EpubContent | TimedTextContent


async def load_material_content(
    session: AsyncSession, identity: MaterialIdentity
) -> MaterialContent:
    if identity.material_type == "book":
        asset = EpubMaterial
    elif identity.material_type == "video":
        asset = TimedTextMaterial
    else:
        raise HTTPException(422, "此素材类型尚未开放内容读取")
    row = await session.scalar(
        select(asset)
        .join(Material, Material.id == asset.material_id)
        .join(Source, Material.source_id == Source.id)
        .where(
            Material.id == identity.id,
            Material.source_id == identity.source_id,
            Material.source_sha256 == identity.source_sha256,
            Material.version_id == identity.version_id,
            Material.product_sha256 == identity.product_sha256,
            Material.contract_version == identity.contract_version,
            Material.material_type == identity.material_type,
            Material.deleted_at.is_(None),
            Source.deleted_at.is_(None),
        )
    )
    if isinstance(row, TimedTextMaterial):
        return TimedTextContent(identity, row.compiled_bundle, tuple(row.warnings), row.duration_ms)
    if isinstance(row, EpubMaterial):
        return EpubContent(identity, row.compiled_bundle, tuple(row.warnings))
    await require_material(session, identity.id)
    raise HTTPException(409, "素材内容无法读取，请重新打开")


async def load_epub_content(session: AsyncSession, identity: MaterialIdentity) -> EpubContent:
    if identity.material_type != "book":
        raise HTTPException(422, "此操作仅适用于书籍")
    content = await load_material_content(session, identity)
    assert isinstance(content, EpubContent)
    return content


async def load_epub_snapshot(session: AsyncSession, material_id: str) -> EpubContent:
    material = await require_material(session, material_id)
    return await load_epub_content(session, MaterialIdentity.from_material(material))


async def load_material_text(session: AsyncSession, identity: MaterialIdentity) -> MaterialText:
    content = await load_material_content(session, identity)
    return await asyncio.to_thread(content.material_text)
