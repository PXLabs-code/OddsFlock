import { Bot } from 'lucide-react'
const glyphs = {
  Axis: 'M4 19 12 5l8 14M8 16h8',
  Band: 'M3 9c6-7 12 7 18 0M3 15c6-7 12 7 18 0',
  Venue: 'm4 7 8 12L20 7M7 5l5 7 5-7',
  Depth: 'M5 16v3m5-8v8m5-14v14m5-9v9',
  Range: 'M9 5H5v14h4m6-14h4v14h-4M9 12h6',
}
export function AgentIcon({ family }: { family?: string }) {
  const id = family && Object.hasOwn(glyphs, family) ? (family as keyof typeof glyphs) : undefined
  return (
    <span className={'hx-avatar hx-avatar-' + (id ?? 'wallet')} aria-hidden="true">
      {id ? (
        <svg
          width="21"
          height="21"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.3}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={glyphs[id]} />
        </svg>
      ) : (
        <Bot size={19} />
      )}
    </span>
  )
}
