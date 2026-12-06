import { expect, test } from 'bun:test'
import fc from 'fast-check'
import { propertyRuns } from './support/propertyRuns'

test('fake-indexeddb is preloaded', () => {
  expect(typeof indexedDB.open).toBe('function')
})

test('fast-check runs', () => {
  fc.assert(
    fc.property(fc.integer(), (n) => n + 0 === n),
    { numRuns: propertyRuns() },
  )
})
