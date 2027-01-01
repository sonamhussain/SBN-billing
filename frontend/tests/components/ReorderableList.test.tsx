import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ReorderableList } from '../../src/shared/ui/ReorderableList.tsx'

const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
const list = (onMove: (id: string, to: number) => void, { items = rows, disabled = false, reorderable = true } = {}) => (
  <ReorderableList items={items} itemLabel={(row) => `row ${row.id}`} maxHeight="max-h-40" reorderable={reorderable} disabled={disabled} onMove={onMove}>
    {(row) => <span>{row.id}</span>}
  </ReorderableList>
)
const grip = (id: string) => screen.getByRole('button', { name: new RegExp(`^Reorder row ${id},`) })
// jsdom has no layout: row N occupies y = N*100 to N*100+100.
const layOut = () =>
  screen.getAllByRole('listitem').forEach((row, index) => {
    Object.defineProperties(row, { offsetTop: { value: index * 100 }, offsetHeight: { value: 100 } })
  })
// Presses the grip in the middle of its row, as laid out above.
const drag = (id: string, toY: number) => {
  fireEvent.pointerDown(grip(id), { button: 0, clientY: rows.findIndex((row) => row.id === id) * 100 + 50 })
  fireEvent.pointerMove(grip(id), { clientY: toY })
  fireEvent.pointerUp(grip(id))
}

// jsdom refuses to capture a scripted pointer, because no real pointer is down.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test('dragging a grip reports the position the row was dropped at', () => {
  const onMove = vi.fn()
  render(list(onMove))
  layOut()
  drag('a', 290)
  expect(onMove).toHaveBeenLastCalledWith('a', 2)
  drag('c', 110)
  expect(onMove).toHaveBeenLastCalledWith('c', 1)
  drag('a', 110)
  expect(onMove).toHaveBeenLastCalledWith('a', 1)
  expect(onMove).toHaveBeenCalledTimes(3)
})

test('a row dropped where it was, or with Escape pressed, is not moved', () => {
  const onMove = vi.fn()
  render(list(onMove))
  layOut()
  drag('b', 150)
  drag('b', 190)
  drag('b', 110)
  fireEvent.pointerDown(grip('a'), { button: 0, clientY: 100 })
  fireEvent.pointerMove(grip('a'), { clientY: 290 })
  fireEvent.keyDown(grip('a'), { key: 'Escape' })
  fireEvent.pointerUp(grip('a'))
  expect(onMove).not.toHaveBeenCalled()
})

test('scrolling the list under a held row counts as moving it', () => {
  const onMove = vi.fn()
  render(list(onMove))
  layOut()
  fireEvent.pointerDown(grip('a'), { button: 0, clientY: 50 })
  screen.getByRole('list').scrollTop = 200
  fireEvent.pointerMove(grip('a'), { clientY: 51 })
  fireEvent.pointerUp(grip('a'))
  expect(onMove).toHaveBeenCalledWith('a', 2)
})

test('the list scrolls inside its own height only from the third row on', () => {
  const view = render(list(vi.fn(), { items: rows.slice(0, 2) }))
  expect(screen.getByRole('list').className).not.toMatch(/overflow|max-h/)
  view.rerender(list(vi.fn()))
  expect(screen.getByRole('list').className).toMatch(/overflow-y-auto max-h-40/)
})

test('arrow keys move a row by one place and stop at both ends', () => {
  const onMove = vi.fn()
  render(list(onMove))
  fireEvent.keyDown(grip('b'), { key: 'ArrowUp' })
  expect(onMove).toHaveBeenLastCalledWith('b', 0)
  fireEvent.keyDown(grip('b'), { key: 'ArrowDown' })
  expect(onMove).toHaveBeenLastCalledWith('b', 2)
  fireEvent.keyDown(grip('a'), { key: 'ArrowUp' })
  fireEvent.keyDown(grip('c'), { key: 'ArrowDown' })
  expect(onMove).toHaveBeenCalledTimes(2)
})

test('a disabled list ignores the grip; one row or no permission shows none', () => {
  const onMove = vi.fn()
  const view = render(list(onMove, { disabled: true }))
  layOut()
  drag('a', 290)
  fireEvent.keyDown(grip('b'), { key: 'ArrowUp' })
  expect(onMove).not.toHaveBeenCalled()
  view.rerender(list(onMove, { reorderable: false }))
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  view.rerender(list(onMove, { items: rows.slice(0, 1) }))
  expect(screen.queryAllByRole('button')).toHaveLength(0)
})
