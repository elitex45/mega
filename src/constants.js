// src/constants.js

// Topic0 hashes (lowercase) for standard transfers
export const T_ERC20_TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const T_ERC1155_SINGLE =
  "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
export const T_ERC1155_BATCH  =
  "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

// quick utils
export const toLower = (s) => (typeof s === "string" ? s.toLowerCase() : s);

// parse last 20 bytes of a topic into an address
export function addrFromTopic(topicHex) {
  if (!topicHex || topicHex.length < 66) return null;
  return "0x" + topicHex.slice(-40);
}

export function u256(hex) {
  if (!hex || hex === "0x") return 0n;
  return BigInt(hex);
}

// decode ERC1155 batch: data = offset(ids) | offset(values) | ... | ids | values
export function decode1155BatchData(dataHex) {
  const hex = (dataHex || "0x").slice(2);
  if (hex.length < 128) return { ids: [], values: [] };

  const word = (i) => "0x" + hex.slice(i * 64, (i + 1) * 64);
  const offIds = Number(u256(word(0)));
  const offVals = Number(u256(word(1)));

  const readArray = (offset) => {
    const base = offset / 32;
    const len = Number(u256(word(base)));
    const arr = [];
    for (let i = 0; i < len; i++) arr.push(u256(word(base + 1 + i)));
    return arr;
  };

  return {
    ids: readArray(offIds).map(String),
    values: readArray(offVals).map(String),
  };
}
