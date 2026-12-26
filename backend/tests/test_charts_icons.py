# SPDX-License-Identifier: GPL-2.0-only
"""`/icons/{key}` — ATON point symbols rendered on demand.

The frontend asks for exactly the `sym_s`/`sym_topmark` values a loaded chart references
(`frontend/src/core/style/atonIcons.ts`, on MapLibre's `styleimagemissing`), and the
Service Worker caches the answers so a visited region stays drawable offline.

The rendering itself is tested in chartcore (`icons::pack`). This file pins the HTTP
contract: keys with slashes in them survive routing, an unknown name is an ordinary 404
rather than a 500, and the response is cacheable and revalidatable. """

import hashlib

from fastapi.testclient import TestClient

from mivnav.api.app import app

client = TestClient(app)


def test_numeric_key_with_slashes_renders_an_svg():
    # `BOYSHP/4/1/3,1` — pillar, horizontal bands, red over white. The key's own
    # separators are real path separators, hence the route's `:path` parameter.
    res = client.get("/icons/BOYSHP/4/1/3,1.svg")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("image/svg+xml")
    body = res.text
    assert body.startswith("<svg")
    # The frontend reads the icon's native size off the viewBox and drops any icon
    # without one. usvg's writer omits it unless chartcore puts it back.
    assert 'viewBox="' in body


def test_suffix_is_optional():
    assert client.get("/icons/pilpnt").text == client.get("/icons/pilpnt.svg").text


def test_word_and_literal_forms_render():
    # The address forms chartcore's `icons::resolve` understands, including two whose
    # role (body or topmark) their spelling does not reveal.
    for key in ["light_float/white", "sphere/red", "besom_point_up", "TOPSHP/3/0/0"]:
        res = client.get(f"/icons/{key}.svg")
        assert res.status_code == 200, key
        assert res.text.startswith("<svg"), key


def test_literal_colour_override_key_survives_routing_and_changes_the_render():
    """`TSS-arrow,c545c3` — a literal icon name with the palette's colour appended. A
    single-segment key with a `,` must reach the renderer and come back recoloured, not
    404 as an unknown name. """
    day = client.get("/icons/TSS-arrow.svg")
    assert day.status_code == 200
    recoloured = client.get("/icons/TSS-arrow,c545c3.svg")
    assert recoloured.status_code == 200
    assert recoloured.text != day.text
    assert "#c545c3" in recoloured.text
    # Two palettes are two keys, hence two `_render_icon` lru_cache entries and two
    # ETags/URLs: no cross-theme staleness.
    other_palette = client.get("/icons/TSS-arrow,ffffff.svg")
    assert other_palette.headers["ETag"] != recoloured.headers["ETag"]


def test_pattern_keys_render_unpadded_for_seamless_line_pattern_tiling():
    """`cable`/`pipeline` are repeating line-pattern tiles, not point symbols. They must
    be served at their own native canvas, without the pivot-centred padding other
    literal names get, or the pattern would not repeat seamlessly in MapLibre's
    `line-pattern`. """
    cable = client.get("/icons/cable.svg")
    assert cable.status_code == 200
    assert 'viewBox="0 0 12 4"' in cable.text
    pipeline = client.get("/icons/pipeline.svg")
    assert pipeline.status_code == 200
    assert 'viewBox="0 0 12 4"' in pipeline.text
    # The colour-override suffix works for any name.
    grey = client.get("/icons/pipeline,808080.svg")
    assert grey.status_code == 200
    assert "#808080" in grey.text
    assert grey.text != pipeline.text


def test_mount_reference_key_survives_routing_and_changes_the_render():
    """A topmark key names the buoy/beacon it caps — `TOPSHP/3/0/0@BOYSHP/3/0/1` — so
    chartcore can pad its sprite against that body's own mast height and lean. The `@`
    must survive the `{key:path}` route and the reference must reach the renderer. """
    mounted = client.get("/icons/TOPSHP/3/0/0@BOYSHP/3/0/1.svg")
    assert mounted.status_code == 200
    assert mounted.text.startswith("<svg")
    bare = client.get("/icons/TOPSHP/3/0/0.svg")
    assert bare.status_code == 200
    assert mounted.text != bare.text, "the mount reference must reach the renderer"
    # An unresolvable reference degrades to a stand-in rather than 404ing: a blank icon
    # is worse than a slightly misplaced one.
    degraded = client.get("/icons/TOPSHP/3/0/0@no-such-icon.svg")
    assert degraded.status_code == 200
    assert degraded.text == bare.text


