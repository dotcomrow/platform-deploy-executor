import { appendFile, readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { request as undiciRequest } from "undici";
import { config } from "../config.js";
import { httpErrorMessage, httpJson } from "../lib/http.js";
import { truncate } from "../lib/json.js";
import { runCommand } from "../lib/command.js";
import { parseGitHubFullName } from "../source/git-source.js";
import type { BuildMetadata } from "../build/shell-build.js";

const GITHUB_API_VERSION = "2022-11-28";
const USER_AGENT = "suncoast-platform-deploy-executor";

type ReleaseEnvironment = "production" | "preview";

type GitHubRelease = {
  id?: number;
  upload_url?: string;
};

type GitHubReleaseAsset = {
  id?: number;
  name?: string;
};

export type ShellReleaseArtifacts = {
  environment: ReleaseEnvironment;
  metadataJson: string;
  notes: string;
  repository: string;
  tag: string;
  version: string;
};

export type ShellReleasePublication = {
  assetName: "release-metadata.json";
  environment: ReleaseEnvironment;
  releaseId: number;
  repository: string;
  tag: string;
  version: string;
};

export async function prepareShellReleaseMetadata(options: {
  sourceDir: string;
  operationDir: string;
  metadata: BuildMetadata;
  environment: ReleaseEnvironment;
  sourceRepository: string;
  githubRepository?: string;
  githubToken?: string;
  githubApiBase: string;
  secrets?: string[];
}): Promise<ShellReleaseArtifacts | null> {
  const operationDir = trustedWorkspacePath(options.operationDir);
  const sourceDir = trustedChildPath(operationDir, "source");
  if (sourceDir !== resolve(options.sourceDir)) {
    throw new Error("Shell release source directory does not match the executor operation workspace.");
  }
  const logFile = trustedChildPath(operationDir, "platform-deploy.log");
  const generator = trustedChildPath(sourceDir, "scripts", "generate-release-metadata.mjs");
  try {
    await stat(generator);
  } catch {
    await appendFile(
      logFile,
      "[executor] Shell release metadata generator is not present; skipping shell release publication.\n",
      "utf8"
    );
    return null;
  }

  const repository = options.githubRepository?.trim() || parseGitHubFullName(options.sourceRepository);
  if (!repository) {
    throw new Error("A GitHub repository is required to generate shell release metadata.");
  }
  if (!options.githubToken) {
    throw new Error("GitHub authentication is required to publish shell release metadata.");
  }

  const contextPath = trustedChildPath(operationDir, "shell-release-context.json");
  const promptPath = trustedChildPath(operationDir, "shell-release-prompt.txt");
  const notesPath = trustedChildPath(operationDir, "shell-release-notes.md");
  const metadataPath = trustedChildPath(sourceDir, "public", "release-metadata.json");
  const gitAuthArgs = githubGitAuthArgs(options.githubToken);
  const secrets = [...(options.secrets ?? []), options.githubToken];

  await appendFile(logFile, "[executor] Fetching shell release tags and history.\n", "utf8");
  try {
    await runCommand("git", [...gitAuthArgs, "fetch", "--force", "--tags", "--unshallow", "origin"], {
      cwd: sourceDir,
      logFile,
      secrets
    });
  } catch {
    await runCommand("git", [...gitAuthArgs, "fetch", "--force", "--tags", "origin"], {
      cwd: sourceDir,
      logFile,
      secrets
    });
  }

  const releaseEnvironment = options.environment;
  const serverUrl = githubServerUrl(options.githubApiBase);
  const env = {
    APP_BUILD_VERSION: options.metadata.version,
    APP_BUILD_COMMIT: options.metadata.commit,
    APP_BUILD_TIMESTAMP: options.metadata.timestamp,
    RELEASE_ENVIRONMENT: releaseEnvironment,
    GITHUB_REPOSITORY: repository,
    GITHUB_SERVER_URL: serverUrl
  };

  await runCommand("node", [
    generator,
    "context",
    "--output",
    contextPath,
    "--prompt-output",
    promptPath
  ], {
    cwd: sourceDir,
    env,
    logFile,
    secrets
  });
  await runCommand("node", [
    generator,
    "build",
    "--context",
    contextPath,
    "--metadata-output",
    metadataPath,
    "--notes-output",
    notesPath
  ], {
    cwd: sourceDir,
    env,
    logFile,
    secrets
  });

  const metadataJson = await readFile(metadataPath, "utf8");
  const notes = await readFile(notesPath, "utf8");
  const generated = JSON.parse(metadataJson) as Record<string, unknown>;
  if (
    generated.schemaVersion !== 1
    || generated.version !== options.metadata.version
    || generated.commit !== options.metadata.commit
    || generated.environment !== releaseEnvironment
    || typeof generated.summary !== "string"
    || !Array.isArray(generated.commits)
  ) {
    throw new Error("Generated shell release metadata failed validation.");
  }

  const tag = `shell-build-${options.metadata.version}`;
  await appendFile(logFile, `[executor] Prepared shell release metadata for ${tag}.\n`, "utf8");
  return {
    environment: releaseEnvironment,
    metadataJson,
    notes,
    repository,
    tag,
    version: options.metadata.version
  };
}

export async function publishShellBuildRelease(options: {
  artifacts: ShellReleaseArtifacts;
  githubApiBase: string;
  githubToken: string;
  targetCommitish: string;
}): Promise<ShellReleasePublication> {
  if (!options.githubToken) {
    throw new Error("GitHub authentication is required to publish the shell build release.");
  }

  let apiBase = options.githubApiBase;
  while (apiBase.endsWith("/")) apiBase = apiBase.slice(0, -1);
  const encodedRepository = options.artifacts.repository.split("/").map(encodeURIComponent).join("/");
  const encodedTag = encodeURIComponent(options.artifacts.tag);
  const releasePayload = {
    tag_name: options.artifacts.tag,
    target_commitish: options.targetCommitish,
    name: `Shell ${options.artifacts.version}`,
    body: options.artifacts.notes,
    draft: false,
    prerelease: options.artifacts.environment === "preview"
  };
  const headers = githubHeaders(options.githubToken);
  const releaseByTagUrl = `${apiBase}/repos/${encodedRepository}/releases/tags/${encodedTag}`;
  const existing = await httpJson<GitHubRelease>(releaseByTagUrl, { headers, timeoutMs: 30_000 });
  let release: GitHubRelease;

  if (existing.statusCode === 404) {
    const created = await httpJson<GitHubRelease>(`${apiBase}/repos/${encodedRepository}/releases`, {
      method: "POST",
      headers,
      body: releasePayload,
      timeoutMs: 30_000
    });
    expectGitHubSuccess(created, `create shell build release ${options.artifacts.tag}`);
    release = created.payload;
  } else {
    expectGitHubSuccess(existing, `read shell build release ${options.artifacts.tag}`);
    const releaseId = requireReleaseId(existing.payload);
    const updated = await httpJson<GitHubRelease>(`${apiBase}/repos/${encodedRepository}/releases/${releaseId}`, {
      method: "PATCH",
      headers,
      body: releasePayload,
      timeoutMs: 30_000
    });
    expectGitHubSuccess(updated, `update shell build release ${options.artifacts.tag}`);
    release = updated.payload;
  }

  const releaseId = requireReleaseId(release);
  const assets = await httpJson<GitHubReleaseAsset[]>(
    `${apiBase}/repos/${encodedRepository}/releases/${releaseId}/assets?per_page=100`,
    { headers, timeoutMs: 30_000 }
  );
  expectGitHubSuccess(assets, `list assets for shell build release ${options.artifacts.tag}`);
  for (const asset of Array.isArray(assets.payload) ? assets.payload : []) {
    if (asset.name !== "release-metadata.json" || !asset.id) continue;
    const deleted = await httpJson<unknown>(
      `${apiBase}/repos/${encodedRepository}/releases/assets/${asset.id}`,
      { method: "DELETE", headers, timeoutMs: 30_000 }
    );
    expectGitHubSuccess(deleted, `replace metadata asset for shell build release ${options.artifacts.tag}`);
  }

  const uploadBase = typeof release.upload_url === "string" ? release.upload_url.split("{")[0] : "";
  if (!uploadBase) {
    throw new Error("GitHub shell release response did not include an asset upload URL.");
  }
  const assetBody = Buffer.from(options.artifacts.metadataJson, "utf8");
  const response = await undiciRequest(`${uploadBase}?name=${encodeURIComponent("release-metadata.json")}`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "content-length": String(assetBody.byteLength)
    },
    body: assetBody
  });
  const responseText = await response.body.text();
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(
      `GitHub request failed while uploading metadata for shell build release ${options.artifacts.tag}: HTTP ${response.statusCode} ${truncate(responseText, 700)}`
    );
  }

  return {
    assetName: "release-metadata.json",
    environment: options.artifacts.environment,
    releaseId,
    repository: options.artifacts.repository,
    tag: options.artifacts.tag,
    version: options.artifacts.version
  };
}

