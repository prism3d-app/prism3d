/** Only the entry document supplies the server-validated ingress path. */
export function isIngress(page = document): boolean {
  return page.documentElement.dataset["filamentHost"] === "home-assistant";
}

function ingressPath(page: Document): string {
  return isIngress(page) ? (page.documentElement.dataset["ingressPath"] ?? "") : "";
}

/** Logical pathname for routing, without a session-specific ingress prefix. */
export function appPath(page = document): string {
  const { pathname } = page.location;
  const prefix = ingressPath(page);
  if (pathname === prefix) return "/";
  return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : pathname;
}

/** Translate root-relative paths at the boundary. Leave external URLs and fragments alone. */
export function appHref(href: string, page = document): string {
  const prefix = ingressPath(page);
  if (!prefix || !href.startsWith("/") || href.startsWith("//")) return href;
  if (href.startsWith(`${prefix}/`) || href.split(/[?#]/, 1)[0] === prefix) return href;
  return prefix + href;
}

export function loginPath(next: string): string {
  return `/login?next=${encodeURIComponent(safeNext(next))}`;
}

const privateParameter =
  /^(?:code|token|access_token|id_token|refresh_token|secret|client_secret|password|api_key|session|state)$/i;

function unsafeAddress(value: string) {
  if (value.includes("\\") || Array.from(value).some((c) => isControl(c.charCodeAt(0)))) return true;
  const [path = "", ...query] = value.split("?");
  if (!path.startsWith("/") || path.startsWith("//") || /^\/(?:login|logout|api|overlay)(?:\/|$)/i.test(path))
    return true;
  if (path.split("/").some((part) => part === "." || part === "..")) return true;
  return Array.from(new URLSearchParams(query.join("?")).keys()).some((key) => privateParameter.test(key));
}

function isControl(code: number) {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Validate every encoding layer, but keep the original spelling of a local bookmark. */
export function safeNext(value: string | null): string {
  const [bookmark] = (value ?? "").split("#", 1);
  if (!bookmark) return "/";
  let candidate = bookmark;
  // Bound repeated decoding on untrusted input; deeper nesting isn't a normal page address.
  const maxLayers = 4;
  for (let layer = 0; layer < maxLayers; layer++) {
    if (unsafeAddress(candidate)) return "/";
    if (!candidate.includes("%") || (layer > 0 && !/%[\da-f]{2}/i.test(candidate))) return bookmark;
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return "/";
    }
  }
  return "/";
}
