import { GripVertical } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

// FE-04.1 — a bordered list whose rows are put in order with a grip at the right edge: drag it with a mouse or
// finger, or focus it and press the up or down arrow key. The list never reorders itself: it reports the wanted
// position and shows the order it is given, so the saved order is the only one displayed. From the third row
// on, the list keeps the given height and scrolls with its own scroll bar.

type Drag = { id: string; to: number; startY: number; offset: number }

export function ReorderableList<T extends { id: string }>({
  items,
  itemLabel,
  maxHeight,
  reorderable,
  disabled,
  onMove,
  children,
}: {
  items: T[]
  itemLabel: (item: T) => string
  maxHeight: string
  reorderable: boolean
  disabled: boolean
  onMove: (id: string, toIndex: number) => void
  children: (item: T) => ReactNode
}) {
  const listRef = useRef<HTMLUListElement>(null)
  const refocusId = useRef('')
  const pointerY = useRef(0)
  const [drag, setDrag] = useState<Drag | null>(null)
  const order = items.map((item) => item.id).join()

  // A keyboard move re-renders the rows, so the same row's grip gets the focus back once the list is usable again.
  useEffect(() => {
    if (disabled || refocusId.current === '') return
    if (document.activeElement === document.body)
      listRef.current?.querySelector<HTMLButtonElement>(`[data-grip="${refocusId.current}"]`)?.focus()
    refocusId.current = ''
  }, [disabled, order])

  // Everything is measured inside the list (offsets ignore the drag transform), so scrolling the list or the page
  // under a held row is part of its movement. A row passes another once its leading edge crosses that row's middle,
  // so tall rows need no long drag, and it cannot leave the list.
  const listY = (clientY: number) => {
    const list = listRef.current
    return list ? clientY - list.getBoundingClientRect().top + list.scrollTop : 0
  }
  const follow = (clientY: number) =>
    setDrag((current) => {
      const rows = [...(listRef.current?.children ?? [])] as HTMLElement[]
      const from = rows.findIndex((row) => row.dataset.row === current?.id)
      if (!current || from < 0) return current
      const { offsetTop, offsetHeight } = rows[from]
      const last = rows[rows.length - 1]
      const furthest = last.offsetTop + last.offsetHeight - offsetTop - offsetHeight
      const offset = Math.max(-offsetTop, Math.min(furthest, listY(clientY) - current.startY))
      const top = offsetTop + offset
      const to = rows.filter((row, index) => {
        const middle = row.offsetTop + row.offsetHeight / 2
        return index < from ? top >= middle : index > from && top + offsetHeight > middle
      }).length
      return offset === current.offset && to === current.to ? current : { ...current, offset, to }
    })

  // While a row is held near an edge, the list (or, once it is at its end, the page) scrolls towards that edge.
  const dragId = drag?.id
  useEffect(() => {
    if (!dragId) return
    const timer = window.setInterval(() => {
      const list = listRef.current
      if (!list) return
      const y = pointerY.current
      const box = list.getBoundingClientRect()
      const step = y < Math.max(box.top, 56) + 24 ? -6 : y > Math.min(box.bottom, window.innerHeight) - 24 ? 6 : 0
      if (step !== 0) {
        const before = list.scrollTop
        list.scrollTop += step
        if (list.scrollTop === before && (y < 80 || y > window.innerHeight - 24)) window.scrollBy(0, step)
      }
      follow(y)
    }, 16)
    return () => window.clearInterval(timer)
  }, [dragId])

  const start = (event: PointerEvent<HTMLButtonElement>, id: string, index: number) => {
    if (disabled || event.button !== 0) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    pointerY.current = event.clientY
    setDrag({ id, to: index, startY: listY(event.clientY), offset: 0 })
  }
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    pointerY.current = event.clientY
    if (drag) follow(event.clientY)
  }
  const drop = () => {
    if (!drag) return
    setDrag(null)
    if (!disabled && items[drag.to]?.id !== drag.id) onMove(drag.id, drag.to)
  }
  const press = (event: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
    if (event.key === 'Escape') setDrag(null)
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
    if (step === 0) return
    event.preventDefault()
    if (disabled || drag || !items[index + step]) return
    refocusId.current = id
    onMove(id, index + step)
  }

  const others = drag ? items.filter((item) => item.id !== drag.id) : []
  const rowStyle = (id: string) => {
    if (!drag) return ''
    if (drag.id === id) return 'relative z-10 bg-white shadow-md'
    if (others[drag.to]?.id === id) return 'shadow-[inset_0_3px_0_0_var(--sbn-accent)]'
    if (drag.to === others.length && others.at(-1)?.id === id) return 'shadow-[inset_0_-3px_0_0_var(--sbn-accent)]'
    return ''
  }

  return (
    <ul ref={listRef} className={`relative divide-y divide-slate-200 rounded-md border border-slate-200 ${items.length > 2 ? `overflow-y-auto ${maxHeight}` : ''}`}>
      {items.map((item, index) => (
        <li
          key={item.id}
          data-row={item.id}
          className={`flex items-stretch ${rowStyle(item.id)}`}
          style={drag?.id === item.id ? { transform: `translateY(${drag.offset}px)` } : undefined}
        >
          <div className="min-w-0 flex-1">{children(item)}</div>
          {reorderable && items.length > 1 && (
            <button
              type="button"
              data-grip={item.id}
              aria-disabled={disabled}
              aria-label={`Reorder ${itemLabel(item)}, position ${index + 1} of ${items.length}. Drag, or press the up or down arrow key.`}
              title="Drag to reorder"
              className={`flex w-10 shrink-0 touch-none items-center justify-center border-l border-slate-200 text-slate-400 ${
                disabled ? 'cursor-not-allowed opacity-50' : 'cursor-grab hover:bg-slate-100 hover:text-slate-700 active:cursor-grabbing'
              }`}
              onPointerDown={(event) => start(event, item.id, index)}
              onPointerMove={move}
              onPointerUp={drop}
              onPointerCancel={() => setDrag(null)}
              onKeyDown={(event) => press(event, item.id, index)}
            >
              <GripVertical aria-hidden="true" size={20} />
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}
