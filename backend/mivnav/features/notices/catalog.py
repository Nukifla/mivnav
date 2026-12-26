# SPDX-License-Identifier: GPL-2.0-only
"""The notices source catalog: which publishers' notices a dataset can hold, and the
regions each one offers.

A notices dataset names one source (``DatasetConfig.implementation``) and a subset
of its regions (``params.regions``). Regions are a publisher's own areas of
responsibility, not bounding boxes, so they are this catalog's ids, not
``Config.regions`` entries. A new country is a new :class:`NoticeSource` here plus
its fetcher.

The Faroe Islands are left out: Niord has the area (``urn:mrn:iho:country:fo``) but
no messages in it, and an always empty region would read as "covered".
"""

from __future__ import annotations

from dataclasses import dataclass

from mivnav.features.notices.ids import REGION_DK, REGION_GL, SOURCE_DK_NIORD


@dataclass(frozen=True)
class NoticeRegion:
    id: str
    label: str
    description: str


@dataclass(frozen=True)
class NoticeSource:
    id: str
    label: str
    publisher: str
    regions: tuple[NoticeRegion, ...]

    @property
    def region_ids(self) -> tuple[str, ...]:
        return tuple(r.id for r in self.regions)

    def summary(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "publisher": self.publisher,
            "regions": [
                {"id": r.id, "label": r.label, "description": r.description}
                for r in self.regions
            ],
        }


SOURCES: dict[str, NoticeSource] = {
    SOURCE_DK_NIORD: NoticeSource(
        id=SOURCE_DK_NIORD,
        label="Danish notices to mariners (Niord)",
        publisher="Danish Maritime Authority / Beredskabsstyrelsen",
        regions=(
            NoticeRegion(
                REGION_DK,
                "Denmark",
                "Danish waters: Efterretninger for Søfarende, navigational warnings, "
                "firing exercises and firing areas, EfS A/B",
            ),
            NoticeRegion(
                REGION_GL,
                "Greenland",
                "Greenland notices to mariners and navigational warnings",
            ),
        ),
    ),
}

DEFAULT_SOURCE = SOURCE_DK_NIORD

#: What the dataset list shows per source.
IMPLEMENTATION_LABELS: dict[str, str] = {
    SOURCE_DK_NIORD: "Notices to mariners (DK)",
}


def resolve_source(implementation: str | None) -> NoticeSource:
    """The source a dataset's ``implementation`` names (``None`` = the
    default). Raises ``ValueError`` for an unknown one (→ 422)."""
    source_id = implementation or DEFAULT_SOURCE
    try:
        return SOURCES[source_id]
    except KeyError:
        raise ValueError(
            f"unknown notices source {source_id!r} (known: {', '.join(SOURCES)})"
        ) from None
