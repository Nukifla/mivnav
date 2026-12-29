# SPDX-License-Identifier: GPL-2.0-only
"""``GET /themes`` and ``GET /themes.css`` — the palettes as backend data.

The themes are JSON files in ``mivnav/features/themes/data/``. The contract with the
frontend:

- Day, Dusk and Night, as an array in the Settings dropdown's order.
- Every theme carries the 29 authored roles and none of the six that repeat a colour of
  its ``s52`` table (``frontend/src/core/style/themes/derivedIcons.ts``).
- Absent optional keys stay absent: ``null`` or ``{}`` would paint something, and an
  absent ``textHalo`` means no text glow (``themes/types.ts``).
- The generated CSS has 18 tokens per block, ``color-scheme: dark`` on exactly the dark
  palettes.
- A file in ``~/.config/mivnav/themes/`` shadows the built-in and changes the response
  and the ETag with no restart.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.features.themes.css import CHROME_TOKENS

client = TestClient(app)

REPO = Path(__file__).resolve().parents[2]
ROLES_PATH = REPO / "chartcore" / "assets" / "s52-icons" / "icon-roles.json"

DAY, DUSK, NIGHT = "modern-paper-2", "modern-paper-2-night-dim", "modern-paper-2-night-red"

# The Settings dropdown's order.
EXPECTED_ORDER = [DAY, DUSK, NIGHT]

# The palettes with `color-scheme: dark`, which are also the ones that the MapLibre
# control rules name.
DARK = {DUSK, NIGHT}

OPTIONAL_KEYS = (
    "rasterDim",
    "basemapTint",
    "contourWidth",
    "fonts",
    "sectorOutline",
    "sectorArcScale",
    "textHalo",
    "placeLabelTiers",
    "vessels",
)


@pytest.fixture(autouse=True)
def user_theme_dir(tmp_path, monkeypatch):
    """Point ``config_home()`` at a throwaway directory for every test here, so they
    never read a developer's own ``~/.config/mivnav/themes/``. Sets ``XDG_CONFIG_HOME``
    rather than patching the function, so a store that captured the path at import time
    would be caught. """
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    return tmp_path / "mivnav" / "themes"


def _themes() -> list[dict]:
    res = client.get("/themes")
    assert res.status_code == 200
    return res.json()


def _roles() -> dict:
    return json.loads(ROLES_PATH.read_text())["roles"]


# -- /themes: the set --------------------------------------------------------


def test_serves_the_three_themes_in_the_dropdown_order():
    assert [t["id"] for t in _themes()] == EXPECTED_ORDER


def test_response_is_an_array_so_the_order_is_part_of_the_contract():
    # A map keyed by id would leave the order to the parser. See routes.py.
    assert isinstance(client.get("/themes").json(), list)


def test_every_theme_carries_the_required_fields():
    for theme in _themes():
        missing = {"id", "label", "s52", "canvas", "spritePrefix", "routeOverlay", "overlay", "poi", "basemap"} - set(theme)
        assert not missing, f"{theme['id']} missing {missing}"
        assert len(theme["s52"]) == 27, theme["id"]


def test_the_chrome_block_carries_all_eighteen_tokens():
    # Needed to generate the palette CSS.
    for theme in _themes():
        assert set(theme["chrome"]) == set(CHROME_TOKENS), theme["id"]


def test_the_dark_flag_marks_exactly_the_dark_palettes():
    assert {t["id"] for t in _themes() if t["dark"]} == DARK


def test_route_and_accent_agree_between_the_chrome_and_the_chart_halves():
    # A WebGL paint property cannot read a CSS var, so the chart-side literal and the
    # chrome token have to be kept equal.
    for theme in _themes():
        assert theme["chrome"]["route"].lower() == theme["routeOverlay"]["route"].lower(), theme["id"]
        assert theme["chrome"]["accent"].lower() == theme["overlay"]["accent"].lower(), theme["id"]


# -- /themes: the icon roles -------------------------------------------------


# The six roles that are an S-52 token and are therefore not authored:
# `frontend/src/core/style/themes/derivedIcons.ts` (`DERIVED_ICON_ROLES`) fills them in
# when a theme set is installed.
DERIVED_ROLES = {
    "lit-red": "LITRD",
    "lit-green": "LITGN",
    "lit-yellow": "LITYW",
    "lit-white": "LITYW",
    "warn-magenta": "CHMGD",
    "obj-magenta": "CHMGD",
}


def test_every_theme_answers_every_authored_role_and_none_of_the_derived_six():
    names = set(_roles())
    assert len(names) == 35
    authored = names - set(DERIVED_ROLES)
    assert len(authored) == 29
    for theme in _themes():
        # Exactly the 29, so no substitution falls through to a raw `#fe00XX` sentinel
        # and none of the six is stated twice.
        assert set(theme["icons"]) == authored, theme["id"]


def test_the_derived_six_are_answered_by_the_themes_own_s52_tokens():
    # The value the client derives; every theme must carry a usable token for each of
    # the six.
    for theme in _themes():
        for token in set(DERIVED_ROLES.values()):
            value = theme["s52"][token]
            # Opaque `#rrggbb`: `derivedIcons.ts` puts this value into an SVG paint
            # attribute, which has no alpha channel.
            assert re.fullmatch(r"#[0-9a-f]{6}", value), (theme["id"], token, value)


# -- /themes: absence is semantic --------------------------------------------


def test_day_has_no_raster_paint_keys_at_all():
    """Their presence would dim or tint the imagery by day."""
    day = next(t for t in _themes() if t["id"] == DAY)
    assert "rasterDim" not in day and "basemapTint" not in day


def test_optional_keys_are_omitted_never_nulled():
    for theme in _themes():
        for key in OPTIONAL_KEYS:
            assert theme.get(key, "absent") not in (None, {}), (theme["id"], key)


def test_a_theme_that_declares_an_optional_key_still_carries_it():
    # Absence has a meaning, so presence must survive too.
    day, dusk, _ = _themes()
    assert day["contourWidth"] == {"safety": 1, "other": 0.5}
    assert day["textHalo"] == {"color": "#ffffffe6", "width": 1.5}
    assert dusk["rasterDim"] == {"brightness": 0.3, "saturation": -0.2}


# -- one colour notation -----------------------------------------------------

# `#rrggbb`, or `#rrggbbaa` where the value carries alpha. Lowercase, no short form, and
# no `rgb()`/`rgba()`: one notation everywhere.
_COLOUR_RE = re.compile(r"^#(?:[0-9a-f]{6}|[0-9a-f]{8})$")

# The only strings in a theme that are not colours. The test below asserts every other
# string is a colour, so a new non-colour field has to be added here.
_NON_COLOUR_PATHS = frozenset({"id", "label", "spritePrefix", "fonts.upright[]", "fonts.italic[]", "fonts.all[]"})


def _colour_strings(node, path=""):
    """Every string value in a theme, as (dotted path, value)."""
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _colour_strings(value, f"{path}.{key}" if path else key)
    elif isinstance(node, list):
        for value in node:
            yield from _colour_strings(value, f"{path}[]")
    elif isinstance(node, str):
        yield path, node


def test_every_colour_in_every_theme_is_written_the_same_way():
    """One notation, hex: it is what an icon role holds, and MapLibre parses the 8-digit
    form that values with alpha need. Asserted over the served payload, so user themes
    are covered too. """
    for theme in _themes():
        for path, value in _colour_strings(theme):
            if path in _NON_COLOUR_PATHS:
                continue
            assert _COLOUR_RE.match(value), (theme["id"], path, value)


def test_the_alpha_bearing_values_kept_their_alpha_through_the_sweep():
    # 8-bit alpha quantizes (0.9 is 0xe6/255 = 0.90196), which is imperceptible. A
    # dropped alpha would make a halo opaque, so every value on these paths must have 8
    # digits.
    alpha_bearing = 0
    for theme in _themes():
        for path, value in _colour_strings(theme):
            if path in ("chrome.shadow", "overlay.halo", "routeOverlay.halo", "basemap.placeHalo", "textHalo.color"):
                assert len(value) == 9, (theme["id"], path, value)
                alpha_bearing += 1
    assert alpha_bearing == 15


# -- /themes.css -------------------------------------------------------------


def _css() -> str:
    res = client.get("/themes.css")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/css")
    return res.text


def test_css_has_a_token_block_for_every_palette():
    css = _css()
    for theme_id in EXPECTED_ORDER:
        head = f':root[data-palette="{theme_id}"] {{'
        assert head in css, theme_id
        block = css.split(head, 1)[1].split("}", 1)[0]
        for token in CHROME_TOKENS:
            assert f"--color-{token}:" in block, (theme_id, token)


def test_css_sets_color_scheme_dark_on_exactly_the_dark_palettes():
    css = _css()
    for theme_id in EXPECTED_ORDER:
        block = css.split(f':root[data-palette="{theme_id}"] {{', 1)[1].split("}", 1)[0]
        assert ("color-scheme: dark" in block) is (theme_id in DARK), theme_id


def test_css_carries_the_maplibre_furniture_rules_for_the_dark_palettes():
    # Generated from the `dark` flag, so a palette added at runtime gets its map
    # controls styled too.
    css = _css()
    assert css.count(".maplibregl-ctrl-group,") + css.count(".maplibregl-ctrl-group {") >= 1
    for theme_id in DARK:
        assert f':root[data-palette="{theme_id}"] .maplibregl-ctrl-attrib a' in css, theme_id
    for theme_id in set(EXPECTED_ORDER) - DARK:
        assert f':root[data-palette="{theme_id}"] .maplibregl-ctrl' not in css, theme_id


def test_index_css_no_longer_carries_a_second_copy_of_the_per_palette_chrome():
    # The app loads this route at boot, so a palette block in index.css would be a
    # second source that no theme edit could reach.
    index_css = (REPO / "frontend" / "src" / "index.css").read_text()
    for theme in _themes():
        assert not re.search(rf'^:root\[data-palette="{theme["id"]}"\]', index_css, re.M), theme["id"]
    assert "maplibregl-ctrl-icon" not in index_css


def test_index_css_declares_the_day_theme():
    # Tailwind's `@theme static` only generates utilities (`bg-chrome`, `text-fg-2`, …)
    # from tokens that exist at build time. The values there are also what shows before
    # the route has answered, so they must agree with the Day theme.
    index_css = (REPO / "frontend" / "src" / "index.css").read_text()
    static_block = index_css.split("@theme static {", 1)[1].split("\n}", 1)[0]
    day = next(t for t in _themes() if t["id"] == DAY)
    for token, value in day["chrome"].items():
        assert f"--color-{token}: {value};" in static_block, token


# -- caching -----------------------------------------------------------------


@pytest.mark.parametrize("path", ["/themes", "/themes.css"])
def test_etag_revalidates_to_304(path):
    first = client.get(path)
    assert first.headers["cache-control"] == "public, no-cache"
    etag = first.headers["etag"]
    again = client.get(path, headers={"If-None-Match": etag})
    assert again.status_code == 304
    assert again.headers["etag"] == etag


# -- runtime updates ---------------------------------------------------------


def _write(path: Path, theme: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(theme))


def test_a_user_file_shadows_the_builtin_of_the_same_id(user_theme_dir):
    before = next(t for t in _themes() if t["id"] == DUSK)
    assert before["canvas"] != "rgb(1, 2, 3)"
    _write(user_theme_dir / f"{DUSK}.json", {**before, "canvas": "rgb(1, 2, 3)"})
    after = next(t for t in _themes() if t["id"] == DUSK)
    assert after["canvas"] == "rgb(1, 2, 3)"
    # …and it stays in its dropdown position rather than jumping to the end.
    assert [t["id"] for t in _themes()] == EXPECTED_ORDER


def test_editing_a_theme_file_changes_the_response_and_the_etag_with_no_restart(user_theme_dir):
    dusk = next(t for t in _themes() if t["id"] == DUSK)
    baseline_etag = client.get("/themes").headers["etag"]

    _write(user_theme_dir / f"{DUSK}.json", {**dusk, "label": "Dusk one"})
    first = client.get("/themes")
    assert first.headers["etag"] != baseline_etag
    assert next(t for t in first.json() if t["id"] == DUSK)["label"] == "Dusk one"

    # The second edit has a different length: the store's freshness stamp is (mtime_ns,
    # size), and a fast test can rewrite a file within one filesystem timestamp tick.
    _write(user_theme_dir / f"{DUSK}.json", {**dusk, "label": "Dusk two — a longer label"})
    second = client.get("/themes")
    assert second.headers["etag"] != first.headers["etag"]
    assert next(t for t in second.json() if t["id"] == DUSK)["label"] == "Dusk two — a longer label"


def test_a_user_edit_reaches_the_generated_css_too(user_theme_dir):
    dusk = next(t for t in _themes() if t["id"] == DUSK)
    _write(user_theme_dir / f"{DUSK}.json", {**dusk, "chrome": {**dusk["chrome"], "chrome": "#123456"}})
    block = _css().split(':root[data-palette="modern-paper-2-night-dim"] {', 1)[1].split("}", 1)[0]
    assert "--color-chrome: #123456;" in block


def test_a_user_file_may_declare_a_brand_new_palette(user_theme_dir):
    dusk = next(t for t in _themes() if t["id"] == DUSK)
    _write(user_theme_dir / "mine.json", {**dusk, "id": "mine", "label": "Mine"})
    ids = [t["id"] for t in _themes()]
    assert "mine" in ids
    assert set(EXPECTED_ORDER) <= set(ids)
    # No position is asserted: a copied theme file keeps its `order` (here dusk's 1),
    # and the sort key is (order, id), so "mine" lands next to dusk. The sort-last
    # fallback applies only when `order` is absent.
    assert ':root[data-palette="mine"] {' in _css()


def test_a_malformed_user_file_is_ignored_not_a_500(user_theme_dir):
    user_theme_dir.mkdir(parents=True, exist_ok=True)
    (user_theme_dir / f"{DUSK}.json").write_text("{ not json,")
    # The built-in it shadows is served instead, so a syntax error does not cost the
    # whole colour scheme.
    assert [t["id"] for t in _themes()] == EXPECTED_ORDER
    assert next(t for t in _themes() if t["id"] == DUSK)["label"] == "Dusk"
