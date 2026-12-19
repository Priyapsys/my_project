# Stellar Testnet (Soroban) Settlement Anchoring Evidence

- **Timestamp (UTC)**: `2026-12-19T10:45:54.571Z`
- **Git Branch**: `feat/stellar-multichain`
- **Pre-Stellar Tag**: `evidence-v1` (`7877fd1`)
- **Network**: Stellar Testnet (`Test SDF Network ; September 2015`)
- **Soroban RPC**: `https://soroban-testnet.stellar.org`
- **Horizon URL**: `https://horizon-testnet.stellar.org`

> Secrets (`STELLAR_SECRET_KEY`, `.env`) are redacted and never committed.

---

## Live Settlement Proof Details

| Field | Value |
| :--- | :--- |
| **Soroban Contract ID** | `CDI2HUOTIUC6AZVPFWYGCNAPFYHW53OHGCSMPJVLGWG5BW4LLKDEXODX` |
| **Submitter Account (Public)** | `GB2MBNREVN2BI47FQSW4IZSDW7YZCSBUL4IHZQMIBBKQLRWZZC3XT55S` |
| **Batch ID** | `BATCH-1797677148012-0E8510F8` |
| **Batch Hash (SHA-256)** | `7dc051bbca945dc38590e84eab42c684d5a244166412e8cd793ac43edcfdc15c` |
| **Transaction Hash** | `6d5b1b9ad5982edced7165d6932980e6c581de769ae5b9866f3f327621e3b428` |
| **Ledger Sequence** | `6330699` |
| **Ledger Close Time** | `2026-12-19T10:45:50Z` |
| **Fee Paid (`fee_charged`)** | **`1038772` stroops** (`0.1038772 XLM`) |
| **Max Fee (`max_fee`)** | `1198774` stroops |
| **Submit-to-Confirmed Latency** | **`3,786 ms`** (`10:45:50.785Z` → `10:45:54.571Z`) |
| **End-to-End `submitProof` Latency** | `6,536 ms` (`10:45:48.035Z` → `10:45:54.571Z`, includes account load & simulation) |
| **Explorer Link** | https://stellar.expert/explorer/testnet/tx/6d5b1b9ad5982edced7165d6932980e6c581de769ae5b9866f3f327621e3b428 |

---

## Verification Checks Performed

1. **RPC Health Check**: `StellarAdapter.checkHealth()` returned `healthy: true` against `https://soroban-testnet.stellar.org`.
2. **On-Chain Proof Verification**: `GET /api/settlement/BATCH-1797677148012-0E8510F8/verify?network=stellar` returned `200 OK` with `verified: true` (Soroban read-only simulation of `get_settlement` matched `batchHash`).
3. **Transaction Status Lookup**: `GET /api/settlement/BATCH-1797677148012-0E8510F8/tx` returned `200 OK` with `confirmed: true`.
4. **Duplicate Batch Prevention**: Resubmitting `BATCH-1797677148012-0E8510F8` was rejected immediately on-chain with `HostError: Error(Contract, #2)` (`ContractError::AlreadyExists`).
5. **TTL Extension Check**: Verified in `contracts/settlement_proof/src/lib.rs` (lines 127–135) that `record_settlement` extends TTL on both the persistent batch entry (`PERSISTENT_LIFETIME_THRESHOLD = 120,960` ledgers, `PERSISTENT_BUMP_AMOUNT = 518,400` ledgers) and the contract instance (`INSTANCE_LIFETIME_THRESHOLD = 17,280` ledgers, `INSTANCE_BUMP_AMOUNT = 120,960` ledgers).

---

## Raw Transaction JSON (from Horizon Testnet)

```json
{
  "id": "6d5b1b9ad5982edced7165d6932980e6c581de769ae5b9866f3f327621e3b428",
  "hash": "6d5b1b9ad5982edced7165d6932980e6c581de769ae5b9866f3f327621e3b428",
  "ledger": 6330699,
  "created_at": "2026-12-19T10:45:50Z",
  "source_account": "GB2MBNREVN2BI47FQSW4IZSDW7YZCSBUL4IHZQMIBBKQLRWZZC3XT55S",
  "fee_account": "GB2MBNREVN2BI47FQSW4IZSDW7YZCSBUL4IHZQMIBBKQLRWZZC3XT55S",
  "fee_charged_stroops": "1038772",
  "max_fee_stroops": "1198774",
  "successful": true,
  "operation_count": 1,
  "paging_token": "27190145165918208",
  "memo_type": "none",
  "result_xdr": "AAAAAAAP2bQAAAAAAAAAAQAAAAAAAAAYAAAAAMnSH0+LrvbvhCe2Va5YIKkAuVQuiRB2Gi68sbG/z3QjAAAAAA==",
  "envelope_xdr_length": 1128
}
```

---

## Chain Comparison Placeholder

| Chain | Network | Fee Paid | Submit-to-Confirmed Latency | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Stellar (Soroban)** | Testnet | `1,038,772` stroops (`0.1038772 XLM`) | `3,786 ms` | **REAL (Verified)** |
| **Solana (SPL Memo)** | Devnet | _pending funded devnet wallet_ | _pending funded devnet wallet_ | **NOT YET MEASURED** |
