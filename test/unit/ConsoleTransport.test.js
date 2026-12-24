/* eslint-env jest */
const { Writable } = require('node:stream')
const ConsoleTransport = require('../../src/ConsoleTransport')

const events = Object.freeze({ error: 'error', finish: 'finish' })

describe('ConsoleTransport', () => {
  const { _stdout, _stderr } = console

  const useStreams = (stdout, stderr) => Object.assign(console, { _stdout: stdout, _stderr: stderr })

  afterEach(() => useStreams(_stdout, _stderr))

  const heldStream = () => {
    const writes = []
    const stream = new Writable({ write: (chunk, encoding, callback) => writes.push(callback) })
    return { stream, release: async () => { while (writes.length) { writes.shift()(); await new Promise(resolve => setImmediate(resolve)) } } }
  }

  test('finishes once stdout and stderr have taken what was written to them', async () => {
    const [stdout, stderr] = [heldStream(), heldStream()]
    useStreams(stdout.stream, stderr.stream)
    stdout.stream.write('record')
    stderr.stream.write('record')
    const transport = new ConsoleTransport()
    let finished = false
    transport.once(events.finish, () => { finished = true })
    transport.end()

    await new Promise(resolve => setImmediate(resolve))
    expect(finished).toBe(false)
    await stdout.release()
    expect(finished).toBe(false)
    await stderr.release()
    expect(finished).toBe(true)
  })

  test('ends with the error of a stream that is closed', async () => {
    const { stream } = heldStream()
    stream.destroy()
    useStreams(new Writable({ write: (chunk, encoding, callback) => callback() }), stream)
    const transport = new ConsoleTransport()
    const failed = new Promise(resolve => transport.once(events.error, resolve))
    transport.end()

    expect((await failed).code).toBe('ERR_STREAM_DESTROYED')
  })
})
