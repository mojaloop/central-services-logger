/* eslint-env jest */
const UdpTransport = require('../../src/UdpTransport')
const dgram = require('dgram')
const sinon = require('sinon')

describe('UdpTransport', () => {
  test('should handle messages', () => {
    const udpTransport = new UdpTransport()
    udpTransport._stream.createSocket()
    udpTransport._stream.handleMessage(JSON.stringify({ method: 'restart' }))
    udpTransport._stream.handleMessage('null')
    udpTransport._stream.handleMessage('')
    expect(true).toBe(true) // Verifies no exception thrown
  })

  test('should use random id prefix', () => {
    const udpTransport = new UdpTransport({ id: true })
    udpTransport._stream.write({ message: 'test' }, 'utf8', () => {})
    expect(true).toBe(true) // Verifies no exception thrown
  })

  test('should split only big messages', (done) => {
    const udpTransport = new UdpTransport({ id: '00112233445566778899aabbccddeeff' })
    const socketSendStub = sinon.stub(dgram.Socket.prototype, 'send').callsFake((msg, port, host, callback) => {
      callback(null)
    })

    udpTransport._stream.write({ message: 'test' }, 'utf8', () => {})
    udpTransport._stream.write('0'.repeat(1500), 'utf8', () => {
      expect(socketSendStub.calledThrice).toBe(true)
      expect(socketSendStub.firstCall.args[0].slice(0, 16)).toEqual(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))
      expect(socketSendStub.firstCall.args[0].slice(16)).toEqual(Buffer.from(JSON.stringify({ message: 'test' }) + '\n', 'utf8'))
      expect(socketSendStub.secondCall.args[0].slice(0, 16)).toEqual(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))
      expect(socketSendStub.secondCall.args[0].slice(16)).toEqual(Buffer.from('"' + '0'.repeat(1400 - 16 - 1)))
      expect(socketSendStub.thirdCall.args[0].slice(0, 16)).toEqual(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))
      expect(socketSendStub.thirdCall.args[0].slice(16)).toEqual(Buffer.from('0'.repeat(100 + 16 + 1) + '"\n'))
      socketSendStub.restore()
      done()
    })
  })

  test('should skip big messages', (done) => {
    const udpTransport = new UdpTransport({ max: 10 })
    const socketSendStub = sinon.stub(dgram.Socket.prototype, 'send').callsFake((msg, port, host, callback) => {
      callback(null)
    })
    udpTransport._stream.write({ message: 'test' }, 'utf8', () => {
      expect(socketSendStub.notCalled).toBe(true)
      socketSendStub.restore()
      done()
    })
  })

  test('should handle errors', () => {
    const udpTransport = new UdpTransport({ max: 10 })
    udpTransport._stream.emit('error', new Error('test'))
    udpTransport._stream.end(new Error('test'))
    expect(true).toBe(true) // Verifies no exception thrown
  })

  test('should ignore DNS errors', () => {
    const udpTransport = new UdpTransport({ host: 'invalidhost' })
    udpTransport._stream.write({ message: 'test' }, 'utf8', () => {})
    expect(true).toBe(true) // Verifies no exception thrown
  })

  test('should handle send error and recreate socket', (done) => {
    const udpTransport = new UdpTransport({ id: '00112233445566778899aabbccddeeff' })
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const createSocketSpy = jest.spyOn(udpTransport._stream, 'createSocket')

    const socketSendStub = sinon.stub(dgram.Socket.prototype, 'send').callsFake((msg, port, host, callback) => {
      callback(new Error('Send error'))
    })

    udpTransport._stream.write({ message: 'test' }, 'utf8', () => {
      expect(consoleErrorSpy).toHaveBeenCalled()
      expect(createSocketSpy).toHaveBeenCalled()
      socketSendStub.restore()
      consoleErrorSpy.mockRestore()
      done()
    })
  })

  test('should handle send error during frame sending', (done) => {
    const udpTransport = new UdpTransport({ id: '00112233445566778899aabbccddeeff' })
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    // First call succeeds, second call fails
    let callCount = 0
    const socketSendStub = sinon.stub(dgram.Socket.prototype, 'send').callsFake((msg, port, host, callback) => {
      callCount++
      if (callCount === 1) {
        callback(null) // First frame succeeds
      } else {
        callback(new Error('Send error on second frame'))
      }
    })

    // Send a message larger than MTU to trigger multiple frames
    udpTransport._stream.write('0'.repeat(1500), 'utf8', () => {
      expect(consoleErrorSpy).toHaveBeenCalled()
      socketSendStub.restore()
      consoleErrorSpy.mockRestore()
      done()
    })
  })

  test('should call _destroy and close socket', (done) => {
    const udpTransport = new UdpTransport()
    const socketCloseSpy = jest.spyOn(udpTransport._stream.socket, 'close')

    udpTransport._stream.destroy(null, (err) => {
      expect(err).toBeNull()
      expect(socketCloseSpy).toHaveBeenCalled()
      done()
    })
  })

  test('should call _destroy with error and propagate it', (done) => {
    const udpTransport = new UdpTransport()
    const testError = new Error('Test destroy error')

    udpTransport._stream.destroy(testError, (err) => {
      expect(err).toBe(testError)
      done()
    })
  })

  test('should finish only after the udp stream has sent every pending frame', (done) => {
    const pendingSends = []
    const socketSendStub = sinon.stub(dgram.Socket.prototype, 'send').callsFake((msg, port, host, callback) => {
      pendingSends.push(callback)
    })
    const udpTransport = new UdpTransport()
    let finished = false
    udpTransport.once('finish', () => { finished = true })

    udpTransport.log({ message: 'pending' })
    udpTransport.end()

    setImmediate(() => {
      expect(pendingSends).toHaveLength(1)
      expect(finished).toBe(false)
      udpTransport.once('finish', () => {
        socketSendStub.restore()
        done()
      })
      pendingSends[0](null)
    })
  })

  describe('after a record that could not be sent', () => {
    let errors
    let sent
    let send

    beforeEach(() => {
      errors = jest.spyOn(console, 'error').mockImplementation(() => {})
      sent = []
      send = jest.spyOn(dgram.Socket.prototype, 'send').mockImplementation((msg, port, host, callback) => {
        sent.push(JSON.parse(msg).message)
        callback(null)
      })
    })

    afterEach(() => jest.restoreAllMocks())

    const writeAll = (udpTransport, ...records) => {
      records.forEach(record => udpTransport._stream.write(record))
      return new Promise(resolve => udpTransport._stream.end(resolve))
    }

    test('should send the next ones when it cannot be serialized', async () => {
      const failure = new Error('toJSON failed')
      const error = await writeAll(new UdpTransport(), { toJSON () { throw failure } }, { message: 'next' })

      expect(error).toBeFalsy()
      expect(errors).toHaveBeenCalledWith(failure)
      expect(sent).toEqual(['next'])
    })

    test('should send the next ones when its socket fails', async () => {
      const failure = new Error('bind EMFILE')
      send.mockImplementationOnce(function () { this.emit('error', failure) })
      const error = await writeAll(new UdpTransport(), { message: 'lost' }, { message: 'next' })

      expect(error).toBeFalsy()
      expect(errors).toHaveBeenCalledWith(failure)
      expect(sent).toEqual(['next'])
    })

    test('should keep one error listener', async () => {
      send.mockImplementation((msg, port, host, callback) => callback(new Error('Send error')))
      const udpTransport = new UdpTransport()
      const listeners = udpTransport._stream.listenerCount('error')
      for (let i = 0; i < 20; i++) await new Promise(resolve => udpTransport._stream.write({ message: 'lost' }, resolve))

      expect(udpTransport._stream.listenerCount('error')).toBe(listeners)
    })
  })
})
