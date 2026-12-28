import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { handle } from "./mcp.js";

interface Policy {
  resource: string;
  issuer: string;
  subject: string;
  keys: JWTVerifyGetKey;
}

function secureUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new Error("Use HTTPS URLs without credentials, query or fragment");
  }
  return url;
}

export function remoteHandler(policy: Policy) {
  const resource = secureUrl(policy.resource);
  secureUrl(policy.issuer);
  if (resource.pathname !== "/mcp" || !policy.subject.trim()) throw new Error("Expected /mcp and a single OAuth subject");
  const metadata = "/.well-known/oauth-protected-resource/mcp";
  const challenge = `Bearer resource_metadata="${resource.origin}${metadata}"`;
  return async (req: Request) => {
    const path = new URL(req.url).pathname;
    const origin = req.headers.get("origin");
    if (origin && origin !== resource.origin) return new Response(null, { status: 403 });
    if (req.method === "GET" && [metadata, "/.well-known/oauth-protected-resource"].includes(path)) {
      return Response.json({
        resource: policy.resource, authorization_servers: [policy.issuer],
        scopes_supported: ["brain:read", "brain:write"], bearer_methods_supported: ["header"],
      });
    }
    if (path !== "/mcp") return new Response(null, { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    let scopes: string[];
    try {
      if (!token) throw new Error();
      const { payload } = await jwtVerify(token, policy.keys, {
        issuer: policy.issuer, audience: policy.resource, subject: policy.subject,
        algorithms: ["RS256", "ES256"], requiredClaims: ["exp", "scope"], typ: "at+jwt",
      });
      scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
    } catch {
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": challenge } });
    }
    if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return new Response(null, { status: 415 });
    }
    const rpc = await req.json().catch(() => null);
    if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string") return new Response(null, { status: 400 });
    const write = rpc.method === "tools/call" && ["memory_add", "memory_feedback"].includes(rpc.params?.name);
    const required = write ? ["brain:read", "brain:write"] : ["brain:read"];
    if (!required.every(scope => scopes.includes(scope))) {
      return new Response(null, { status: 403, headers: {
        "WWW-Authenticate": `${challenge}, error="insufficient_scope", scope="${required.join(" ")}"`,
      } });
    }
    let result: unknown;
    await handle(JSON.stringify(rpc), value => { result = value; }, true);
    return result === undefined ? new Response(null, { status: 202 }) :
      Response.json(result, { headers: { "Cache-Control": "no-store" } });
  };
}

export function serveRemote() {
  const fetch = remoteHandler({
    resource: process.env.BRAIN_RESOURCE ?? "",
    issuer: process.env.BRAIN_OAUTH_ISSUER ?? "",
    subject: process.env.BRAIN_OAUTH_SUBJECT ?? "",
    keys: createRemoteJWKSet(secureUrl(process.env.BRAIN_OAUTH_JWKS ?? "")),
  });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: Number(process.env.BRAIN_PORT ?? 8787),
    maxRequestBodySize: 1024 * 1024, idleTimeout: 120, fetch,
    error: () => new Response(null, { status: 500 }),
  });
  console.error(`Brain MCP listening behind HTTPS proxy at ${server.url}mcp`);
}
