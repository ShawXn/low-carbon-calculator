const BACKEND_HOST =
  "low-carbon-shared-api.low-carbon-shared-api.workers.dev";

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith("/api/")) {
      return new Response(JSON.stringify({ ok: false, error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const target = new URL(request.url);
    target.protocol = "https:";
    target.hostname = BACKEND_HOST;
    target.port = "";
    return fetch(new Request(target, request));
  },
};