def test_unknown_name_is_a_plain_404():
    # Not an error: MapLibre reports every unresolved icon-image through the event the
    # loader listens on. The loader memoises this answer.
    assert client.get("/icons/NoSuchSymbolAnywhere.svg").status_code == 404
    assert client.get("/icons/BOYSHP/nonsense/x/y.svg").status_code == 404


def test_symbols_without_a_drawing_of_their_own_still_resolve():
    # chartcore's catalogue must answer for every name derive/ can emit. Which kind of
    # artwork answers does not matter here: some of these are placeholders
    # (chartcore/assets/s52-icons/placeholder/).
    for key in ("QUESMRK1", "LIGHTS81", "ISODGR51"):
        res = client.get(f"/icons/{key}.svg")
        assert res.status_code == 200, key
        assert res.text.startswith("<svg"), key


def test_absurd_key_is_refused_without_reaching_the_renderer():
    assert client.get("/icons/" + "A" * 200 + ".svg").status_code == 404


def test_etag_revalidates_to_304():
    res = client.get("/icons/pilpnt.svg")
    etag = res.headers["ETag"]
    # `no-cache`, not a max-age: the app has no way to clear the browser's HTTP cache,
    # so a max-age would let a stale icon survive a chartcore update. The client may
    # store the response but must revalidate the ETag every time, same as the tile
    # route.
    assert res.headers["Cache-Control"] == "public, no-cache"
    again = client.get("/icons/pilpnt.svg", headers={"If-None-Match": etag})
    assert again.status_code == 304


def test_etag_is_derived_from_the_rendered_content_not_the_key_or_build():
    # The ETag is a hash of the SVG bytes served, not of `chartcore.__version__`, which
    # does not change with the rendering code.
    res = client.get("/icons/pilpnt.svg")
    expected = f'"{hashlib.sha256(res.content).hexdigest()[:16]}"'
    assert res.headers["ETag"] == expected
    other = client.get("/icons/sphere/red.svg")
    assert other.headers["ETag"] != res.headers["ETag"]


# -- ?roles=1: palette-neutral sentinels ------------------------------------
#
# chartcore can bake a reserved `#fe00XX` hex per role instead of the day palette's
# colours (see `chartcore/assets/s52-icons/icon-roles.json`), so a client can substitute
# its current theme before rasterising. The substitution is tested in chartcore; here,
# that the flag reaches the renderer, is opt-in, and the two modes never share a cache
# entry or an ETag.

SENTINEL_PREFIX = "#fe00"


def test_roles_mode_serves_sentinels_instead_of_day_hexes():
    res = client.get("/icons/BOYSHP/4/1/3,1.svg?roles=1")
    assert res.status_code == 200
    body = res.text
    assert body.startswith("<svg")
    assert 'viewBox="' in body
    assert SENTINEL_PREFIX in body
    # The day hexes those sentinels replaced are gone: #d92b2b is the red
    # band, #000000 the outline ink, #ffffff the basepoint disc.
    for hexcode in ("#d92b2b", "#000000", "#ffffff"):
        assert hexcode not in body


def test_roles_mode_is_opt_in_and_the_default_response_is_unchanged():
    # A client that does not ask for roles gets the day palette.
    plain = client.get("/icons/BOYSHP/4/1/3,1.svg")
    assert SENTINEL_PREFIX not in plain.text
    assert "#d92b2b" in plain.text
    # `?roles=0` is explicitly the same thing, not a third mode.
    assert client.get("/icons/BOYSHP/4/1/3,1.svg?roles=0").text == plain.text


def test_the_two_modes_do_not_share_a_cache_entry_or_an_etag():
    # `_render_icon` is an lru_cache keyed on (key, roles). Without the flag in the key,
    # whichever mode came first would be served to both, so this uses a key no other
    # test in this file requests.
    day = client.get("/icons/sphere/red.svg")
    roles = client.get("/icons/sphere/red.svg?roles=1")
    assert day.text != roles.text
    assert day.headers["ETag"] != roles.headers["ETag"]
    # ETag stays a hash of the bytes actually served.
    assert (
        roles.headers["ETag"]
        == f'"{hashlib.sha256(roles.content).hexdigest()[:16]}"'
    )
    # ...and the day response is still the day response afterwards.
    assert client.get("/icons/sphere/red.svg").text == day.text


def test_roles_mode_keeps_the_per_feature_colour_override():
    # `,RRGGBB` carries the tile's own `bcol`, which varies feature to feature within
    # one palette, so it still applies in roles mode.
    res = client.get("/icons/TSS-arrow,c545c3.svg?roles=1")
    assert res.status_code == 200
    assert "#c545c3" in res.text


def test_roles_mode_404s_the_same_keys_day_mode_does():
    assert client.get("/icons/NoSuchSymbolAnywhere.svg?roles=1").status_code == 404
