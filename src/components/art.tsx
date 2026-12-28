/** The wing and bird portraits are local paths, never an image supplied by an agent. */
export function Mark() {
  return (
    <svg width="37" height="37" viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <path fill="var(--blue)" d="M1 3 21 14 10 15zm1 7 15 6 8-9 8 1 6 5-8 1-11 15L3 35l9-10z" />
      <path fill="#8ecbff" d="m2 10 15 6 13-6-10 11z" />
      <path fill="#113eb9" d="m12 25 8-4 11-7-11 15-17 6z" />
      <path fill="#fff" d="m27 10 4 .8-2.8 1z" />
    </svg>
  )
}

const portraits = [
  // Peregrine
  <>
    <path d="M7 42 17 18l18-7 14 8 7 13-10-4-3 12 6 15H19l5-16Z" />
    <path fill="white" d="m23 32 15-8 10 3-8 7-3 11-16 10 9-15Z" />
    <path fill="currentColor" d="m17 18 19-7 13 8-26 4-10 7Z" />
    <path fill="#ffbf50" d="m47 26 9 4-2 7-4-5-9-1Z" />
    <path d="m33 23 13-2-7 6Z" />
    <path fill="white" d="m34 23 5 1-2 2Z" />
  </>,
  // Owl
  <>
    <path d="M10 12 26 18h12l16-6-4 20-4 18-14 7-14-7-4-18Z" />
    <path fill="currentColor" d="m10 12 22 12 22-12-13 20-9 14-9-14Z" />
    <path fill="white" d="m14 22 8 2 10 8 10-8 8-2-4 13-14 12-14-12Z" />
    <path d="m17 26 12 5-5 4-5-2zm30 0-12 5 5 4 5-2Z" />
    <path fill="#ffad38" d="m27 36 5-4 5 4-5 9Z" />
  </>,
  // Kingfisher
  <>
    <path d="m8 46 6-23-5-3 13-4-5-5 23 6 5 11-4 6-4 15-23 5Z" />
    <path fill="currentColor" d="M9 20 42 21 26 15l-9-4 5 5Zm8 6-9 20 17-9 9-10Z" />
    <path fill="#ffae4b" d="m39 26 22 5-24 3-16 12 9-13Z" />
    <path fill="white" d="m16 25 20-2-13 6zm14 12 10-6-3 16-21 6Z" />
    <circle fill="white" cx="36" cy="24" r="4" />
    <circle cx="37" cy="24" r="2.5" />
  </>,
  // Toucan
  <>
    <path d="M12 51 11 31l9-15 20-1-6 26 6 12Z" />
    <path fill="white" d="m15 29 7-11 16-2-2 18-7 14-11-7Z" />
    <path fill="#fdb231" d="m33 14 14 1 9 9 1 13-7-6-19-3Z" />
    <path fill="currentColor" d="m31 28 2-9 20 8 4 10-9-6Z" />
    <path d="m47 15 9 9 1 13-6-7Z" />
    <circle fill="currentColor" cx="24" cy="26" r="5" />
    <circle cx="24" cy="26" r="3" />
  </>,
  // Penguin
  <>
    <path d="m9 46 7-24 7-11h18l7 11 7 24-10-4-1 9H20l-1-9Z" />
    <path fill="white" d="m17 30 7-11 8 6 8-6 7 11-6 20-9 4-9-4Z" />
    <circle cx="25" cy="28" r="2.5" />
    <circle cx="39" cy="28" r="2.5" />
    <path fill="#f4a92a" d="m26 33 6-3 6 3-6 6Z" />
    <path fill="currentColor" d="m13 29 10 21-8-9zm38 0L41 50l8-9Z" />
  </>,
  // Crane
  <>
    <path d="M13 53 17 41l15-10-7-8-14 3 4-5 12-7 12-5-6 7 15 4-12 4 9 11-15 14Z" />
    <path fill="white" d="M13 53 31 38l6-3-9-10-15 1 12-7 8 2 12 14-6 13Z" />
    <path fill="currentColor" d="m12 26 15-12 11 2-10 2-4 5ZM9 53l16-11-4 5 13-3-9 8Z" />
    <path fill="#ffb641" d="M3 33 13 23l9 2Z" />
    <circle cx="25" cy="22" r="2" />
  </>,
]

const palettes = [
  ['#d2e8ff', '#102b62', '#549afa'],
  ['#e9e0ff', '#3d2475', '#975cf0'],
  ['#c3f4e8', '#123e41', '#17afa0'],
  ['#ffe8ba', '#402229', '#ef6531'],
  ['#f9d2dc', '#60223c', '#e95387'],
  ['#d3e4ff', '#18375d', '#f25c47'],
  ['#f8daea', '#601f50', '#e465ac'],
  ['#caedff', '#143b62', '#1f95cb'],
  ['#ffe2ba', '#70401b', '#ef9234'],
  ['#d3f4db', '#123d39', '#20ac77'],
  ['#d8dcff', '#282c66', '#7a7be5'],
  ['#f7e6d9', '#542f29', '#d05845'],
]
export function Avatar({ id, size = 40 }: { id: string; size?: number }) {
  let seed = 0
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0
  const [bg, ink, tone] = palettes[seed % palettes.length]
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" color={tone} fill={ink}>
      <circle cx="32" cy="32" r="32" fill={bg} />
      {portraits[seed % portraits.length]}
    </svg>
  )
}

/** A small flock, drawn from the same folded wing as the wordmark. */
export function Flight() {
  return (
    <svg
      className="of-flight"
      width="406"
      height="190"
      viewBox="0 0 406 190"
      fill="none"
      aria-hidden="true"
    >
      {Array.from({ length: 13 }, (_, i) => (
        <path
          key={i}
          d={
            'M-32 ' +
            (74 + 9 * i) +
            ' C 130 ' +
            (284 - i * 12) +
            ', 230 ' +
            (141 - i * 13) +
            ', 442 ' +
            (130 - i * 7)
          }
          stroke="#a4c9ff"
          strokeOpacity=".165"
        />
      ))}
      <path
        d="M92 55 181 90 151 105 208 107 286 38 316 35 342 49 304 51 229 128 109 162 161 118Z"
        fill="#458ef8"
      />
      <path d="M92 55 195 102 108 23 246 76 229 92 151 105Z" fill="#93d5ff" />
      <path d="M108 23 245 76 195 102Z" fill="#3672cb" />
      <path d="M195 102 287 38 316 35 342 49 304 51 229 128 109 162 161 118Z" fill="#c5eeff" />
      <path d="M152 105 195 102 297 49 190 131Z" fill="#83c4ff" />
      <path d="M109 162 190 131 297 49 229 128Z" fill="#5f9df0" />
      <path d="M295 42 317 41 302 46Z" fill="#13346a" />
      <path
        d="M300 143 322 150 314 136 333 149 350 138 361 141 349 144 335 157 311 162 321 154Z"
        fill="#75b2ff"
      />
      <path d="M29 90 49 96 37 85 59 93 77 80 85 84 76 85 60 103 40 108 48 100Z" fill="#4385d2" />
    </svg>
  )
}
