/**
 * SP,1 raises the pen and SP,0 lowers it (EBB command reference: SP,1 moves
 * the servo to Servo_Min, which SC,4 sets to the pen-up position; SP,0 to
 * Servo_Max, SC,5). Both SP and the S2 that follows it go through the
 * motion FIFO, and SP holds it for its duration, so a swapped SP sends the
 * pen the wrong way for that long before the S2 corrects it: a dip onto the
 * paper at the origin when a plot starts, and every lift and drop late by
 * the servo time.
 */

import { describe, it, expect } from 'bun:test'
import { plotStrokes, geom, type BrowserPlotOptions } from '../src/browser.ts'
import { FakeEbbTransport } from './helpers/fake-ebb-transport.ts'

const profile: BrowserPlotOptions['profile'] = {
  speedPendown: 80,
  speedPenup:   80,
  penPosDown:   20,
  penPosUp:     50,
  accel:        50,
}

const isMotion = (c: string) => c.startsWith('LM,') || c.startsWith('SM,')

async function plotTwoStrokes(): Promise<string[]> {
  const transport = new FakeEbbTransport()
  await plotStrokes(
    [
      geom.line({ x: 5, y: 5 }, { x: 10, y: 5 }),
      geom.line({ x: 20, y: 5 }, { x: 25, y: 5 }),
    ],
    { transport, profile, optimize: 0 },
  )
  return transport.commands
}

describe('pen lift commands', () => {
  it('never lowers the pen before the arm first moves', async () => {
    const cmds = await plotTwoStrokes()
    const firstMotion = cmds.findIndex(isMotion)
    expect(firstMotion).toBeGreaterThan(0)
    const before = cmds.slice(0, firstMotion)
    expect(before.some(c => c.startsWith('SP,1'))).toBe(true)
    expect(before.some(c => c.startsWith('SP,0'))).toBe(false)
  })

  it('sends each SP to the same position as the S2 that follows it', async () => {
    const cmds = await plotTwoStrokes()
    const upRaw   = cmds.find(c => c.startsWith('SC,4,'))!.split(',')[2]
    const downRaw = cmds.find(c => c.startsWith('SC,5,'))!.split(',')[2]
    let checked = 0
    cmds.forEach((c, i) => {
      if (!c.startsWith('SP,')) return
      const next = cmds[i + 1]
      if (!next?.startsWith('S2,')) return
      expect(next.split(',')[1]).toBe(c.startsWith('SP,1') ? upRaw : downRaw)
      checked++
    })
    expect(checked).toBeGreaterThanOrEqual(4)
  })

  it('lowers the pen once per stroke', async () => {
    const cmds = await plotTwoStrokes()
    expect(cmds.filter(c => c.startsWith('SP,0')).length).toBe(2)
  })
})
