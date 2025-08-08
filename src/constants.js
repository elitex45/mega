// src/constants.js

// Topic0 hashes (lowercase) for standard transfers
export const T_ERC20_TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const T_ERC1155_SINGLE =
  "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
export const T_ERC1155_BATCH  =
  "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

  // --- add these topic0 constants ---
export const T_ERC20_APPROVAL =
"0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"; // Approval(address,address,uint256)
export const T_ERC721_APPROVAL =
T_ERC20_APPROVAL; // same signature
export const T_ERC1155_APPROVAL_FOR_ALL =
"0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31"; // ApprovalForAll(address,address,bool)

// --- simple hex helpers for calldata parsing ---
export const startsWith = (hex, prefix) =>
typeof hex === "string" && hex.toLowerCase().startsWith(prefix.toLowerCase());

// approve(address,uint256) selector
export const SELECTOR_APPROVE = "0x095ea7b3";

// parse 32-byte word at index (0-based after selector)
export function wordAt(inputHex, i) {
const hex = (inputHex || "0x").slice(2);
const start = 8 /*selector*/ + i * 64;
return "0x" + hex.slice(start, start + 64);
}


// quick utils
export const toLower = (s) => (typeof s === "string" ? s.toLowerCase() : s);

// NEW: robust address extraction from topic (last 20 bytes of 32-byte topic)
export function addrFromTopic(topic) {
  const b = body64(topic);               // 64 nybbles
  if (!b) return null;
  const last40 = b.slice(-40);           // last 20 bytes
  return "0x" + last40;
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

// Normalize any hex-ish input: ensure string, lowercase, ensure 0x prefix.
export function normHex(x) {
  if (x == null) return null;
  let s = String(x);
  if (!s.startsWith("0x") && !s.startsWith("0X")) s = "0x" + s;
  return s.toLowerCase();
}

// Return the 64-nybble body (strip 0x, left-pad to 64 if needed)
export function body64(x) {
  const s = normHex(x);
  if (!s) return null;
  const raw = s.slice(2);              // drop 0x
  if (raw.length >= 64) return raw.slice(-64);
  return raw.padStart(64, "0");
}

// Topic equality that ignores 0x and casing (compares last 32 bytes)
export function sameTopic(a, b) {
  const A = body64(a);
  const B = body64(b);
  return A !== null && B !== null && A === B;
}
