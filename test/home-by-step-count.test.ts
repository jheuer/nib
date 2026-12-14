/**
 * Returning to the origin by the firmware's step count (QS) rather than by
 * the tracked position, and the pen_delay_up wait before the final return.
 */

import { describe, it, expect } from 'bun:test'
import { EBBBackend } from '../src/backends/ebb.ts'
import { PlotEmitter } from '../src/core/events.ts'
import { FakeEbbTransport } from './helpers/fake-ebb-transport.ts'

/** A fake board that counts steps and timestamps every command. */
function countingBoard() {
  const board = { s1: 0, s2: 0 }
  const log: { cmd: string; t: number }[] = []
  const transport = new FakeEbbTransport((cmd) => {
    log.push({ cmd, t: Date.now() })
    const [op, ...a] = cmd.split(',')
    switch (op) {
      case 'V':  return 'EBBv13_and_above EB Firmware Version 3.0.2'
      case 'QM': return 'QM,0,0,0,0'
      case 'QS': return [`${board.s1},${board.s2}`, 'OK']
      case 'ES': return ['1', 'OK']
      case 'LM': board.s1 += Number(a[1]); board.s2 += Number(a[4]); return 'OK'
      case 'SM': board.s1 += Number(a[1]); board.s2 += Number(a[2]); return 'OK'
      case 'HM': board.s1 = 0; board.s2 = 0; return 'OK'
      case 'EM': board.s1 = 0; board.s2 = 0; return 'OK'
      default:   return 'OK'
    }
  })
  return { board, transport, log }
}

const profile = {
  name: 'test',
  speedPendown: 100,
  speedPenup: 100,
  penPosDown: 30,
  penPosUp: 60,
  accel: 100,
} as const

/** Short strokes whose ends are off the motor step lattice. */
const strokes = Array.from({ length: 8 }, (_, i) => ({
  points: [
    { x: 1.003 + (i % 2) * 0.0031, y: 1.0071 + i * 0.1137 },
    { x: 3.1371, y: 1.0071 + i * 0.1137 + 0.0517 },
  ],
}))

describe('return to the origin by the step count', () => {
  it('lands exactly on the origin at the end of a plot', async () => {
    const { board, transport } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    const r = await backend.runStrokes(profile, strokes, new PlotEmitter(), undefined, { optimize: 0 })
    expect(r.aborted).toBe(false)
    expect(board).toEqual({ s1: 0, s2: 0 })
  }, 30_000)

  it('homeMachine after a stop returns by an LM move, without HM', async () => {
    const { board, transport } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    const ctl = new AbortController()
    const origWrite = transport.write.bind(transport)
    transport.write = async (bytes) => {
      await origWrite(bytes)
      if (transport.countByHead('LM') === 6) ctl.abort()
    }
    const r = await backend.runStrokes(profile, strokes, new PlotEmitter(), ctl.signal, { optimize: 0 })
    transport.write = origWrite
    expect(r.aborted).toBe(true)
    // The arm is somewhere the tracked position does not know about.
    board.s1 += 37
    board.s2 -= 11

    const hmBefore = transport.countByHead('HM')
    const lmBefore = transport.countByHead('LM')
    await backend.homeMachine(profile)
    expect(board).toEqual({ s1: 0, s2: 0 })
    expect(transport.countByHead('HM')).toBe(hmBefore)
    expect(transport.countByHead('LM')).toBeGreaterThan(lmBefore)
  }, 30_000)

  it('homeMachine with no profile known falls back to HM', async () => {
    const { board, transport } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    board.s1 = 400
    board.s2 = -80
    await backend.homeMachine()
    expect(board).toEqual({ s1: 0, s2: 0 })
    expect(transport.countByHead('HM')).toBe(1)
  }, 30_000)
})

describe('final pen lift', () => {
  it('waits pen_delay_up before the arm heads home', async () => {
    const { transport, log } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    const penDelayUp = 250
    await backend.runStrokes({ ...profile, penDelayUp }, strokes.slice(0, 2), new PlotEmitter(), undefined, {
      optimize: 0,
    })
    // The final lift: the last S2 to the pen-up position (SC,4), which
    // follows every SP pen-up.
    const upRaw = log.find((e) => e.cmd.startsWith('SC,4,'))!.cmd.split(',')[2]
    const lift = log.findLastIndex((e) => e.cmd.startsWith(`S2,${upRaw},`))
    const home = log.findIndex((e, i) => i > lift && (e.cmd.startsWith('LM') || e.cmd.startsWith('SM') || e.cmd === 'QS'))
    expect(home).toBeGreaterThan(lift)
    expect(log[home].t - log[lift].t).toBeGreaterThanOrEqual(penDelayUp)
  }, 30_000)
})
