/**
 * How long to wait before starting a server thread again after it ended by itself. A thread that
 * crashed once is back in seconds; one that keeps crashing is tried less and less often, so a
 * fault that comes back every time doesn't have the app starting threads in a loop.
 */
export class RestartBackoff {
  private delay = 0;
  private last = 0;
  constructor(
    private first = 5_000,
    private most = 10 * 60_000,
    /** After running this long without ending, the next wait is the first one again. */
    private calm = 10 * 60_000,
  ) {}
  next(now = Date.now()) {
    this.delay =
      !this.delay || now - this.last > this.calm + this.delay
        ? this.first
        : Math.min(this.delay * 2, this.most);
    this.last = now;
    return this.delay;
  }
}
