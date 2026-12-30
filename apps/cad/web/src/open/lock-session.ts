import { newId } from "./new-id";

const CHANNEL = "prism3d-cad-locks";
/** Long enough for a busy tab to answer. */
const ANSWER = 200;

interface Message {
  readonly type: "ask" | "here";
  readonly session: string;
}

const keyOf = (profile: string, file: string) => `prism3d-cad-lock:${profile}:${file}`;

function remembered(key: string) {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    // The browser keeps nothing for this site.
    return undefined;
  }
}

function remember(key: string, session: string | undefined) {
  try {
    if (session) localStorage.setItem(key, session);
    else localStorage.removeItem(key);
  } catch {
    // Without it, a tab that crashed waits until its lock runs out.
  }
}

/** Another tab still edits with that session. */
function isInUse(session: string) {
  const channel = new BroadcastChannel(CHANNEL);
  return new Promise<boolean>((resolve) => {
    const finish = (isUsed: boolean) => {
      clearTimeout(limit);
      channel.close();
      resolve(isUsed);
    };
    const limit = setTimeout(() => finish(false), ANSWER);
    channel.addEventListener("message", ({ data }: MessageEvent<Message>) => {
      if (data.type === "here" && data.session === session) finish(true);
    });
    channel.postMessage({ type: "ask", session } satisfies Message);
  });
}

/**
 * The session that a file is locked for. The browser remembers it, so a tab that crashed gets its own lock back instead
 * of being kept out by it. It answers other tabs that ask whether it is still there.
 */
export class LockSession {
  readonly #channel = new BroadcastChannel(CHANNEL);

  private constructor(
    readonly id: string,
    private readonly key?: string,
  ) {
    this.#channel.addEventListener("message", ({ data }: MessageEvent<Message>) => {
      if (data.type === "ask" && data.session === id) {
        this.#channel.postMessage({ type: "here", session: id } satisfies Message);
      }
    });
  }

  static async start(profile: string, file: string, personal: boolean) {
    if (!personal) return new LockSession(newId());
    const key = keyOf(profile, file);
    const before = remembered(key);
    const isFree = before !== undefined && !(await isInUse(before));
    return new LockSession(isFree ? before : newId(), key);
  }

  /** It has the lock now. */
  keep() {
    if (this.key) remember(this.key, this.id);
  }

  end() {
    this.#channel.close();
    if (this.key && remembered(this.key) === this.id) remember(this.key, undefined);
  }
}
