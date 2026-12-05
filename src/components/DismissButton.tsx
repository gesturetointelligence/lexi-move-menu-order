import { memo } from 'react'
import { m, useReducedMotion, useTransform } from 'motion/react'
import type { MotionValue } from 'motion/react'

// Magic's keyboard toolbar Dismiss (components/cards/KeyboardToolbar.tsx): a
// glass, icon-only `keyboard.chevron.compact.down`, 12pt above the keyboard at
// the right edge. Here it sits on the drawer and rides it up and down.

function ChevronCompactDown() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 10l7 4 7-4" />
    </svg>
  )
}

interface Props {
  kb: MotionValue<number>
  trayBlock: number
  hidden: boolean
  onDismiss: () => void
}

export const DismissButton = memo(function DismissButton({ kb, trayBlock, hidden, onDismiss }: Props) {
  const reduced = useReducedMotion()
  const y = useTransform(kb, (v) => -v * trayBlock)
  const opacity = useTransform(kb, (v) => (hidden ? 0 : Math.max(0, (v - 0.6) / 0.4)))
  return (
    <m.button
      type="button"
      className="glass-dismiss"
      aria-label="Dismiss"
      style={{ y, opacity, pointerEvents: hidden ? 'none' : 'auto' }}
      whileTap={reduced ? undefined : { scale: 0.92 }}
      onClick={onDismiss}
    >
      <ChevronCompactDown />
    </m.button>
  )
})
