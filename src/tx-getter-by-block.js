// src/tx-getter-by-block.js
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
  arbitrum: { chainId: 42161, url: "http://arbitrum.hypersync.xyz" },
  base:     { chainId: 8453, url: "http://base.hypersync.xyz" },
};

// Concurrency knobs
const PER_CHAIN_CONCURRENCY = 2;
const BATCH_SIZE = 400;

// IO
const OUTPUT_ROOT = path.resolve("complete-txs");

// Address tags for DeFi labeling
const addressTags = JSON.parse(fs.readFileSync("src/address-tags-all.json", "utf-8"));

// -------------- Helpers ----------------
function ensureDirs(chain) {
  mkdirp.sync(path.join(OUTPUT_ROOT, chain));
}
function outputPath(chain, fromBlock, toBlock) {
  const fromS = String(fromBlock);
  const toS = toBlock == null ? "tip" : String(toBlock);
  return path.join(OUTPUT_ROOT, chain, `${fromS}-${toS}.jsonl`);
}
function appendNDJSON(filePath, items) {
  if (!items.length) return;
  const lines = items.map((o) => stringifySafe(o)).join("\n") + "\n";
  fs.appendFileSync(filePath, lines);
}

const toDecStr = (v) => {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return String(v);
  const s = String(v);
  if (s.startsWith("0x") || s.startsWith("0X")) {
    try { return String(BigInt(s)); } catch { return s; }
  }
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

function parseArgs() {
  const argv = process.argv.slice(2);
  const args = { chain: null, from: null, to: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chain") args.chain = argv[++i];
    else if (a === "--from") args.from = argv[++i];
    else if (a === "--to") args.to = argv[++i];
  }
  if (!args.from) {
    console.error("Usage: node src/tx-getter-by-block.js [--chain <name>] --from <block> [--to <block>]");
    process.exit(1);
  }
  const parseBlock = (x) => {
    if (x == null) return null;
    const s = String(x);
    if (s.startsWith("0x") || s.startsWith("0X")) return Number(BigInt(s));
    return Number(s);
  };
  const fromBlock = parseBlock(args.from);
  const toBlock = args.to ? parseBlock(args.to) : null;
  if (!Number.isFinite(fromBlock)) {
    console.error("--from must be a number (decimal or 0x-hex)");
    process.exit(1);
  }
  if (toBlock !== null && !Number.isFinite(toBlock)) {
    console.error("--to must be a number (decimal or 0x-hex)");
    process.exit(1);
  }
  return { chain: args.chain, fromBlock, toBlock };
}

// --------------- Core ------------------
async function fetchBlocksOnChain(chainName, cfg, fromBlock, toBlock) {
  ensureDirs(chainName);
  const outFile = outputPath(chainName, fromBlock, toBlock);

  const client = HypersyncClient.new({ url: cfg.url });

  // EXACT hypersync field selection (only what we need)
  // Note: We need some filter for HyperSync to work - using a broad filter
  let query = {
    fromBlock,
    toBlock: toBlock ?? undefined,
    transactions: [{}], // Empty filter object to match all transactions
    fieldSelection: {
      block: [
        BlockField.Number,
        BlockField.Timestamp,
      ],
      transaction: [
        TransactionField.Hash,
        TransactionField.From,
        TransactionField.To,
        TransactionField.Value,
        TransactionField.GasPrice,
        TransactionField.MaxFeePerGas,
        TransactionField.EffectiveGasPrice,
        TransactionField.GasUsed,
        TransactionField.L1Fee,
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
        LogField.TransactionHash,
      ],
    },
    // Join logs to every transaction returned
    joinMode: JoinMode.JoinAll,
  };

  console.log(`[all | ${chainName}] fromBlock=${fromBlock}` + (toBlock ? ` toBlock=${toBlock}` : ""));
  const stream = await client.stream(query, {});
  let batch = [];
  const t0 = Date.now();

  while (true) {
    const res = await stream.recv();
    if (res === null) {
      console.log(`[all | ${chainName}] reached chain tip or end of range`);
      break;
    }

    const txs = res.data?.transactions || [];
    const logs = res.data?.logs || [];
    const blocks = res.data?.blocks || [];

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
      const key = buildKey({ hash: tx.hash, blockNumber: tx.blockNumber, transactionIndex: tx.transactionIndex });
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
        batch = [];
        const dt = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[all | ${chainName}] wrote batch (elapsed ${dt}s)`);
      }
    }

    if (res.nextBlock) {
      query.fromBlock = res.nextBlock;
    }
  }

  if (batch.length) {
    appendNDJSON(outFile, batch);
    batch = [];
  }

  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[all | ${chainName}] DONE in ${dt}s`);
}

// BigInt-safe JSON stringify
function stringifySafe(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

// -------------- Runner -----------------
async function main() {
  await mkdirp(OUTPUT_ROOT);

  const { chain, fromBlock, toBlock } = parseArgs();

  const limit = pLimit(PER_CHAIN_CONCURRENCY);
  const entries = Object.entries(CHAINS).filter(([name]) => !chain || name === chain);
  if (!entries.length) {
    console.error(`No chains matched for --chain ${chain}`);
    process.exit(1);
  }

  const tasks = entries.map(([name, cfg]) =>
    limit(() =>
      fetchBlocksOnChain(name, cfg, fromBlock, toBlock).catch((e) =>
        console.error(`[all | ${name}] ERROR`, e?.message || e)
      )
    )
  );
  await Promise.all(tasks);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});

