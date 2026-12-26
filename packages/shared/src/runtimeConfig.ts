import { DEFAULT_HOST, DEFAULT_PORT } from "./protocol.js";

export type NodeEnvironment = "development" | "production" | "test";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface RuntimeConfig {
  environment: NodeEnvironment;
  host: string;
  port: number;
  databaseUrl?: string;
  publicWsUrl?: string;
  advertisedWsUrl: string;
  logLevel: LogLevel;
  dbConnectRetries: number;
  dbConnectRetryMs: number;
}

export type ConfigResult =
  | { ok: true; config: RuntimeConfig }
  | { ok: false; errors: string[] };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Accepts ws://, wss://, and http(s) (mapped to ws/wss for reverse proxies).
 * Trailing slashes and fragments are stripped. Query strings are rejected so
 * secrets cannot be smuggled in the client URL.
 */
export function normalizeSyncServerUrl(
  raw: string
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "Server URL is empty." };
  }
  try {
    const withScheme = trimmed.includes("://") ? trimmed : `ws://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol === "http:") {
      parsed.protocol = "ws:";
    } else if (parsed.protocol === "https:") {
      parsed.protocol = "wss:";
    }
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return {
        ok: false,
        reason: `Unsupported scheme ${parsed.protocol} Use ws:// or wss://.`
      };
    }
    if (!parsed.hostname) {
      return { ok: false, reason: "Server URL must include a hostname." };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "Server URL must not include credentials." };
    }
    if (parsed.search) {
      return { ok: false, reason: "Server URL must not include a query string." };
    }
    parsed.hash = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "";
    return { ok: true, url: parsed.toString().replace(/\/+$/, "") };
  } catch {
    return { ok: false, reason: "Server URL is not a valid URL." };
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

export function isBindAllHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

export function advertisedListenUrl(host: string, port: number): string {
  const hostname = isBindAllHost(host) ? "127.0.0.1" : host;
  return `ws://${hostname}:${port}`;
}

export function redactSecrets(value: string): string {
  return value
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgres://***@")
    .replace(/\/\/[^:@\s]+:[^@/\s]+@/g, "//***@");
}

export function parseNodeEnvironment(
  value: string | undefined
): NodeEnvironment {
  if (value === "production" || value === "test") {
    return value;
  }
  return "development";
}

export function loadRuntimeConfig(
  env: Record<string, string | undefined>,
  options?: { requireDatabase?: boolean }
): ConfigResult {
  const errors: string[] = [];
  const environment = parseNodeEnvironment(env.NODE_ENV);
  const requireDatabase = options?.requireDatabase ?? environment === "production";

  const host = (env.HOST ?? (environment === "production" ? "0.0.0.0" : DEFAULT_HOST)).trim();
  if (!host) {
    errors.push("HOST must not be empty.");
  }

  const portRaw = env.PORT?.trim();
  let port = DEFAULT_PORT;
  if (portRaw !== undefined && portRaw.length > 0) {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      errors.push("PORT must be an integer between 0 and 65535.");
    } else {
      port = parsed;
    }
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (requireDatabase && !databaseUrl) {
    errors.push(
      "DATABASE_URL is required. Set a PostgreSQL connection string (do not commit secrets)."
    );
  }

  let publicWsUrl: string | undefined;
  const publicRaw = env.PUBLIC_WS_URL?.trim();
  if (publicRaw) {
    const normalized = normalizeSyncServerUrl(publicRaw);
    if (!normalized.ok) {
      errors.push(`PUBLIC_WS_URL: ${normalized.reason}`);
    } else {
      publicWsUrl = normalized.url;
      if (environment === "production") {
        const parsed = new URL(publicWsUrl);
        if (parsed.protocol === "ws:" && !isLoopbackHostname(parsed.hostname)) {
          errors.push(
            "PUBLIC_WS_URL must use wss:// in production unless the host is loopback. Terminate TLS at a reverse proxy or managed load balancer."
          );
        }
      }
    }
  }

  const logLevel = parseLogLevel(env.LOG_LEVEL);
  const dbConnectRetries = parseNonNegativeInt(
    env.CODESYNC_DB_CONNECT_RETRIES,
    environment === "production" ? 8 : 3,
    "CODESYNC_DB_CONNECT_RETRIES",
    errors
  );
  const dbConnectRetryMs = parseNonNegativeInt(
    env.CODESYNC_DB_CONNECT_RETRY_MS,
    500,
    "CODESYNC_DB_CONNECT_RETRY_MS",
    errors
  );

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const advertisedWsUrl = publicWsUrl ?? advertisedListenUrl(host, port);

  return {
    ok: true,
    config: {
      environment,
      host,
      port,
      databaseUrl: databaseUrl || undefined,
      publicWsUrl,
      advertisedWsUrl,
      logLevel,
      dbConnectRetries,
      dbConnectRetryMs
    }
  };
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return "info";
}

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  errors: string[]
): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    errors.push(`${name} must be a non-negative integer.`);
    return fallback;
  }
  return parsed;
}
