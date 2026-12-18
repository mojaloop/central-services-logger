'use strict'

const { callbackify } = require('node:util')
const { MESSAGE } = require('triple-beam')
const textFormat = require('../textFormat')
const events = require('./events')
const { errorsOf } = require('./settled')

const loggers = new Map()
const stderrFormat = textFormat({ colorize: false })

const drained = logger => new Promise(resolve => {
  const check = () => {
    if (logger._readableState.length > 0 && logger.transports.length > 0) return
    logger.off(events.data, check)
    resolve()
  }
  logger.on(events.data, check)
  check()
})

const endTransport = transport => new Promise((resolve, reject) => {
  if (transport._writableState.finished) return resolve()
  transport.once(events.finish, resolve)
  transport.once(events.error, reject)
  transport.once(events.close, () => reject(new Error('A log transport was closed before it had written every record')))
  transport.end()
})

const writeToStderr = (logger, info) => {
  if (!logger.isLevelEnabled(info.level)) return
  const record = logger.format.transform({ ...info }, logger.format.options)
  const formatted = record && stderrFormat.transform(record, stderrFormat.options)
  if (formatted) process.stderr.write(`${formatted[MESSAGE]}\n`)
}

const end = ([logger, failures]) => new Promise((resolve, reject) => {
  logger.on(events.error, error => failures.add(error))
  logger.once(events.finish, resolve)
  logger.once(events.close, () => reject(new Error('A logger was closed before it had written every record')))
  logger.end()
})

const finish = async () => {
  const ending = [...loggers]
  const errors = await errorsOf(ending.map(end))
  for (const [, failures] of ending) errors.push(...failures)
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, [...new Set(errors.map(({ message }) => message))].join('; '))
}

const register = logger => {
  const failures = new Set()
  const write = logger.write.bind(logger)
  logger.write = (info, ...rest) => {
    if (!logger._writableState.ending) return write(info, ...rest)
    writeToStderr(logger, info)
    return true
  }
  logger._final = callbackify(async () => {
    await drained(logger)
    for (const error of await errorsOf(logger.transports.map(endTransport))) failures.add(error)
  })
  loggers.set(logger, failures)
  logger.once(events.close, () => loggers.delete(logger))
  logger.once(events.finish, () => loggers.delete(logger))
}

module.exports = {
  finish,
  register
}
