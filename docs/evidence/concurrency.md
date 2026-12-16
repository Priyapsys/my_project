# Concurrency, Invariant, and Netting Validation Evidence

- **Timestamp (UTC)**: `2026-12-16T07:41:33.283Z`
- **Git Commit**: `13a3709`
- **Database**: `DB_DRIVER=postgres` (local PostgreSQL 16)
- **Script**: [scripts/loadtest.ts](../../scripts/loadtest.ts)
- **Raw JSON Output**: [loadtest-results.json](./loadtest-results.json)

> **Honest Scope Notice**: This is **concurrency validation on a single machine, NOT a production throughput benchmark**. Client, Express API, and PostgreSQL 16 all ran on the same laptop (`127.0.0.1`), using `NODE_ENV=test` to activate the built-in rate-limit bypass (`shouldBypassRateLimit` in `src/middleware/rateLimit.ts`), `STRIPE_TEST_KEY=sk_test_mock` during the withdrawal hold concurrency burst (to isolate PostgreSQL `SELECT FOR UPDATE` and hold invariants from external Stripe API rate limits), and `NODE_ENV=test` mock anchoring during the settlement netting runs (real Solana devnet anchoring requires funded devnet SOL and `NODE_ENV !== 'test'`).

---

## Machine Specifications

| Spec | Value |
| :--- | :--- |
| OS | `Windows_NT 10.0.26300 (x64)` |
| CPU | `13th Gen Intel(R) Core(TM) i5-1335U` (12 logical cores) |
| Total RAM | `13.73 GB` |
| Node.js | `v26.15.0` |
| PostgreSQL | `PostgreSQL 16.16, compiled by Visual C++ build 1944, 64-bit` |

---

## 1. Concurrent Transfers (`POST /api/transfer`)

Single sender account (`lt_sender`) seeded with **`100.00 USD`**, transferring **`15.00 USD`** per request to `lt_receiver` (`0.00 USD` initial), with treasury seeded at `1000000.0000 USD`. Maximum possible successes: `floor(100 / 15) = 6`.

| Concurrency | Sent | Succeeded | Rejected (`INSUFFICIENT_FUNDS`) | Other Errors | p50 (ms) | p95 (ms) | Wall-Clock (ms) | Throughput (req/s) | Invariants |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 10 | 10 | 6 | 4 | 0 | 904.96 | 931.88 | 945.66 | 10.57 | PASS |
| 50 | 50 | 6 | 44 | 0 | 182.53 | 211.32 | 216.10 | 231.37 | PASS |
| 100 | 100 | 6 | 94 | 0 | 155.39 | 199.85 | 213.70 | 467.95 | PASS |

*(Note: `concurrency=10` ran first and includes cold-start connection pool / ts-node warmup latency.)*

**Verified Invariants (all 3 levels):**
- `finalSender` = `10.00 USD` (`>= 0`)
- `finalReceiver` = `90.00 USD` (`6 * 15.00`)
- `finalTreasury` = `1000000.0000 USD`
- Total conserved: `initialTotal (1000100.00) === finalTotal (1000100.00)`
- `succeeded (6) <= floor(100 / 15) (6)`

---

## 2. Concurrent Withdrawals (`POST /api/withdraw`)

Single account (`lt_withdrawer`) seeded with **`100.00 USD`**, requesting **`15.00 USD`** withdrawals concurrently (`STRIPE_TEST_KEY=sk_test_mock` for external call isolation). Maximum possible holds: `floor(100 / 15) = 6`.

| Concurrency | Sent | Succeeded | Rejected (`INSUFFICIENT_FUNDS`) | Other Errors | p50 (ms) | p95 (ms) | Wall-Clock (ms) | Throughput (req/s) | Invariants |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 10 | 10 | 6 | 4 | 0 | 17.91 | 22.25 | 22.97 | 435.35 | PASS |
| 50 | 50 | 6 | 44 | 0 | 51.76 | 66.52 | 70.13 | 712.96 | PASS |
| 100 | 100 | 6 | 94 | 0 | 88.63 | 119.08 | 127.21 | 786.10 | PASS |

**Verified Invariants (all 3 levels):**
- `totalBalance` = `100.00 USD` (no premature ledger debit before `transfer.paid` webhook)
- `pendingHolds` = `90 USD` (`6` active `withdrawal_requests` rows of `15.00`)
- `availableBalance` = `10.00 USD` (`>= 0`)
- `succeeded (6) <= floor(100 / 15) (6)`

---

## 3. Concurrent Idempotency (`Idempotency-Key` Replay Burst)

25 simultaneous identical requests sent with the **same `Idempotency-Key`**:

| Operation | Sent | `200` Original | `200` Replayed (`Idempotent-Replayed: true`) | `409` In-Progress | DB Effects | Final Balances / Holds | p50 (ms) | p95 (ms) | Wall-Clock (ms) | Invariant |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- | ---: | ---: | ---: | :--- |
| `POST /api/transfer` | 25 | 1 | 24 | 0 | 1 `transactions` row | Sender `85.00`, Receiver `15.00` | 132.43 | 133.45 | 137.57 | PASS |
| `POST /api/withdraw` | 25 | 1 | 24 | 0 | 1 `withdrawal_requests` row | Total `100.00`, Pending hold `15` | 130.70 | 132.25 | 133.87 | PASS |

