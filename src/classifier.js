// src/classifier.js
import {
  T_ERC20_TRANSFER,
  T_ERC1155_SINGLE,
  T_ERC1155_BATCH,
  T_ERC20_APPROVAL,
  T_ERC721_APPROVAL,
  T_ERC1155_APPROVAL_FOR_ALL,
  SELECTOR_APPROVE,
  toLower,
  addrFromTopic,
  u256,
  decode1155BatchData,
  startsWith,
  wordAt,
} from "./constants.js";

// ---------- TRANSFERS (unchanged) ----------
export function extractTransfer(log) {
  const t0 = toLower(log.topic0);
  if (!t0) return null;

  if (t0 === T_ERC20_TRANSFER) {
    const from = addrFromTopic(log.topic1);
    const to   = addrFromTopic(log.topic2);
    if (log.topic3 && (!log.data || log.data === "0x")) {
      const tokenId = u256(log.topic3);
      return { kind: "ERC721", token: toLower(log.address), from, to, tokenId: tokenId.toString() };
    }
    const amount = u256(log.data);
    return { kind: "ERC20", token: toLower(log.address), from, to, amount: amount.toString() };
  }

  if (t0 === T_ERC1155_SINGLE) {
    const operator = addrFromTopic(log.topic1);
    const from     = addrFromTopic(log.topic2);
    const to       = addrFromTopic(log.topic3);
    const id       = u256(log.data.slice(0, 66));
    const value    = u256("0x" + log.data.slice(66));
    return {
      kind: "ERC1155_SINGLE",
      token: toLower(log.address),
      operator, from, to,
      id: id.toString(), value: value.toString()
    };
  }

  if (t0 === T_ERC1155_BATCH) {
    const operator = addrFromTopic(log.topic1);
    const from     = addrFromTopic(log.topic2);
    const to       = addrFromTopic(log.topic3);
    const { ids, values } = decode1155BatchData(log.data);
    return {
      kind: "ERC1155_BATCH",
      token: toLower(log.address),
      operator, from, to,
      ids, values
    };
  }

  return null;
}

// ---------- APPROVALS (new) ----------
export function extractApproval(log) {
  const t0 = toLower(log.topic0);
  if (!t0) return null;

  if (t0 === T_ERC20_APPROVAL || t0 === T_ERC721_APPROVAL) {
    // Approval(address owner, address spender, uint256 valueOrTokenId)
    const owner   = addrFromTopic(log.topic1);
    const spender = addrFromTopic(log.topic2);
    // topic3 absent; amount/tokenId is in data for ERC20; ERC721 uses indexed tokenId (topic3),
    // but many impls still mirror into data as uint256 amount=1; we capture data anyway.
    const value = u256(log.data || "0x0");
    return {
      kind: "APPROVAL",
      standard: "ERC20_OR_721",
      token: toLower(log.address),
      owner, spender,
      value: value.toString()
    };
  }

  if (t0 === T_ERC1155_APPROVAL_FOR_ALL) {
    const owner   = addrFromTopic(log.topic1);
    const operator = addrFromTopic(log.topic2);
    // bool approved in data (right-aligned)
    const approved = u256(log.data || "0x0") !== 0n;
    return {
      kind: "APPROVAL_FOR_ALL",
      standard: "ERC1155",
      token: toLower(log.address),
      owner, operator, approved
    };
  }

  return null;
}

// Heuristic: detect approve(address,uint256) by selector and parse spender/amount
export function parseApproveFromInput(tx) {
  const input = tx.input || tx.Input || null; // depending on casing from client
  if (!startsWith(input, SELECTOR_APPROVE)) return null;

  const spender = "0x" + wordAt(input, 0).slice(-40);
  const amount  = u256(wordAt(input, 1));

  return {
    kind: "APPROVE_CALL",
    token: toLower(tx.to), // approve is called on token contract
    spender: toLower(spender),
    amount: amount.toString()
  };
}

// ---------- LABELING ----------
export function categorizeTx(tx, txLogs, addressTags, chainId) {
  const labels = new Set();
  const assets = new Set();
  const transfers = [];
  const approvals = [];

  // ETH/native transfer?
  if (tx.value && tx.value !== "0x0" && tx.value !== 0 && tx.value !== "0") {
    labels.add("ETH_TRANSFER");
  }

  // Transfers + Approvals from logs
  for (const lg of txLogs) {
    const t = extractTransfer(lg);
    if (t) {
      transfers.push(t);
      assets.add(t.token);
      if (t.kind === "ERC20") labels.add("ERC20_TRANSFER");
      if (t.kind === "ERC721" || t.kind.startsWith("ERC1155")) labels.add("NFT_TRANSFER");
      continue;
    }

    const a = extractApproval(lg);
    if (a) {
      approvals.push(a);
      assets.add(a.token);
      labels.add("APPROVAL");
      continue;
    }
  }

  // Fallback: approve selector in calldata (when token didn't emit Approval event)
  const approveCall = parseApproveFromInput(tx);
  if (approveCall) {
    approvals.push(approveCall);
    if (approveCall.token) assets.add(approveCall.token);
    labels.add("APPROVAL");
  }

  // DeFi categories by address-tag hits (normalize keys)
  const rawTags = addressTags?.[String(chainId)] || {};
  const tagBook = {};
  for (const [k, v] of Object.entries(rawTags)) {
    tagBook[k.toLowerCase()] = v;
  }

  const participants = new Set([
    toLower(tx.to),
    ...txLogs.map((l) => toLower(l.address)),
  ].filter(Boolean));

  for (const addr of participants) {
    const tag = tagBook[addr];
    if (tag?.category) labels.add(tag.category);
  }

  return {
    labels: Array.from(labels),
    assets: Array.from(assets),
    transfers,
    approvals
  };
}


// Fees unchanged
export function computeFeeFields(tx) {
  const gasUsed = tx.gasUsed ?? tx.receiptGasUsed ?? null;
  const effGasPrice = tx.effectiveGasPrice ?? null;

  let feeWei = null;
  if (gasUsed && effGasPrice) {
    try { feeWei = (BigInt(gasUsed) * BigInt(effGasPrice)).toString(); } catch {}
  }
  const l1Fee = tx.l1Fee ?? null;

  return {
    gasPrice: tx.gasPrice ?? tx.maxFeePerGas ?? null,
    effectiveGasPrice: effGasPrice ?? null,
    gasUsed: gasUsed ?? null,
    l1Fee,
    feeWei
  };
}
