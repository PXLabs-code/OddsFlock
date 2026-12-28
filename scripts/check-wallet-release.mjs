// Keep the legacy release command fail-closed for operators and old pipelines.
// This product has no wallet sign-in. The archived checklist cannot authorize a new build.
console.error('WALLET_RELEASE_BLOCKED: AUTH-01 / AUTH-02. See docs/wallet-release-checklist.md')
process.exitCode = 1
