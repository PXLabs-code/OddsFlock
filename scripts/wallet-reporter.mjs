// An assertion may include the contents of a dialog or an HTTP request.
// Report test locations and counts only. Never forward raw errors or stdout.
import { basename } from 'node:path'

export default class WalletReporter {
  expected = 0
  passed = 0
  skipped = 0
  failed = 0

  onBegin(_config, suite) {
    this.expected = suite.allTests().length
  }

  onTestEnd(test, result) {
    if (result.status === 'passed') {
      this.passed++
      return
    }
    if (result.status === 'skipped') this.skipped++
    else this.failed++
    const location = result.error?.location ?? test.location
    console.error(
      result.status,
      basename(test.location.file),
      test.title,
      'at',
      basename(location.file),
      location.line,
    )
  }

  onError(error) {
    this.failed++
    console.error(
      'Wallet test harness error',
      error.location
        ? basename(error.location.file) + ':' + error.location.line
        : '(browser or configuration)',
    )
  }

  async onEnd(result) {
    console.log(
      JSON.stringify({
        expected: this.expected,
        passed: this.passed,
        failed: this.failed,
        skipped: this.skipped,
      }),
    )
    if (
      !this.expected ||
      this.skipped ||
      this.failed ||
      this.passed !== this.expected ||
      result.status !== 'passed'
    )
      return { status: 'failed' }
  }
}
