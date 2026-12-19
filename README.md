# GlobalPay: Real-Time Multi-Chain Payment & Settlement System

GlobalPay is a modular financial system designed to process cross-border payments instantly in a PostgreSQL-backed multi-currency ledger while anchoring batched settlement hashes to **Solana** (SPL Memo on Devnet) and **Stellar** (Soroban smart contract on Testnet) for immutable proof-of-existence.

---

## Architecture Overview

```text
Transaction Processing (Compliance -> FX -> Treasury -> PostgreSQL Ledger + Queue)
    ↓
Settlement Engine (Flush Queue -> Netting -> Batch Summary -> SHA-256 Batch Hash)
    ↓
Multi-Chain Blockchain Service (src/services/blockchainService.ts)
    ├── SolanaAdapter  (SPL Memo Program on Solana Devnet)
    └── StellarAdapter (Soroban Smart Contract on Stellar Testnet)
```

- **Hash once, anchor per selection**: The settlement engine computes the SHA-256 `batchHash` once and anchors that same hash to `solana` (default), `stellar`, or explicitly `both`.
- **Verification-only anchoring**: Blockchains store cryptographic settlement proofs only; bank fund movement and multi-currency ledger balances remain in PostgreSQL.
- **Per-chain proof isolation**: `settlement_proofs` stores each chain's `tx_hash`, `explorer_url`, `status` (`submitted`, `pending`, `confirmed`, `failed`), and `error_details` independently so a Stellar failure cannot corrupt an already-confirmed Solana proof.

---

## Technology Stack

- **Frontend**: React 18, Vite, CSS Modules (`frontend/`)
- **Backend**: Node.js, Express, TypeScript, Knex (`src/`)
- **Database**: PostgreSQL 16 (production & integration tests), SQLite (lightweight unit tests only)
- **Solana**: `@solana/web3.js`, `@solana/spl-memo`
- **Stellar / Soroban**: `@stellar/stellar-sdk` + Rust Soroban contract (`contracts/settlement_proof/`)
- **Testing**: Jest (unit & integration), Cargo (`soroban-sdk` testutils), Playwright (E2E)

---

## Environment Configuration

Copy `.env.example` to `.env` and configure:

### Database & Server
- `DB_DRIVER`: `postgres` (required in production & integration tests) or `sqlite` (unit tests only)
- `DATABASE_URL`: PostgreSQL connection string (e.g. `postgres://globalpay:globalpay@localhost:5432/globalpay`)
- `JWT_SECRET`: Strong random secret for JWT signing
- `STRIPE_TEST_KEY`: Stripe test-mode key (`sk_test_...`; live `sk_live_` keys are blocked)

### Solana Configuration
- `SOLANA_NETWORK`: `devnet` (default), `testnet`, or `mainnet-beta`
- `SOLANA_RPC_URL`: `https://api.devnet.solana.com`
- `SOLANA_KEYPAIR` or `SOLANA_WALLET_PATH`: Devnet keypair (base58 or JSON byte array)

### Stellar / Soroban Configuration
- `STELLAR_NETWORK`: `testnet` (default), `futurenet`, or `mainnet`
- `STELLAR_RPC_URL`: `https://soroban-testnet.stellar.org`
- `STELLAR_HORIZON_URL`: `https://horizon-testnet.stellar.org`
- `STELLAR_NETWORK_PASSPHRASE`: `Test SDF Network ; September 2015`
- `STELLAR_CONTRACT_ID`: Deployed Soroban `settlement_proof` contract ID (`C...`)
- `STELLAR_SECRET_KEY`: Stellar Testnet account secret seed (`S...`) — never commit or expose to `frontend/`

---

## Stellar Testnet & Soroban Contract Setup

1. **Build & Test the Soroban Contract** (`contracts/settlement_proof/`):
   ```bash
   cargo test --manifest-path contracts/settlement_proof/Cargo.toml
   cargo build --manifest-path contracts/settlement_proof/Cargo.toml --target wasm32v1-none --release
   ```
2. **Create & Fund a Stellar Testnet Account**:
   ```bash
   # Generate a Testnet keypair and fund via Friendbot (Testnet only)
   curl "https://friendbot.stellar.org?addr=<PUBLIC_G_ADDRESS>"
   ```
