import { memo, useEffect, useRef, useState } from 'react'
import { animate, m, useMotionValue, useMotionValueEvent, useReducedMotion, useTransform } from 'motion/react'
import type { MotionValue } from 'motion/react'
import { MagicCard, fitCardText } from './MagicCard'
import { BROWSE_TAIL, GAP } from '../hooks/useGeometry'
import type { Geometry } from '../hooks/useGeometry'
import { CARD_FONT, CARD_FONT_WEIGHT, PAD } from '../lib/textLayout'
import type { Card } from '../lib/types'
import { NEW_THREAD_HOME_SPRING, commitsNewThread } from './NewThreadPreview'
import { MagicButton } from './MagicButton'
import type { WandMode } from './MagicButton'

// CardPager v2 (apps/magic-mobile/docs/cardpager-v2.md), in the browser, with
// the capture tray in the keyboard's place. One position (`pos`, the scroll
// offset) and one keyboard progress (`kb`, 0..1) drive everything:
//
//   anchor   = n·step                         the writing surface's slot
//   p        = clamp((pos − anchor)/step)     swipe-up progress past the anchor
//   rise     = draft ? 1 : clamp(p' + 1)      p' = (pos − anchor)/step, unclamped
//   settled  = (draft || n>0) ? 1 − ⅔·kb : 0
//   recede   = draft ? 1 : kb                 an empty card fades WITH the tray
//   editor   = (1 − (1−settled)·p) · rise · recede,  scale 0.92 + 0.08·rise
//   committed i = 1 − ⅔·kb·(1−b) · clamp((pos − i·step)/step),  b = clamp((anchor − pos)/kbH)
//   placeholder = p,  scale 0.92 + 0.08·p
//
// Writing rests at the anchor; browsing rests in [0, browseEnd].

const COMMIT_FRACTION = 0.22
const COMMIT_VELOCITY = 0.9 // pt/ms
const RECALL_DRAG = 90 // tease reaches full opacity
const RECALL_OVERSCROLL = 144
const RECALL_FLICK_PAST = 48
const RECALL_VELOCITY = 1.2
const BROWSE_BUFFER = 12
const BROWSE_BOTTOM_MARGIN = 2 * GAP + BROWSE_TAIL + BROWSE_BUFFER
export const KB_TIMING = { duration: 0.3, ease: [0.38, 0.7, 0.125, 1] as const } // the iOS keyboard curve
const TIMING = { duration: 0.3, ease: [0.33, 1, 0.68, 1] as const } // Easing.out(cubic)
const DISSOLVE_MS = 420
const LONG_PRESS_MS = 500
const DOUBLE_TAP_MS = 300

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** UIKit-style rubber band past an edge. */
function rubber(excess: number, dim: number) {
  return (1 - 1 / ((excess * 0.55) / dim + 1)) * dim
}

interface Props {
  g: Geometry
  cards: Card[] // committed
  active: Card // the writing surface
  writing: boolean // tray up
  kb: MotionValue<number>
  hideActiveText: boolean // a word is in flight onto the writing surface
  dismissBlocked: boolean // lone empty card on a fresh thread
  newX: MotionValue<number> // the new-thread layer: rests at the screen width, 0 = covering
  wandMode: WandMode
  wandBusy: boolean
  onWandTap: () => void
  onWandArm: (m: WandMode) => void
  onNewThread: () => void
  onCommit: () => void
  onDismiss: () => void
  onRecall: () => void
  onEdit: (id: string, text: string) => void
  onDelete: (id: string) => void
  onMenu: (id: string) => void
  onPresent: (id: string) => void
  dissolving: string | null
  onDissolved: (id: string) => void
}

