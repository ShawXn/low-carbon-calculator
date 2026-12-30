(function () {
  "use strict";

  const CLOUD_API_BASE =
    "https://low-carbon-shared-api.low-carbon-shared-api.workers.dev";
  const useCloudApi =
    window.location.hostname === "shawxn.github.io" && CLOUD_API_BASE;

  function apiUrl(path) {
    if (!useCloudApi) return path;
    const base = CLOUD_API_BASE.replace(/\/+$/, "") + "/";
    return new URL(String(path || "").replace(/^\/+/, ""), base).href;
  }

  window.LowCarbonRuntime = Object.freeze({
    apiBase: useCloudApi ? CLOUD_API_BASE : "",
    apiUrl,
  });
})();