3. **Deploy & Initialize on Stellar Testnet**:
   ```bash
   stellar contract deploy \
     --wasm contracts/settlement_proof/target/wasm32v1-none/release/settlement_proof.wasm \
     --source-account <STELLAR_SECRET_KEY> \
     --network testnet \
     --rpc-url https://soroban-testnet.stellar.org \
     --network-passphrase "Test SDF Network ; September 2015"

   stellar contract invoke \
     --id <STELLAR_CONTRACT_ID> \
     --source-account <STELLAR_SECRET_KEY> \
     --network testnet \
     --rpc-url https://soroban-testnet.stellar.org \
     --network-passphrase "Test SDF Network ; September 2015" \
     -- initialize --admin <PUBLIC_G_ADDRESS>
   ```

---

## Running Backend & Frontend

### 1. Backend
```bash
npm ci
npm run migrate
npm run dev
```
*(Starts on `http://localhost:3000`)*

### 2. Frontend
```bash
cd frontend
npm ci
npm run dev
```
*(Starts on `http://localhost:5173`)*

---

## Multi-Chain Settlement API & Usage

All settlement endpoints require `Authorization: Bearer <jwt>`. `run`, `history`, and `reconcile` require `admin` role (`alice` in dev seed).

- `GET /api/settlement/networks` — Supported selections (`solana`, `stellar`, `both`) and current network config (secrets redacted)
- `GET /api/settlement/networks/health` — Live RPC health check for Solana Devnet and Stellar Testnet
- `POST /api/settlement/run` (requires `Idempotency-Key`) — Body `{ "network": "solana" | "stellar" | "both" }` (defaults to `"solana"`)
- `GET /api/settlement/history` — Batch history with per-chain `proofs[]` and explorer links
- `GET /api/settlement/:batchId/verify` (optional `?network=solana|stellar`) — Verifies stored `batchHash` against on-chain memo / Soroban contract state
- `GET /api/settlement/:batchId/tx` — Fetches live blockchain transaction status for the batch
- `POST /api/settlement/reconcile` — Reconciles pending batches and proofs across Solana and Stellar

### Explorer Links
- **Solana Devnet**: `https://explorer.solana.com/tx/<txHash>?cluster=devnet`
- **Stellar Testnet**: `https://stellar.expert/explorer/testnet/tx/<txHash>`

In the **Settlement** tab of the dashboard, select **Solana**, **Stellar**, or **Both Networks**, click **Run Settlement**, and use **Verify** or **View Proof** on the resulting card.

---

## Testing

```bash
# Unit tests (SQLite default, mocked chain responses)
npm test

# Full PostgreSQL unit + integration suite
DB_DRIVER=postgres DATABASE_URL=postgres://globalpay:globalpay@localhost:5432/globalpay npm test

# Live Stellar Testnet integration test (real Soroban RPC + Testnet contract call)
DB_DRIVER=postgres DATABASE_URL=postgres://globalpay:globalpay@localhost:5432/globalpay STELLAR_LIVE_TEST=true npx jest --config jest.config.ts tests/integration/stellar.test.ts
```

---

## Verified vs. Mocked & Known Limitations

- **Verified (Real)**:
  - PostgreSQL 16 ledger, `SELECT FOR UPDATE` concurrency, idempotency, and settlement queue/batch persistence.
  - Soroban `settlement_proof` Rust contract unit tests (`cargo test`) and live Stellar Testnet deployment (`CDI2HUOTIUC6AZVPFWYGCNAPFYHW53OHGCSMPJVLGWG5BW4LLKDEXODX`) + Testnet transaction & verification.
  - Stellar Testnet & Solana Devnet RPC health checks.
- **Mocked in Default/Unit Tests**:
  - `NODE_ENV=test` uses simulated transaction hashes in `SolanaAdapter` and `StellarAdapter` unless `STELLAR_LIVE_TEST=true` is set.
- **Known Limitations**:
  - Live Solana Devnet anchoring requires funded devnet SOL on the configured `SOLANA_KEYPAIR` (public RPC airdrop faucet may be closed/rate-limited).
  - Multi-network anchoring (`network: "both"`) is sequential and non-atomic across two independent blockchains; partial failure preserves the successful chain's proof and flags `PARTIAL_FAILURE` for reconciliation.

## License
MIT