export function CardCanvas(props: Props) {
  const { g, cards, active, writing, kb } = props
  const reduced = useReducedMotion()
  const n = cards.length
  const anchor = n * g.step
  const draft = !!active.text && !props.hideActiveText
  const browseEnd = n === 0 ? 0 : Math.max(0, g.topY + (n - 1) * g.step + g.cardH - g.vh + BROWSE_BOTTOM_MARGIN)

  const pos = useMotionValue(anchor)
  const anim = useRef<{ stop: () => void } | null>(null)
  const to = (target: number, t: object = TIMING) => {
    anim.current?.stop()
    anim.current = reduced ? (pos.set(target), null) : animate(pos, target, t)
  }

  // Keep live values and latest callbacks in a ref for stable gesture handlers.
  const live = useRef({
    anchor,
    browseEnd,
    writing,
    draft,
    n,
    dismissBlocked: props.dismissBlocked,
    g,
    cards,
    active,
    props,
  })
  live.current = {
    anchor,
    browseEnd,
    writing,
    draft,
    n,
    dismissBlocked: props.dismissBlocked,
    g,
    cards,
    active,
    props,
  }

  // ---- Rest targets: every mode change and every commit names its rest ----
  const prev = useRef({ writing, n, anchor })
  useEffect(() => {
    const was = prev.current
    prev.current = { writing, n, anchor }
    if (writing && !was.writing) to(anchor, KB_TIMING) // recall: glide on the tray's clock
    else if (writing && n !== was.n) to(anchor) // commit: the anchor moves one step
    else if (writing && anchor !== was.anchor) {
      // Viewport resized while writing: keep the active card aligned at the new anchor.
      anim.current?.stop()
      pos.set(anchor)
    } else if (!writing) {
      // Browsing's only rest region is [0, browseEnd]: the dismissal glide, or a card deleted under the end.
      const at = pos.get()
      if (at > browseEnd) to(browseEnd)
      else if (at < 0) to(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writing, n, anchor, browseEnd])

  useEffect(() => () => anim.current?.stop(), [])

  // ---- Drag: one gesture engine for both modes ----
  const drag = useRef<{
    id: number
    x0: number
    axis: 'x' | 'y' | null
    lastX: { t: number; x: number }[]
    y0: number
    pos0: number
    last: { t: number; y: number }[]
    moved: boolean
    minPos: number
    armed: boolean
    trayFollow: boolean
  } | null>(null)
  const [tease, setTease] = useState(false)

  // Two-finger pinch out presents the card under the fingers.
  const touches = useRef(new Map<number, { x: number; y: number }>())
  const pinch0 = useRef<number | null>(null)
  const presentAt = (clientY: number) => {
    const L = live.current
    const idx = Math.floor((clientY - L.g.oy - L.g.topY + pos.get()) / L.g.step)
    const all = L.writing ? [...L.cards, L.active] : L.cards
    const card = all[Math.min(Math.max(idx, 0), all.length - 1)]
    if (card?.text) L.props.onPresent(card.id)
  }

  // Stable drag listener pair so window listeners never read stale props or leak on unmount.
  const dragCleanupRef = useRef<(() => void) | null>(null)

  const onPointerDown = (e: React.PointerEvent) => {
    if (!e.isPrimary || drag.current) return
    anim.current?.stop()
    const L = live.current
    const startPos = pos.get()
    drag.current = {
      id: e.pointerId,
      x0: e.clientX,
      axis: null,
      lastX: [{ t: e.timeStamp, x: e.clientX }],
      y0: e.clientY,
      pos0: startPos,
      last: [{ t: e.timeStamp, y: e.clientY }],
      moved: false,
      minPos: startPos,
      // The tease and recall are armed only by a drag that starts inside browse's rest region.
      armed: !L.writing && startPos <= L.browseEnd + 4,
      trayFollow: false,
    }
    setTease(drag.current.armed)

    const onMove = (ev: PointerEvent) => {
      const d = drag.current
      if (!d || ev.pointerId !== d.id) return
      const dy = ev.clientY - d.y0
      const dx = ev.clientX - d.x0
      if (!d.moved && Math.hypot(dx, dy) < 6) return
      d.moved = true
      const cur = live.current
      // One pan, two axes, as in Magic: horizontal is the new-thread swipe, vertical the cards.
      if (!d.axis) d.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
      if (d.axis === 'x') {
        d.lastX.push({ t: ev.timeStamp, x: ev.clientX })
        if (d.lastX.length > 5) d.lastX.shift()
        cur.props.newX.set(Math.min(cur.g.colW, Math.max(0, cur.g.colW + Math.min(0, dx))))
        return
      }
      d.last.push({ t: ev.timeStamp, y: ev.clientY })
      if (d.last.length > 5) d.last.shift()
      let next = d.pos0 - dy
      if (cur.writing) {
        // Writing overscroll is capped at half a card, then rubber-bands.
        const cap = cur.anchor + cur.g.step / 2
        if (next > cap) next = cap + rubber(next - cap, cur.g.step)
        if (next < 0) next = -rubber(-next, cur.g.vh)
        // Interactive dismiss: once the finger crosses the tray's top edge, the tray follows it.
        const trayTop = cur.g.vh - cur.g.trayBlock
        const y = ev.clientY - cur.g.oy
        if (!cur.dismissBlocked && y > trayTop) {
          d.trayFollow = true
          cur.props.kb.set(clamp01(1 - (y - trayTop) / cur.g.trayBlock))
        } else if (d.trayFollow) cur.props.kb.set(1)
      } else {
        if (next < 0) next = -rubber(-next, cur.g.vh)
        if (next > cur.browseEnd) next = cur.browseEnd + rubber(next - cur.browseEnd, cur.g.vh)
      }
      d.minPos = Math.min(d.minPos, next)
      pos.set(next)
    }

    const detach = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = null
    }

    const onUp = (ev: PointerEvent) => {
      touches.current.delete(ev.pointerId)
      if (touches.current.size < 2) pinch0.current = null
      const d = drag.current
      if (!d || ev.pointerId !== d.id) return
      drag.current = null
      detach()
      if (!d.moved) {
        if (d.armed) setTease(false)
        return
      }
      const cur = live.current
      if (d.axis === 'x') {
        if (d.armed) setTease(false)
        const a = d.lastX[0]
        const z = d.lastX[d.lastX.length - 1]
        const vx = ((z.x - a.x) / Math.max(1, z.t - a.t)) * 1000 // px/s
        if (commitsNewThread(cur.g.colW - cur.props.newX.get(), cur.g.colW, vx)) cur.props.onNewThread()
        else animate(cur.props.newX, cur.g.colW, NEW_THREAD_HOME_SPRING)
        return
      }
      const s = d.last
      const vy = s.length < 2 ? 0 : (s[s.length - 1].y - s[0].y) / Math.max(1, s[s.length - 1].t - s[0].t) // pt/ms, +down
      const at = pos.get()

      if (cur.writing) {
        if (d.trayFollow && cur.props.kb.get() < 1) {
          if (vy > 0.3 || cur.props.kb.get() < 0.5) cur.props.onDismiss()
          else animate(cur.props.kb, 1, KB_TIMING)
          if (at > cur.anchor) to(cur.anchor)
          return
        }
        const p = (at - cur.anchor) / cur.g.step
        const browsedDown = d.minPos < cur.anchor - 0.25 * cur.g.step
        if (browsedDown) {
          if (at > cur.anchor) to(cur.anchor)
          else if (at < 0) to(0)
          return
        }
        if (p >= COMMIT_FRACTION || -vy > COMMIT_VELOCITY) {
          if (cur.draft) {
            navigator.vibrate?.(10)
            cur.props.onCommit() // the anchor moves +step; the rest effect glides there
          } else {
            // Dispose: the blank placeholder at p=1 is pixel-identical to the blank editor at the anchor.
            anim.current?.stop()
            const c = animate(pos, cur.anchor + cur.g.step, TIMING)
            anim.current = c
            c.then(() => pos.set(live.current.anchor))
          }
          return
        }
        to(cur.anchor)
        return
      }

      // Browsing.
      const past = at - cur.browseEnd
      if (d.armed && (past > RECALL_OVERSCROLL || (past > RECALL_FLICK_PAST && -vy > RECALL_VELOCITY))) {
        cur.props.onRecall()
        return
      }
      setTease(false)
      anim.current?.stop()
      anim.current = animate(pos, at, {
        type: 'inertia',
        velocity: -vy * 1000,
        min: 0,
        max: cur.browseEnd,
        power: 0.8,
        timeConstant: 325,
        bounceStiffness: 300,
        bounceDamping: 32,
      })
    }

    dragCleanupRef.current = detach
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerup', onUp, { passive: true })
    window.addEventListener('pointercancel', onUp, { passive: true })
  }

  useEffect(() => () => dragCleanupRef.current?.(), [])

  // Desktop: wheel scrolls in browse; a trackpad pinch presents.
  const rootRef = useRef<HTMLDivElement | null>(null)
  const wheelScale = useRef(1)
  const wheelPull = useRef(0)
  const swipeX = useRef(0)
  const wheelPush = useRef(0)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const cur = live.current
      if (e.ctrlKey) {
        wheelScale.current *= Math.exp(-e.deltaY / 100)
        if (wheelScale.current > 1.1) {
          wheelScale.current = 1
          presentAt(e.clientY)
        } else if (wheelScale.current < 0.9) wheelScale.current = 1
        return
      }
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // A trackpad's two-finger swipe left is the new-thread swipe.
        swipeX.current = e.deltaX > 0 ? swipeX.current + e.deltaX : 0
        if (swipeX.current > 120) {
          swipeX.current = 0
          cur.props.onNewThread()
        }
        return
      }
      if (cur.writing) {
        // A trackpad's scroll-down is the drag-down: past a notch, the drawer goes.
        wheelPull.current = e.deltaY < 0 ? wheelPull.current - e.deltaY : 0
        if (wheelPull.current > 80 && !cur.dismissBlocked) {
          wheelPull.current = 0
          cur.props.onDismiss()
        }
        // …and its scroll-up is the swipe up: past a notch, the card commits.
        wheelPush.current = e.deltaY > 0 ? wheelPush.current + e.deltaY : 0
        if (wheelPush.current > 120 && cur.draft) {
          wheelPush.current = 0
          navigator.vibrate?.(10)
          cur.props.onCommit()
        }
        return
      }
      anim.current?.stop()
      pos.set(Math.min(cur.browseEnd, Math.max(0, pos.get() + e.deltaY)))
    }
    const stop = (e: Event) => e.preventDefault()
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('gesturestart', stop)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('gesturestart', stop)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Strip position, and the tease overlay pinned to the editor's slot.
  const stripY = useTransform(pos, (v) => -v)
  const teaseOpacity = useTransform(pos, (v) => (tease ? clamp01((v - browseEnd) / RECALL_DRAG) : 0))
  const teaseScale = useTransform(teaseOpacity, (o) => 0.94 + 0.06 * o)
  const teaseY = useTransform(pos, (v) => g.topY + n * g.step - v)
  useMotionValueEvent(kb, 'change', (v) => {
    if (v >= 0.999 && tease) setTease(false)
  })

  const [editing, setEditing] = useState<string | null>(null)

  return (
    <div
      ref={rootRef}
      className="canvas"
      onPointerDown={(e) => {
        touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (touches.current.size === 2) {
          const [a, b] = [...touches.current.values()]
          pinch0.current = Math.hypot(a.x - b.x, a.y - b.y)
          return
        }
        onPointerDown(e)
      }}
      onPointerMove={(e) => {
        if (!touches.current.has(e.pointerId)) return
        touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (pinch0.current && touches.current.size === 2) {
          const [a, b] = [...touches.current.values()]
          if (Math.hypot(a.x - b.x, a.y - b.y) / pinch0.current > 1.1) {
            pinch0.current = null
            presentAt((a.y + b.y) / 2)
          }
        }
      }}
      onPointerUp={(e) => {
        touches.current.delete(e.pointerId)
        if (touches.current.size < 2) pinch0.current = null
      }}
      onPointerCancel={(e) => {
        touches.current.delete(e.pointerId)
        pinch0.current = null
      }}
    >
      <m.div className="strip" style={{ y: stripY, paddingTop: g.topY, paddingLeft: GAP, paddingRight: GAP }}>
        {cards.map((c, i) => (
          <CommittedSlot
            key={c.id}
            card={c}
            i={i}
            g={g}
            kb={kb}
            n={n}
            pos={pos}
            isEditing={editing === c.id}
            isDissolving={props.dissolving === c.id}
            reduced={!!reduced}
            setEditing={setEditing}
            onEdit={props.onEdit}
            onDelete={props.onDelete}
            onMenu={props.onMenu}
            onDissolved={props.onDissolved}
          />
        ))}
        {/* The writing surface, and the blank placeholder that rises behind a commit. */}
        <EditorSlot
          key={active.id}
          {...props}
          pos={pos}
          draft={draft}
          reduced={!!reduced}
          editing={editing}
          setEditing={setEditing}
        />
        {writing && <PlaceholderSlot g={g} pos={pos} anchor={anchor} />}
      </m.div>

      {!writing && n > 0 && (
        <>
          {/* Recall tease: a full card rising past the end, following the finger. */}
          <m.div
            className="tease"
            aria-hidden="true"
            style={{ y: teaseY, left: GAP, opacity: teaseOpacity, scale: teaseScale }}
          >
            <MagicCard text="" width={g.cardW} height={g.cardH} />
          </m.div>
          {/* Short thread, no scroll range: a transparent tap zone to add a card. */}
          {browseEnd <= 0 && (
            <button
              type="button"
              className="add-zone"
              aria-label="New card"
              style={{ bottom: g.safeBottom + BROWSE_BUFFER }}
              onClick={props.onRecall}
            />
          )}
        </>
      )}
    </div>
  )
}

