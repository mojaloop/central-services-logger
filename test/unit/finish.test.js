/* eslint-env jest */
const { execFileSync, spawn } = require('node:child_process')
const dgram = require('node:dgram')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const winston = require('winston')
const UdpTransport = require('../../src/UdpTransport')

const streamEvents = Object.freeze({ close: 'close', data: 'data', error: 'error', finish: 'finish', message: 'message' })
const loggerPath = JSON.stringify(require.resolve('../../src/index'))

describe('finish', () => {
  let lifecycle

  const createLoggerWith = transport => {
    const logger = winston.createLogger({ transports: [transport] })
    lifecycle.register(logger)
    return logger
  }

  const createLogger = () => {
    const records = []
    const stream = new PassThrough({ objectMode: true })
    stream.on(streamEvents.data, record => records.push(record.message))
    return { logger: createLoggerWith(new winston.transports.Stream({ stream })), records }
  }

  const failing = failure => new (class extends winston.Transport {
    log (info, callback) { setImmediate(callback, failure) }
  })()

  const logSlowly = message => {
    const received = []
    createLoggerWith(new (class extends winston.Transport {
      log (info, callback) {
        setTimeout(() => {
          received.push(info.message)
          callback()
        }, 50)
      }
    })()).info(message)
    return received
  }

  const settled = promise => promise.then(() => 'resolved', error => error)

  const fakeTimeouts = () => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })

  beforeEach(() => {
    jest.isolateModules(() => {
      lifecycle = require('../../src/lib/finish')
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  test('ends every logger and resolves once they have written their records', async () => {
    const loggers = [createLogger(), createLogger()]
    const finished = []
    loggers.forEach(({ logger }, index) => {
      logger.once(streamEvents.finish, () => finished.push(index))
      logger.info(`record ${index}`)
    })

    await lifecycle.finish()

    expect(finished.sort()).toEqual([0, 1])
    expect(loggers.map(({ records }) => records)).toEqual([['record 0'], ['record 1']])
  })

  test('passes every record to the transports before it ends them', async () => {
    const received = []
    const transport = new (class extends winston.Transport {
      log (info, callback) {
        received.push(info.message)
        setImmediate(callback)
      }
    })()
    const logger = createLoggerWith(transport)
    const errors = []
    logger.on(streamEvents.error, error => errors.push(error))
    transport.on(streamEvents.error, error => errors.push(error))
    const records = Array.from({ length: 200 }, (_, index) => `record ${index}`)
    records.forEach(message => logger.info(message))

    await lifecycle.finish()

    expect(errors).toEqual([])
    expect(received).toEqual(records)
  })

  test('writes records logged after it to stderr, at the logger level, without throwing', async () => {
    const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { logger, records } = createLogger()
    await lifecycle.finish()

    expect(() => logger.info('late', { password: 'secret' })).not.toThrow()
    logger.debug('below the level')

    expect(records).toEqual([])
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0]).toMatch(/ - info: late -\t\{"password":"\[REDACTED\]"\}\n$/)
  })

  test('waits for the other destinations, then rejects with the error of the failed one', async () => {
    const failure = new Error('disk full')
    const failed = createLoggerWith(failing(failure))
    for (let i = 0; i < 5; i++) failed.info('lost')
    const received = logSlowly('kept')

    await expect(lifecycle.finish()).rejects.toBe(failure)
    expect(received).toEqual(['kept'])
  })

  test('rejects with every error when several destinations failed', async () => {
    const failures = [new Error('disk full'), new Error('connection refused')]
    failures.forEach(failure => createLoggerWith(failing(failure)).info('lost'))

    const outcome = await settled(lifecycle.finish())

    expect(outcome).toBeInstanceOf(AggregateError)
    expect(outcome.errors).toEqual(failures)
    expect(outcome.message).toBe('disk full; connection refused')
  })

  test.each([
    ['the logger is closed', (logger, transport) => logger.close()],
    ['a transport is destroyed', (logger, transport) => transport.destroy()]
  ])('rejects when %s before it has written its records', async (_name, close) => {
    const transport = new (class extends winston.Transport { log () {} })()
    const logger = createLoggerWith(transport)
    logger.info('never written')
    const received = logSlowly('kept')

    const outcome = settled(lifecycle.finish())
    await new Promise(resolve => setImmediate(resolve))
    close(logger, transport)

    expect((await outcome).message).toMatch(/closed before it had written every record/)
    expect(received).toEqual(['kept'])
  })

  test('resolves when a logger has records and no transport', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const { logger } = createLogger()
    logger.clear()
    logger.info('nowhere to go')

    await expect(lifecycle.finish()).resolves.toBeUndefined()
  })

  test('resolves at once when every logger is closed', async () => {
    const { logger } = createLogger()
    logger.close()

    await expect(lifecycle.finish()).resolves.toBeUndefined()
  })

  test('rejects when a logger fails to end', async () => {
    const { logger } = createLogger()
    const endError = new Error('end failed')
    jest.spyOn(logger, 'end').mockImplementation(() => { throw endError })

    await expect(lifecycle.finish()).rejects.toBe(endError)
  })

  test('waits for a transport however long it stays silent', async () => {
    fakeTimeouts()
    const silentMs = 10 * 60 * 1000
    createLoggerWith(new (class extends winston.Transport {
      log (info, callback) {
        setTimeout(callback, silentMs)
      }
    })()).info('written late')

    const outcome = settled(lifecycle.finish())
    await jest.advanceTimersByTimeAsync(silentMs - 1)
    const early = await Promise.race([outcome, Promise.resolve('pending')])
    await jest.advanceTimersByTimeAsync(1)

    expect(early).toBe('pending')
    expect(await outcome).toBe('resolved')
  })

  test('waits for every UDP datagram, however slow the sends', async () => {
    fakeTimeouts()
    const step = 5000
    const sent = []
    jest.spyOn(dgram.Socket.prototype, 'send').mockImplementation((datagram, port, host, callback) => {
      setTimeout(() => {
        sent.push(JSON.parse(datagram).message)
        callback(null)
      }, step)
    })
    const logger = createLoggerWith(new UdpTransport({ host: '127.0.0.1', mtu: 65000, max: 65000 }))
    const queued = ['first', 'second', 'third', 'fourth']
    queued.forEach(message => logger.info(message))

    let finished = false
    const outcome = settled(lifecycle.finish()).finally(() => { finished = true })
    for (let datagram = 1; datagram < queued.length; datagram++) await jest.advanceTimersByTimeAsync(step)
    expect(finished).toBe(false)
    await jest.advanceTimersByTimeAsync(step)

    expect(await outcome).toBe('resolved')
    expect(sent).toEqual(queued)
  })
})

