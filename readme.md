# tx-labeler

Stream per-wallet activity from HyperSync, extract **token transfers & approvals** without ABIs, and label transactions (DEX/Lending/Bridge/CEX/etc.) using a small **address→category** map. Outputs compact **NDJSON** records per wallet & chain—perfect for model training.

---

## ✨ What you get

* **Fast**: streams directly from HyperSync across major chains.
* **ABI-free decoding** of common on-chain actions:

  * ERC-20 / ERC-721 / ERC-1155 **Transfer** events
  * ERC-20 / ERC-721 **Approval**
  * ERC-1155 **ApprovalForAll**
  * Heuristic **approve(address,uint256)** (via 4-byte selector)
* **Labels** per tx: `ETH_TRANSFER`, `ERC20_TRANSFER`, `NFT_TRANSFER`, plus protocol classes (`DEX`, `LENDING`, `BRIDGE`, `CEX`, …) via `address-tags.json`.
* **Resumable**: saves progress per wallet/chain (`state/…`).
* **NDJSON** output per wallet/chain (`output/<wallet>/<chain>.jsonl`).

---

## 📦 Project layout

```
tx-labeler/
├─ package.json
├─ wallets.json                     # input wallet list (array of addresses)
├─ output/                          # NDJSON results per wallet/chain
├─ state/                           # fromBlock, counters for resume
└─ src/
   ├─ tx-getter.js                  # main streamer
   ├─ classifier.js                 # transfer/approval extraction + labeling
   ├─ constants.js                  # topics, selectors, hex helpers
   └─ address-tags.json             # address → {protocol, category, role} (per chainId)
```

---

## 🚀 Quick start

1. **Install**

```bash
npm i
```

(If you created this repo yourself, run `npm init -y` then `npm i @envio-dev/hypersync-client mkdirp p-limit` and set `"type": "module"` in `package.json`.)

2. **Add wallets**

Edit `wallets.json`:

```json
[
  "0x0000000000000000000000000000000000000000",
  "0x1111111111111111111111111111111111111111"
]
```

3. **Seed protocol tags (optional but recommended)**

Edit `src/address-tags.json`. Keys are **chainId** → `{ address(lower/any case): { protocol, category, role } }`.

```json
{
  "42161": {
    "0xe592427a0aece92de3edee1f18e0157c05861564": { "protocol": "UniswapV3", "category": "DEX", "role": "Router" },
    "0xf92402bb795fd7cd08fb83839689db79099c8c9c": { "protocol": "Binance",   "category": "CEX", "role": "Cex" }
  }
}
```

> Mixed casing is fine; the app normalizes keys to lowercase at runtime.

4. **Run**

```bash
npm run run
```

You’ll see progress logs like:

```
[0xabc... | arbitrum] fromBlock=0
[0xabc... | arbitrum] wrote=400 (elapsed 2.1s)
...
```

Results land in `output/<wallet>/<chain>.jsonl`.

---

## 🧠 What gets labeled & how

### Features per transaction (one NDJSON object/line)

* `chain`, `chainId`, `blockNumber`, `blockTimestamp`
* `tx.{hash, from, to, value, status, index}`
* `fee.{gasPrice, effectiveGasPrice, gasUsed, l1Fee, feeWei}`
* `labels`:

  * intrinsic: `ETH_TRANSFER`, `ERC20_TRANSFER`, `NFT_TRANSFER`, `APPROVAL`
  * protocol: `DEX`, `LENDING`, `BRIDGE`, `CEX`, `PERPS`, `STAKING`, …
* `assets`: set of token contract addresses seen in this tx
* `transfers`: parsed movements

  * ERC-20: `{kind:"ERC20", token, from, to, amount}`
  * ERC-721: `{kind:"ERC721", token, from, to, tokenId}`
  * ERC-1155 single/batch: `{kind:"ERC1155_*", token, operator, from, to, id/value or ids/values}`
* `approvals`:

  * `{kind:"APPROVAL", standard:"ERC20_OR_721", token, owner, spender, value}`
  * `{kind:"APPROVAL_FOR_ALL", standard:"ERC1155", token, owner, operator, approved}`
  * `{kind:"APPROVE_CALL", token, spender, amount}` (selector-only fallback)
* `participants`: `{tx.from, tx.to, ...log.addresses}` (deduped)

### How detection works (no ABIs)

* **Transfers**: match `topic0` (or `topics[0]`) to the canonical hashes:

  * ERC-20/721 `Transfer(address,address,uint256)`
  * ERC-1155 `TransferSingle` / `TransferBatch`
  * Split ERC-20 vs ERC-721 by whether `topic3` is set and `data` is empty.
* **Approvals**: match `Approval` / `ApprovalForAll` topics; parse owners/spenders.
* **approve()**: detect selector `0x095ea7b3` and parse spender/amount from calldata.
* **Protocol labels**: if any participant matches `address-tags.json` → add its `category`.