// ---- Slots ----

const CommittedSlot = memo(function CommittedSlot({
  card,
  i,
  g,
  kb,
  n,
  pos,
  isEditing,
  isDissolving,
  reduced,
  setEditing,
  onEdit,
  onDelete,
  onMenu,
  onDissolved,
}: {
  card: Card
  i: number
  g: Geometry
  kb: MotionValue<number>
  n: number
  pos: MotionValue<number>
  isEditing: boolean
  isDissolving: boolean
  reduced: boolean
  setEditing: (id: string | null) => void
  onEdit: (id: string, text: string) => void
  onDelete: (id: string) => void
  onMenu: (id: string) => void
  onDissolved: (id: string) => void
}) {
  const anchor = n * g.step
  const opacity = useTransform([pos, kb], ([v, k]: number[]) => {
    const b = clamp01((anchor - v) / g.trayBlock)
    const settledC = 1 - (2 / 3) * k * (1 - b)
    const pLive = clamp01((v - i * g.step) / g.step)
    return 1 - (1 - settledC) * pLive
  })
  return (
    <Slot
      id={card.id}
      text={card.text}
      g={g}
      opacity={opacity}
      editing={isEditing}
      dissolving={isDissolving}
      reduced={reduced}
      onDoubleTap={() => setEditing(card.id)}
      onLongPress={() => onMenu(card.id)}
      onEditDone={(t) => {
        setEditing(null)
        if (t.trim()) onEdit(card.id, t)
        else onDelete(card.id)
      }}
      onDissolved={() => onDissolved(card.id)}
    />
  )
})

