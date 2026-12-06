import { expect, test } from 'bun:test'
import { propertyRuns, simulationTimeout } from '../support/propertyRuns'

test('a property run count cannot silently disable tests', () => {
  expect(propertyRuns(100, '1000')).toBe(1000)
  expect(propertyRuns(100, '5000')).toBe(5000)
  for (const raw of ['', '0', '-1', '1.5', 'NaN', 'Infinity', 'oops', '9007199254740992']) {
    expect(() => propertyRuns(100, raw)).toThrow('FC_RUNS must be a positive integer')
  }
})

test('deep simulations have time for every case while normal gates retain their timeouts', () => {
  expect(simulationTimeout(120_000, 100)).toBe(120_000)
  expect(simulationTimeout(300_000, 1000)).toBe(300_000)
  expect(simulationTimeout(120_000, 5000)).toBe(600_000)
  expect(simulationTimeout(300_000, 5000)).toBe(1_500_000)
})
