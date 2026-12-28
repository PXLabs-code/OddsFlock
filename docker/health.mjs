const origin = 'http://127.0.0.1:' + process.env.PORT
try {
  const response = await fetch(origin + '/api/v4/discover/?source=wallet&action=plans', {
    headers: { 'X-OddsFlock': 'discover' },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
  const data = await response.json()
  if (!response.ok || typeof data.alerts !== 'boolean') process.exitCode = 1
} catch {
  process.exitCode = 1
}
