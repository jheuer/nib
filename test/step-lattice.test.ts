/**
 * The arm is where it is tracked. Each move is converted to whole motor steps
 * on its own, so a target that is not on the step lattice loses up to half a
 * step per axis per move, and the losses accumulate: strokes land further and
 * further from where they were asked for, the return home (by the tracked
 * position) misses the origin, and a second pass with another pen does not
 * register with the first.
 */

import { describe, it, expect } from 'bun:test'
import { EBBBackend } from '../src/backends/ebb.ts'
import { PlotEmitter } from '../src/core/events.ts'
import { FakeEbbTransport } from './helpers/fake-ebb-transport.ts'

/** A fake board that counts the steps each motor is told to take, and
 *  records where the arm is at every pen-down: the S2 that drives the servo
 *  to the SC,5 position, which follows every SP pen-down. */
function countingBoard() {
  const board = { s1: 0, s2: 0 }
  const penDowns: { s1: number; s2: number }[] = []
  let downRaw = ''
  const transport = new FakeEbbTransport((cmd) => {
    const [op, ...a] = cmd.split(',')
    if (op === 'SC' && a[0] === '5') downRaw = a[1]
    if (op === 'S2' && a[0] === downRaw) penDowns.push({ ...board })
    switch (op) {
      case 'V':  return 'EBBv13_and_above EB Firmware Version 3.0.2'
      case 'QM': return 'QM,0,0,0,0'
      case 'QS': return [`${board.s1},${board.s2}`, 'OK']
      case 'LM': board.s1 += Number(a[1]); board.s2 += Number(a[4]); return 'OK'
      case 'SM': board.s1 += Number(a[1]); board.s2 += Number(a[2]); return 'OK'
      case 'EM': board.s1 = 0; board.s2 = 0; return 'OK'
      default:   return 'OK'
    }
  })
  return { board, transport, penDowns }
}

/** The motor counts of the nearest reachable point (CoreXY, 80 steps/mm). */
const stepsAt = (p: { x: number; y: number }) => ({
  s1: Math.round((p.x + p.y) * 80) + 0, // + 0 turns -0 into 0
  s2: Math.round((p.x - p.y) * 80) + 0,
})

const profile = {
  name: 'test',
  speedPendown: 100,
  speedPenup: 100,
  penPosDown: 30,
  penPosUp: 60,
  accel: 100,
} as const

describe('step lattice', () => {
  it('starts every stroke exactly at its nearest reachable point', async () => {
    const { board, transport, penDowns } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    // Short hatch-like strokes whose deltas repeat: the rounding errors of
    // repeated deltas lean one way and add up rather than cancel.
    const strokes = Array.from({ length: 12 }, (_, i) => ({
      points: [
        { x: 1.003 + (i % 2) * 0.0031, y: 1.0071 + i * 0.1137 },
        { x: 3.1371, y: 1.0071 + i * 0.1137 + 0.0517 },
      ],
    }))
    const r = await backend.runStrokes(profile, strokes, new PlotEmitter(), undefined, {
      optimize: 0,
    })
    expect(r.aborted).toBe(false)
    // No drift: each pen-down lands on the snapped start of its stroke...
    expect(penDowns).toEqual(strokes.map((st) => stepsAt(st.points[0])))
    // ...and the return home lands on the origin.
    expect(board).toEqual({ s1: 0, s2: 0 })
  }, 30_000)
})