---

## 4. Settlement Netting Audit & Scale Measurement

### Formula & Code Paths
- **Application Netting Engine** (`src/modules/settlement.ts`, `computeNetting` lines 87–107 and `createBatch` lines 127–152):
  - `flushQueue()` drains all `status = 'pending'` rows from `settlement_queue` in a single atomic `UPDATE ... RETURNING *`, so one `runSettlement()` invocation produces **1 batch** regardless of `N`.
  - `computeNetting(transactions)` aggregates `positions[userId][currency]`: subtracting `originalAmount` from sender and adding `convertedAmount` to receiver.
- **Gross-to-Net Reduction Formula** (`scripts/loadtest.ts`, `runNettingTrial`):
  $$\text{grossVolume} = \sum_{i=1}^{N} \text{amount}_i$$
  $$\text{netPayableSum} = \sum_{\text{pos} > 0} \text{pos}$$
  $$\text{reductionPct} = \left(1 - \frac{\text{netPayableSum}}{\text{grossVolume}}\right) \times 100\%$$
  *(Because total credits equal total debits in a single currency, the sum of positive net positions equals total net settlement obligation across participants.)*

### Root Cause of Previous Identical Result
The earlier version of `scripts/loadtest.ts` used a deterministic modular generator (`sender = i % P`, `receiver = (i * 7 + 3) % P`, `amount = ((i % 20) + 1) * 5`). Because `10`, `20`, and `50` all evenly divide `100` and `1000`, every 100-transaction cycle produced the exact same residue balance pattern (`650.00 / 5250.00` per 100 transactions). Replacing that deterministic cycle with a seeded PRNG (`mulberry32`) resolved the artifact.

### Audited Results (20 Seeded-Random Trials per Workload, Single Currency `USD`)

Amounts drawn uniformly in `[$5.00, $100.00]` (`$1.00` increments). All transactions in `USD`.

| Workload (`distribution`) | `P` | `N` | Trials | Batches / Trial | Distinct `(participant, currency)` Out (Mean / Trial 1) | Non-Zero Net Positions (Mean / Trial 1) | Mean Gross (USD) | Mean Net Payable (USD) | Reduction Mean ± StdDev | Min–Max (%) | Mean Settlement Time (ms) |
| :--- | ---: | ---: | ---: | ---: | :---: | :---: | ---: | ---: | :---: | :---: | ---: |
| `uniform` | 10 | 100 | 20 | 1 | 10.00 / 10 | 9.95 / 10 | 5239.95 | 1028.85 | **80.33% ± 4.22%** | 71.23–87.92 | 30.93 |
| `uniform` | 10 | 1000 | 20 | 1 | 10.00 / 10 | 10.00 / 10 | 52608.55 | 3352.35 | **93.62% ± 1.51%** | 89.47–97.24 | 284.38 |
| `uniform` | 10 | 10000 | 20 | 1 | 10.00 / 10 | 10.00 / 10 | 524462.15 | 11865.35 | **97.74% ± 0.52%** | 96.81–98.87 | 4286.54 |
| `uniform` | 50 | 100 | 20 | 1 | 49.40 / 50 | 49.15 / 49 | 5239.15 | 2287.50 | **56.26% ± 4.73%** | 47.17–67.08 | 61.45 |
| `uniform` | 50 | 1000 | 20 | 1 | 50.00 / 50 | 49.95 / 50 | 52521.95 | 7156.90 | **86.36% ± 1.77%** | 82.01–89.49 | 537.27 |
| `uniform` | 50 | 10000 | 20 | 1 | 50.00 / 50 | 50.00 / 50 | 525334.85 | 23704.00 | **95.49% ± 0.42%** | 94.69–96.24 | 4316.41 |
| `uniform` | 200 | 100 | 20 | 1 | 125.75 / 131 | 125.40 / 131 | 5276.90 | 3934.00 | **25.33% ± 3.34%** | 19.63–30.91 | 88.81 |
| `uniform` | 200 | 1000 | 20 | 1 | 199.95 / 200 | 199.65 / 200 | 52629.90 | 14905.50 | **71.67% ± 1.31%** | 68.93–73.91 | 567.65 |
| `uniform` | 200 | 10000 | 20 | 1 | 200.00 / 200 | 199.80 / 200 | 525548.75 | 46780.05 | **91.10% ± 0.44%** | 90.15–91.94 | 4731.82 |
| `skewed_80_20` (20% hubs = 80% tx) | 50 | 1000 | 20 | 1 | 50.00 / 50 | 49.95 / 50 | 52134.85 | 6731.90 | **87.08% ± 1.62%** | 83.03–89.77 | 566.98 |
