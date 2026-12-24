/* eslint-env jest */
const http = require('node:http')
const net = require('node:net')
const HttpTransport = require('../../src/HttpTransport')

const events = Object.freeze({ data: 'data', end: 'end', error: 'error', finish: 'finish', request: 'request', warn: 'warn' })

describe('HttpTransport', () => {
  let server
  let port
  let requests
  let paths
  let respond

  const createTransport = options => new HttpTransport({ host: '127.0.0.1', port, ...options })
  const finished = transport => new Promise(resolve => transport.once(events.finish, resolve))
  const log = (transport, message) => transport.log({ level: 'info', message }, () => {})

  beforeEach(async () => {
    requests = []
    paths = []
    respond = res => res.end('{}')
    server = http.createServer((req, res) => {
      let body = ''
      req.on(events.data, chunk => { body += chunk })
      req.on(events.end, () => {
        requests.push(JSON.parse(body))
        paths.push(req.url)
        respond(res)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    port = server.address().port
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  test('finishes only after every request has its response', async () => {
    const held = []
    let bothArrived
    const arrived = new Promise(resolve => { bothArrived = resolve })
    respond = res => {
      held.push(res)
      if (held.length === 2) bothArrived()
    }
    const transport = createTransport()
    let transportFinished = false
    const done = finished(transport).then(() => { transportFinished = true })
    log(transport, 'first')
    log(transport, 'second')
    transport.end()

    await arrived
    await new Promise(resolve => setImmediate(resolve))
    expect(transportFinished).toBe(false)
    held.forEach(res => res.end('{}'))
    await done

    expect(requests.map(record => record.message)).toEqual(['first', 'second'])
  })

  test('finishes at once with nothing in flight', async () => {
    const transport = createTransport()
    const done = finished(transport)
    transport.end()
    await done

    expect(requests).toEqual([])
  })

  test('sends a waiting batch when it ends', async () => {
    const transport = createTransport({ batch: true, batchCount: 10, batchInterval: 60000, path: 'logs' })
    const done = finished(transport)
    const messages = ['a', 'b', 'c']
    messages.forEach(message => log(transport, message))
    transport.end()
    await done

    expect(requests).toHaveLength(1)
    expect(requests[0].map(record => record.message)).toEqual(messages)
    expect(paths).toEqual(['/logs'])
  })

  const answers = {
    refused: res => {
      res.statusCode = 500
      res.end('{}')
    },
    truncated: res => {
      res.writeHead(200, { 'content-length': 100 })
      res.write('{}', () => res.destroy())
    }
  }

  test.each([
    ['answered with an error', answers.refused, 'Invalid HTTP Status Code: 500'],
    ['cut off in the middle of the answer', answers.truncated, 'The connection was closed before the response was complete']
  ])('a request %s before the end is a warning only', async (_name, answer, message) => {
    respond = answer
    const transport = createTransport()
    const warned = new Promise(resolve => transport.once(events.warn, resolve))
    log(transport, 'lost')
    expect((await warned).message).toBe(message)

    const failed = jest.fn()
    transport.once(events.error, failed)
    const done = finished(transport)
    transport.end()
    await done
    expect(failed).not.toHaveBeenCalled()
  })

  test.each([
    ['answered with an error', answers.refused, 'Invalid HTTP Status Code: 500'],
    ['cut off in the middle of the answer', answers.truncated, 'The connection was closed before the response was complete']
  ])('ends with an error when a request is %s after the end', async (_name, answer, message) => {
    respond = answer
    const transport = createTransport()
    const failed = new Promise(resolve => transport.once(events.error, resolve))
    log(transport, 'lost')
    transport.end()

    expect((await failed).message).toBe(message)
  })

  test('counts a request once when the server answers early and then resets the connection', async () => {
    const early = net.createServer(socket => {
      socket.on(events.error, () => {})
      socket.once(events.data, () => {
        socket.write('HTTP/1.1 413 Too Large\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}')
        socket.pause()
        setTimeout(() => socket.resetAndDestroy(), 20)
      })
    })
    await new Promise(resolve => early.listen(0, '127.0.0.1', resolve))
    const transport = createTransport({ port: early.address().port })
    const warnings = []
    transport.on(events.warn, warning => warnings.push(warning.message))
    log(transport, 'x'.repeat(20e6))
    while (transport.inFlight) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 50))
    await new Promise(resolve => early.close(resolve))

    expect(transport.inFlight).toBe(0)
    expect(warnings).toEqual(['Invalid HTTP Status Code: 413'])
  })

  test('sends the authorization, path and headers it is configured with', async () => {
    const seen = []
    server.prependListener(events.request, req => seen.push(req.headers.authorization, req.headers['x-source'], req.url))
    for (const auth of [{ bearer: 'value' }, { username: 'user', password: 'pass' }]) {
      const transport = createTransport({ auth, path: '/logs', headers: { 'x-source': 'test' } })
      const done = finished(transport)
      log(transport, 'record')
      transport.end()
      await done
    }

    expect(seen).toEqual(['Bearer value', 'test', '/logs', `Basic ${btoa('user:pass')}`, 'test', '/logs'])
  })
})
