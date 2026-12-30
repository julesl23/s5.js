/**
 * Which addresses lie inside the machine or its own network (security review 2026-12-30).
 * A peer may name any address as the place to fetch a blob from; these are refused unless the app
 * allows them, so that a peer cannot make the program call services only the machine itself reaches.
 */
import { describe, expect, test } from "vitest";
import { isPrivateAddress } from "../../src/util/private-address.js";

describe("isPrivateAddress", () => {
  const inside = [
    "http://localhost/x", "http://LOCALHOST:8080/x", "http://a.localhost/", "https://localhost./x",
    "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/",
    "http://10.0.0.5/", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/admin",
    "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://0.0.0.0/", "http://255.255.255.255/",
    "http://224.0.0.1/", "http://[::1]/", "http://[::]/", "http://[fd00::1]/", "http://[fc00::1]/", "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/", "http://[::ffff:10.0.0.1]/", "http://[::ffff:c0a8:101]/", "http://[64:ff9b::7f00:1]/",
    "http://[ff02::1]/", "https://printer.local/", "https://db.internal/x", "not an address", "",
    // a name without a dot is a machine of the own network (a router, a Docker service)
    "http://router/", "http://metadata/computeMetadata/v1/", "http://s5-node:5050/s5/blob/z", "https://intranet./",
    // names only the own network's resolver knows
    "http://nas.lan/", "http://box.home.arpa/", "http://intranet.corp/", "http://server.home/", "http://kubernetes.default.svc/",
    "http://files.intranet/", "http://db.private/", "http://host.localdomain/",
    // IPv4 addresses in the other IPv6 spellings, and site-local
    "http://[::127.0.0.1]/", "http://[::ffff:0:7f00:1]/", "http://[64:ff9b:1::7f00:1]/", "http://[2002:7f00:1::]/",
    "http://[2002:c0a8:101::1]/", "http://[fec0::1]/",
    "http://192.0.0.8/", "http://198.18.0.1/", "http://198.19.255.255/",
  ];
  const outside = [
    "https://s5.example.com/s5/blob/z", "http://8.8.8.8/", "http://172.15.255.255/", "http://172.32.0.1/",
    "http://192.169.1.1/", "http://100.63.255.255/", "http://100.128.0.1/", "http://169.253.1.1/", "http://126.255.255.255/",
    "http://128.0.0.1/", "http://223.255.255.255/", "https://[2606:4700::1111]/", "https://[2001:db8::1]/",
    "http://[::ffff:8.8.8.8]/", "http://[2002:808:808::1]/", "http://[64:ff9b::808:808]/", "http://198.17.255.255/", "http://198.20.0.1/",
    "http://192.0.1.1/", "https://home.example.com/", "https://lan.example/", "https://corp.example.org/", "https://localhost.example.com/", "https://local.example/", "https://internal.example.org/",
  ];
  for (const url of inside) test(`inside: ${JSON.stringify(url)}`, () => expect(isPrivateAddress(url)).toBe(true));
  for (const url of outside) test(`outside: ${url}`, () => expect(isPrivateAddress(url)).toBe(false));
});
