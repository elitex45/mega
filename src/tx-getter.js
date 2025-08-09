// src/tx-getter.js
import fs from "fs";
import path from "path";
import { mkdirp } from "mkdirp";
import pLimit from "p-limit";
import {
  HypersyncClient,
  LogField,
  JoinMode,
  BlockField,
  TransactionField,
} from "@envio-dev/hypersync-client";
import { categorizeTx, computeFeeFields } from "./classifier.js";

// ---------------- Config ----------------

// Hypersync endpoints (adjust if yours differ)
const CHAINS = {
  // mainnets
  ethereum: { chainId: 1, url: "http://eth.hypersync.xyz" },
  polygon:  { chainId: 137, url: "http://polygon.hypersync.xyz" },
//   bsc:      { chainId: 56, url: "http://bsc.hypersync.xyz" },
//   avalanche:{ chainId: 43114, url: "http://avax.hypersync.xyz" },
  arbitrum: { chainId: 42161, url: "http://arbitrum.hypersync.xyz" },
//   optimism: { chainId: 10, url: "http://optimism.hypersync.xyz" },
  base:     { chainId: 8453, url: "http://base.hypersync.xyz" }
};

// Concurrency knobs
const PER_WALLET_CHAIN_CONCURRENCY = 2;
const BATCH_SIZE = 400;

// IO
const OUTPUT_ROOT = path.resolve("output");
const STATE_ROOT  = path.resolve("state");

// Inputs
const wallets = JSON.parse(fs.readFileSync("wallets.json", "utf-8"))
  .map((w) => w.toLowerCase());

// Address tags for DeFi labeling
const addressTags = JSON.parse(fs.readFileSync("src/address-tags-all.json", "utf-8"));

// -------------- Helpers ----------------
function ensureDirs(wallet, chain) {
  mkdirp.sync(path.join(OUTPUT_ROOT, wallet));
  mkdirp.sync(path.join(STATE_ROOT, wallet));
}
function statePath(wallet, chain) {
  return path.join(STATE_ROOT, wallet, `${chain}.state.json`);
}
function outputPath(wallet, chain) {
  return path.join(OUTPUT_ROOT, wallet, `${chain}.jsonl`);
}
function readState(wallet, chain) {
  try { return JSON.parse(fs.readFileSync(statePath(wallet, chain), "utf-8")); }
  catch { return { fromBlock: 0, wrote: 0 }; }
}
function writeState(wallet, chain, obj) {
  fs.writeFileSync(statePath(wallet, chain), JSON.stringify(obj, null, 2));
}
function appendNDJSON(filePath, items) {
    if (!items.length) return;
    const lines = items.map((o) => stringifySafe(o)).join("\n") + "\n";
    fs.appendFileSync(filePath, lines);
  }
  

