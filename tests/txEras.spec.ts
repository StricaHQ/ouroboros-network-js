import { describe, it, expect } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { once, type EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { decodeAnnotated } from "@stricahq/cbors";
import localTxMonitorResponse from "../src/parser/localTxMonitor";
import * as lib from "../src/index";
import {
  OuroborosClient,
  BLOCK_ERA_CONWAY,
  BLOCK_ERA_DIJKSTRA,
  TX_ERA_CONWAY,
  TX_ERA_DIJKSTRA,
} from "../src/index";

const fromHex = (hex: string) => decodeAnnotated(Buffer.from(hex, "hex"));

// The transactions of ouroboros-consensus's golden GenTx_Conway and GenTx_Dijkstra
// (golden/cardano/QueryVersion3/CardanoNodeToClientVersion19), each `[era, #6.24(tx)]` there,
// put in MsgReplyNextTx [6, [era, #6.24(bytes)]] = 82 06 82 <era> d8 18 <length> <tx>.
const TX_CONWAY = "84a300d901028001800200a0f5f6";
const TX_DIJKSTRA = "83a300d901028001800200a0f6";
const NEXT_TX_CONWAY = `82068206d8184e${TX_CONWAY}`;
const NEXT_TX_DIJKSTRA = `82068207d8184d${TX_DIJKSTRA}`;

describe("era constants", () => {
  it("match the hard fork encodings", () => {
    // block envelope tags, `encodeDiskHfcBlock` in ouroboros-consensus Cardano/Node.hs
    expect(BLOCK_ERA_CONWAY).toBe(7);
    expect(BLOCK_ERA_DIJKSTRA).toBe(8);
    // transaction era indexes, Byron 0 to Conway 6, then Dijkstra 7
    expect(TX_ERA_CONWAY).toBe(6);
    expect(TX_ERA_DIJKSTRA).toBe(7);
  });

  it("cover every era", () => {
    // block tags: Byron boundary 0, Byron 1, then one per era (encodeDiskHfcBlock)
    expect([
      lib.BLOCK_ERA_BYRON_EBB,
      lib.BLOCK_ERA_BYRON,
      lib.BLOCK_ERA_SHELLEY,
      lib.BLOCK_ERA_ALLEGRA,
      lib.BLOCK_ERA_MARY,
      lib.BLOCK_ERA_ALONZO,
      lib.BLOCK_ERA_BABBAGE,
      lib.BLOCK_ERA_CONWAY,
      lib.BLOCK_ERA_DIJKSTRA,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // hard fork era indexes, Byron 0 onward
    expect([
      lib.TX_ERA_BYRON,
      lib.TX_ERA_SHELLEY,
      lib.TX_ERA_ALLEGRA,
      lib.TX_ERA_MARY,
      lib.TX_ERA_ALONZO,
      lib.TX_ERA_BABBAGE,
      lib.TX_ERA_CONWAY,
      lib.TX_ERA_DIJKSTRA,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("local tx monitor returns the era with the transaction", () => {
  it("a Conway era transaction", () => {
    const res = localTxMonitorResponse(fromHex(NEXT_TX_CONWAY));
    expect(res.era).toBe(6);
    expect(Buffer.isBuffer(res.nextTx)).toBe(true);
    expect(res.nextTx?.toString("hex")).toBe(TX_CONWAY);
  });

  it("a Dijkstra era transaction", () => {
    const res = localTxMonitorResponse(fromHex(NEXT_TX_DIJKSTRA));
    expect(res.era).toBe(7);
    expect(res.nextTx?.toString("hex")).toBe(TX_DIJKSTRA);
  });

  it("no era once the snapshot is exhausted", () => {
    expect(localTxMonitorResponse(fromHex("8106"))).toEqual({ nextTx: null });
  });

  it("rejects a transaction whose era is not a number", () => {
    expect(() => localTxMonitorResponse(fromHex(`820682f6d8184d${TX_DIJKSTRA}`))).toThrow(
      /Invalid transaction era/
    );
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

// `payload` cut into node to client segments of `size` bytes at most
const segments = (protocol: number, payload: Buffer, size: number) => {
  const out: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += size) {
    out.push(segment(protocol, payload.subarray(offset, offset + size)));
  }
  return out;
};

// node 11.2.1's acceptance of version 23, recorded on DijkstraNet: [1, 32791, [6, false]]
const ACCEPT_23 = Buffer.from("83011980178206f4", "hex");

const fakeNode = (replies: Buffer[][]) => {
  const received: Array<[number, string]> = [];
  const server = createServer((conn: Socket) => {
    let pending = Buffer.alloc(0);
    conn.on("data", (data) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 8 && pending.length >= 8 + pending.readUInt16BE(6)) {
        const length = pending.readUInt16BE(6);
        received.push([pending.readUInt16BE(4), pending.subarray(8, 8 + length).toString("hex")]);
        pending = pending.subarray(8 + length);
        replies[received.length - 1]?.forEach((reply) => conn.write(reply));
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

const next = <T>(emitter: EventEmitter<any>, event: string) =>
  once(emitter, event).then(([value]) => value as T);

const connected = async (replies: Buffer[][]) => {
  const node = fakeNode([[segment(0, ACCEPT_23)], ...replies]);
  const port = await listen(node.server);
  const client = new OuroborosClient({ protocolId: [32791], protocolMagic: 6 });
  const up = once(client, "connect");
  client.connect(port, "127.0.0.1");
  await up;
  const close = async () => {
    const down = once(client, "disconnect");
    client.disconnect();
    await down;
    await new Promise<void>((resolve) => node.server.close(() => resolve()));
  };
  return { client, received: node.received, close };
};

describe("OuroborosClient over a scripted node", () => {
  it("hands over a Dijkstra era mempool transaction with its era", async () => {
    const { client, received, close } = await connected([
      [segment(9, Buffer.from("8202192710", "hex"))], // [2, 10000]
      [segment(9, Buffer.from(NEXT_TX_DIJKSTRA, "hex"))],
      [segment(9, Buffer.from("8106", "hex"))],
    ]);
    const monitor = client.LocalTxMonitor;

    let reply = next<any>(monitor, "data");
    monitor.acquireSnapshot();
    expect(await reply).toEqual({ acquired: 10000 });
    reply = next(monitor, "data");
    monitor.requestNextTx();
    const tx = await reply;
    expect(tx.era).toBe(TX_ERA_DIJKSTRA);
    expect(tx.nextTx.toString("hex")).toBe(TX_DIJKSTRA);
    reply = next(monitor, "data");
    monitor.requestNextTx();
    expect(await reply).toEqual({ nextTx: null });

    await close();
    expect(received).toEqual([
      [0, "8200a11980178206f4"],
      [9, "8101"],
      [9, "8105"],
      [9, "8105"],
    ]);
  });

  it("reassembles a chain sync message of several megabytes from mux segments", async () => {
    // a 5 MiB block, as a Leios certifying block may be, written out by hand:
    // [2, #6.24(bytes), [[1000, hash], 42]] = 83 02 d8 18 5a <u32 length> <block> 82 82 19 03e8 58 20 <hash> 18 2a
    const block = randomBytes(5 * 1024 * 1024);
    block[0] = 0x82; // the envelope a Dijkstra block arrives in: [8, block]
    block[1] = 0x08;
    const hash = Buffer.alloc(32, 0xab);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(block.length, 0);
    const rollForward = Buffer.concat([
      Buffer.from("8302d8185a", "hex"),
      length,
      block,
      Buffer.from("82821903e85820", "hex"),
      hash,
      Buffer.from("182a", "hex"),
    ]);
    const parts = segments(5, rollForward, 12288);
    expect(parts.length).toBeGreaterThan(400);

    const { client, close } = await connected([parts]);
    const chainSync = client.NodeToClientChainSync;
    const reply = next<any>(chainSync, "data");
    chainSync.requestNext();
    const forward = (await reply).rollForward;
    expect(forward.block.length).toBe(block.length);
    expect(forward.block.equals(block)).toBe(true);
    expect(forward.block[1]).toBe(BLOCK_ERA_DIJKSTRA);
    expect(forward.tip).toEqual({ slot: 1000, hash: hash.toString("hex") });
    expect(chainSync.state).toBe("StIdle");
    await close();
  });
});
