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
  normHex,
  sameTopic,
  body64,
} from "./constants.js";

/* -------------------- robust field access helpers -------------------- */

// Case-agnostic getter (topic0 vs Topic0; address vs Address; data vs Data)
function g(obj, key) {
  if (!obj) return undefined;
  return obj[key] ?? obj[key[0].toUpperCase() + key.slice(1)];
}

// Read a topic at index i from either topic{i}/Topic{i} or topics[i]/Topics[i]
function getTopic(log, i) {
  const direct = g(log, `topic${i}`);
  if (direct != null) return direct;
  const arr = log.topics ?? log.Topics;
  if (Array.isArray(arr)) return arr[i] ?? null;
  return null;
}

// Read data robustly
function getData(log) {
  return g(log, "data") ?? "0x";
}

// Read address robustly, lowercased
function getAddr(log) {
  return toLower(g(log, "address"));
}

/* -------------------------- TRANSFER PARSER -------------------------- */

export function extractTransfer(rawLog) {
  const address = getAddr(rawLog);
  const topic0  = getTopic(rawLog, 0);
  const topic1  = getTopic(rawLog, 1);
  const topic2  = getTopic(rawLog, 2);
  const topic3  = getTopic(rawLog, 3);
  const dataHex = normHex(getData(rawLog));

  if (!topic0) return null;

  // ERC-20 & ERC-721 share the same Transfer topic0
  if (sameTopic(topic0, T_ERC20_TRANSFER)) {
    const from = addrFromTopic(topic1);
    const to   = addrFromTopic(topic2);

    // Heuristic split:
    // - ERC721: tokenId indexed in topic3 AND data is empty/zero
    const topic3Body = body64(topic3);
    const dataIsEmpty = dataHex === "0x" || body64(dataHex) === "0".repeat(64);
    const topic3LooksSet = !!topic3Body && topic3Body !== "0".repeat(64);

    if (topic3LooksSet && dataIsEmpty) {
      const tokenId = u256("0x" + topic3Body);
      return { kind: "ERC721", token: address, from, to, tokenId: tokenId.toString() };
    }

    // Otherwise treat as ERC20: amount in data
    const amount = u256(dataHex);
    return { kind: "ERC20", token: address, from, to, amount: amount.toString() };
  }

  // ERC-1155 TransferSingle
  if (sameTopic(topic0, T_ERC1155_SINGLE)) {
    const operator = addrFromTopic(topic1);
    const from     = addrFromTopic(topic2);
    const to       = addrFromTopic(topic3);
    const id       = u256((dataHex || "").slice(0, 66) || "0x0");
    const value    = u256("0x" + (dataHex || "").slice(66));
    return {
      kind: "ERC1155_SINGLE",
      token: address,
      operator, from, to,
      id: id.toString(),
      value: value.toString(),
    };
  }

  // ERC-1155 TransferBatch
  if (sameTopic(topic0, T_ERC1155_BATCH)) {
    const operator = addrFromTopic(topic1);
    const from     = addrFromTopic(topic2);
    const to       = addrFromTopic(topic3);
    const { ids, values } = decode1155BatchData(dataHex);
    return { kind: "ERC1155_BATCH", token: address, operator, from, to, ids, values };
  }

  return null;
}

/* --------------------------- APPROVAL PARSER -------------------------- */

export function extractApproval(rawLog) {
  const address = getAddr(rawLog);
  const topic0  = getTopic(rawLog, 0);
  const topic1  = getTopic(rawLog, 1);
  const topic2  = getTopic(rawLog, 2);
  const dataHex = normHex(getData(rawLog));

  if (!topic0) return null;

  // ERC20 & ERC721 Approval(address,address,uint256)
  if (sameTopic(topic0, T_ERC20_APPROVAL) || sameTopic(topic0, T_ERC721_APPROVAL)) {
    const owner   = addrFromTopic(topic1);
    const spender = addrFromTopic(topic2);
    const value   = u256(dataHex);
    return {
      kind: "APPROVAL",
      standard: "ERC20_OR_721",
      token: address,
      owner, spender,
      value: value.toString(),
    };
  }

  // ERC1155 ApprovalForAll(address,address,bool)
  if (sameTopic(topic0, T_ERC1155_APPROVAL_FOR_ALL)) {
    const owner    = addrFromTopic(topic1);
    const operator = addrFromTopic(topic2);
    const approved = u256(dataHex) !== 0n;
    return {
      kind: "APPROVAL_FOR_ALL",
      standard: "ERC1155",
      token: address,
      owner, operator, approved,
    };
  }

  return null;
}

/* ---------------------- approve() selector fallback ------------------- */

export function parseApproveFromInput(tx) {
  const input = normHex(tx.input ?? tx.Input ?? null);
  if (!startsWith(input, SELECTOR_APPROVE)) return null;
  const spender = "0x" + body64(wordAt(input, 0)).slice(-40);
  const amount  = u256(wordAt(input, 1));
  return {
    kind: "APPROVE_CALL",
    token: toLower(tx.to), // approve is called on the token contract
    spender: toLower(spender),
    amount: amount.toString(),
  };
}

/* ------------------------ TX categorization glue ---------------------- */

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

  // Fallback: approve() by selector (in case token didn't emit Approval event)
  const approveCall = parseApproveFromInput(tx);
  if (approveCall) {
    approvals.push(approveCall);
    if (approveCall.token) assets.add(approveCall.token);
    labels.add("APPROVAL");
  }

  // Normalize tag keys → lowercase once per chain
  const rawTags = addressTags?.[String(chainId)] || {};
  const tagBook = {};
  for (const [k, v] of Object.entries(rawTags)) tagBook[k.toLowerCase()] = v;

  // Participants: include sender, receiver, and all log addresses
  const participants = new Set(
    [toLower(tx.from), toLower(tx.to), ...txLogs.map((l) => toLower(g(l, "address")))].filter(Boolean)
  );

  // Collect detailed tag matches for richer labeling
  const tagMatches = [];
  const tagMatchesByCategory = {};
  const seenTagged = new Set();

  for (const addr of participants) {
    const tag = tagBook[addr];
    if (!tag) continue;
    if (tag?.category) labels.add(tag.category);

    if (!seenTagged.has(addr)) {
      seenTagged.add(addr);
      const entry = {
        address: addr,
        protocol: tag.protocol ?? null,
        category: tag.category ?? null,
        role: tag.role ?? null,
      };
      tagMatches.push(entry);
      if (entry.category) {
        if (!tagMatchesByCategory[entry.category]) tagMatchesByCategory[entry.category] = [];
        tagMatchesByCategory[entry.category].push(entry);
      }
    }
  }

  return {
    labels: Array.from(labels),
    assets: Array.from(assets),
    transfers,
    approvals,
    tagMatches,
    tagMatchesByCategory,
  };
}

/* ---------------------------- fee fields ------------------------------ */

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
    feeWei,
  };
}
