const REJECTED = 'rejected'

const errorsOf = async promises => (await Promise.allSettled(promises))
  .filter(({ status }) => status === REJECTED)
  .map(({ reason }) => reason)

module.exports = { errorsOf }
