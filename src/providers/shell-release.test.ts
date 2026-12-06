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

test("dispatches the isolated release workflow and waits for success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "platform-deploy-shell-release-"));
  await writeFile(join(directory, "fixture-marker"), "release test", "utf8");

  const requests: Array<{ method: string; path: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push({ method: request.method ?? "", path: request.url ?? "", body: body.toString("utf8") });
    if (request.method === "POST" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/actions/workflows/publish-shell-release.yml/dispatches") {
      json(response, 200, {
        workflow_run_id: 42,
        html_url: "https://github.com/dotcomrow/cloudflare-shell-template-app/actions/runs/42"
      });
      return;
    }
    if (request.method === "GET" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/actions/runs/42") {
      json(response, 200, {
        id: 42,
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/dotcomrow/cloudflare-shell-template-app/actions/runs/42"
      });
      return;
    }
    json(response, 404, { message: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const artifacts: ShellReleaseArtifacts = {
    appKey: "www",
    commit: "abcdef123456",
    environment: "preview",
    repository: "dotcomrow/cloudflare-shell-template-app",
    tag: "shell-build-preview-test",
    timestamp: "2026-12-05T20:00:00Z",
    version: "preview-test"
  };

  try {
    const result = await publishShellBuildRelease({
      artifacts,
      githubApiBase: `http://127.0.0.1:${address.port}`,
      githubToken: "test-token",
      targetCommitish: "prod",
      pollIntervalMs: 1,
      timeoutMs: 1_000
    });

    assert.equal(result.workflowRunId, 42);
    assert.equal(result.tag, "shell-build-preview-test");
    const dispatch = requests.find((entry) => entry.method === "POST");
    assert.ok(dispatch);
    const payload = JSON.parse(dispatch.body);
    assert.equal(payload.ref, "prod");
    assert.deepEqual(payload.inputs, {
      app_key: "www",
      build_version: "preview-test",
      build_commit: "abcdef123456",
      build_timestamp: "2026-12-05T20:00:00Z",
      deployment_environment: "preview"
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("retries when a dispatched workflow run is not immediately visible", async () => {
  let runLookups = 0;
  const server = createServer(async (request, response) => {
    await readRequestBody(request);
    if (request.method === "POST" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/actions/workflows/publish-shell-release.yml/dispatches") {
      json(response, 200, {
        workflow_run_id: 43,
        html_url: "https://github.com/dotcomrow/cloudflare-shell-template-app/actions/runs/43"
      });
      return;
    }
    if (request.method === "GET" && request.url === "/repos/dotcomrow/cloudflare-shell-template-app/actions/runs/43") {
      runLookups += 1;
      if (runLookups === 1) {
        json(response, 404, { message: "Not Found" });
        return;
      }
      json(response, 200, {
        id: 43,
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/dotcomrow/cloudflare-shell-template-app/actions/runs/43"
      });
      return;
    }
    json(response, 404, { message: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const artifacts: ShellReleaseArtifacts = {
    appKey: "www",
    commit: "abcdef123456",
    environment: "preview",
    repository: "dotcomrow/cloudflare-shell-template-app",
    tag: "shell-build-preview-test",
    timestamp: "2026-12-05T20:00:00Z",
    version: "preview-test"
  };

  try {
    const result = await publishShellBuildRelease({
      artifacts,
      githubApiBase: `http://127.0.0.1:${address.port}`,
      githubToken: "test-token",
      targetCommitish: "prod",
      pollIntervalMs: 1,
      timeoutMs: 1_000
    });

    assert.equal(result.workflowRunId, 43);
    assert.equal(runLookups, 2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
