# SPDX-License-Identifier: GPL-2.0-only
"""``hazards.py``'s chart authority: ``hazard_indexes_for_bbox`` processes candidate
cells finest-scale-first and clips a coarser cell's hazard against the charted coverage
of every finer cell. Otherwise an overview chart's simplified coastline would override a
harbour chart's open water.

Also covers the land floor (``ocharts.land_hazard_index``): every candidate's land-only
union is kept unclipped, because a finer cell's coverage may include ground it never
digitized as land.

Driven with fake duck-typed stand-ins: these tests check which cells get clipped against
which coverage and in what order. The clip geometry is covered by
``clip_to_authority``'s tests in ``chartcore/src/routing/hazards.rs``. """

from __future__ import annotations

from dataclasses import dataclass

from mivnav.features.routing.hazards import hazard_indexes_for_bbox

BBOX = (-0.05, -0.05, 0.15, 0.05)  # (w, s, e, n)


class _FakePath:
    def __init__(self, name: str) -> None:
        self.name = name


@dataclass
class _FakeCell:
    name: str
    scale: int
    coverage: object | None
    # Always overlaps any corridor bbox; candidate selection is not what this file
    # tests.
    extent: tuple[float, float, float, float] = (-180.0, -90.0, 180.0, 90.0)

    @property
    def path(self) -> _FakePath:
        return _FakePath(self.name)


@dataclass
class _FakeSet:
    cells: list[_FakeCell]


class _FakeHazardIndex:
    """Records what it was clipped against. `ring_count` is a fixed stand-in, only used
    in a `Timings` detail string."""

    def __init__(self, label: str) -> None:
        self.label = label
        self.ring_count = 1
        self.clipped_against: list | None = None

    def clipped_to_authority(self, finer_coverages: list) -> "_FakeHazardIndex | None":
        self.clipped_against = list(finer_coverages)
        # A coverage named "SUPERSEDE:<this cell>" consumes it whole, for
        # `test_a_hazard_fully_superseded_by_a_finer_chart_is_dropped_entirely`.
        if f"SUPERSEDE:{self.label}" in finer_coverages:
            return None
        return self


class _FakeLandHazardIndex:
    """`ocharts.land_hazard_index`'s stand-in. It has no `clipped_to_authority` method,
    so a call to it from `hazard_indexes_for_bbox` raises `AttributeError`."""

    def __init__(self, label: str) -> None:
        self.label = label
        self.ring_count = 1


class _FakeOcharts:
    """Duck-typed `ocharts`: `.sets()`, `.hazard_index(...)` and
    `.land_hazard_index(...)`, as `hazard_indexes_for_bbox` needs."""

    def __init__(self, cells: list[_FakeCell]) -> None:
        self._set = _FakeSet(cells)
        self.calls: list[str] = []  # cell names, in the order hazard_index was called
        self.land_calls: list[str] = []

    def sets(self) -> dict[str, _FakeSet]:
        return {"s": self._set}

    def hazard_index(
        self, cs, cell: _FakeCell, safety_depth_m: float, margin_m: float, air_draft_m: float = 0.0
    ) -> _FakeHazardIndex:
        self.calls.append(cell.name)
        return _FakeHazardIndex(cell.name)

    def land_hazard_index(self, cs, cell: _FakeCell, margin_m: float) -> _FakeLandHazardIndex:
        self.land_calls.append(cell.name)
        return _FakeLandHazardIndex(f"land:{cell.name}")


def test_candidates_are_processed_finest_scale_first() -> None:
    coarse = _FakeCell(name="coarse", scale=1_500_000, coverage="coarse-cov")
    mid = _FakeCell(name="mid", scale=90_000, coverage="mid-cov")
    fine = _FakeCell(name="fine", scale=8_000, coverage="fine-cov")
    oc = _FakeOcharts([coarse, mid, fine])  # not in scale order

    hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    assert oc.calls == ["fine", "mid", "coarse"]


def test_a_coarser_cell_is_clipped_against_every_already_processed_finer_coverage() -> None:
    coarse = _FakeCell(name="coarse", scale=1_500_000, coverage="coarse-cov")
    mid = _FakeCell(name="mid", scale=90_000, coverage="mid-cov")
    fine = _FakeCell(name="fine", scale=8_000, coverage="fine-cov")
    oc = _FakeOcharts([coarse, mid, fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)
    by_label = {i.label: i for i in indexes}

    # The finest cell is processed first, so it must never be clipped at all.
    assert by_label["fine"].clipped_against is None
    assert by_label["mid"].clipped_against == ["fine-cov"]
    assert by_label["coarse"].clipped_against == ["fine-cov", "mid-cov"]


def test_a_cell_with_no_declared_coverage_never_becomes_a_finer_authority() -> None:
    # `coverage=None` (no real coverage rings; a bare extent box is not evidence, see
    # `is_extent_box` in chartcore::mvt::select) must never end up in a coarser cell's
    # finer_coverages list.
    no_coverage = _FakeCell(name="finest-no-coverage", scale=1_000, coverage=None)
    coarse = _FakeCell(name="coarse", scale=1_500_000, coverage="coarse-cov")
    oc = _FakeOcharts([coarse, no_coverage])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)
    by_label = {i.label: i for i in indexes}

    # finer_coverages stayed empty, so the coarse cell's index is never asked to clip.
    assert by_label["coarse"].clipped_against is None


