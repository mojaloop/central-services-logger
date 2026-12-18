const udp = require('dgram')
const stream = require('node:stream')
const { setImmediate } = require('node:timers/promises')
const { callbackify } = require('node:util')
const crypto = require('crypto')
const winston = require('winston')
const stringify = require('safe-stable-stringify')
const events = require('./lib/events')

class UdpStream extends stream.Writable {
  constructor (config) {
    super({ autoDestroy: true, ...config })
    this.config = config
    this.host = this.config.host
    this.port = this.config.port
    this.max = this.config.max
    this.on(events.error, console.error) // ignore udp errors
    this.createSocket()
  }

  // Create an optional random id for the stream in case of proxying
  createId () {
    if (this.config.id === true) {
      return crypto.randomBytes(16)
    } else if (this.config.id) {
      return Buffer.from(this.config.id, 'hex')
    } else return Buffer.alloc(0)
  }

  createSocket () {
    if (this.socket) {
      this.socket.close()
    }
    this.socket = udp.createSocket(this.config.type || 'udp4')
    this.socket.unref()
    this.id = this.createId()
    this.mtu = this.config.mtu - this.id.length
    this.socket.on(events.message, this.handleMessage.bind(this))
  }

  handleMessage (msg) {
    try {
      msg = JSON.parse(msg.toString('utf8'))
      if (msg && msg.method === 'restart') this.id = this.createId()
    } catch (e) {
      // ignore invalid messages
    }
  }

  _write (message, encoding, done) {
    let record
    try {
      record = Buffer.from(stringify(message) + '\n', encoding)
    } catch (error) {
      console.error(error)
      return done()
    }
    if (this.max && record.length > this.max) return done()
    callbackify(() => this.sendRecord(record))(done)
  }

  async sendRecord (record) {
    const { id, mtu } = this
    try {
      for (let start = 0; start < record.length; start += mtu) {
        if (start) await setImmediate()
        await this.sendFrame(Buffer.concat([id, record.subarray(start, start + mtu)]))
      }
    } catch (error) {
      console.error(error)
      this.createSocket()
    }
  }

  sendFrame (frame) {
    const { socket } = this
    return new Promise((resolve, reject) => {
      socket.once(events.error, reject)
      socket.send(frame, this.port, this.host, error => {
        socket.off(events.error, reject)
        if (error) reject(error)
        else resolve()
      })
    })
  }

  _destroy (error, callback) {
    this.socket.close(err => callback && callback(err || error))
  }
}

module.exports = class UdpTransport extends winston.transports.Stream {
  constructor (config) {
    super({
      stream: new UdpStream({
        objectMode: true,
        host: 'localhost',
        port: 5170,
        id: false,
        max: 4096,
        mtu: 1400,
        ...config
      })
    })
  }

  _final (callback) {
    this._stream.end(callback)
  }
}
