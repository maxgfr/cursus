import { expect, test } from 'bun:test'
import * as Y from 'yjs'
import { createWorkspace } from '../../core/model/workspace'
import { virtualClock } from '../../core/ports/clock'
import { seededRng } from '../../core/ports/rng'
import { formatDate } from '../../i18n/format.ts'
import { computeStats } from './compute.ts'

test('a course whose exam date is not a day cannot keep Stats from opening', () => {
  const clock = virtualClock(Date.UTC(2026, 0, 5, 9))
  const ws = createWorkspace(new Y.Doc(), { rng: seededRng(1, clock), clock, deviceId: 'd' })
  // A year typed with five digits in the date field, and what a course package may carry.
  for (const examDate of ['12026-06-01', 'soon', '2026-99-99']) ws.courses.create({ title: examDate, examDate })
  ws.courses.create({ title: 'Law', examDate: '2026-06-01' })
  const { exams } = computeStats(ws, clock.now())
  // As the screen shows them.
  expect(exams.map((e) => formatDate('en', new Date(`${e.examDate}T12:00:00`), 'long'))).toHaveLength(1)
  expect(exams.map((e) => e.title)).toEqual(['Law'])
})