describe('a process that finishes the logger', () => {
  const children = new Set()
  const sockets = new Set()
  const { CSL_LOG_TRANSPORT, ...env } = process.env

  const SLOW_READER_MS = 500

  const run = (script, extraEnv = {}, readAfterMs = 0) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { env: { ...env, ...extraEnv } })
    children.add(child)
    let stdout = ''
    let stderr = ''
    setTimeout(() => {
      child.stdout.on(streamEvents.data, chunk => { stdout += chunk })
      child.stderr.on(streamEvents.data, chunk => { stderr += chunk })
    }, readAfterMs)
    child.on(streamEvents.error, reject)
    child.on(streamEvents.close, code => resolve({ code, stdout, stderr }))
  })

  const count = (text, part) => text.split(part).length - 1

  const withLogFile = async use => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csl-finish-'))
    try {
      return await use(path.join(dir, 'combined.log'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  afterEach(() => {
    children.forEach(child => child.kill())
    children.clear()
    sockets.forEach(socket => socket.close())
    sockets.clear()
  })

  test('writes every pending record to the file transport', () => withLogFile(async filename => {
    const { code } = await run(`
      const Logger = require(${loggerPath})
      for (let i = 0; i < 2000; i++) Logger.info('pending record ' + i)
      Logger.finish().then(() => process.exit(0))
    `, { CSL_LOG_TRANSPORT: 'file', CSL_TRANSPORT_FILE_OPTIONS__filename: filename })

    expect(code).toBe(0)
    expect(count(fs.readFileSync(filename, 'utf8'), ': pending record ')).toBe(2000)
  }))

  test('lets an uncaught exception handler write its crash record before it exits', () => withLogFile(async filename => {
    const { code } = await run(`
      const Logger = require(${loggerPath})
      process.on('uncaughtException', async error => {
        Logger.error('crashed', error)
        await Logger.finish()
        process.exit(2)
      })
      for (let i = 0; i < 2000; i++) Logger.info('pending record ' + i)
      setImmediate(() => { throw new Error('fatal to file') })
    `, { CSL_LOG_TRANSPORT: 'file', CSL_TRANSPORT_FILE_OPTIONS__filename: filename })
    const written = fs.readFileSync(filename, 'utf8')

    expect(code).toBe(2)
    expect(count(written, ': pending record ')).toBe(2000)
    expect(count(written, 'crashed fatal to file')).toBe(1)
  }))

  test('writes every record to the console, however slowly it is read', async () => {
    const { code, stdout } = await run(`
      const Logger = require(${loggerPath})
      for (let i = 0; i < 5000; i++) Logger.info('pending record ' + i + 'x'.repeat(100))
      Logger.finish().then(() => process.exit(0))
    `, {}, SLOW_READER_MS)

    expect(code).toBe(0)
    expect(count(stdout, ': pending record ')).toBe(5000)
  })

  test('writes every long record to a file that is slow', () => withLogFile(async filename => {
    execFileSync('mkfifo', [filename])
    let written = ''
    setTimeout(() => fs.createReadStream(filename).on(streamEvents.data, chunk => { written += chunk }), SLOW_READER_MS)
    const { code } = await run(`
      const Logger = require(${loggerPath})
      for (let i = 0; i < 300; i++) Logger.info('pending record ' + i + 'x'.repeat(5000))
      Logger.finish().then(() => process.exit(0))
    `, { CSL_LOG_TRANSPORT: 'file', CSL_TRANSPORT_FILE_OPTIONS__filename: filename })
    await new Promise(resolve => setImmediate(resolve))

    expect(code).toBe(0)
    expect(count(written, ': pending record ')).toBe(300)
  }))

  test('finishes after more than maxsize was logged before the file was open', () => withLogFile(async filename => {
    const { code } = await run(`
      const Logger = require(${loggerPath})
      for (let i = 0; i < 200; i++) Logger.info('pending record ' + i + 'x'.repeat(100))
      setTimeout(() => process.exit(9), 3000)
      Logger.finish().then(() => process.exit(0))
    `, { CSL_LOG_TRANSPORT: JSON.stringify({ file: { filename, maxsize: 1000 } }) })

    expect(code).toBe(0)
  }))

  test.each([
    ['nothing else runs', ''],
    ['a server is listening', "require('node:http').createServer().listen(0, '127.0.0.1')"]
  ])('ends a crashed process with code 1 when the log file has failed and %s', (_name, setup) => withLogFile(async filename => {
    const { code, stdout, stderr } = await run(`
      const Logger = require(${loggerPath})
      process.on('uncaughtException', async error => {
        process.exitCode = 1
        Logger.error('uncaught exception', error)
        await Logger.finish().catch(console.error)
        process.exit()
      })
      ${setup}
      for (let i = 0; i < 2000; i++) Logger.info('pending record ' + i)
      setTimeout(() => { throw new Error('fatal') }, 200)
    `, { CSL_LOG_TRANSPORT: JSON.stringify({ file: { filename: path.dirname(filename) }, console: {} }) })

    expect(code).toBe(1)
    expect(stderr).toContain('The log file has failed')
    expect(count(stdout, ': pending record ')).toBe(2000)
    expect(stdout).toContain('uncaught exception fatal')
  }))

  test.each([
    ['console', '{}'],
    ['udp', JSON.stringify({ host: '127.0.0.1', port: 9 })]
  ])('reports an error thrown by a listener of the %s transport as an uncaught exception', async (name, options) => {
    const { code } = await run(`
      process.on('unhandledRejection', () => process.exit(8))
      process.on('uncaughtException', () => process.exit(7))
      const Logger = require(${loggerPath})
      Logger.transports[0].once('finish', () => { throw new Error('listener failed') })
      Logger.info('record')
      Logger.finish()
    `, { CSL_LOG_TRANSPORT: `{"${name}":${options}}` })

    expect(code).toBe(7)
  })

  test('does not throw for records logged after it while nobody reads stderr', async () => {
    const { code, stdout } = await run(`
      const Logger = require(${loggerPath})
      Logger.finish().then(() => {
        for (let i = 0; i < 2000; i++) Logger.info('late record ' + 'x'.repeat(100))
        console.log('all logged')
      })
    `, {}, SLOW_READER_MS)

    expect(code).toBe(0)
    expect(stdout).toContain('all logged')
  })

  test('delivers every http record before it resolves', async () => {
    let received = 0
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        received++
        res.end('{}')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { code, stderr } = await run(`
        const Logger = require(${loggerPath})
        for (let i = 0; i < 2000; i++) Logger.info('pending record ' + i)
        Logger.finish().then(() => process.exit(0))
      `, { CSL_LOG_TRANSPORT: JSON.stringify({ http: { host: '127.0.0.1', port: server.address().port, path: '/' } }) })

      expect(stderr).not.toContain('write after end')
      expect(code).toBe(0)
      expect(received).toBe(2000)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  test('sends a record split across datagrams before it resolves', async () => {
    const receiver = dgram.createSocket('udp4')
    sockets.add(receiver)
    const received = []
    const complete = new Promise(resolve => receiver.on(streamEvents.message, datagram => {
      received.push(datagram)
      if (Buffer.concat(received).toString().endsWith('\n')) resolve(JSON.parse(Buffer.concat(received)))
    }))
    await new Promise(resolve => receiver.bind(0, '127.0.0.1', resolve))
    const { port } = receiver.address()

    const [{ code }, record] = await Promise.all([
      run(`
        const Logger = require(${loggerPath})
        Logger.info('x'.repeat(1000))
        Logger.finish().then(() => process.exit(0))
      `, { CSL_LOG_TRANSPORT: JSON.stringify({ udp: { host: '127.0.0.1', port, mtu: 100, max: 1048576 } }) }),
      complete
    ])

    expect(code).toBe(0)
    expect(received.length).toBeGreaterThan(1)
    expect(record).toMatchObject({ level: 'info', message: 'x'.repeat(1000) })
  })
})
