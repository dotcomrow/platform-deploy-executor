import { appendFile, readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { config } from "../config.js";
import { httpErrorMessage, httpJson } from "../lib/http.js";
import { truncate } from "../lib/json.js";
import { runCommand } from "../lib/command.js";
import { parseGitHubFullName } from "../source/git-source.js";
import type { BuildMetadata } from "../build/shell-build.js";

const GITHUB_API_VERSION = "2026-03-10";
const USER_AGENT = "suncoast-platform-deploy-executor";
const SHELL_RELEASE_WORKFLOW = "publish-shell-release.yml";

type ReleaseEnvironment = "production" | "preview";

type GitHubWorkflowDispatch = {
  workflow_run_id?: number;
  run_url?: string;
  html_url?: string;
};

type GitHubWorkflowRun = {
  id?: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
};

export type ShellReleaseArtifacts = {
  appKey: string;
  commit: string;
  environment: ReleaseEnvironment;
  repository: string;
  tag: string;
  timestamp: string;
  version: string;
};

export type ShellReleasePublication = {
  conclusion: "success";
  environment: ReleaseEnvironment;
  repository: string;
  tag: string;
  version: string;
  workflowFile: typeof SHELL_RELEASE_WORKFLOW;
  workflowRunId: number;
  workflowRunUrl: string;
};

export async function prepareShellReleaseMetadata(options: {
  sourceDir: string;
  operationDir: string;
  metadata: BuildMetadata;
  environment: ReleaseEnvironment;
  sourceRepository: string;
  appKey: string;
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
  const metadataPath = trustedChildPath(operationDir, "shell-release-private-metadata.json");
  const publicMetadataPath = trustedChildPath(sourceDir, "public", "release-metadata.json");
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
    APP_KEY: options.appKey,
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
    "--public-metadata-output",
    publicMetadataPath,
    "--notes-output",
    notesPath
  ], {
    cwd: sourceDir,
    env,
    logFile,
    secrets
  });

  const generated = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
  const publicMetadata = JSON.parse(await readFile(publicMetadataPath, "utf8")) as Record<string, unknown>;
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
  if (
    publicMetadata.schemaVersion !== 1
    || publicMetadata.version !== options.metadata.version
    || publicMetadata.environment !== releaseEnvironment
    || publicMetadata.appKey !== options.appKey
    || typeof publicMetadata.summary !== "string"
    || !Array.isArray(publicMetadata.commits)
    || "commit" in publicMetadata
    || "baseRef" in publicMetadata
    || "compareUrl" in publicMetadata
  ) {
    throw new Error("Generated public shell release metadata failed validation.");
  }

  const tag = `shell-build-${options.metadata.version}`;
  await appendFile(logFile, `[executor] Prepared shell release metadata for ${tag}.\n`, "utf8");
  return {
    appKey: options.appKey,
    commit: options.metadata.commit,
    environment: releaseEnvironment,
    repository,
    tag,
    timestamp: options.metadata.timestamp,
    version: options.metadata.version
  };
}

export async function publishShellBuildRelease(options: {
  artifacts: ShellReleaseArtifacts;
  githubApiBase: string;
  githubToken: string;
  targetCommitish: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}): Promise<ShellReleasePublication> {
  if (!options.githubToken) {
    throw new Error("GitHub authentication is required to publish the shell build release.");
  }

  let apiBase = options.githubApiBase;
  while (apiBase.endsWith("/")) apiBase = apiBase.slice(0, -1);
  const encodedRepository = options.artifacts.repository.split("/").map(encodeURIComponent).join("/");
  const headers = githubHeaders(options.githubToken);
  const workflowUrl = `${apiBase}/repos/${encodedRepository}/actions/workflows/${encodeURIComponent(SHELL_RELEASE_WORKFLOW)}/dispatches`;
  const dispatch = await httpJson<GitHubWorkflowDispatch>(workflowUrl, {
    method: "POST",
    headers,
    body: {
      ref: options.targetCommitish,
      inputs: {
        app_key: options.artifacts.appKey,
        build_version: options.artifacts.version,
        build_commit: options.artifacts.commit,
        build_timestamp: options.artifacts.timestamp,
        deployment_environment: options.artifacts.environment
      }
    },
    timeoutMs: 30_000
  });
  expectGitHubSuccess(dispatch, `dispatch ${SHELL_RELEASE_WORKFLOW} for ${options.artifacts.tag}`);
  const workflowRunId = requireWorkflowRunId(dispatch.payload);
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const timeoutMs = options.timeoutMs ?? 20 * 60 * 1_000;
  const deadline = Date.now() + timeoutMs;
  let workflowRunUrl = dispatch.payload.html_url ?? "";

  while (Date.now() < deadline) {
    const run = await httpJson<GitHubWorkflowRun>(
      `${apiBase}/repos/${encodedRepository}/actions/runs/${workflowRunId}`,
      { headers, timeoutMs: 30_000 }
    );
    if (run.statusCode === 404) {
      await delay(pollIntervalMs);
      continue;
    }
    expectGitHubSuccess(run, `read shell release workflow run ${workflowRunId}`);
    workflowRunUrl = run.payload.html_url ?? workflowRunUrl;
    if (run.payload.status === "completed") {
      if (run.payload.conclusion !== "success") {
        throw new Error(
          `Shell release workflow ${workflowRunId} completed with conclusion '${run.payload.conclusion ?? "unknown"}'.`
        );
      }
      return {
        conclusion: "success",
        environment: options.artifacts.environment,
        repository: options.artifacts.repository,
        tag: options.artifacts.tag,
        version: options.artifacts.version,
        workflowFile: SHELL_RELEASE_WORKFLOW,
        workflowRunId,
        workflowRunUrl
      };
    }
    await delay(pollIntervalMs);
  }
  throw new Error(`Shell release workflow ${workflowRunId} did not complete within ${timeoutMs}ms.`);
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

function requireWorkflowRunId(dispatch: GitHubWorkflowDispatch): number {
  if (typeof dispatch.workflow_run_id !== "number" || !Number.isFinite(dispatch.workflow_run_id)) {
    throw new Error("GitHub shell release workflow dispatch did not include a workflow run id.");
  }
  return dispatch.workflow_run_id;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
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
