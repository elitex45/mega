// src/classifier.js
import {
    T_ERC20_TRANSFER,
    T_ERC1155_SINGLE,
    T_ERC1155_BATCH,
    toLower,
    addrFromTopic,
    u256,
    decode1155BatchData,
  } from "./constants.js";
  
  // Extract transfer info from a single log (returns a normalized object or null)
  export function extractTransfer(log) {
    const t0 = toLower(log.topic0);
    if (!t0) return null;
  
    if (t0 === T_ERC20_TRANSFER) {
      const from = addrFromTopic(log.topic1);
      const to   = addrFromTopic(log.topic2);
  
      // ERC-721 path: tokenId in topic3 and empty data
      if (log.topic3 && (!log.data || log.data === "0x")) {
        const tokenId = u256(log.topic3);
        return {
          kind: "ERC721",
          token: toLower(log.address),
          from, to,
          tokenId: tokenId.toString()
        };
      }
  
      // ERC-20 path: amount in data
      const amount = u256(log.data);
      return {
        kind: "ERC20",
        token: toLower(log.address),
        from, to,
        amount: amount.toString()
      };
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
  
  // Build labels & assets for a tx using transfers + address-tags
  export function categorizeTx(tx, logs, addressTags, chainId) {
    const labels = new Set();
    const assets = new Set();
    const transfers = [];
  
    // ETH/native transfer?
    if (tx.value && tx.value !== "0x0" && tx.value !== 0 && tx.value !== "0") {
      labels.add("ETH_TRANSFER");
    }
  
    for (const lg of logs) {
      const t = extractTransfer(lg);
      if (!t) continue;
      transfers.push(t);
      assets.add(t.token);
      if (t.kind === "ERC20") labels.add("ERC20_TRANSFER");
      if (t.kind === "ERC721" || t.kind.startsWith("ERC1155")) labels.add("NFT_TRANSFER");
    }
  
    // DeFi categories by address-tag hits
    const tagBook = addressTags?.[String(chainId)] || {};
    const participants = new Set([
      toLower(tx.to),
      ...logs.map((l) => toLower(l.address)),
    ].filter(Boolean));
  
    for (const addr of participants) {
      const tag = tagBook[addr];
      if (tag?.category) labels.add(tag.category);
    }
  
    return {
      labels: Array.from(labels),
      assets: Array.from(assets),
      transfers
    };
  }
  
  // Compute gas/fee fields in a normalized way
  export function computeFeeFields(tx) {
    // prefer EffectiveGasPrice * GasUsed when available (post-1559 & L2 receipts)
    const gasUsed = tx.gasUsed ?? tx.receiptGasUsed ?? null;
    const effGasPrice = tx.effectiveGasPrice ?? null;
  
    let feeWei = null;
    if (gasUsed && effGasPrice) {
      try {
        feeWei = (BigInt(gasUsed) * BigInt(effGasPrice)).toString();
      } catch {
        feeWei = null;
      }
    }
  
    // On L2s, L1 data fee fields may exist
    const l1Fee = tx.l1Fee ?? null;
  
    return {
      gasPrice: tx.gasPrice ?? tx.maxFeePerGas ?? null,
      effectiveGasPrice: effGasPrice ?? null,
      gasUsed: gasUsed ?? null,
      l1Fee,
      feeWei
    };
  }
  