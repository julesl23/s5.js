/**
 * Does this web address lie inside the machine or its own network?
 *
 * A peer may name any address as the place to fetch a blob from. Addresses of the machine itself,
 * of private networks and of the link (where cloud providers answer with the machine's credentials)
 * are refused by default, so that a peer cannot make the program call what only the machine reaches.
 *
 * The address is judged as it is written: numbers in every spelling the URL standard knows, names
 * without a dot (`localhost`, `router`, a Docker service), and the endings of inside names
 * (`.local`, `.internal`, `.lan`, `.home.arpa` and others). A name that an attacker's DNS points
 * inward is NOT caught. What cannot be read as an
 * address counts as inside.
 */
export function isPrivateAddress(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "") return true;
  if (host.startsWith("[")) {
    const groups = groupsOfV6(host.slice(1, -1));
    return groups === undefined || isPrivateV6(groups);
  }
  // The URL standard has already turned 2130706433, 0x7f.1 and 0177.0.0.1 into four decimal numbers.
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isPrivateV4(v4.slice(1).map(Number));
  // A name without a dot (`localhost`, a router, a Docker service) is a machine of the own network.
  return !host.includes(".") || INSIDE_NAMES.test(host);
}

/** Endings that no public name has and that home and company networks use. */
const INSIDE_NAMES = /\.(localhost|local|internal|localdomain|lan|home|corp|intranet|private|svc|home\.arpa)$/;

function isPrivateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || // "this network", 0.0.0.0
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // shared address space of providers
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // benchmarking between networks
    a >= 224 // multicast and reserved
  );
}

/** The eight 16-bit groups of an IPv6 address as the URL standard writes it. */
function groupsOfV6(text: string): number[] | undefined {
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const [head, tail] = [parse(halves[0]), parse(halves[1] ?? "")];
  const groups = halves.length === 2 ? [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail] : head;
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : undefined;
}

function isPrivateV6(g: number[]): boolean {
  const v4At = (i: number) => [g[i] >> 8, g[i] & 0xff, g[i + 1] >> 8, g[i + 1] & 0xff];
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // An IPv4 address written as IPv6, in every form there is: ::a.b.c.d (also :: and ::1),
  // ::ffff:a.b.c.d, ::ffff:0:a.b.c.d, NAT64 (64:ff9b::/96 and the local 64:ff9b:1::/48), 6to4 (2002:AABB:CCDD::/16).
  if (zeros(0, 6)) return g[6] === 0 && g[7] <= 1 ? true : isPrivateV4(v4At(6));
  if (zeros(0, 5) && g[5] === 0xffff) return isPrivateV4(v4At(6));
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return isPrivateV4(v4At(6));
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return isPrivateV4(v4At(6));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  if (g[0] === 0x2002) return isPrivateV4(v4At(1));
  // private (fc00::/7), link-local and the old site-local (fe80::/9), multicast
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}
