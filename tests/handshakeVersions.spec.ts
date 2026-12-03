import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { createServer, type Server, type Socket } from "node:net";
import { once } from "node:events";
import type { Transport } from "../src/protocols/MiniProtocol";
import Handshake from "../src/protocols/Handshake";
import { OuroborosClient, HandshakeRefusedError } from "../src/index";

// Proposals written out by hand from the handshake CDDL: [0, {version => [magic, query]}],
// keys strictly ascending (ouroboros-network `decodeVersions` fails "unordered version" otherwise).
// 0x198017 = 32791 (version 23 | 0x8000), 0x198018 = 32792 (24), 0x198012 = 32786 (18), 0x8206f4 = [6, false].
const PROPOSE_23 = "8200a11980178206f4";
const PROPOSE_23_24 = "8200a21980178206f41980188206f4";
const PROPOSE_18 = "8200a11980128206f4";
const PROPOSE_23_MAGIC_1 = "8200a11980178201f4";
// mainnet magic 764824073 = 0x1a2d964a09; 0x198010 = 32784 (16)
const PROPOSE_16_23_MAINNET = "8200a2198010821a2d964a09f4198017821a2d964a09f4";

// Replies recorded from cardano-node 11.2.1 on DijkstraNet (magic 6), 2026-12-03, to the
// proposals above sent over a raw socket with no library code.
const NODE_ACCEPT_23 = "83011980178206f4"; // to PROPOSE_23 and to PROPOSE_23_24
const NODE_MISMATCH = "8202820081198017"; // to PROPOSE_18: [2, [0, [32791]]]
const NODE_REFUSED_MAGIC =
  "8202830219801778a776657273696f6e2064617461206d69736d617463683a204e6f6465546f436c69656e7456657273696f6e44617461207b6e6574776f726b4d61676963203d204e6574776f726b4d6167696320362c207175657279203d2046616c73657d202f3d204e6f6465546f436c69656e7456657273696f6e44617461207b6e6574776f726b4d61676963203d204e6574776f726b4d6167696320312c207175657279203d2046616c73657d"; // to PROPOSE_23_MAGIC_1
const REFUSED_DETAIL =
  "version data mismatch: NodeToClientVersionData {networkMagic = NetworkMagic 6, query = False} /= NodeToClientVersionData {networkMagic = NetworkMagic 1, query = False}";

const fakeLink = () => {
  const written: Buffer[] = [];
  const transport: Transport = {
    ready: true,
    write: (packet) => {
      written.push(packet);
    },
    abort: () => {},
  };
  const incoming = new Readable({ read() {} });
  return {
    transport,
    incoming,
    sent: () => written.map((packet) => packet.subarray(8).toString("hex")),
    replyHex: (hex: string) => incoming.push(Buffer.from(hex, "hex")),
  };
};

const flushed = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("Handshake proposing a list of versions", () => {
  it("proposes every listed version with the same version data", async () => {
    const link = fakeLink();
    const handshake = new Handshake(link.transport, link.incoming);
    handshake.proposeVersions([32791, 32792], 6);
    await flushed();
    expect(link.sent()).toEqual([PROPOSE_23_24]);
  });

  it("writes the versions ascending and once each, whatever order the list has", async () => {
    const reversed = fakeLink();
    new Handshake(reversed.transport, reversed.incoming).proposeVersions([32792, 32791], 6);
    const repeated = fakeLink();
    new Handshake(repeated.transport, repeated.incoming).proposeVersions([32791, 32791], 6);
    const mainnet = fakeLink();
    new Handshake(mainnet.transport, mainnet.incoming).proposeVersions([32791, 32784], 764824073);
    await flushed();
    expect(reversed.sent()).toEqual([PROPOSE_23_24]);
    expect(repeated.sent()).toEqual([PROPOSE_23]);
    expect(mainnet.sent()).toEqual([PROPOSE_16_23_MAINNET]);
  });

  it("a list of one is the same proposal as the single number", async () => {
    const list = fakeLink();
    new Handshake(list.transport, list.incoming).proposeVersions([32791], 6);
    const single = fakeLink();
    new Handshake(single.transport, single.incoming).proposeVersions(32791, 6);
    await flushed();
    expect(list.sent()).toEqual([PROPOSE_23]);
    expect(single.sent()).toEqual([PROPOSE_23]);
  });

  it("refuses an empty list before anything is sent", async () => {
    const link = fakeLink();
    const handshake = new Handshake(link.transport, link.incoming);
    expect(() => handshake.proposeVersions([], 6)).toThrow(
      "protocolId: an empty list proposes no version"
    );
    expect(handshake.state).toBe("StPropose");
    await flushed();
    expect(link.sent()).toEqual([]);
  });

  it("reads node 11.2.1's acceptance of version 23", async () => {
    const link = fakeLink();
    const handshake = new Handshake(link.transport, link.incoming);
    handshake.proposeVersions([32791, 32792], 6);
    const reply = once(handshake, "data");
    link.replyHex(NODE_ACCEPT_23);
    expect((await reply)[0]).toEqual({ accepted: { version: 32791, versionData: [6, false] } });
  });
});