// --------------- Core ------------------
async function fetchWalletOnChain(wallet, chainName, cfg) {
  ensureDirs(wallet, chainName);
  const outFile = outputPath(wallet, chainName);
  const st = readState(wallet, chainName);
  let fromBlock = st.fromBlock || 0;
  let wrote = st.wrote || 0;

  const client = HypersyncClient.new({ url: cfg.url });

  // EXACT hypersync field selection (only what we need)
  /** We need:
   * - Block: Timestamp (for time), Number (optional but useful)
   * - Tx: Hash, From, To, Value, GasPrice, MaxFeePerGas, EffectiveGasPrice, GasUsed, L1Fee, BlockNumber, TransactionIndex, Status
   * - Logs: Address, Topic0-Topic3, Data, BlockNumber, LogIndex, TransactionHash
   */
  let query = {
    fromBlock,
    transactions: [
      { from: [wallet] },
      { to:   [wallet] },
    ],
    fieldSelection: {
      block: [
        BlockField.Number,
        BlockField.Timestamp
      ],
      transaction: [
        TransactionField.Hash,
        TransactionField.From,
        TransactionField.To,
        TransactionField.Value,
        TransactionField.GasPrice,
        TransactionField.MaxFeePerGas,
        TransactionField.EffectiveGasPrice,
        TransactionField.GasUsed,           // receipt gas used (where available)
        TransactionField.L1Fee,             // L2s only
        TransactionField.BlockNumber,
        TransactionField.TransactionIndex,
        TransactionField.Status,
        TransactionField.Input,
      ],
      log: [
        LogField.Address,
        LogField.Topic0,
        LogField.Topic1,
        LogField.Topic2,
        LogField.Topic3,
        LogField.Data,
        LogField.BlockNumber,
        LogField.LogIndex,
        LogField.TransactionHash
      ],
    },
    // Join logs that belong to matched transactions (fast + simple)
    joinMode: JoinMode.JoinAll,
  };

  console.log(`[${wallet} | ${chainName}] fromBlock=${fromBlock}`);
  const stream = await client.stream(query, {});
  let batch = [];
  const t0 = Date.now();
  const DEBUG_TX_HASH = "0x881babe34f9fdee84ae0a3b5fa413c410e7d7499e1f7082ab1e71f2f8e4f266d".toLowerCase(); // <-- your problem tx


  while (true) {
    const res = await stream.recv();
    if (res === null) {
      console.log(`[${wallet} | ${chainName}] reached chain tip`);
      break;
    }

    const txs = res.data?.transactions || [];
    const logs = res.data?.logs || [];
    const blocks = res.data?.blocks || [];

      // DEBUG: dump logs for target tx
  for (const lg of logs) {
    const th = (lg.transactionHash || lg.TransactionHash || "").toLowerCase();
    if (th === DEBUG_TX_HASH) {
      console.log("RAW LOG for target tx:", JSON.stringify(lg, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v, 2));
    }
  }

    const toDecStr = (v) => {
        if (v === null || v === undefined || v === "") return "";
        if (typeof v === "number") return String(v);
        const s = String(v);
        // hex like 0x1a
        if (s.startsWith("0x") || s.startsWith("0X")) {
          try { return String(BigInt(s)); } catch { return s; }
        }
        // decimal string already
        return s;
      };
      
      const getLog = (lg, k) => lg[k] ?? lg[k[0].toUpperCase() + k.slice(1)];
      
      const buildKey = ({ hash, blockNumber, transactionIndex }) => {
        const h = (hash || "").toLowerCase();
        if (h) return h;
        const bn = toDecStr(blockNumber);
        const ti = toDecStr(transactionIndex);
        return (bn && ti) ? `${bn}:${ti}` : "";
      };
      
      // index logs
      const logsByTx = new Map();
      for (const lg of logs) {
        const key = buildKey({
          hash: getLog(lg, "transactionHash"),
          blockNumber: getLog(lg, "blockNumber"),
          transactionIndex: getLog(lg, "transactionIndex"),
        });
        if (!key) continue;
        if (!logsByTx.has(key)) logsByTx.set(key, []);
        logsByTx.get(key).push(lg);
      }
      
      for (const tx of txs) {
        const key = buildKey({
          hash: tx.hash,
          blockNumber: tx.blockNumber,
          transactionIndex: tx.transactionIndex,
        });
        const txLogs = key ? (logsByTx.get(key) || []) : [];
      
        // pick a timestamp: exact block match if present, else first in batch
        let ts = null;
        if (blocks?.length) {
          const bnTx = toDecStr(tx.blockNumber);
          const match = blocks.find(b => toDecStr(b.number) === bnTx);
          ts = match?.timestamp ?? blocks[0]?.timestamp ?? null;
        }
      
        const classification = categorizeTx(tx, txLogs, addressTags, cfg.chainId);
        const fee = computeFeeFields(tx);
      
        const record = {
          chain: chainName,
          chainId: cfg.chainId,
          blockNumber: tx.blockNumber,
          blockTimestamp: ts,
          tx: {
            hash: tx.hash,
            from: tx.from,
            to: tx.to,
            value: tx.value,
            status: tx.status,
            index: tx.transactionIndex,
          },
          fee,
          labels: classification.labels,
          labelDetails: {
            byCategory: classification.tagMatchesByCategory,
            matches: classification.tagMatches,
          },
          assets: classification.assets,
          transfers: classification.transfers,
          approvals: classification.approvals,
          participants: Array.from(new Set([
            tx.from?.toLowerCase(),
            tx.to?.toLowerCase(),
            ...txLogs.map(l => (getLog(l, "address") || "").toLowerCase())
          ].filter(Boolean))),
        };
      
        batch.push(record);
        if (batch.length >= BATCH_SIZE) {
          appendNDJSON(outFile, batch);
          wrote += batch.length;
          writeState(wallet, chainName, { fromBlock: query.fromBlock, wrote });
          batch = [];
          const dt = ((Date.now() - t0) / 1000).toFixed(1);
          console.log(`[${wallet} | ${chainName}] wrote=${wrote} (elapsed ${dt}s)`);
        }
      }


    if (res.nextBlock) {
      query.fromBlock = res.nextBlock;
    }
  }

  if (batch.length) {
    appendNDJSON(outFile, batch);
    wrote += batch.length;
    writeState(wallet, chainName, { fromBlock: query.fromBlock, wrote });
    batch = [];
  }

  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[${wallet} | ${chainName}] DONE wrote=${wrote} in ${dt}s`);
}

// BigInt-safe JSON stringify
function stringifySafe(obj) {
    return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  }
  

// -------------- Runner -----------------
async function main() {
  await mkdirp(OUTPUT_ROOT);
  await mkdirp(STATE_ROOT);

  const limit = pLimit(PER_WALLET_CHAIN_CONCURRENCY);

  for (const wallet of wallets) {
    const tasks = Object.entries(CHAINS).map(([name, cfg]) =>
      limit(() =>
        fetchWalletOnChain(wallet, name, cfg).catch((e) =>
          console.error(`[${wallet} | ${name}] ERROR`, e?.message || e)
        )
      )
    );
    await Promise.all(tasks);
  }
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
