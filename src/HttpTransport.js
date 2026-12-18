const http = require('node:http')
const https = require('node:https')
const { configure } = require('safe-stable-stringify')
const { transports: { Http } } = require('winston')
const events = require('./lib/events')

const HTTP_OK = 200

const failureOf = (response, error) => {
  if (!response?.complete) return error ?? new Error('The connection was closed before the response was complete')
  if (response.statusCode !== HTTP_OK) return new Error(`Invalid HTTP Status Code: ${response.statusCode}`)
  return null
}

module.exports = class HttpTransport extends Http {
  constructor (options) {
    super(options)
    this.inFlight = 0
    this.whenIdle = null
    this.failure = null
    this.stringify = configure(this.maximumDepth ? { maximumDepth: this.maximumDepth } : {})
  }

  _doRequest (records, callback, auth, path) {
    const request = (this.ssl ? https : http).request({
      ...this.options,
      method: 'POST',
      host: this.host,
      port: this.port,
      path: `/${path.replace(/^\//, '')}`,
      headers: { ...this.headers, ...(auth?.bearer && { Authorization: `Bearer ${auth.bearer}` }) },
      auth: auth?.username && auth?.password ? `${auth.username}:${auth.password}` : '',
      agent: this.agent
    })
    this.inFlight++
    let response
    let requestError
    request.on(events.response, res => {
      response = res
      res.resume()
    })
    request.on(events.error, error => { requestError = error })
    request.on(events.close, () => {
      this.inFlight--
      const failure = failureOf(response, requestError)
      if (this._writableState.ending) this.failure ??= failure
      callback(failure, response)
      if (!this.inFlight) this.whenIdle?.()
    })
    request.end(this.stringify(records, this.options.replacer))
  }

  _final (callback) {
    this.whenIdle = () => callback(this.failure)
    if (this.batchOptions.length) this._doBatchRequest(this.batchCallback, this.auth, this.path)
    else if (!this.inFlight) this.whenIdle()
  }
}
