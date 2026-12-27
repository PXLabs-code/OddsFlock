// This is always a local browser download. No data is sent to a file service.
export function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename + '.json'
    document.body.append(link)
    try {
      link.click()
    } finally {
      link.remove()
    }
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}
