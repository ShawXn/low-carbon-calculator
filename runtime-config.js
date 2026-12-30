(function () {
  "use strict";

  const CLOUD_API_BASE =
    "https://low-carbon-shared-api.pages.dev";
  const useCloudApi =
    ["shawxn.github.io", "low-carbon-calculator.pages.dev"].includes(
      window.location.hostname,
    ) && CLOUD_API_BASE;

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
