import { useState, useEffect, useCallback } from 'react'
import { api } from '../api'
import styles from './SettlementPanel.module.css'

const NETWORK_OPTIONS = [
  { id: 'solana',  label: 'Solana',        sub: 'SPL Memo · Devnet' },
  { id: 'stellar', label: 'Stellar',       sub: 'Soroban Contract · Testnet' },
  { id: 'both',    label: 'Both Networks', sub: 'Solana + Stellar' },
]

function formatNetworkLabel(selectedNetwork) {
  if (selectedNetwork === 'both') return 'Solana + Stellar'
  if (selectedNetwork === 'stellar') return 'Stellar Testnet'
  return 'Solana Devnet'
}

function truncateHash(val, head = 12, tail = 8) {
  if (!val) return '—'
  if (val.length <= head + tail + 3) return val
  return `${val.slice(0, head)}…${val.slice(-tail)}`
}

function SettlementStatusCard({
  batchId,
  selectedNetwork = 'solana',
  status,
  explorerUrl,
  txHash,
  batchHash,
  transactionCount,
  totalVolume,
  timestamp,
  anchoredAt,
  proofs = [],
  onVerify,
  verifying,
  verifyResult,
  isNew,
}) {
  const isVerified = status === 'VERIFIED'
  const isFailed = status === 'FAILED' || status === 'PARTIAL_FAILURE'
  const displayTime = timestamp
    ? new Date(timestamp).toLocaleTimeString()
    : anchoredAt
      ? new Date(anchoredAt).toLocaleTimeString()
      : null

  const normalizedProofs =
    proofs && proofs.length > 0
      ? proofs
      : txHash
        ? [{
            chain: selectedNetwork === 'stellar' ? 'stellar' : 'solana',
            network: selectedNetwork === 'stellar' ? 'testnet' : 'devnet',
            txHash,
            explorerUrl:
              explorerUrl ||
              (selectedNetwork === 'stellar'
                ? `https://stellar.expert/explorer/testnet/tx/${txHash}`
                : `https://explorer.solana.com/tx/${txHash}?cluster=devnet`),
            status: isVerified ? 'confirmed' : isFailed ? 'failed' : 'pending',
          }]
        : []

  const primaryExplorer = explorerUrl || normalizedProofs[0]?.explorerUrl || null

  return (
    <div
      data-testid="settlement-status-card"
      className={`${styles.statusCard} ${isNew ? styles.statusCardNew : ''}`}
    >
      {/* Top row: status badge + label + primary proof link */}
      <div className={styles.scHeader}>
        <div className={styles.scLeft}>
          <div
            data-testid="settlement-status-badge"
            className={`${styles.verifiedBadge} ${
              isVerified
                ? styles.verifiedBadgeOn
                : isFailed
                  ? styles.verifiedBadgeFail
                  : styles.verifiedBadgeOff
            }`}
          >
            {isVerified ? (
              <>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="8" fill="rgba(0,212,170,0.2)"/>
                  <path d="M4.5 8.5l2.5 2.5 4.5-5" stroke="#00D4AA" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                VERIFIED ✅
              </>
            ) : isFailed ? (
              <>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="8" fill="rgba(255,82,82,0.18)"/>
                  <path d="M5 5l6 6M11 5l-6 6" stroke="#ff5252" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                {status}
              </>
            ) : (
              <>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="8" fill="rgba(255,152,0,0.15)"/>
                  <path d="M8 5v4M8 11h.01" stroke="#ff9800" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                PENDING
              </>
            )}
          </div>
          <div className={styles.scLabel}>
            {isVerified ? 'Settlement Secured' : isFailed ? 'Anchor Issue' : 'Awaiting Confirmation'}
          </div>
          <span className={styles.chainTag} data-testid="settlement-network-badge">
            {formatNetworkLabel(selectedNetwork)}
          </span>
        </div>

        <div className={styles.scActions}>
          {onVerify && (
            <button
              type="button"
              data-testid="verify-proof-button"
              className={styles.verifyBtn}
              onClick={() => onVerify(batchId)}
              disabled={verifying}
            >
              {verifying ? 'Verifying…' : 'Verify'}
            </button>
          )}
          {primaryExplorer && (
            <a
              href={primaryExplorer}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="view-proof-button"
              className={styles.viewProofBtn}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                <polyline points="15 3 21 3 21 9"/>
                <line x1="10" y1="14" x2="21" y2="3"/>
              </svg>
              View Proof
            </a>
          )}
        </div>
      </div>

      {/* Batch ID & Batch Hash */}
      <div className={styles.scBatchRow}>
        <span className={styles.scFieldLabel}>Batch ID</span>
        <span className={`${styles.scBatchId} mono`} data-testid="settlement-batch-id" title={batchId}>
          {batchId.length > 36 ? `${batchId.slice(0, 20)}…${batchId.slice(-12)}` : batchId}
        </span>
      </div>

      {batchHash && (
        <div className={styles.scBatchRow}>
          <span className={styles.scFieldLabel}>Batch Hash</span>
          <span className={`${styles.scBatchId} mono`} data-testid="settlement-batch-hash" title={batchHash}>
            {truncateHash(batchHash, 16, 12)}
          </span>
        </div>
      )}

      {/* Details grid */}
      <div className={styles.scGrid}>
        {transactionCount !== undefined && (
          <div className={styles.scCell}>
            <span className={styles.scCellLabel}>Transactions</span>
            <span className={styles.scCellValue} data-testid="settlement-tx-count">{transactionCount}</span>
          </div>
        )}
        {totalVolume && (
          <div className={styles.scCell}>
            <span className={styles.scCellLabel}>Volume</span>
            <span className={styles.scCellValue}>
              {Object.entries(totalVolume).map(([c, a]) => `${a} ${c}`).join(' · ')}
            </span>
          </div>
        )}
        {displayTime && (
          <div className={styles.scCell}>
            <span className={styles.scCellLabel}>Time</span>
            <span className={styles.scCellValue}>{displayTime}</span>
          </div>
        )}
      </div>

      {/* Per-chain Proof Records */}
      {normalizedProofs.length > 0 && (
        <div className={styles.proofList} data-testid="settlement-proof-list">
          {normalizedProofs.map((p) => (
            <div key={`${batchId}-${p.chain}`} className={styles.proofRow}>
              <div className={styles.proofMeta}>
                <span className={styles.proofChain}>{p.chain.toUpperCase()}</span>
                <span className={styles.proofNet}>{p.network}</span>
                <span className={`mono ${styles.proofHash}`} title={p.txHash || ''}>
                  {truncateHash(p.txHash, 10, 8)}
                </span>
              </div>
              <div className={styles.proofRight}>
                <span
                  className={`${styles.proofStatus} ${
                    p.status === 'confirmed'
                      ? styles.proofConfirmed
                      : p.status === 'failed'
                        ? styles.proofFailed
                        : styles.proofPending
                  }`}
                >
                  {p.status}
                </span>
                {p.explorerUrl && (
                  <a
                    href={p.explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.proofLink}
                  >
                    Explorer ↗
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Live verification result */}
      {verifyResult && (
        <div
          data-testid="settlement-verify-result"
          className={`${styles.verifyBanner} ${verifyResult.verified ? styles.verifyBannerOk : styles.verifyBannerFail}`}
        >
          {verifyResult.verified ? '✅ On-chain verification passed: ' : '⚠️ Verification check: '}
          {verifyResult.message}
        </div>
      )}

      {/* Proof anchor note */}
      {isVerified && (
        <div className={styles.scProofNote}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
            <path d="M8 1l7 3.5v5C15 13 12 15.5 8 16 4 15.5 1 13 1 9.5v-5L8 1z"
              stroke="#00D4AA" strokeWidth="1.2" fill="rgba(0,212,170,0.15)"/>
            <path d="M5 8.5l2 2 4-4" stroke="#00D4AA" strokeWidth="1.3" strokeLinecap="round"/>
          </svg>
          Cryptographic proof anchored on {formatNetworkLabel(selectedNetwork)} · Immutable · Tamper-proof
        </div>
      )}
    </div>
  )
}

export default function SettlementPanel({ session, addToast, queueSize, onSettled }) {
  const [selectedNetwork, setSelectedNetwork] = useState('solana')
  const [networkHealth, setNetworkHealth] = useState([])
  const [loading, setLoading]     = useState(false)
  const [result, setResult]       = useState(null)
  const [history, setHistory]     = useState([])
  const [loadingHist, setLoadingHist] = useState(true)
  const [verifyingId, setVerifyingId] = useState(null)
  const [verifyResults, setVerifyResults] = useState({})

  const loadHistory = useCallback(async () => {
    setLoadingHist(true)
    try {
      const data = await api.settlementHistory(session.token)
      setHistory(data.batches ?? [])
    } catch { /* silent */ }
    setLoadingHist(false)
  }, [session.token])

  const loadNetworkHealth = useCallback(async () => {
    try {
      const data = await api.settlementNetworksHealth(session.token)
      setNetworkHealth(data.networks ?? [])
    } catch { /* silent */ }
  }, [session.token])

  useEffect(() => {
    loadHistory()
    loadNetworkHealth()
  }, [loadHistory, loadNetworkHealth])

  const handleSettle = async () => {
    if (queueSize === 0) {
      addToast('No transactions in queue to settle.', 'error')
      return
    }
    setLoading(true)
    setResult(null)
    try {
      const data = await api.settlementRun(session.token, selectedNetwork)
      setResult(data)
      addToast(
        data.partialFailure
          ? 'Settlement anchored with partial chain failure — check proof details.'
          : `Settlement anchored on ${formatNetworkLabel(selectedNetwork)}!`,
        data.partialFailure ? 'error' : 'success'
      )
      onSettled?.()
      loadHistory()
    } catch (err) {
      addToast(err.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  const handleVerify = async (batchId) => {
    setVerifyingId(batchId)
    try {
      const data = await api.settlementVerify(session.token, batchId)
      setVerifyResults((prev) => ({ ...prev, [batchId]: data }))
      addToast(
        data.verified ? 'On-chain proof verified!' : 'On-chain proof verification failed.',
        data.verified ? 'success' : 'error'
      )
    } catch (err) {
      setVerifyResults((prev) => ({
        ...prev,
        [batchId]: { verified: false, message: err.message },
      }))
      addToast(err.message, 'error')
    } finally {
      setVerifyingId(null)
    }
  }

  return (
    <div className={styles.wrapper}>

      {/* ── Header ── */}
      <div className={styles.heroCard} data-testid="settlement-hero">
        <div className={styles.heroLeft}>
          <div className={styles.heroIcon}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
              <path d="M12 2L21 7V13C21 17.5 17.5 21.5 12 23C6.5 21.5 3 17.5 3 13V7L12 2Z"
                stroke="url(#sg)" strokeWidth="1.5" fill="none" strokeLinejoin="round"/>
              <path d="M8.5 12l2.5 2.5 4.5-5" stroke="#00D4AA" strokeWidth="1.5"
                strokeLinecap="round" strokeLinejoin="round"/>
              <defs>
                <linearGradient id="sg" x1="3" y1="2" x2="21" y2="23">
                  <stop stopColor="#00D4AA"/><stop offset="1" stopColor="#0088CC"/>
                </linearGradient>
              </defs>
            </svg>
          </div>
          <div>
            <h2 className={styles.heroTitle}>Settlement Engine</h2>
            <p className={styles.heroSub}>
              Batch transactions · Multi-chain proof · Verified on-chain
            </p>
          </div>
        </div>

        <div className={styles.queueStat}>
          <div className={styles.queueNum} data-testid="settlement-queue-size">{queueSize}</div>
          <div className={styles.queueLabel}>Pending</div>
        </div>
      </div>

      {/* ── Settlement Network Selector & Status ── */}
      <div className={styles.networkBox} data-testid="network-selector">
        <div className={styles.networkHeader}>
          <span className={styles.networkTitle}>Settlement Network</span>
          <div className={styles.healthPills}>
            {networkHealth.map((h) => (
              <span
                key={h.chain}
                data-testid={`network-health-${h.chain}`}
                className={`${styles.healthPill} ${h.healthy ? styles.healthOk : styles.healthDown}`}
                title={h.error || `${h.rpcUrl} (${h.latencyMs}ms)`}
              >
                <span className={styles.healthDot} />
                {h.chain} ({h.network}): {h.healthy ? 'online' : 'offline'}
              </span>
            ))}
          </div>
        </div>

        <div className={styles.networkOptions}>
          {NETWORK_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`network-option-${opt.id}`}
              className={`${styles.networkBtn} ${selectedNetwork === opt.id ? styles.networkBtnActive : ''}`}
              onClick={() => setSelectedNetwork(opt.id)}
              disabled={loading}
            >
              <span className={styles.networkBtnLabel}>{opt.label}</span>
              <span className={styles.networkBtnSub}>{opt.sub}</span>
            </button>
          ))}
        </div>
      </div>

      {/* ── Flow Steps ── */}
      <div className={styles.flowRow}>
        {[
          { icon: '≡', label: 'Collect', sub: 'Queue txs' },
          { icon: '⊕', label: 'Batch',   sub: 'Group all' },
          { icon: '⛓', label: 'Anchor',  sub: formatNetworkLabel(selectedNetwork) },
          { icon: '✅', label: 'Verify',  sub: 'Proof' },
        ].map((s, i) => (
          <div key={i} className={styles.flowItem}>
            <div className={styles.flowIcon}>{s.icon}</div>
            <div className={styles.flowLabel}>{s.label}</div>
            <div className={styles.flowSub}>{s.sub}</div>
            {i < 3 && <div className={styles.flowArrow}>→</div>}
          </div>
        ))}
      </div>

      {/* ── Run Button ── */}
      <div className={styles.runSection}>
        <button
          data-testid="run-settlement-button"
          className={'btn btn-primary btn-lg ' + styles.runBtn}
          onClick={handleSettle}
          disabled={loading || queueSize === 0}
        >
          {loading ? <span className="spinner" /> : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <path d="M12 2L21 7V13C21 17.5 17.5 21.5 12 23C6.5 21.5 3 17.5 3 13V7L12 2Z"
                stroke="currentColor" strokeWidth="2" fill="none" strokeLinejoin="round"/>
            </svg>
          )}
          {loading
            ? `Anchoring to ${formatNetworkLabel(selectedNetwork)}…`
            : queueSize === 0
              ? 'No Transactions Pending'
              : `Run Settlement (${formatNetworkLabel(selectedNetwork)}) · ${queueSize} txs`}
        </button>
        {queueSize === 0 && (
          <p className={styles.hint}>Make some transfers first, then run settlement.</p>
        )}
      </div>

      {/* ── Result: Settlement Status Card ── */}
      {result && (
        <div className="animate-fade-in" data-testid="latest-settlement-section">
          <div className={styles.resultHeading}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="8" fill="rgba(0,212,170,0.15)"/>
              <path d="M4.5 8.5l2.5 2.5 4.5-5" stroke="#00D4AA" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            Latest Settlement
          </div>
          <SettlementStatusCard
            batchId={result.batchId}
            selectedNetwork={result.selectedNetwork || selectedNetwork}
            status={result.status}
            explorerUrl={result.explorerUrl}
            txHash={result.txHash}
            batchHash={result.batchHash}
            transactionCount={result.transactionCount}
            totalVolume={result.totalVolume}
            timestamp={result.timestamp}
            proofs={result.proofs}
            onVerify={handleVerify}
            verifying={verifyingId === result.batchId}
            verifyResult={verifyResults[result.batchId]}
            isNew={true}
          />
        </div>
      )}

      {/* ── Settlement History ── */}
      <div className={styles.historySection} data-testid="settlement-history-section">
        <h3 className={styles.histTitle}>Settlement History</h3>
        {loadingHist ? (
          <div className={styles.histLoading}>Loading history…</div>
        ) : history.length === 0 ? (
          <div className={styles.histEmpty}>No settlements yet. Run your first batch above.</div>
        ) : (
          <div className={styles.histList}>
            {history.map((b, i) => (
              <div
                key={b.batchId}
                className="animate-slide-in"
                style={{ animationDelay: `${i * 50}ms` }}
              >
                <SettlementStatusCard
                  batchId={b.batchId}
                  selectedNetwork={b.selectedNetwork || 'solana'}
                  status={b.status}
                  explorerUrl={b.explorerUrl}
                  txHash={b.txHash}
                  batchHash={b.batchHash}
                  transactionCount={b.transactionCount}
                  totalVolume={b.totalVolume}
                  anchoredAt={b.anchoredAt}
                  proofs={b.proofs}
                  onVerify={handleVerify}
                  verifying={verifyingId === b.batchId}
                  verifyResult={verifyResults[b.batchId]}
                  isNew={false}
                />
              </div>
            ))}
          </div>
        )}
      </div>

    </div>
  )
}
