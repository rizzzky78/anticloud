import { describe, expect, it } from "vitest";
import { CLIENT_IP_HEADER, clientIpFrom } from "@/lib/client-ip";

describe("lib/client-ip clientIpFrom", () => {
  it("uses the x-client-ip header written by proxy.ts", () => {
    expect(CLIENT_IP_HEADER).toBe("x-client-ip");
    expect(clientIpFrom(new Headers({ "x-client-ip": "203.0.113.7" }))).toBe("203.0.113.7");
  });

  it("ignores spoofable forwarding headers", () => {
    const h = new Headers({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" });
    expect(clientIpFrom(h)).toBe("unknown");
  });

  it.each([
    ["missing", new Headers()],
    ["empty", new Headers({ "x-client-ip": "" })],
  ])("falls back to 'unknown' when the header is %s", (_label, h) => {
    expect(clientIpFrom(h)).toBe("unknown");
  });

  it("returns IPv6 addresses verbatim", () => {
    expect(clientIpFrom(new Headers({ "X-Client-IP": "2001:db8::1" }))).toBe("2001:db8::1");
  });
});