function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": USER_AGENT,
    "x-github-api-version": GITHUB_API_VERSION
  };
}

function githubGitAuthArgs(token: string): string[] {
  const header = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${header}`];
}

function githubServerUrl(apiBase: string): string {
  try {
    const parsed = new URL(apiBase);
    if (parsed.hostname.toLowerCase() === "api.github.com") return "https://github.com";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "https://github.com";
  }
}

function expectGitHubSuccess(
  response: { statusCode: number; payload: unknown; text: string },
  action: string
): void {
  if (response.statusCode >= 200 && response.statusCode < 300) return;
  throw new Error(
    `GitHub request failed while attempting to ${action}: HTTP ${response.statusCode} ${truncate(httpErrorMessage(response.payload, response.text), 700)}`
  );
}

function requireReleaseId(release: GitHubRelease): number {
  if (typeof release.id !== "number" || !Number.isFinite(release.id)) {
    throw new Error("GitHub shell release response did not include a release id.");
  }
  return release.id;
}

function trustedWorkspacePath(path: string): string {
  const workspaceRoot = resolve(config.workspaceRoot);
  const candidate = resolve(path);
  if (candidate !== workspaceRoot && !candidate.startsWith(`${workspaceRoot}${sep}`)) {
    throw new Error("Shell release path is outside the configured executor workspace.");
  }
  return candidate;
}

function trustedChildPath(root: string, ...segments: string[]): string {
  const normalizedRoot = trustedWorkspacePath(root);
  const candidate = resolve(normalizedRoot, ...segments);
  if (!candidate.startsWith(`${normalizedRoot}${sep}`)) {
    throw new Error("Shell release child path escaped its executor workspace.");
  }
  return candidate;
}
