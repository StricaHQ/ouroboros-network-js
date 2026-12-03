// mux segment (SDU) header: 4 byte timestamp, 2 byte mini protocol id, 2 byte payload length
const HEADER_LENGTH = 8;

// the mux timestamp: the low 32 bits of a monotonic microsecond clock
const timestamp = () => Number((process.hrtime.bigint() / 1000n) & 0xffffffffn);

export const createProtocolPacket = function (payload: Uint8Array, PROTOCOL_ID: Buffer) {
  const packet = Buffer.allocUnsafe(HEADER_LENGTH + payload.length);
  packet.writeUInt32BE(timestamp(), 0);
  packet.writeUInt16BE(PROTOCOL_ID.readUInt16BE(0), 4);
  packet.writeUInt16BE(payload.length, 6);
  packet.set(payload, HEADER_LENGTH);
  return packet;
};

/**
 * The versions a proposal offers, ascending: the node's decoder fails a
 * proposal whose versions are not strictly ascending. The proposal's `Map`
 * keeps a repeated version once.
 */
export const proposedVersions = (version: number | readonly number[]): number[] => {
  const versions = typeof version === "number" ? [version] : [...version];
  if (versions.length === 0) {
    throw new Error("protocolId: an empty list proposes no version");
  }
  return versions.sort((a, b) => a - b);
};

/**
 * `MsgProposeVersions` offering one node to client version or several:
 * `[0, {version: [networkMagic, query], ...}]`, never querying.
 */
export const versionProposal = (version: number | readonly number[], networkMagic: number) => [
  0,
  new Map(proposedVersions(version).map((v) => [v, [networkMagic, false]])),
];
