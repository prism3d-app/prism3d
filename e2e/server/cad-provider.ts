import { HttpResponse, http } from "msw/http";

const model = "cad-fixture-model";
const testKey = "personal-cad-fixture-only";
const calls: { target: string; credential: "fixture" | "none" | "unexpected"; hadCookie: boolean }[] = [];
let pending: (() => void) | undefined;

function credential(request: Request) {
  const auth = request.headers.get("authorization");
  return auth === `Bearer ${testKey}` ? "fixture" : auth === null ? "none" : "unexpected";
}

function admitted(request: Request, target: string) {
  return (
    (target === "personal" && credential(request) === "fixture") ||
    (target === "shared" && credential(request) === "none")
  );
}

const response = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const first = response({ content: "Fixture: 6 mm" });
const last = `${response({}, "stop")}data: [DONE]\n\n`;
const sse = { "Content-Type": "text/event-stream" };

function streamHeld() {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(first));
      pending = () => {
        pending = undefined;
        controller.enqueue(encoder.encode(last));
        controller.close();
      };
    },
    cancel() {
      pending = undefined;
    },
  });
  return new HttpResponse(body, { headers: sse });
}

export const cadProviderHandlers = [
  http.get("/fixtures/cad/:target/v1/models", ({ request, params }) =>
    admitted(request, String(params.target))
      ? HttpResponse.json({ object: "list", data: [{ id: model, object: "model" }] })
      : new HttpResponse(null, { status: 401 }),
  ),
  http.post("/fixtures/cad/:target/v1/chat/completions", async ({ request, params }) => {
    const target = String(params.target);
    calls.push({ target, credential: credential(request), hadCookie: request.headers.has("cookie") });
    if (!admitted(request, target)) return new HttpResponse(null, { status: 401 });
    const body = await request.json();
    if (!body || typeof body !== "object" || !("model" in body) || body.model !== model)
      return new HttpResponse(null, { status: 400 });
    const sent = JSON.stringify(body);
    if (sent.includes("fixture:rate-limit")) {
      return HttpResponse.json({ error: { message: "private fixture upstream text" } }, { status: 429 });
    }
    if (sent.includes("fixture:hold")) return streamHeld();
    return HttpResponse.text(first + last, { headers: sse });
  }),
  http.get("/fixtures/cad/requests", () => HttpResponse.json({ calls, pending: pending !== undefined })),
  http.post("/fixtures/cad/release", () => {
    pending?.();
    return new HttpResponse(null, { status: 204 });
  }),
];