// a node to client mux segment as the node sends it: the M bit marks the responder side
const segment = (protocol: number, payload: Buffer) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(1234, 0);
  header.writeUInt16BE(protocol | 0x8000, 4);
  header.writeUInt16BE(payload.length, 6);
  return Buffer.concat([header, payload]);
};

// answers the first segment it receives with `replyHex` on mini protocol 0
const fakeNode = (replyHex: string) => {
  const received: string[] = [];
  const server = createServer((conn: Socket) => {
    let pending = Buffer.alloc(0);
    conn.on("data", (data) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 8 && pending.length >= 8 + pending.readUInt16BE(6)) {
        const length = pending.readUInt16BE(6);
        received.push(pending.subarray(8, 8 + length).toString("hex"));
        pending = pending.subarray(8 + length);
        if (received.length === 1) conn.write(segment(0, Buffer.from(replyHex, "hex")));
      }
    });
    conn.on("end", () => conn.end());
  });
  return { server, received };
};

const listen = (server: Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe("OuroborosClient with a version list", () => {
  it("proposes the list and reports the version the node accepted", async () => {
    const { server, received } = fakeNode(NODE_ACCEPT_23);
    const port = await listen(server);

    const client = new OuroborosClient({ protocolId: [32791, 32792], protocolMagic: 6 });
    expect(client.acceptedVersion).toBeUndefined();
    let atConnect: number | undefined;
    client.on("connect", () => (atConnect = client.acceptedVersion));
    const connected = once(client, "connect");
    client.connect(port, "127.0.0.1");
    expect(client.acceptedVersion).toBeUndefined();
    await connected;

    expect(atConnect).toBe(32791);
    expect(client.acceptedVersion).toBe(32791);
    expect(received).toEqual([PROPOSE_23_24]);

    const disconnected = once(client, "disconnect");
    client.disconnect();
    await disconnected;
    await stop(server);
  });

  it("reports the accepted version for a single protocolId too", async () => {
    const { server, received } = fakeNode(NODE_ACCEPT_23);
    const port = await listen(server);

    const client = new OuroborosClient({ protocolId: 32791, protocolMagic: 6 });
    const connected = once(client, "connect");
    client.connect(port, "127.0.0.1");
    await connected;
    expect(client.acceptedVersion).toBe(32791);
    expect(received).toEqual([PROPOSE_23]);

    const disconnected = once(client, "disconnect");
    client.disconnect();
    await disconnected;
    await stop(server);
  });

  it("surfaces node 11.2.1's refusal of version 18 with the versions it supports", async () => {
    const { server, received } = fakeNode(NODE_MISMATCH);
    const port = await listen(server);

    const client = new OuroborosClient({ protocolId: [32786], protocolMagic: 6 });
    const failure = once(client, "error");
    const disconnected = new Promise<void>((resolve) => client.once("disconnect", resolve));
    client.connect(port, "127.0.0.1");
    const [error] = await failure;
    expect(error).toBeInstanceOf(HandshakeRefusedError);
    expect(error).toMatchObject({ reason: "VersionMismatch", versions: [32791] });
    expect(error.message).toBe("handshake refused: version mismatch, the node supports 32791");
    await disconnected;
    expect(client.acceptedVersion).toBeUndefined();
    expect(received).toEqual([PROPOSE_18]);
    await stop(server);
  });

  it("surfaces node 11.2.1's reason when it refuses the version data", async () => {
    const { server, received } = fakeNode(NODE_REFUSED_MAGIC);
    const port = await listen(server);

    const client = new OuroborosClient({ protocolId: [32791], protocolMagic: 1 });
    const failure = once(client, "error");
    const disconnected = new Promise<void>((resolve) => client.once("disconnect", resolve));
    client.connect(port, "127.0.0.1");
    const [error] = await failure;
    expect(error).toBeInstanceOf(HandshakeRefusedError);
    expect(error).toMatchObject({ reason: "Refused", version: 32791, detail: REFUSED_DETAIL });
    expect(error.message).toBe(
      `handshake refused: the node refused version 32791: ${REFUSED_DETAIL}`
    );
    await disconnected;
    expect(client.acceptedVersion).toBeUndefined();
    expect(received).toEqual([PROPOSE_23_MAGIC_1]);
    await stop(server);
  });

  it("refuses an empty protocolId list when it is built", () => {
    expect(() => new OuroborosClient({ protocolId: [], protocolMagic: 6 })).toThrow(
      "protocolId: an empty list proposes no version"
    );
  });
});
