// Its own module so the demo data (mock.ts) can throw what the server would, without loading api.ts.
export class ApiError extends Error {
  status: number
  body?: unknown // the server's JSON answer, when it sent one (Budget reads `locked` and `current` from it)
  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.status = status
    this.body = body
  }
}
