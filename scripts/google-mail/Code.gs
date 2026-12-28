// OddsFlock • Google Apps Script V8. Run setupMail once from the editor.
// Store the generated key ONLY in Script Properties and server secrets.
function setupMail() {
  const props = PropertiesService.getScriptProperties()
  if (!props.getProperty('ODDSFLOCK_MAIL_SECRET')) {
    props.setProperty('ODDSFLOCK_MAIL_SECRET', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''))
  }
  // Request only mail-sending permission. No test email is sent.
  MailApp.getRemainingDailyQuota()
}

function doPost(e) {
  let receipt = { ok: false }
  try {
    const data = e.postData.contents
    if (data.length <= 2048) receipt = deliver_(JSON.parse(data))
  } catch {
    // Do not log the request, address, code or provider error.
  }
  return ContentService.createTextOutput(JSON.stringify(receipt))
    .setMimeType(ContentService.MimeType.JSON)
}

function deliver_({ message, signature }) {
  const deny = { ok: false }
  const props = PropertiesService.getScriptProperties()
  const key = props.getProperty('ODDSFLOCK_MAIL_SECRET')
  if (!key || !/^[a-f0-9]{64}$/.test(key) || typeof message !== 'string' || typeof signature !== 'string') return deny
  const expected = Utilities.base64Encode(Utilities.computeHmacSha256Signature(message, key, Utilities.Charset.UTF_8))
  if (expected.length !== signature.length) return deny
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i)
  if (diff !== 0) return deny

  const { purpose, id, at, email, code } = JSON.parse(message)
  const now = Math.floor(Date.now() / 1000)
  if (purpose !== 'oddsflock-register-v1' || !Number.isSafeInteger(at) || Math.abs(now - at) > 120 ||
      typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      typeof code !== 'string' || !/^\d{6}$/.test(code) ||
      typeof email !== 'string' || email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) return deny

  // Optional comma-separated test mailbox allowlist for the public development site.
  const testers = props.getProperty('ODDSFLOCK_TEST_EMAILS')
  if (testers && !testers.toLowerCase().split(',').map(s => s.trim()).includes(email.toLowerCase())) return deny

  const lock = LockService.getScriptLock()
  if (!lock.tryLock(4000)) return deny
  try {
    const recent = JSON.parse(props.getProperty('mail_recent') || '[]').filter(row => row[1] >= now - 120)
    if (recent.some(row => row[0] === id) || recent.length >= 100 || MailApp.getRemainingDailyQuota() < 1) return deny
    // Reserve before sending. Only opaque request IDs and times are persisted.
    recent.push([id, at])
    props.setProperty('mail_recent', JSON.stringify(recent))
    MailApp.sendEmail({
      to: email,
      name: 'OddsFlock',
      subject: 'OddsFlock 登录 / 注册验证码',
      body: '你的登录或注册验证码是 ' + code + '，10 分钟内有效。请勿转发。如果不是你本人操作，请忽略本邮件。'
    })
    return { ok: true, id }
  } finally {
    lock.releaseLock()
  }
}