def test_a_hazard_fully_superseded_by_a_finer_chart_is_dropped_entirely() -> None:
    fine = _FakeCell(name="fine", scale=8_000, coverage="SUPERSEDE:coarse")
    coarse = _FakeCell(name="coarse", scale=1_500_000, coverage="coarse-cov")
    oc = _FakeOcharts([coarse, fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    labels = [i.label for i in indexes]
    assert "fine" in labels
    assert "coarse" not in labels, "a coarse cell's hazard fully vouched for by a finer chart must not survive"


# -- the land floor: land_hazard_index, unconditional, never clipped --------
#
# clip_to_authority is right to trust a finer chart about navigability, but a finer
# cell's coverage may overlap ground it never digitized as land. The coarser cell's land
# must survive there.
#
# The "coarse" fixtures use `scale=90_000` (Coastal band, well under
# `_OVERVIEW_SCALE_MIN`), because an overview-scale candidate gets no land floor (see
# `test_a_genuine_overview_scale_candidate_is_excluded_from_the_land_floor`).
# floor at all, so using that scale everywhere above would have silently
# stopped testing what these tests claim to test.


def test_every_candidate_contributes_its_own_land_hazard_index() -> None:
    coarse = _FakeCell(name="coarse", scale=90_000, coverage="coarse-cov")
    fine = _FakeCell(name="fine", scale=8_000, coverage="fine-cov")
    oc = _FakeOcharts([coarse, fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    assert sorted(oc.land_calls) == ["coarse", "fine"]
    labels = [i.label for i in indexes]
    assert "land:coarse" in labels
    assert "land:fine" in labels


def test_land_hazard_index_is_never_clipped_even_when_the_ordinary_hazard_would_be() -> None:
    # The coarse cell's ordinary hazard is fully consumed, but its land floor must
    # survive. `_FakeLandHazardIndex` raises if anything tries to clip it.
    fine = _FakeCell(name="fine", scale=8_000, coverage="SUPERSEDE:coarse")
    coarse = _FakeCell(name="coarse", scale=90_000, coverage="coarse-cov")
    oc = _FakeOcharts([coarse, fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    labels = [i.label for i in indexes]
    assert "coarse" not in labels  # the ordinary hazard is still gone, as before
    assert "land:coarse" in labels  # but the land floor survives regardless


def test_a_genuine_overview_scale_candidate_is_excluded_from_the_land_floor() -> None:
    # A 1:1,500,000 overview chart generalizes small harbours away, so its coastline
    # shows land where a finer chart correctly shows water. As such a chart is always a
    # candidate, its land floor would make those harbours unreachable. Only its
    # land-floor contribution is excluded; its ordinary hazard still reaches
    # `clip_to_authority`.
    overview = _FakeCell(name="overview", scale=1_500_000, coverage="overview-cov")
    fine = _FakeCell(name="fine", scale=8_000, coverage="fine-cov")
    oc = _FakeOcharts([overview, fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    assert oc.land_calls == ["fine"]  # land_hazard_index was never even called for "overview"
    labels = [i.label for i in indexes]
    assert "land:overview" not in labels
    assert "land:fine" in labels
    assert "overview" in labels  # its ORDINARY hazard is still there, still clip-eligible


def test_a_broken_land_hazard_build_does_not_discard_the_cell_s_ordinary_hazard() -> None:
    # The land floor has its own try/except: a land-only build failure loses only that
    # cell's land contribution, not its ordinary hazard.
    class _BrokenLandOcharts(_FakeOcharts):
        def land_hazard_index(self, cs, cell, margin_m):
            raise RuntimeError("boom")

    fine = _FakeCell(name="fine", scale=8_000, coverage="fine-cov")
    oc = _BrokenLandOcharts([fine])

    indexes = hazard_indexes_for_bbox(oc, BBOX, safety_depth_m=2.0, margin_m=0.0)

    labels = [i.label for i in indexes]
    assert "fine" in labels
    assert not any(label.startswith("land:") for label in labels)
