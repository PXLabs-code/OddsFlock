'use client'
import { useRef } from 'react'
import { Search, X } from 'lucide-react'

/** Search stays local to the current list. Keep the reset target on touch screens. */
export function SearchField({
  className,
  en,
  label,
  placeholder,
  value,
  maxLength,
  onChange,
}: {
  className: string
  en: boolean
  label: string
  placeholder: string
  value: string
  maxLength: number
  onChange: (value: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const reset = () => {
    onChange('')
    input.current?.focus()
  }
  return (
    <div className={className}>
      <Search size={16} aria-hidden="true" />
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        maxLength={maxLength}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value && !e.nativeEvent.isComposing) {
            e.preventDefault()
            reset()
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="ax-search-clear"
          onClick={reset}
          aria-label={en ? 'Clear search' : '清空搜索'}
        >
          <X size={17} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
