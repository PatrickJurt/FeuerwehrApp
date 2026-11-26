import { describe, expect, it } from 'vitest'
import { sections } from '../../sections.ts'
import { buildTrendPoints, getTrendThresholdCrossings } from './components/AlarmIndexTool.tsx'
import { buildAlarmIndexModel, classifyAlarmIndex, computeAlarmIndexAt } from './alarmIndex.ts'
import { filterByKeywords, filterByRange, getRange, normalizeKeyword } from './filters.ts'
import { parseOperations } from './parser.ts'
import { computeDistribution } from './stats.ts'

const SAMPLE = `03.10.2026\t01:18 Uhr; B / C Ereignis
02.10.2026\t15:18 Uhr; Hilfeleistung (Sichtschutz)
19.09.2026\t16:30 Uhr; BMA-Alarm
garbage
31.02.2026\t10:00 Uhr; Ungültig
`

describe('parseOperations', () => {
  it('parses valid lines and reports invalid ones', () => {
    const { operations, invalidLines } = parseOperations(SAMPLE)
    expect(operations).toHaveLength(3)
    expect(operations[0].date).toEqual(new Date(2026, 9, 3, 1, 18))
    expect(operations[0].description).toBe('B / C Ereignis')
    expect(invalidLines).toHaveLength(2)
  })
})

describe('filters', () => {
  const { operations } = parseOperations(SAMPLE)
  const noCustom = { from: null, to: null }

  it('normalizes keyword input', () => {
    expect(normalizeKeyword('  BMA  ')).toBe('bma')
  })

  it('filters by ordered include/exclude keyword rules', () => {
    expect(
      filterByKeywords(operations, [
        { keyword: 'bma', mode: 'include' },
        { keyword: 'hilfe', mode: 'include' },
      ]),
    ).toHaveLength(2)
    expect(filterByKeywords(operations, [])).toHaveLength(3)
    expect(filterByKeywords(operations, [{ keyword: 'brand', mode: 'include' }])).toHaveLength(0)
  })

  it('applies later matching rules with higher priority', () => {
    const custom = [
      { date: new Date(2026, 0, 1, 12, 0), description: 'Fahrzeugbrand Einsatz' },
      { date: new Date(2026, 0, 1, 13, 0), description: 'Brandmeldeanlage' },
    ]
    const rules = [
      { keyword: 'brand', mode: 'include' as const },
      { keyword: 'fahrzeug', mode: 'exclude' as const },
    ]
    const result = filterByKeywords(custom, rules)
    expect(result).toHaveLength(1)
    expect(result[0].description).toBe('Brandmeldeanlage')
  })

  it('filters by timeframe', () => {
    const now = new Date(2026, 9, 25)
    expect(filterByRange(operations, getRange('1m', now, noCustom))).toHaveLength(2)
    expect(filterByRange(operations, getRange('all', now, noCustom))).toHaveLength(3)
  })

  it('includes the whole end day for custom ranges', () => {
    const range = { from: new Date(2026, 9, 3), to: new Date(2026, 9, 3) }
    expect(filterByRange(operations, range)).toHaveLength(1)
  })
})

describe('computeDistribution', () => {
  const { operations } = parseOperations(SAMPLE)

  it('computes hourly percentages', () => {
    const buckets = computeDistribution(operations, 'hour')
    expect(buckets).toHaveLength(24)
    expect(buckets[1].count).toBe(1)
    expect(buckets[1].percent).toBeCloseTo(33.33, 1)
  })

  it('starts weekdays on Monday', () => {
    const buckets = computeDistribution(operations, 'weekday')
    expect(buckets[0].label).toBe('Mo')
    expect(buckets.reduce((s, b) => s + b.count, 0)).toBe(3)
  })

  it('covers the year range and handles empty input', () => {
    expect(computeDistribution(operations, 'year').map((b) => b.label)).toEqual(['2026'])
    expect(computeDistribution([], 'year')).toEqual([])
    expect(computeDistribution([], 'month')[0].percent).toBe(0)
  })

  it('builds 168 weekhour buckets and assigns counts by weekday/hour', () => {
    const buckets = computeDistribution(operations, 'weekhour')
    expect(buckets).toHaveLength(168)
    expect(buckets[111].label).toBe('Fr 15')
    expect(buckets[111].count).toBe(1)
    expect(buckets[121].label).toBe('Sa 01')
    expect(buckets[121].count).toBe(1)
    expect(buckets[136].label).toBe('Sa 16')
    expect(buckets[136].count).toBe(1)
    expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(3)
  })
})

describe('sections', () => {
  it('exposes the alarm index as an independent app section', () => {
    expect(sections.map((section) => section.id)).toContain('alarmindex')
    expect(sections.some((section) => section.id === 'einsaetze' && section.title === 'Einsätze')).toBe(true)
  })
})

describe('alarmIndex', () => {
  const sparse: ReturnType<typeof parseOperations>['operations'] = [
    { date: new Date(2026, 0, 5, 10, 0), description: 'Probealarm' },
    { date: new Date(2026, 0, 12, 10, 0), description: 'Probealarm' },
    { date: new Date(2026, 0, 19, 10, 0), description: 'Probealarm' },
    { date: new Date(2026, 0, 26, 10, 0), description: 'Probealarm' },
  ]

  it('returns a positive index even for unseen weekhour slots', () => {
    const model = buildAlarmIndexModel(sparse)
    const unseen = new Date(2026, 0, 7, 3, 30)
    expect(computeAlarmIndexAt(model, unseen)).toBeGreaterThan(0)
  })

  it('assigns a higher index to strongly represented weekhour patterns', () => {
    const model = buildAlarmIndexModel(sparse)
    const frequent = new Date(2026, 0, 5, 10, 0)
    const rare = new Date(2026, 0, 5, 18, 0)
    expect(computeAlarmIndexAt(model, frequent)).toBeGreaterThan(computeAlarmIndexAt(model, rare))
  })

  it('classifies bands according to thresholds', () => {
    expect(classifyAlarmIndex(0.69).band).toBe('low')
    expect(classifyAlarmIndex(0.7).band).toBe('normal')
    expect(classifyAlarmIndex(1.3).band).toBe('elevated')
    expect(classifyAlarmIndex(2.0).band).toBe('high')
  })

  it('orders threshold crossings by the direction of the line', () => {
    expect(getTrendThresholdCrossings(0.6, 1.9)).toEqual([0.7, 1.3])
    expect(getTrendThresholdCrossings(1.9, 0.6)).toEqual([1.3, 0.7])
  })

  it('builds every hourly point in the selected week, including a month boundary', () => {
    const model = buildAlarmIndexModel(sparse)
    const points = buildTrendPoints(model, new Date(2026, 0, 31, 10))
    expect(points).toHaveLength(168)
    expect(points[0].label).toBe('Mo 00:00')
    expect(points[167].label).toBe('So 23:00')
    expect(points[130].value).toBe(computeAlarmIndexAt(model, new Date(2026, 0, 31, 10)))
    expect(points[167].value).toBe(computeAlarmIndexAt(model, new Date(2026, 1, 1, 23)))
  })
})
