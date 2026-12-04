/** An error with an HTTP status, shown to the caller as { error: message }. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
