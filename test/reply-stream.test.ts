/**
 * The reply stream stays in step with the commands.
 *
 * Every transport queues the lines it receives, and `EbbCommands.command`
 * takes the first queued line as its reply. A line nobody reads therefore
 * shifts every later reply by one, and each command reads its predecessor's
 * answer. These tests leave such lines behind the ways the firmware actually
 * does (QS's trailing OK, ES's two-line reply, a stray line from a read that
 * timed out) and check that the next command still reads its own reply.
 *
 * Replies are the firmware's legacy-mode (default) formats:
 * https://evil-mad.github.io/EggBot/ebb.html
 */

import { describe, it, expect } from 'bun:test'
import { EbbCommands } from '../src/backends/ebb-protocol.ts'
import { EBBBackend } from '../src/backends/ebb.ts'
import { NodeSerialTransport } from '../src/backends/node-serial.ts'
import { PlotEmitter } from '../src/core/events.ts'
import { FakeEbbTransport } from './helpers/fake-ebb-transport.ts'

/** A fake board that tracks its step counters, so QS and HM mean something. */
function countingBoard() {
  const board = { s1: 0, s2: 0 }
  const transport = new FakeEbbTransport((cmd) => {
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
  return { board, transport }
}

const profile = {
  name: 'test',
  speedPendown: 80,
  speedPenup: 80,
  penPosDown: 30,
  penPosUp: 60,
  accel: 50,
} as const

describe('EbbCommands reply stream', () => {
  it('querySteps reads its own trailing OK', async () => {
    const { board, transport } = countingBoard()
    const ebb = new EbbCommands(transport)
    board.s1 = 1234
    board.s2 = -321
    expect(await ebb.querySteps()).toEqual({ steps1: 1234, steps2: -321 })
    // The OK was consumed, so the next command reads its own reply.
    expect(await ebb.command('QM')).toBe('QM,0,0,0,0')
  })

  it('querySteps accepts the future-mode reply, which has no OK', async () => {
    const transport = new FakeEbbTransport((cmd) =>
      cmd === 'QS' ? 'QS,10,-20' : cmd === 'QM' ? 'QM,0,0,0,0' : 'OK')
    const ebb = new EbbCommands(transport)
    expect(await ebb.querySteps()).toEqual({ steps1: 10, steps2: -20 })
    expect(await ebb.command('QM')).toBe('QM,0,0,0,0')
  })

  it('queryMotors skips a stale OK without sending a second QM', async () => {
    const { transport } = countingBoard()
    const ebb = new EbbCommands(transport)
    // An earlier command's reply that nobody read.
    await transport.write('SC,10,60000\r')
    const qmBefore = transport.countByHead('QM')
    const { moving } = await ebb.queryMotors()
    expect(moving).toBe(false)
    expect(transport.countByHead('QM')).toBe(qmBefore + 1)
    expect(await ebb.command('V')).toContain('Firmware Version')
  })

  it('emergencyStop reads both lines of its reply', async () => {
    const { transport } = countingBoard()
    const ebb = new EbbCommands(transport)
    await ebb.emergencyStop()
    expect(await ebb.command('QM')).toBe('QM,0,0,0,0')
  })

  it('resync discards any number of stray lines', async () => {
    const { transport } = countingBoard()
    const ebb = new EbbCommands(transport)
    // Three unread replies: an OK, a QS data line and its OK.
    await transport.write('SC,10,60000\r')
    await transport.write('QS\r')
    await ebb.resync()
    expect(await ebb.command('QM')).toBe('QM,0,0,0,0')
  })
})

describe('EBBBackend stays in step across a stop and a home', () => {
  it('homes and plots again after an aborted plot', async () => {
    const { board, transport } = countingBoard()
    const backend = new EBBBackend(transport)
    await backend.connect()
    // Small and near the origin: the backend really waits out pen moves and
    // HM's travel time.
    const strokes = Array.from({ length: 8 }, (_, i) => ({
      points: [
        { x: 1, y: 1 + i },
        { x: 4, y: 1 + i },
        { x: 4, y: 1.5 + i },
      ],
    }))

    // Abort partway through, as a Stop button would.
    const ctl = new AbortController()
    const lmBefore = transport.countByHead('LM')
    const origWrite = transport.write.bind(transport)
    transport.write = async (bytes) => {
      await origWrite(bytes)
      if (transport.countByHead('LM') - lmBefore === 12) ctl.abort()
    }
    const r = await backend.runStrokes(profile, strokes, new PlotEmitter(), ctl.signal, {
      optimize: 0,
    })
    transport.write = origWrite
    expect(r.aborted).toBe(true)
    expect(board.s1 !== 0 || board.s2 !== 0).toBe(true)

    // Before the fix this read a stale reply: `QS: expected OK after
    // "QM,0,0,0,0"` or `HM rejected: ...`.
    await backend.homeMachine()
    expect(board).toEqual({ s1: 0, s2: 0 })

    const again = await backend.runStrokes(profile, strokes.slice(0, 3), new PlotEmitter(), undefined, {
      optimize: 0,
    })
    expect(again.aborted).toBe(false)
  }, 30_000)
})

describe('NodeSerialTransport', () => {
  it('keeps a line that arrives while no read is waiting', async () => {
    // Exercise the line splitter directly; opening a real port needs hardware.
    const t = new NodeSerialTransport() as unknown as {
      rFd: number; wFd: number; stream: object; lineBuffer: string
      processBuffer(): void
      readLine(ms: number): Promise<string>
    }
    t.rFd = 0
    t.wFd = 0
    t.stream = {}
    // QS's legacy reply, both lines in one chunk.
    t.lineBuffer = '1234,-321\n\rOK\r\n'
    const first = t.readLine(100)
    t.processBuffer()
    expect(await first).toBe('1234,-321')
    // Upstream dropped this line: it arrived before anyone asked for it.
    expect(await t.readLine(100)).toBe('OK')
  })
})
