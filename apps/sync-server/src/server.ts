import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  isValidSessionId,
  normalizeSessionId
} from "@codesync/shared";
import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CollaborationRoom } from "./room.js";

const PING_INTERVAL_MS = 30_000;

export interface SyncServerOptions {
  host?: string;
  port?: number;
}

export interface SyncServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
  getRoom(name: string): CollaborationRoom | undefined;
  listRooms(): ReturnType<CollaborationRoom["stats"]>[];
}

export async function startSyncServer(
  options: SyncServerOptions = {}
): Promise<SyncServer> {
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const rooms = new Map<string, CollaborationRoom>();
  const pingTimers = new Map<WebSocket, NodeJS.Timeout>();

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          rooms: [...rooms.values()].map((room) => room.stats())
        })
      );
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

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request, roomName);
    });
  });

  wss.on(
    "connection",
    (socket: WebSocket, _request: http.IncomingMessage, roomName: string) => {
      const room = getOrCreateRoom(rooms, roomName);
      room.addConnection(socket);
      console.log(
        `[codesync] connected room=${roomName} clients=${room.connectionCount}`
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
          `[codesync] disconnected room=${roomName} clients=${room.connectionCount}`
        );
      });
    }
  );

  await listen(httpServer, requestedPort, host);
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to determine listening address");
  }

  const server: SyncServer = {
    host: address.address,
    port: address.port,
    url: `ws://${host}:${address.port}`,
    getRoom: (name) => rooms.get(name),
    listRooms: () => [...rooms.values()].map((room) => room.stats()),
    close: async () => {
      for (const timer of pingTimers.values()) {
        clearInterval(timer);
      }
      pingTimers.clear();
      for (const room of rooms.values()) {
        room.destroy();
      }
      rooms.clear();
      await closeWebSocketServer(wss);
      await closeHttpServer(httpServer);
    }
  };

  console.log(`[codesync] listening on ${server.url}`);
  return server;
}

function getOrCreateRoom(
  rooms: Map<string, CollaborationRoom>,
  name: string
): CollaborationRoom {
  const existing = rooms.get(name);
  if (existing) {
    return existing;
  }
  const room = new CollaborationRoom(name);
  rooms.set(name, room);
  return room;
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
