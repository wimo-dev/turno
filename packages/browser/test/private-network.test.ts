import { describe, expect, it, vi } from "vitest";
import {
  type PrivateNetwork,
  localTarget,
  resolvePrivateDestination,
  socksHost,
  withPrivateNetwork,
} from "../src/private-network.js";

describe("private destinations", () => {
  it.each([
    ["127.0.0.1", 4],
    ["10.1.2.3", 4],
    ["172.31.9.8", 4],
    ["192.168.1.2", 4],
    ["169.254.169.254", 4],
    ["::1", 6],
    ["fe80::1", 6],
    ["fd00:ec2::254", 6],
    ["fc00::1", 6],
    ["::ffff:192.168.1.2", 6],
  ])("refuses a name resolving to %s even with a public answer", async (address, family) => {
    const lookup = vi.fn(async () => [
      { address: "93.184.215.14", family: 4 },
      { address, family },
    ]);
    await expect(resolvePrivateDestination("example.test", false, lookup)).resolves.toEqual({ blocked: true });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("example.test");
  });

  it("returns exactly the addresses it checked", async () => {
    const answers = [
      { address: "93.184.215.14", family: 4 },
      { address: "2606:4700::1", family: 6 },
    ];
    await expect(resolvePrivateDestination("example.test", false, async () => answers)).resolves.toEqual({
      answers,
    });
  });

  it("allows a loopback exception without allowing other private addresses", async () => {
    await expect(resolvePrivateDestination("127.0.0.1", true)).resolves.toEqual({
      answers: [{ address: "127.0.0.1", family: 4 }],
    });
    await expect(
      resolvePrivateDestination("allowed.test", true, async () => [
        { address: "::1", family: 6 },
        { address: "192.168.1.1", family: 4 },
      ]),
    ).resolves.toEqual({ blocked: true });
  });
});

it.each([{ ignore: true }, { ignore: ["--proxy-bypass-list=<-loopback>"] }])(
  "refuses omitted arguments required by the proxy",
  ({ ignore }) => {
    const network: PrivateNetwork = { server: "socks5://127.0.0.1:1234", allowHostPort: vi.fn(), close: vi.fn() };
    expect(() =>
      withPrivateNetwork(
        { browser: { browserName: "chromium", launchOptions: { ignoreDefaultArgs: ignore } }, server: {} },
        network,
      ),
    ).toThrow("--block-private needs Chrome's proxy and transport arguments");
  },
);

it.each(["2606:4700::1", "[2606:4700:0:0:0:0:0:1]"])("accepts the public literal %s in a SOCKS name", async (wire) => {
  const lookup = vi.fn();
  await expect(resolvePrivateDestination(socksHost(wire), false, lookup)).resolves.toEqual({
    answers: [{ address: "2606:4700::1", family: 6 }],
  });
  expect(lookup).not.toHaveBeenCalled();
});

it.each(["fd00::1", "::1", "[::ffff:10.0.0.1]", "10.0.0.1"])(
  "refuses the private literal %s in a SOCKS name",
  async (wire) => {
    const lookup = vi.fn();
    await expect(resolvePrivateDestination(socksHost(wire), false, lookup)).resolves.toEqual({ blocked: true });
    expect(lookup).not.toHaveBeenCalled();
  },
);

it("accepts the explicitly allowed loopback literal in a SOCKS name", async () => {
  await expect(resolvePrivateDestination(socksHost("[0:0:0:0:0:0:0:1]"), true)).resolves.toEqual({
    answers: [{ address: "::1", family: 6 }],
  });
});

it("resolves host labels with underscores and accepts them in a loopback entry", async () => {
  const host = socksHost("_service.mixed_name.example.test");
  const resolve = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
  await expect(resolvePrivateDestination(host, false, resolve)).resolves.toEqual({ blocked: true });
  expect(resolve).toHaveBeenCalledExactlyOnceWith("_service.mixed_name.example.test");
  expect(localTarget("_service.mixed_name.example.test:8080")).toEqual({
    host: "_service.mixed_name.example.test",
    port: 8080,
  });
});
