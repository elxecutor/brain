import { expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { remoteHandler } from "../../cli/src/remote.js";

test("HTTP MCP protects both tools and resources with scoped OAuth access tokens", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const issuer = "https://issuer.example";
  const resource = "https://memory.example/mcp";
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const fetch = remoteHandler({ resource, issuer, subject: "alice", keys });
  const token = (aud = resource, sub = "alice", scope = "brain:read", exp = "1m") =>
    new SignJWT({ scope }).setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuer(issuer).setAudience(aud).setSubject(sub).setExpirationTime(exp).sign(privateKey);
  const call = (jwt: string, method = "initialize", name = "", origin = "https://memory.example") =>
    fetch(new Request(resource, {
      method: "POST", headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json", origin },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name } }),
    }));
  expect((await call("", "resources/list")).status).toBe(401);
  expect((await call(await token("https://elsewhere.example"))).status).toBe(401);
  expect((await call(await token(resource, "bob"))).status).toBe(401);
  expect((await call(await token(resource, "alice", "brain:read", "-10s"))).status).toBe(401);
  const read = await token();
  expect((await call(read, "tools/call", "memory_add")).status).toBe(403);
  expect((await call(read, "tools/call", "memory_feedback")).status).toBe(403);
  expect((await call(read, "initialize", "", "https://other.example")).status).toBe(403);
  expect(await (await call(read)).json()).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
  const metadata = await fetch(new Request("https://memory.example/.well-known/oauth-protected-resource/mcp"));
  expect(await metadata.json()).toMatchObject({ resource, authorization_servers: [issuer] });
});
