"""Lightweight material identity and explicit, snapshot-checked content loading.

Public metadata queries never join content tables. Loaders capture immutable bytes;
CPU decoding can run after the database snapshot has been released.
"""

import asyncio
from dataclasses import dataclass

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.epub_schemas import CompiledBook
from app.epub_storage import decode as decode_epub
from app.material_models import EpubMaterial, Material
from app.models import Source
from app.services.material_text import MaterialText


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
        raise HTTPException(404, "书籍不存在")
    return material


@dataclass(frozen=True)
class EpubContent:
    identity: MaterialIdentity
    compiled_bundle: bytes
    warnings: tuple[str, ...]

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


async def load_material_content(session: AsyncSession, identity: MaterialIdentity) -> EpubContent:
    """Load the requested immutable version; unsupported modalities remain unavailable in V0-A."""
    if identity.material_type != "book":
        raise HTTPException(422, "此素材类型尚未开放内容读取")
    row = (
        await session.execute(
            select(EpubMaterial.compiled_bundle, EpubMaterial.warnings)
            .join(Material, Material.id == EpubMaterial.material_id)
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
    ).one_or_none()
    if row is None:
        await require_material(session, identity.id)
        raise HTTPException(409, "书籍内容无法读取，请重新打开本书")
    return EpubContent(identity, row[0], tuple(row[1]))


async def load_material_text(session: AsyncSession, identity: MaterialIdentity) -> MaterialText:
    content = await load_material_content(session, identity)
    return await asyncio.to_thread(content.material_text)


async def material_warnings(session: AsyncSession, material_id: str) -> list[str]:
    """Read small EPUB diagnostics without loading either BLOB."""
    return list(
        await session.scalar(
            select(EpubMaterial.warnings).where(EpubMaterial.material_id == material_id)
        )
        or []
    )
