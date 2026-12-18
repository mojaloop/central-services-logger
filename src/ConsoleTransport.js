const { callbackify } = require('node:util')
const { transports: { Console } } = require('winston')
const { errorsOf } = require('./lib/settled')
const textFormat = require('./textFormat')

const flush = stream => new Promise((resolve, reject) => {
  stream.write('', error => error ? reject(error) : resolve())
})

const flushConsole = callbackify(async () => {
  const [error] = await errorsOf([console._stdout, console._stderr].filter(Boolean).map(flush))
  if (error) throw error
})

module.exports = class ConsoleTransport extends Console {
  constructor (options) {
    super({
      format: textFormat(),
      ...options
    })
  }

  _final (callback) {
    flushConsole(callback)
  }
}