function EditorSlot(
  props: Props & {
    pos: MotionValue<number>
    draft: boolean
    reduced: boolean
    editing: string | null
    setEditing: (id: string | null) => void
  },
) {
  const { g, cards, active, kb, pos, draft, reduced } = props
  const n = cards.length
  const anchor = n * g.step
  const opacity = useTransform([pos, kb], ([v, k]: number[]) => {
    const pp = clamp01((v - anchor) / g.step)
    const rise = draft ? 1 : clamp01((v - anchor) / g.step + 1)
    const settled = draft || n > 0 ? 1 - (2 / 3) * k : 0
    const recede = draft ? 1 : k
    return (1 - (1 - settled) * pp) * rise * recede
  })
  const scale = useTransform(pos, (v) => 0.92 + 0.08 * (draft ? 1 : clamp01((v - anchor) / g.step + 1)))
  // CardPager: wand = buttonOpacity · clamp(1 − p/0.45) · rise — it fades out over the first 45% of a commit swipe.
  const wandOpacity = useTransform(pos, (v) => {
    const pp = clamp01((v - anchor) / g.step)
    const rise = draft ? 1 : clamp01((v - anchor) / g.step + 1)
    return clamp01(1 - pp / 0.45) * rise
  })
  return (
    <Slot
      id={active.id}
      text={props.hideActiveText ? '' : active.text}
      g={g}
      opacity={opacity}
      scale={scale}
      caret={!active.text}
      shimmer={props.wandBusy}
      overlay={
        props.writing && props.editing !== active.id ? (
          <MagicButton mode={props.wandMode} busy={props.wandBusy} opacity={wandOpacity} onTap={props.onWandTap} onArm={props.onWandArm} />
        ) : null
      }
      editing={props.editing === active.id}
      dissolving={props.dissolving === active.id}
      reduced={reduced}
      onDoubleTap={() => active.text && props.setEditing(active.id)}
      onLongPress={() => active.text && props.onMenu(active.id)}
      onEditDone={(t) => {
        props.setEditing(null)
        if (t.trim()) props.onEdit(active.id, t)
        else props.onDelete(active.id)
      }}
      onDissolved={() => props.onDissolved(active.id)}
    />
  )
}

