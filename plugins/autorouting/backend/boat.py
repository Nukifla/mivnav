# SPDX-License-Identifier: GPL-2.0-only
"""How deep the boat is, and how deep the water has to be for it."""

from __future__ import annotations

from .config import RoutingConfig


def draft_from_signalk(signalk) -> float | None:
    """The boat's own draft, if SignalK has a fix and a reported value —
    ``design.draft.current``/``design.draft.maximum`` collapsed to one
    ``draftM`` on the wire (``mivnav.signalk.model``). ``None`` on no fix,
    SignalK disabled, or no draft ever reported — a caller falls back to
    ``RoutingConfig.default_draft_m``, never treats this as "shallow
    enough"."""
    own = signalk.snapshot().get("self") or {}
    draft = own.get("draftM")
    return float(draft) if isinstance(draft, (int, float)) else None


def boat_draft(asked: float | None, signalk, cfg: RoutingConfig) -> float:
    draft_m = asked if asked is not None else draft_from_signalk(signalk)
    return cfg.default_draft_m if draft_m is None else draft_m


def for_draft(cfg: RoutingConfig, draft_m: float) -> RoutingConfig:
    """``cfg`` with the margin under a boat this deep that makes up its
    ``safety_depth_m``, if it has one: everywhere else only draft and margin
    count."""
    if not cfg.safety_depth_m:
        return cfg
    margin = max(0.0, round(cfg.safety_depth_m - draft_m, 3))
    return cfg.model_copy(update={"under_keel_margin_m": margin})