---

## ⚙️ Config & tuning

### Chains

Edit in `src/tx-getter.js`:

```js
const CHAINS = {
  ethereum: { chainId: 1,     url: "http://eth.hypersync.xyz" },
  arbitrum: { chainId: 42161, url: "http://arbitrum.hypersync.xyz" },
  // add/remove as needed
};
```

### Concurrency & batching

```js
const PER_WALLET_CHAIN_CONCURRENCY = 2;  // chains processed in parallel per wallet
const BATCH_SIZE = 400;                  // records flushed per write
```

### Resuming

State files live under `state/<wallet>/<chain>.state.json`:

```json
{ "fromBlock": 12345678, "wrote": 800 }
```

Delete a state file to re-scan a chain for that wallet from genesis.

---

## 🗂️ Output format examples

**ERC-20 transfer + DEX label:**

```json
{
  "chain": "arbitrum",
  "chainId": 42161,
  "blockNumber": "0x60f7ab",
  "blockTimestamp": "0x64...",
  "tx": { "hash":"0x...", "from":"0x...", "to":"0xrouter...", "value":"0x0", "status":1, "index":"0x4" },
  "fee": { "gasPrice":"0x...", "effectiveGasPrice":"0x...", "gasUsed":"0x...", "l1Fee":null, "feeWei":"1234567890" },
  "labels": ["DEX","ERC20_TRANSFER"],
  "assets": ["0xtoken..."],
  "transfers": [
    {"kind":"ERC20","token":"0xtoken...","from":"0xuser...","to":"0xpool...","amount":"1000000000000000000"}
  ],
  "approvals": [],
  "participants": ["0xrouter...","0xpool...","0xtoken..."]
}
```

**Approval:**

```json
{
  "labels": ["APPROVAL"],
  "approvals": [
    {"kind":"APPROVAL","standard":"ERC20_OR_721","token":"0xusdc...","owner":"0xuser...","spender":"0xprotocol...","value":"115792089..."}
  ]
}
```

---

## 🧪 Troubleshooting

* **“No transfers showing up”**

  * Ensure you’re using the latest `classifier.js` (supports `topics[]` and case-insensitive keys).
  * We group logs to tx via `transactionHash` *or* `(blockNumber, transactionIndex)`; if you edited that, restore the robust join.
* **“BigInt serialize error”**

  * We serialize with a BigInt-safe replacer. If you added custom `JSON.stringify`, use the provided `stringifySafe` approach in `tx-getter.js`.
* **“Not seeing protocol labels”**

  * Confirm the address is in `src/address-tags.json` **under the correct chainId**.
  * We match against **lowercased** keys. Mixed-case in the file is OK; we normalize at runtime.
  * We check `tx.from`, `tx.to`, and all `log.address` values.
* **HyperSync 503s**

  * They’re transient. Re-run—pipeline is resumable.
* **Got logs but wrong types**

  * Some protocols emit custom events; only ERC token contracts emit standard `Transfer`. If balances changed via internal accounting without token events, you won’t see a `Transfer` (rare for ERC-20, more common for wrapped accounting).

---

## 🔧 Extending it

* **Add categories**: just extend `address-tags.json`. Example:

  ```json
  { "protocol":"Across", "category":"BRIDGE", "role":"Router" }
  ```
* **More signals**: you can add topic constants for common DeFi events (e.g., `Deposit`, `Borrow`) and map them to labels, but keep it ABI-free by only using event signatures you trust.
* **USD pricing (later)**: run a separate pricing job over emitted `transfers` (`chainId, token, timestamp, amount`) and join back into files if needed.

---

## 🧾 Scripts

Add to `package.json`:

```json
{
  "type": "module",
  "scripts": {
    "run": "node src/tx-getter.js"
  }
}
```

Run:

```bash
npm run run
```

---

## 🛡️ Limitations

* No **full ABI decoding** of arbitrary protocol events or function args.
* Classification relies on **address tags** for protocol categories.
* ERC-721 split is heuristic (topic3 vs data); standard-compliant contracts work as expected.

---

## 📣 Tips for big runs

* Keep `BATCH_SIZE` reasonably high (200–1000) to reduce disk I/O.
* Run chains in parallel via `PER_WALLET_CHAIN_CONCURRENCY`, but don’t go wild or you’ll rate-limit yourself.
* Use one process per **small set** of wallets for best throughput.
* Periodically archive NDJSON to S3 or blob storage; it’s append-only and easy to compress.

---

## 📝 License

MIT (or whatever you prefer—feel free to change).

---

If you want, I can bundle a **bigger `address-tags.json` starter** (Uniswap/Aave/Curve/GMX/1inch/etc. across chains) so your labels light up immediately.
