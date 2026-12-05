import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildMetadata } from "../build/shell-build.js";
import { publishShellBuildRelease, type ShellReleaseArtifacts } from "../releases/shell-release.js";

test("uses distinct production and preview build version prefixes", () => {
  const production = buildMetadata("prod", "12345678-1234-1234-1234-123456789abc", "abcdef123456");
  const preview = buildMetadata("preview", "12345678-1234-1234-1234-123456789abc", "abcdef123456");

  assert.match(production.version, /^prod-/);
  assert.match(preview.version, /^preview-/);
  assert.equal(production.commit, "abcdef123456");
  assert.equal(preview.commit, "abcdef123456");
});

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function json(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

test("publishes and replaces an existing metadata asset idempotently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "platform-deploy-shell-release-"));
  await writeFile(join(directory, "fixture-marker"), "release test", "utf8");

  const requests: Array<{ method: string; path: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push({ method: request.method ?? "", path: request.url ?? "", body: body.toString("utf8") });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (request.method === "GET" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/releases/tags/shell-build-preview-test") {
      json(response, 200, { id: 42, upload_url: `${base}/uploads/42/assets{?name,label}` });
      return;
    }
    if (request.method === "PATCH" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/releases/42") {
      json(response, 200, { id: 42, upload_url: `${base}/uploads/42/assets{?name,label}` });
      return;
    }
    if (request.method === "GET" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/releases/42/assets?per_page=100") {
      json(response, 200, [{ id: 99, name: "release-metadata.json" }]);
      return;
    }
    if (request.method === "DELETE" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/releases/assets/99") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === "POST" && request.url === "/uploads/42/assets?name=release-metadata.json") {
      json(response, 201, { id: 100, name: "release-metadata.json" });
      return;
    }
    json(response, 404, { message: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const artifacts: ShellReleaseArtifacts = {
    environment: "preview",
    metadataJson: '{"schemaVersion":1,"version":"preview-test"}\n',
    notes: "# Shell preview-test\n",
    repository: "dotcomrow/cloudflare-shell-template-app",
    tag: "shell-build-preview-test",
    version: "preview-test"
  };

  try {
    const result = await publishShellBuildRelease({
      artifacts,
      githubApiBase: `http://127.0.0.1:${address.port}`,
      githubToken: "test-token",
      targetCommitish: "prod"
    });

    assert.equal(result.releaseId, 42);
    assert.equal(result.tag, "shell-build-preview-test");
    assert.equal(requests.some((entry) => entry.method === "PATCH" && entry.body.includes('"prerelease":true')), true);
    assert.equal(requests.some((entry) => entry.method === "DELETE" && entry.path.endsWith("/assets/99")), true);
    assert.equal(requests.some((entry) => entry.method === "POST" && entry.path.includes("release-metadata.json")), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
