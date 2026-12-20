export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export class HttpError extends Error {
  constructor(message, statusCode = 400, code = 'bad-request', extra = {}) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
    this.code = code
    Object.assign(this, extra)
  }
}
