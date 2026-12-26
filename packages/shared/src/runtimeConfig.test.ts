import { describe, expect, it } from "vitest";
import { DEFAULT_HOST, DEFAULT_PORT, DEFAULT_WS_URL } from "./protocol.js";
import {
  advertisedListenUrl,
  isLoopbackHostname,
  loadRuntimeConfig,
  normalizeSyncServerUrl,
  redactSecrets
} from "./runtimeConfig.js";

describe("normalizeSyncServerUrl", () => {
  it("keeps local development ws URLs", () => {
    expect(normalizeSyncServerUrl(DEFAULT_WS_URL)).toEqual({
      ok: true,
      url: "ws://127.0.0.1:1234"
    });
    expect(normalizeSyncServerUrl("ws://localhost:1234/")).toEqual({
      ok: true,
      url: "ws://localhost:1234"
    });
  });

  it("accepts wss and maps https reverse-proxy URLs", () => {
    expect(normalizeSyncServerUrl("wss://sync.example.com")).toEqual({
      ok: true,
      url: "wss://sync.example.com"
    });
    expect(normalizeSyncServerUrl("https://sync.example.com/codesync")).toEqual({
      ok: true,
      url: "wss://sync.example.com/codesync"
    });
    expect(normalizeSyncServerUrl("http://127.0.0.1:1234")).toEqual({
      ok: true,
      url: "ws://127.0.0.1:1234"
    });
  });

  it("rejects missing, credentialed, and non-websocket URLs", () => {
    expect(normalizeSyncServerUrl("").ok).toBe(false);
    expect(normalizeSyncServerUrl("file:///tmp").ok).toBe(false);
    expect(normalizeSyncServerUrl("wss://user:pass@sync.example.com").ok).toBe(
      false
    );
    expect(normalizeSyncServerUrl("wss://sync.example.com/?token=secret").ok).toBe(
      false
    );
  });
});

describe("loadRuntimeConfig", () => {
  it("defaults to loopback development listen settings", () => {
    const result = loadRuntimeConfig({});
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.config.environment).toBe("development");
    expect(result.config.host).toBe(DEFAULT_HOST);
    expect(result.config.port).toBe(DEFAULT_PORT);
    expect(result.config.advertisedWsUrl).toBe(DEFAULT_WS_URL);
    expect(result.config.databaseUrl).toBeUndefined();
  });

  it("requires DATABASE_URL in production and binds all interfaces", () => {
    expect(
      loadRuntimeConfig({ NODE_ENV: "production" }).ok
    ).toBe(false);
    const result = loadRuntimeConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://codesync:codesync@db:5432/codesync",
      PUBLIC_WS_URL: "wss://sync.example.com"
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.config.host).toBe("0.0.0.0");
    expect(result.config.advertisedWsUrl).toBe("wss://sync.example.com");
    expect(result.config.databaseUrl).toContain("postgres://");
  });

  it("rejects invalid PORT and plaintext public ws URLs in production", () => {
    expect(loadRuntimeConfig({ PORT: "abc" }).ok).toBe(false);
    expect(loadRuntimeConfig({ PORT: "70000" }).ok).toBe(false);
    expect(
      loadRuntimeConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://codesync:codesync@db:5432/codesync",
        PUBLIC_WS_URL: "ws://sync.example.com"
      }).ok
    ).toBe(false);
    const loopback = loadRuntimeConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://codesync:codesync@127.0.0.1:5432/codesync",
      PUBLIC_WS_URL: "ws://127.0.0.1:1234"
    });
    expect(loopback.ok).toBe(true);
  });

  it("requires a database URL when asked even in development", () => {
    expect(loadRuntimeConfig({}, { requireDatabase: true }).ok).toBe(false);
    expect(
      loadRuntimeConfig(
        { DATABASE_URL: "postgres://codesync:codesync@127.0.0.1:5432/codesync" },
        { requireDatabase: true }
      ).ok
    ).toBe(true);
  });
});

describe("advertised listen URL", () => {
  it("does not advertise 0.0.0.0 to clients", () => {
    expect(advertisedListenUrl("0.0.0.0", 1234)).toBe("ws://127.0.0.1:1234");
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("sync.example.com")).toBe(false);
  });

  it("redacts database credentials", () => {
    expect(
      redactSecrets("postgres://codesync:supersecret@db:5432/codesync failed")
    ).toBe("postgres://***@db:5432/codesync failed");
  });
});
