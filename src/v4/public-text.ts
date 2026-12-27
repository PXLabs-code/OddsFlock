// Catch obvious accidental credentials before submission and again on the
// server. This is a limited guard, not a secret detector or sanitiser.
export function looksSensitive(value: string) {
  const input = value.normalize('NFKC')
  return (
    /(?:^|[^0-9a-f])(?:0x)?[0-9a-f]{64}(?:$|[^0-9a-f])/i.test(input) ||
    /(?:\b(?:mnemonic|private[ _-]?key|seed[ _-]?phrase|recovery[ _-]?phrase|api[ _-]?(?:key|secret)|password|authorization)\b|私钥|助记词|密钥|密码)\s*[:=]/i.test(
      input,
    ) ||
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\bbearer\s+[A-Za-z0-9._~-]{12}/i.test(input)
  )
}
export function validPublicText(s: string, min: number, max: number) {
  const length = Array.from(s.normalize('NFC').trim()).length
  return (
    length >= min && length <= max && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) && !looksSensitive(s)
  )
}
