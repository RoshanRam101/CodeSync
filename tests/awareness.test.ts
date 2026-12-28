import {
  colorForCollaborator,
  encodeCursor,
  listCollaborators,
  parseAwarenessState,
  publishLocalAwareness
} from "@codesync/shared";
import { MemoryDocumentStore, startSyncServer } from "@codesync/sync-server";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  connectClient,
  waitFor,
  waitForSync,
  waitForText,
  type TestClient
} from "./helpers.js";

describe("CodeSync awareness protocol", () => {
  let closeServer: (() => Promise<void>) | undefined;
  const clients: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  async function start() {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore()
    });
    closeServer = () => server.close();
    return server;
  }

  function track(client: TestClient): TestClient {
    clients.push(client);
    return client;
  }

  it("propagates display names to other collaborators", async () => {
    const server = await start();
    const room = "cs-presence";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);

    publish(alice, "Roshan", 0, 0);
    publish(bob, "Bob", 0, 0);

    await waitFor(() => remoteNames(bob).includes("Roshan"));
    await waitFor(() => remoteNames(alice).includes("Bob"));
    expect(remoteNames(bob)).toEqual(["Roshan"]);
    expect(remoteNames(alice)).toEqual(["Bob"]);
  });

  it("updates remote cursor offsets when a collaborator moves", async () => {
    const server = await start();
    const room = "cs-cursor";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "hello world");
    await waitForText(bob.ytext, "hello world");

    publish(alice, "Roshan", 0, 0);
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.head === 0);
    publish(alice, "Roshan", 6, 6);
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.head === 6);
    expect(remoteOf(bob, "Roshan")?.selection).toEqual({
      anchor: 6,
      head: 6
    });
  });

  it("propagates multi-line selection ranges", async () => {
    const server = await start();
    const room = "cs-selection";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "one\ntwo\nthree");
    await waitForText(bob.ytext, "one\ntwo\nthree");

    publish(alice, "Roshan", 0, 7);
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.head === 7);
    expect(remoteOf(bob, "Roshan")?.selection).toEqual({
      anchor: 0,
      head: 7
    });
  });

  it("keeps relative cursor positions valid after concurrent edits", async () => {
    const server = await start();
    const room = "cs-relpos";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "hello world");
    await waitForText(bob.ytext, "hello world");

    publish(alice, "Roshan", 6, 11);
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.anchor === 6);

    bob.ytext.insert(0, "XY");
    await waitForText(alice.ytext, "XYhello world");
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.anchor === 8);
    expect(remoteOf(bob, "Roshan")?.selection).toEqual({
      anchor: 8,
      head: 13
    });
  });

  it("removes a collaborator from awareness after disconnect", async () => {
    const server = await start();
    const room = "cs-leave";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    publish(alice, "Roshan", 0, 0);
    publish(bob, "Bob", 0, 0);
    await waitFor(() => remoteNames(bob).includes("Roshan"));

    alice.destroy();
    clients.splice(clients.indexOf(alice), 1);
    await waitFor(() => remoteNames(bob).length === 0);
    expect(remoteNames(bob)).toEqual([]);
  });

  it("restores awareness after a client reconnects with the same document", async () => {
    const server = await start();
    const room = "cs-aw-reconnect";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "hello world");
    await waitForText(bob.ytext, "hello world");
    publish(alice, "Roshan", 2, 2);
    await waitFor(() => remoteNames(bob).includes("Roshan"));

    alice.provider.disconnect();
    await waitFor(() => remoteNames(bob).length === 0);
    await waitFor(() => server.getRoom(room)?.connectionCount === 1);

    alice.provider.connect();
    await waitFor(() => server.getRoom(room)?.connectionCount === 2);
    alice.provider.awareness.setLocalState(null);
    publish(alice, "Roshan", 2, 2);
    await waitFor(() => remoteNames(bob).includes("Roshan"));
    await waitFor(() => remoteOf(bob, "Roshan")?.selection?.head === 2);
    expect(remoteNames(bob)).toEqual(["Roshan"]);
  });

  it("keeps duplicate display names distinct by client id and color", async () => {
    const server = await start();
    const room = "cs-dup";
    const first = track(connectClient(server.url, room));
    const second = track(connectClient(server.url, room));
    const observer = track(connectClient(server.url, room));
    await waitForSync(first.provider);
    await waitForSync(second.provider);
    await waitForSync(observer.provider);

    publish(first, "Bob", 0, 0, "#2563eb");
    publish(second, "Bob", 1, 1, "#d97706");
    await waitFor(
      () => remotes(observer).filter((item) => item.user.name === "Bob").length === 2
    );

    const bobs = remotes(observer).filter((item) => item.user.name === "Bob");
    expect(bobs).toHaveLength(2);
    expect(bobs[0]?.clientId).not.toBe(bobs[1]?.clientId);
    expect(new Set(bobs.map((item) => item.user.color)).size).toBe(2);
  });

  it("isolates awareness between independent sessions", async () => {
    const server = await start();
    const alice = track(connectClient(server.url, "cs-room-a"));
    const bob = track(connectClient(server.url, "cs-room-b"));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    publish(alice, "Roshan", 0, 0);
    publish(bob, "Bob", 0, 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(remoteNames(alice)).toEqual([]);
    expect(remoteNames(bob)).toEqual([]);
  });

  it("does not crash the room when an awareness payload is malformed", async () => {
    const server = await start();
    const room = "cs-bad-aw";
    const attacker = new WebSocket(`${server.url}/${room}`);
    await new Promise<void>((resolve, reject) => {
      attacker.once("open", () => resolve());
      attacker.once("error", reject);
    });
    attacker.send(Buffer.from([1, 4, 255, 255, 255, 255]));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "still-ok");
    await waitFor(() => alice.ytext.toString() === "still-ok");
    attacker.close();
  });

  it("exchanges GUI-style awareness between two live websocket clients", async () => {
    const server = await start();
    const room = "cs-gui-presence";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.ytext.insert(0, "shared.txt");
    await waitForText(bob.ytext, "shared.txt");

    // Constructor publish, then the post-connect republish used by the extension.
    publishGui(alice, "Roshan", 0, 0);
    publishGui(bob, "Bob", 4, 4);
    publishGui(alice, "Roshan", 0, 0);
    publishGui(bob, "Bob", 4, 4);

    await waitFor(() => remoteNames(bob).includes("Roshan"));
    await waitFor(() => remoteNames(alice).includes("Bob"));
    expect(1 + remotes(alice).length).toBe(2);
    expect(1 + remotes(bob).length).toBe(2);
    expect(remoteOf(bob, "Roshan")?.selection).toEqual({ anchor: 0, head: 0 });
    expect(remoteOf(alice, "Bob")?.selection).toEqual({ anchor: 4, head: 4 });

    alice.destroy();
    clients.splice(clients.indexOf(alice), 1);
    await waitFor(() => remotes(bob).length === 0);

    const aliceAgain = track(connectClient(server.url, room));
    await waitForSync(aliceAgain.provider);
    publishGui(aliceAgain, "Roshan", 1, 1);
    await waitFor(() => remoteNames(bob).includes("Roshan"));
    await waitFor(() => remoteNames(aliceAgain).includes("Bob"));
    expect(1 + remotes(bob).length).toBe(2);
  });

  it("cannot republish with setLocalStateField after local state is cleared", async () => {
    const server = await start();
    const room = "cs-null-field";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    publish(alice, "Roshan", 0, 0);
    await waitFor(() => remoteNames(bob).includes("Roshan"));

    alice.provider.awareness.setLocalState(null);
    await waitFor(() => remotes(bob).length === 0);

    alice.provider.awareness.setLocalStateField("user", {
      name: "Roshan",
      color: "#2563eb"
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(alice.provider.awareness.getLocalState()).toBeNull();
    expect(remoteNames(bob)).toEqual([]);

    publishGui(alice, "Roshan", 0, 0);
    await waitFor(() => remoteNames(bob).includes("Roshan"));
  });

  it("ignores awareness payloads that omit a valid user", async () => {
    const server = await start();
    const room = "cs-invalid-user";
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    alice.provider.awareness.setLocalStateField("user", {
      name: "",
      color: "nope"
    });
    alice.provider.awareness.setLocalStateField("cursor", {
      anchor: [1],
      head: [1]
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(remoteNames(bob)).toEqual([]);
    expect(
      parseAwarenessState(
        alice.ydoc.clientID,
        alice.provider.awareness.getLocalState(),
        alice.ydoc
      )
    ).toBeNull();
  });
});

function publish(
  client: TestClient,
  name: string,
  anchor: number,
  head: number,
  color = colorForCollaborator(name, client.provider.awareness.clientID)
): void {
  client.provider.awareness.setLocalStateField("user", { name, color });
  client.provider.awareness.setLocalStateField(
    "cursor",
    encodeCursor(client.ytext, anchor, head)
  );
}

function publishGui(
  client: TestClient,
  name: string,
  anchor: number,
  head: number,
  color = colorForCollaborator(name, client.provider.awareness.clientID)
): void {
  publishLocalAwareness(
    client.provider.awareness,
    name,
    color,
    encodeCursor(client.ytext, anchor, head)
  );
}

function remotes(client: TestClient) {
  return listCollaborators(client.provider.awareness.getStates(), client.ydoc, {
    excludeClientId: client.provider.awareness.clientID
  });
}

function remoteNames(client: TestClient): string[] {
  return remotes(client).map((item) => item.user.name);
}

function remoteOf(client: TestClient, name: string) {
  return remotes(client).find((item) => item.user.name === name);
}
