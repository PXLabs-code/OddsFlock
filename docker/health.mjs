// Check the actual session route without a wallet, challenge or credentials.
const origin = 'http://127.0.0.1:' + process.env.PORT
try {
  const response = await fetch(origin + '/api/wallet/', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'session' }),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
  const data = await response.json()
  const paused = !!process.env.WALLET_READ_ONLY && process.env.WALLET_READ_ONLY !== '0'
  if (!response.ok || data.session !== null || (data.readOnly === true) !== paused) process.exitCode = 1
} catch {
  process.exitCode = 1
}
