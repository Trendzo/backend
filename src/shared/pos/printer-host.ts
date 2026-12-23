/**
 * Where the server may open a raw print socket. A network printer is a device on the shop's own LAN, so the host is
 * a private IPv4 literal (192.168.0.0/16 or 10.0.0.0/8, the ranges shop routers hand out) and the port is a raw-print
 * port. Names are refused (a DNS answer can point anywhere), as are loopback, link-local (the cloud metadata address
 * included), IPv6 / IPv4-mapped forms, and 172.16.0.0/12, which holds the server's own VPC (172.31/16) and the docker
 * bridge networks: the socket must never reach a service next to the server.
 */

const OCTET = /^(0|[1-9]\d{0,2})$/;

export function isLanPrinterHost(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => OCTET.test(p))) return false;
  const [a, b, , d] = parts.map(Number) as [number, number, number, number];
  if (parts.some((p) => Number(p) > 255)) return false;
  if (d < 1 || d > 254) return false;
  return (a === 192 && b === 168) || a === 10;
}

/** Raw-print (JetDirect-style) ports: 9100 and the next nine, which multi-port print servers use. */
export function isPrinterPort(port: number): boolean {
  return Number.isInteger(port) && port >= 9100 && port <= 9109;
}
