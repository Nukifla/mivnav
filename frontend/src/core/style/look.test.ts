import { describe, expect, test } from "bun:test";
import { DEFAULT_ENC_GROUPS } from "./encGroups";
import { FIXED_LAYERS, LAYER_ORDER, layerOrder, THEMES, themeOf, themePatch, withFixedLayers } from "./look";
import { DEFAULT_SETTINGS, type ChartSettings } from "./settings";

const OFF: ChartSettings = {
  ...DEFAULT_SETTINGS,
  showPois: false,
  showTrack: false,
  showNotices: false,
  showOsmBase: false,
  showOpenSeaMap: true,
  showAisTargets: false,
  showText: false,
  showLights: false,
  satelliteOpacity: 0.1,
  encGroups: { ...DEFAULT_ENC_GROUPS, soundings: { visible: false, opacity: 0 } },
  pluginLayers: { "some-layer": false },
};

describe("withFixedLayers", () => {
  test("a stored layer choice changes nothing", () => {
    expect(withFixedLayers(OFF)).toMatchObject(FIXED_LAYERS);
    expect(withFixedLayers(OFF)).toEqual(withFixedLayers(DEFAULT_SETTINGS));
  });

  test("the other settings pass through", () => {
    const s = withFixedLayers({ ...OFF, trackHours: 72, safetyContour: 9, noticesFiring: false });
    expect(s).toMatchObject({ trackHours: 72, safetyContour: 9, noticesFiring: false });
  });

  test("the nested values are the same objects every time", () => {
    const [a, b] = [withFixedLayers(OFF), withFixedLayers({ ...DEFAULT_SETTINGS, trackHours: 1 })];
    expect(a.encGroups).toBe(b.encGroups);
    expect(a.pluginLayers).toBe(b.pluginLayers);
  });

  test("the imagery is on with the day theme only", () => {
    for (const t of THEMES) {
      const s = withFixedLayers({ ...DEFAULT_SETTINGS, palette: t.palette, showSatellite: true });
      expect(s.showSatellite).toBe(t.palette === "modern-paper-2");
    }
    expect(withFixedLayers({ ...DEFAULT_SETTINGS, palette: "mine" as never, showSatellite: true }).showSatellite).toBe(false);
  });
});

describe("themes", () => {
  test("each is what it was set to", () => {
    for (const t of THEMES) expect(themeOf({ ...DEFAULT_SETTINGS, ...themePatch(t.id) })).toBe(t.id);
  });

  test("leaving Satellite turns the imagery off", () => {
    expect(themePatch("day")).toEqual({ palette: "modern-paper-2", showSatellite: false });
  });

  test("a theme the user added is none of them", () => {
    expect(themeOf({ palette: "mine" as never, showSatellite: false })).toBe("");
  });
});

describe("layerOrder", () => {
  const above = (a: string, b: string) => LAYER_ORDER.indexOf(a) > LAYER_ORDER.indexOf(b);

  test("the imagery covers the chart's fills and nothing else of it", () => {
    expect(above("satellite", "enc:fills")).toBe(true);
    for (const id of ["enc:lines", "enc:soundings", "track", "enc:aids", "notices", "poi"]) {
      expect(above(id, "satellite")).toBe(true);
    }
  });

  test("a plugin's layers go over the aids, in their own order", () => {
    const order = layerOrder(["one", "two"]);
    const at = order.indexOf("enc:aids");
    expect(order.slice(at, at + 4)).toEqual(["enc:aids", "one", "two", "openseamap"]);
    expect(order.filter((id) => LAYER_ORDER.includes(id))).toEqual([...LAYER_ORDER]);
  });

  test("a plugin cannot move one of the app's own", () => {
    expect(layerOrder(["satellite"])).toEqual([...LAYER_ORDER]);
  });
});
