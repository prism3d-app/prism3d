/** How long a close or navigation waits for the last change to be kept, in milliseconds. */
export const LAST_WRITE = 10_000;

/** What the worker was asked and has yet to answer. An answer is undefined when it will never come. */
export class Requests<T> {
  readonly #waiting = new Map<number, (answer: T | undefined) => void>();
  #last = 0;

  get isWaiting() {
    return this.#waiting.size > 0;
  }

  /** Sends the request with a number of its own. */
  ask(send: (id: number) => void) {
    this.#last += 1;
    const id = this.#last;
    const answer = new Promise<T | undefined>((resolve) => this.#waiting.set(id, resolve));
    send(id);
    return answer;
  }

  answer(id: number, answer: T | undefined) {
    this.#waiting.get(id)?.(answer);
    this.#waiting.delete(id);
  }

  drop() {
    for (const answer of this.#waiting.values()) answer(undefined);
    this.#waiting.clear();
  }
}
