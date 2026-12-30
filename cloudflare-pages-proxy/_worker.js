const BACKEND_HOST =
  "low-carbon-shared-api.low-carbon-shared-api.workers.dev";
const VENDOR_REPO =
  "/gh/ShawXn/low-carbon-calculator@dd44529";

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    if (incoming.pathname.startsWith("/vendor/tesseract/")) {
      const isLargeAsset =
        incoming.pathname.includes("/tesseract-core-") ||
        incoming.pathname.startsWith("/vendor/tesseract/lang/");
      if (isLargeAsset) {
        const cdn = new URL(incoming);
        cdn.hostname = "cdn.jsdelivr.net";
        cdn.pathname = `${VENDOR_REPO}${incoming.pathname}`;
        return Response.redirect(cdn.href, 302);
      }
    }
    if (!incoming.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const target = new URL(request.url);
    target.protocol = "https:";
    target.hostname = BACKEND_HOST;
    target.port = "";
    const headers = new Headers(request.headers);
    if (!headers.has("Origin")) {
      headers.set("Origin", "https://shawxn.github.io");
    }
    const init = {
      method: request.method,
      headers,
      redirect: request.redirect,
    };
    if (!["GET", "HEAD"].includes(request.method)) {
      init.body = request.body;
    }
    return fetch(new Request(target, init));
  },
};
