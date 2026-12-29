import { loadObservations, verifyObservations } from './public-acceptance/observations'

try {
  if (process.argv.length !== 2) throw Error()
  console.log(JSON.stringify(verifyObservations(loadObservations())))
  // A consistent excerpt never proves public access or a reconciled wallet.
  process.exitCode = 2
} catch {
  console.log(JSON.stringify({ status: 'REJECTED', eligible: false }))
  process.exitCode = 1
}
