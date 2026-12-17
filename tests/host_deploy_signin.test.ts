import { describe, expect, it } from "vitest";
import {
  hostedDashboardHref,
  isLocalViteSigninHost,
  PROD_DASHBOARD_URL,
  resolveVaultSyncUrl,
  signinDashboardHref,
} from "../src/web/lib/host-deploy";

describe("hosted Sign-in bounce", () => {
  it("keeps 127.0.0.1:5173 as a login tab that must redirect", () => {
    expect(
      isLocalViteSigninHost({
        hostname: "127.0.0.1",
        port: "5173",
        pathname: "/",
        search: "",
        hash: "",
      }),
    ).toBe(true);
  });

  it("does not bounce ?local=1 UI clones", () => {
    expect(
      isLocalViteSigninHost({
        hostname: "127.0.0.1",
        port: "5173",
        pathname: "/",
        search: "?local=1",
        hash: "",
      }),
    ).toBe(false);
  });

  it("rewrites the login tab to app.ks.aileena.xyz", () => {
    expect(PROD_DASHBOARD_URL).toBe("https://app.ks.aileena.xyz");
    expect(
      hostedDashboardHref({
        hostname: "127.0.0.1",
        port: "5173",
        pathname: "/",
        search: "",
        hash: "",
      }),
    ).toBe("https://app.ks.aileena.xyz/");
  });

  it("marks Sign-in with ext=1 so the extension session restores", () => {
    expect(signinDashboardHref()).toBe("https://app.ks.aileena.xyz/?ext=1");
  });
});

describe("Device Vault sync URL", () => {
  it("defaults to loopback only for a local dashboard", () => {
    expect(resolveVaultSyncUrl("localhost")).toBe("http://localhost:8787");
    expect(resolveVaultSyncUrl("app.example.test")).toBeNull();
    expect(resolveVaultSyncUrl("app.example.test", "http://localhost:8787")).toBeNull();
  });

  it("prefers explicit configuration and accepts a legacy public fallback", () => {
    const worker = "https://sync.example.test";
    expect(resolveVaultSyncUrl("app.example.test", ` ${worker}/ `, "https://old.example.test")).toBe(worker);
    expect(resolveVaultSyncUrl("app.example.test", "http://127.0.0.1:8787", worker)).toBe(worker);
    expect(resolveVaultSyncUrl("localhost", "http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
  });
});