const PlaceholderSlot = memo(function PlaceholderSlot({ g, pos, anchor }: { g: Geometry; pos: MotionValue<number>; anchor: number }) {
  const pp = useTransform(pos, (v) => clamp01((v - anchor) / g.step))
  const scale = useTransform(pp, (v) => 0.92 + 0.08 * v)
  return (
    <m.div className="slot" style={{ height: g.cardH, marginBottom: GAP, opacity: pp, scale }} aria-hidden="true">
      <MagicCard text="" width={g.cardW} height={g.cardH} caret />
    </m.div>
  )
})

interface SlotProps {
  id: string
  text: string
  g: Geometry
  opacity: MotionValue<number>
  scale?: MotionValue<number>
  caret?: boolean
  shimmer?: boolean
  overlay?: React.ReactNode
  editing: boolean
  dissolving: boolean
  reduced: boolean
  onDoubleTap: () => void
  onLongPress: () => void
  onEditDone: (text: string) => void
  onDissolved: () => void
}

function Slot({ id, text, g, opacity, scale, caret, shimmer, overlay, editing, dissolving, reduced, ...on }: SlotProps) {
  const press = useRef<{ x: number; y: number; timer: number; long: boolean } | null>(null)
  const lastTap = useRef(0)

  useEffect(
    () => () => {
      if (press.current) {
        clearTimeout(press.current.timer)
        press.current = null
      }
    },
    [],
  )

  return (
    <m.div className="slot" data-slot={id} style={{ height: g.cardH, marginBottom: GAP, opacity, scale }}>
      <m.div
        animate={dissolving ? { opacity: 0, scale: 0.88 } : { opacity: 1, scale: 1 }}
        transition={reduced ? { duration: 0 } : { duration: DISSOLVE_MS / 1000, ease: 'easeOut' }}
        onAnimationComplete={() => dissolving && on.onDissolved()}
        onPointerDown={(e) => {
          if (!e.isPrimary) return
          // A press on the Magic button is the button's, not the card's (no card menu, no edit).
          if ((e.target as HTMLElement).closest('.magic-btn-wrap')) return
          const timer = window.setTimeout(() => {
            if (!press.current) return
            press.current.long = true
            navigator.vibrate?.(15)
            on.onLongPress()
          }, LONG_PRESS_MS)
          press.current = { x: e.clientX, y: e.clientY, timer, long: false }
        }}
        onPointerMove={(e) => {
          const pr = press.current
          if (pr && Math.hypot(e.clientX - pr.x, e.clientY - pr.y) > 8) {
            clearTimeout(pr.timer)
            press.current = null
          }
        }}
        onPointerUp={() => {
          const pr = press.current
          press.current = null
          if (!pr) return
          clearTimeout(pr.timer)
          if (pr.long) return
          const now = performance.now()
          if (now - lastTap.current < DOUBLE_TAP_MS) {
            lastTap.current = 0
            on.onDoubleTap()
          } else lastTap.current = now
        }}
        onPointerCancel={() => {
          if (press.current) clearTimeout(press.current.timer)
          press.current = null
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <MagicCard
          text={editing ? '' : text}
          width={g.cardW}
          height={g.cardH}
          caret={caret && !editing}
          className={shimmer ? 'shimmer' : undefined}
        >
          {editing && <CardEditor initial={text} width={g.cardW} height={g.cardH} onDone={on.onEditDone} />}
        </MagicCard>
        {overlay}
      </m.div>
    </m.div>
  )
}

/** Edit in place: the card's own words, refitted on every keystroke like the app. */
function CardEditor({ initial, width, height, onDone }: { initial: string; width: number; height: number; onDone: (t: string) => void }) {
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const done = useRef(false)
  const finish = (t: string) => {
    if (done.current) return
    done.current = true
    onDone(t)
  }
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const fit = fitCardText(value || 'M', width, height)
  return (
    <textarea
      ref={ref}
      className="card-editor"
      value={value}
      aria-label="Edit card"
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') finish(initial)
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          ref.current?.blur()
        }
      }}
      style={{
        inset: PAD,
        width: width - 2 * PAD,
        fontFamily: CARD_FONT,
        fontWeight: CARD_FONT_WEIGHT,
        fontSize: fit.fontSize,
        lineHeight: `${fit.lineHeight}px`,
      }}
    />
  )
}
