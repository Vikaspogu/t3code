import { describe, expect, it } from "vite-plus/test";

import { parseRemoteSshHost } from "./editor.ts";

describe("parseRemoteSshHost", () => {
  it("accepts valid hosts, IPs, SSH aliases, and optional user@ prefixes", () => {
    expect(parseRemoteSshHost("agent@ssh-acac5578e380aa52.a113.casa")).toEqual({
      host: "ssh-acac5578e380aa52.a113.casa",
      username: "agent",
    });
    expect(parseRemoteSshHost("  ssh-acac5578e380aa52.a113.casa  ")).toEqual({
      host: "ssh-acac5578e380aa52.a113.casa",
    });
    expect(parseRemoteSshHost("10.0.0.5")).toEqual({ host: "10.0.0.5" });
    expect(parseRemoteSshHost("devbox")).toEqual({ host: "devbox" });
    expect(parseRemoteSshHost("my_box-01")).toEqual({ host: "my_box-01" });
    expect(parseRemoteSshHost("agent@[::1]")).toEqual({ host: "[::1]", username: "agent" });
    expect(parseRemoteSshHost("[2001:db8::1]")).toEqual({ host: "[2001:db8::1]" });
  });

  it("rejects empty values, malformed user@host, ports, schemes, paths, and option flags", () => {
    for (const invalid of [
      "",
      "   ",
      "@host",
      "user@",
      "a@b@c",
      "ssh://agent@host",
      "agent@host/path",
      "agent@host:2222",
      "host:22",
      "-oProxyCommand=id",
      "-user@host",
      "agent@-host",
      "agent@host name",
      "agent@host\nfoo",
      "agent@[]",
      "agent@[::1]:22",
      "[not-ipv6!]",
    ]) {
      expect(parseRemoteSshHost(invalid), invalid).toBeUndefined();
    }
  });
});
