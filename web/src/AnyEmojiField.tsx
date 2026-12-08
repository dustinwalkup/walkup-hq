import { useId, useState } from 'react'
import { initialsOf, isSingleEmoji, lastGrapheme } from './emoji.ts'
import { inkFor } from './color.ts'
import { MEMBER_EMOJI } from './types.ts'
import { t } from './i18n.ts'

/** "Any emoji" picker to pair with a curated emoji-swatch grid: shows the current choice as a
 * selected tile (custom emojis aren't in the grid, so this is the only place they're visible) next
 * to an empty input that opens the emoji keyboard. A valid entry replaces the value and clears the
 * input. Accepts exactly one grapheme cluster (ZWJ families, skin tones, flags, keycaps);
 * `allowInitials` also accepts a 1-2 letter initial (members only; chores require an emoji). */
export function AnyEmojiField({ value, onChange, allowInitials }: { value: string; onChange: (v: string) => void; allowInitials?: boolean }) {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const errorId = useId()
  return (
    <div className="any-emoji">
      <div className="emoji-swatch active any-emoji-current" role="img" aria-label={value ? t('Current: {value}', { value }) : t('None picked')}>{value || '?'}</div>
      <label className="any-emoji-field">
        <span>{allowInitials ? t('Any emoji or initial') : t('Any emoji')}</span>
        <input
          type="text"
          inputMode="text"
          enterKeyHint="done"
          aria-invalid={!!error || undefined}
          aria-describedby={error ? errorId : undefined}
          placeholder={t('Type or paste one')}
          value={draft}
          onChange={e => {
            const raw = e.target.value.trim()
            // Letters are typed one at a time, so they stay in the box: 1-2 is an initial, more is an error.
            if (/^[A-Za-z]+$/.test(raw)) {
              setDraft(raw)
              if (allowInitials && raw.length <= 2) { onChange(raw); setError('') }
              else setError(allowInitials ? t('Initials are 1-2 letters') : t('Pick a single emoji'))
              return
            }
            // Anything else: keep the newest character, which replaces the value if it's an emoji.
            const v = lastGrapheme(e.target.value)
            if (v && isSingleEmoji(v)) { onChange(v); setDraft(''); setError(''); return }
            setDraft(v)
            setError(v ? (allowInitials ? t('Pick one emoji, or a 1-2 letter initial') : t('Pick a single emoji')) : '')
          }}
        />
      </label>
      {error && <div className="settings-row-sub any-emoji-error" id={errorId} role="alert">{error}</div>}
    </div>
  )
}

/** A member's avatar: the curated emoji grid, their initials (from `name`, on their `color`), plus
 * any emoji or a 1-2 letter initial. Member edit (Settings) and a profile's picture sheet share it. */
export function AvatarPicker({ value, onChange, name = '', color }: { value: string; onChange: (v: string) => void; name?: string; color?: string }) {
  const initials = initialsOf(name)
  const initialsId = useId()
  return (
    <div className="field">
      <label>{t('Avatar')}</label>
      <div className="emoji-swatch-row">
        {MEMBER_EMOJI.map(e => <button key={e} className={`emoji-swatch ${value === e ? 'active' : ''}`} aria-pressed={value === e} onClick={() => onChange(e)}>{e}</button>)}
      </div>
      {initials.length > 0 && (
        <div className="avatar-initials" role="group" aria-labelledby={initialsId}>
          <span className="settings-row-sub" id={initialsId}>{t('Or their initial')}</span>
          <div className="emoji-swatch-row">
            {initials.map(i => (
              <button key={i} className={`emoji-swatch avatar-initial ${value === i ? 'active' : ''}`} aria-pressed={value === i} onClick={() => onChange(i)}
                style={color ? { background: color, color: inkFor(color) } : undefined}>{i}</button>
            ))}
          </div>
        </div>
      )}
      <AnyEmojiField value={value} onChange={onChange} allowInitials />
    </div>
  )
}
