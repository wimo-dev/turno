import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  hasClearance,
  parseGeetest,
  parseRecaptcha,
  setCookieNames,
  verdictText,
} from "../src/captcha-core/signals.js";

/**
 * The captcha network signals, the addon against the twin: reCAPTCHA's XSSI payloads, GeeTest's
 * JSONP answers and `set-cookie` names, on the recorded shapes and on generated bodies that mix
 * whitespace, keys and malformed text. Both sides answer with the same short status line.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
interface Addon {
  parseRecaptcha(body: Buffer): string;
  parseGeetest(body: Buffer): string;
  setCookieNames(header: string): string;
  hasClearance(headers: string[]): boolean;
}
const addon = existsSync(file) ? (createRequire(import.meta.url)(file) as Addon) : undefined;

const enc = (s: string) => new TextEncoder().encode(s);

const RECAPTCHA = [
  `)]}'\n["uvresp","TOKEN",1]`,
  `)]}'\n["uvresp","TOKEN",0]`,
  `)]}'\n["rresp",null,null,120,["pmeta",["1",null,9,3,3,null,"crosswalks"]]]`,
  `["rresp",null,null,120,["pmeta",["1",null,9,4,4,null,"traffic lights"]]]`,
  `["rresp",null,null,120,["pmeta",["1",null,1,1,1,null,"type what you see"]]]`,
  `["rresp",null]`,
  `{"not":"an array"}`,
  String.fromCharCode(41, 93, 125, 39, 10) + "[1]",
  '["uvresp","T","1"]',
];

const GEETEST = [
  `geetest_1({"status":"success","data":{"lot_number":"x","result":"success","seccode":{}}})`,
  `cb({"status":"error","data":{}})`,
  'cb({"status":"success","data":{"result":"fail"}})',
  `cb({ "status" : "weird" , "data" : { "result" : "success" } })`,
  `{"status":"success"}`,
  `<html>no json</html>`,
  `cb({"status":"success","data":{"result":"success"`,
  `cb({})`,
];

describe("the captcha signals", () => {
  it("reads the recorded reCAPTCHA shapes the same way", () => {
    for (const body of RECAPTCHA) {
      if (addon) expect(verdictText(parseRecaptcha(enc(body)))).toBe(addon.parseRecaptcha(Buffer.from(body)));
    }
    expect(parseRecaptcha(enc(RECAPTCHA[0]!))).toEqual({ kind: "recaptcha", accepted: true });
    expect(parseRecaptcha(enc(RECAPTCHA[1]!))).toEqual({ kind: "recaptcha", accepted: false });
    expect(verdictText(parseRecaptcha(enc(RECAPTCHA[2]!)))).toBe("recaptcha-challenge:image:3x3");
  });

  it("reads the recorded GeeTest shapes the same way", () => {
    for (const body of GEETEST) {
      expect(addon ? addon.parseGeetest(Buffer.from(body)) : verdictText(parseGeetest(enc(body)))).toBe(
        verdictText(parseGeetest(enc(body))),
      );
    }
    expect(parseGeetest(enc(GEETEST[0]!))).toEqual({ kind: "geetest", status: "success", accepted: true });
    expect(parseGeetest(enc(GEETEST[1]!))).toEqual({ kind: "geetest", status: "error" });
  });

  it("agrees on generated reCAPTCHA bodies", () => {
    const parts = [
      "\u0029\u005d\u0027",
      "\n",
      " ",
      "[",
      "]",
      ",",
      '"',
      "uvresp",
      "rresp",
      "1",
      "0",
      "2.5",
      "null",
      "true",
      "\u00e9",
    ];
    let s = 11;
    const random = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 3000; i++) {
      let body = "";
      for (let k = 0; k < 1 + Math.floor(random() * 14); k++) body += parts[Math.floor(random() * parts.length)]!;
      if (addon) expect(addon.parseRecaptcha(Buffer.from(body)), body).toBe(verdictText(parseRecaptcha(enc(body))));
    }
  });

  it("names cookies the same way", () => {
    for (const header of [
      "cf_clearance=abc; Path=/; Secure; HttpOnly",
      "a=1; Path=/, b=2",
      "  spaced = x ;Path=/",
      "=novalue",
      "one=1,two=2,three=3",
    ]) {
      const twin = setCookieNames(header);
      if (addon) expect(addon!.setCookieNames(header)).toBe(twin.join(","));
      expect(hasClearance([header])).toBe(twin.includes("cf_clearance"));
      if (addon) expect(addon!.hasClearance([header])).toBe(hasClearance([header]));
    }
  });
});
