/**
 * Where the server may open a raw print socket. A network printer is a device on the shop's own LAN, so the host is
 * an IPv4 literal in 192.168.0.0/16 (the range shop routers hand out) and the port is a raw-print port. Names are
 * refused (a DNS answer can point anywhere), as are loopback, link-local (the cloud metadata address included),
 * IPv6 / IPv4-mapped forms, and the ranges the server's own network uses (10/8, 172.16/12): the socket must never
 * reach a service next to the server. A shop on another range prints from the app (`client` mode) instead.
 */

const OCTET = /^(0|[1-9]\d{0,2})$/;

export function isLanPrinterHost(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => OCTET.test(p))) return false;
  const [a, b, , d] = parts.map(Number) as [number, number, number, number];
  if (parts.some((p) => Number(p) > 255)) return false;
  return a === 192 && b === 168 && d >= 1 && d <= 254;
}

/** Raw-print (JetDirect-style) ports: 9100 and the next nine, which multi-port print servers use. */
export function isPrinterPort(port: number): boolean {
  return Number.isInteger(port) && port >= 9100 && port <= 9109;
}
