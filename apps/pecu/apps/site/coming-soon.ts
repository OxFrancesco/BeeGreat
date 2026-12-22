interface Env {
  STOCKS: Pick<Fetcher, "fetch">;
  ASSETS: Pick<Fetcher, "fetch">;
}

// The Android app and MCP clients call these paths, so they stay up while the website is down.
const isApi = (path: string) =>
  path.startsWith("/stocks/api/") ||
  path === "/mcp" ||
  path === "/.well-known/oauth-protected-resource" ||
  path === "/.well-known/oauth-protected-resource/mcp";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (isApi(url.pathname)) return env.STOCKS.fetch(request);
    if (!["GET", "HEAD"].includes(request.method)) return new Response("Not found", { status: 404 });
    if (url.protocol === "http:" && url.hostname === "pecu.app") {
      url.protocol = "https:";
      return Response.redirect(url, 308);
    }
    const asset = await env.ASSETS.fetch(request);
    // Temporary, so search engines and bookmarks keep the old addresses for the relaunch.
    return asset.status === 404 ? Response.redirect(new URL("/", url), 302) : asset;
  },
} satisfies ExportedHandler<Env>;
