import {
  advertisedListenUrl,
  DEFAULT_HOST,
  DEFAULT_PORT,
  isValidSessionId,
  normalizeSessionId,
  redactSecrets,
  type NodeEnvironment
} from "@codesync/shared";
import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CollaborationRoom } from "./room.js";
import type { DocumentStore } from "./store.js";

const PING_INTERVAL_MS = 30_000;

export interface SyncServerOptions {
  host?: string;
  port?: number;
  store: DocumentStore;
  publicWsUrl?: string;
  environment?: NodeEnvironment;
  lockLeaseMs?: number;
  lockRenewMs?: number;
  /** Default true. Protocol tests that predate access control pass false. */
  accessControl?: boolean;
}

export interface SyncServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly store: DocumentStore;
  close(): Promise<void>;
  getRoom(name: string): CollaborationRoom | undefined;
  listRooms(): ReturnType<CollaborationRoom["stats"]>[];
}

export async function startSyncServer(
  options: SyncServerOptions
): Promise<SyncServer> {
  if (!options.store) {
    throw new Error("A DocumentStore is required. Production must use PostgreSQL.");
  }

  const store = options.store;
  await store.ping();

  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const rooms = new Map<string, CollaborationRoom>();
  const loading = new Map<string, Promise<CollaborationRoom>>();
  const pingTimers = new Map<WebSocket, NodeJS.Timeout>();

  const environment = options.environment ?? "development";
  const httpServer = http.createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/health" || path === "/ready") {
      void writeProbe(res, store, environment, path === "/ready");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("CodeSync synchronization server");
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (request, socket, head) => {
    const roomName = roomNameFromUrl(request.url);
    if (!roomName || !isValidSessionId(roomName)) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    void (async () => {
      try {
        const room = await getOrCreateRoom(rooms, loading, roomName, store, {
          leaseMs: options.lockLeaseMs,
          renewMs: options.lockRenewMs,
          accessControl: options.accessControl
        });
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit("connection", ws, request, room);
        });
      } catch (error) {
        console.error(
          `[codesync] failed to restore room ${roomName}: ${redactSecrets(
            error instanceof Error ? error.message : "unknown error"
          )}`
        );
        try {
          socket.write(
            "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"
          );
        } catch {
          // Socket may already be gone.
        }
        socket.destroy();
      }
    })();
  });

  wss.on(
    "connection",
    (socket: WebSocket, _request: http.IncomingMessage, room: CollaborationRoom) => {
      room.addConnection(socket);
      console.log(
        `[codesync] connected room=${room.name} clients=${room.connectionCount}`
      );

      let alive = true;
      const timer = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, PING_INTERVAL_MS);
      pingTimers.set(socket, timer);

      socket.on("pong", () => {
        alive = true;
      });

      socket.on("close", () => {
        clearInterval(timer);
        pingTimers.delete(socket);
        room.removeConnection(socket);
        console.log(
          `[codesync] disconnected room=${room.name} clients=${room.connectionCount}`
        );
      });
    }
  );

  await listen(httpServer, requestedPort, host);
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to determine listening address");
  }

  const localUrl = advertisedListenUrl(host, address.port);
  const server: SyncServer = {
    host: address.address,
    port: address.port,
    url: localUrl,
    store,
    getRoom: (name) => rooms.get(name),
    listRooms: () => [...rooms.values()].map((room) => room.stats()),
    close: async () => {
      for (const timer of pingTimers.values()) {
        clearInterval(timer);
      }
      pingTimers.clear();
      await Promise.all([...rooms.values()].map((room) => room.destroy()));
      rooms.clear();
      loading.clear();
      await closeWebSocketServer(wss);
      await closeHttpServer(httpServer);
    }
  };

  console.log(
    `[codesync] listening bind=${host}:${address.port} url=${localUrl} public=${options.publicWsUrl ?? "unset"} env=${environment} persistence=${store.kind}`
  );
  return server;
}

async function writeProbe(
  res: http.ServerResponse,
  store: DocumentStore,
  environment: NodeEnvironment,
  readiness: boolean
): Promise<void> {
  try {
    await store.ping();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        status: readiness ? "ready" : "ok",
        persistence: store.kind,
        database: "connected",
        environment
      })
    );
  } catch {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        status: readiness ? "not-ready" : "degraded",
        persistence: store.kind,
        database: "unavailable",
        environment
      })
    );
  }
}

function getOrCreateRoom(
  rooms: Map<string, CollaborationRoom>,
  loading: Map<string, Promise<CollaborationRoom>>,
  name: string,
  store: DocumentStore,
  lockOptions: {
    leaseMs?: number;
    renewMs?: number;
    accessControl?: boolean;
  }
): Promise<CollaborationRoom> {
  const existing = rooms.get(name);
  if (existing) {
    return Promise.resolve(existing);
  }
  const inFlight = loading.get(name);
  if (inFlight) {
    return inFlight;
  }
  const promise = CollaborationRoom.restore(name, store, lockOptions)
    .then((room) => {
      rooms.set(name, room);
      loading.delete(name);
      return room;
    })
    .catch((error) => {
      loading.delete(name);
      throw error;
    });
  loading.set(name, promise);
  return promise;
}

function roomNameFromUrl(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  const path = url.split("?")[0] ?? "";
  const raw = decodeURIComponent(path.replace(/^\/+/, "")).trim();
  if (!raw) {
    return null;
  }
  return normalizeSessionId(raw);
}

function listen(
  server: http.Server,
  port: number,
  host: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.listen(port, host, () => resolve());
    server.on("error", reject);
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
