/** Nobody but the person is at work, an agent is, or the agent stopped on an error. */
export type SessionState = "open" | "working" | "stopped";

/** All the document knows of an app's running session, such as an open design and its worker. */
export interface OpenSession {
  /** What the person calls it. */
  readonly name: string;
  /** The page that shows it, without the ingress prefix. */
  readonly address: string;
  readonly state: SessionState;
  /** Calls back after any of these change. */
  subscribe(listener: () => void): () => void;
  /** Stop its worker and ignore any result still on its way. */
  close(): void;
}

/**
 * Sessions that keep running while the person is in another section. A page holds its session as soon as it makes
 * one, and finds the same one when it opens again. Closing the page does not close the session.
 */
export class OpenWork {
  /** Each session with what ends the watch on it. */
  readonly #sessions = new Map<OpenSession, () => void>();
  readonly #listeners = new Set<() => void>();
  #ended = false;

  get sessions(): readonly OpenSession[] {
    return [...this.#sessions.keys()];
  }

  /** Without access there is nobody to hold it for, so the session closes at once. */
  hold(session: OpenSession) {
    if (this.#ended) return session.close();
    if (this.#sessions.has(session)) return;
    this.#sessions.set(session, session.subscribe(this.#changed));
    this.#changed();
  }

  /** The app recognizes its own session, with whatever else that session offers its page. */
  find<T extends OpenSession>(isOwn: (session: OpenSession) => session is T): T | undefined {
    return this.sessions.find(isOwn);
  }

  close(session: OpenSession) {
    const unwatch = this.#sessions.get(session);
    if (!unwatch) return;
    this.#sessions.delete(session);
    try {
      unwatch();
      this.#changed();
    } finally {
      session.close();
    }
  }

  /** Calls back when a session is held, changes or closes. */
  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #changed = () => {
    for (const listener of this.#listeners) listener();
  };

  /** The runtime calls this with verified access. */
  begin() {
    this.#ended = false;
  }

  /** The document host calls this when the person signs out or loses access. A failed check alone does not. */
  end() {
    this.#ended = true;
    for (const session of this.sessions) {
      try {
        this.close(session);
      } catch (error) {
        // One app's fault must not leave another session running, nor stop access from being cleared.
        reportError(error);
      }
    }
  }
}
