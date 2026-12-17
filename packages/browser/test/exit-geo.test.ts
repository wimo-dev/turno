import { describe, expect, it } from "vitest";
import { geoProblems, likelyLocale, parseGeo } from "../src/exit-geo.js";

/** The exit check: the lookup's reply, and what it compares with what the identity presents. */

/** A GeoJS reply in its real shape (the address is a documentation one). */
const REPLY = JSON.stringify({
  organization_name: "Example Transit",
  region: "Berlin",
  accuracy: 1000,
  asn: 64500,
  organization: "AS64500 Example Transit",
  timezone: "Europe/Berlin",
  longitude: "13.40",
  country_code3: "DEU",
  area_code: "0",
  ip: "203.0.113.7",
  city: "Berlin",
  country: "Germany",
  continent_code: "EU",
  country_code: "DE",
  latitude: "52.52",
});

describe("the exit check", () => {
  it("keeps only the country, the time zone and the exit point of the reply", () => {
    expect(parseGeo(REPLY)).toEqual({ country: "DE", timezone: "Europe/Berlin", latitude: 52.52, longitude: 13.4 });
    expect(parseGeo("<html>")).toHaveProperty("error");
  });

  it("warns when the time zone's offset or the locale's region differs from the exit, and not otherwise", () => {
    const at = new Date("2026-11-25T12:00:00Z");
    const exit = { country: "DE", timezone: "Europe/Berlin" };
    expect(geoProblems(exit, { timezone: "Europe/Paris", locale: "de-DE" }, at)).toEqual([]);
    const off = geoProblems(exit, { timezone: "America/New_York", locale: "en-US" }, at);
    expect(off).toHaveLength(2);
    expect(off[0]).toContain("--timezone Europe/Berlin");
    expect(off[1]).toContain("de-DE would match it");
    expect(likelyLocale("BR")).toBe("pt-BR");
  });

  it("says how far a set point is from the exit point as a band, past 500 km, and never a coordinate", () => {
    const at = new Date("2026-11-25T12:00:00Z");
    const exit = { country: "DE", timezone: "Europe/Berlin", latitude: 52.52, longitude: 13.4 };
    const at2 = (latitude: number, longitude: number) =>
      geoProblems(exit, { timezone: "Europe/Berlin", geolocation: { latitude, longitude } }, at);
    expect(at2(53.55, 9.99)).toEqual([]);
    expect(at2(48.86, 2.35)).toEqual([
      "the identity's geolocation is 500 to 1,000 km from where the lookup places the proxy's exit (DE, Europe/Berlin): set --geolocation exit, or a point near the exit",
    ]);
    expect(at2(40.42, -3.7)[0]).toContain(" 1,000 to 2,500 km ");
    expect(at2(-33.87, 151.21)[0]).toContain(" over 5,000 km ");
    expect(at2(48.86, 2.35)[0]).not.toMatch(/48\.|2\.35|52\.5|13\.4/);
    expect(
      geoProblems(
        { country: "DE", timezone: "Europe/Berlin" },
        { timezone: "Europe/Berlin", geolocation: { latitude: 0, longitude: 0 } },
        at,
      ),
    ).toEqual([]);
  });
});
