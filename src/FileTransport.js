const { transports: { File } } = require('winston')
const events = require('./lib/events')
const textFormat = require('./textFormat')

module.exports = class FileTransport extends File {
  constructor (options) {
    super({
      format: textFormat({ colorize: false }),
      ...options
    })
    // Take records one by one, winston confirms a batch before the file has taken it
    this._writev = null
    this.failure = null
    this.waiting = new Set()
    this.on(events.error, error => this.fail(error))
  }

  log (info, callback = () => {}) {
    if (this.failure) return callback()
    const done = this.untilFailure(() => callback())
    // winston drops records above maxsize that arrive before the file is open
    if (this._opening) this.once(events.open, () => super.log(info, done))
    else super.log(info, done)
  }

  _final (callback) {
    if (this.failure) return callback(this.failure)
    super._final(this.untilFailure(callback))
  }

  _createStream (source) {
    return super._createStream(source).on(events.error, error => {
      console.error('The log file has failed, its records are dropped:', error)
      this.emit(events.warn, error)
      this.fail(error)
    })
  }

  untilFailure (callback) {
    const settle = error => {
      if (this.waiting.delete(settle)) callback(error)
    }
    this.waiting.add(settle)
    return settle
  }

  fail (error) {
    this.failure ??= error
    for (const settle of this.waiting) settle(error)
  }
}
