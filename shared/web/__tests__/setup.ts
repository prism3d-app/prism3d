import { afterEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { stylesheetReplies } from "./asset-api";

// The fake browser's streams do not work with the real compression, which CAD packages use.
const { ReadableStream, WritableStream, TransformStream } = globalThis;

GlobalRegistrator.register({
  url: "http://localhost/",
  settings: {
    navigation: { disableChildPageNavigation: true },
    enableCSSFileLoading: true,
    fetch: {
      interceptor: {
        async beforeAsyncRequest({ request, window }) {
          const status = await (stylesheetReplies.get(new URL(request.url).pathname) ?? 404);
          return new window.Response("p { color: inherit; }", { status, headers: { "content-type": "text/css" } });
        },
      },
    },
  },
});

Object.assign(globalThis, { ReadableStream, WritableStream, TransformStream });

afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset["filamentHost"];
  delete document.documentElement.dataset["ingressPath"];
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
