import assert from "node:assert/strict";
import test from "node:test";
import { deployRequestSchema } from "../steps/types.js";
import { stepDefinitions } from "../steps/validation.js";
import { resolveDeployValues, workspaceVars } from "./deploy-values.js";
import { terraformWorkspaceFor } from "./provider.js";
import type { TerraformCloudSecrets } from "./secrets.js";

const secrets: TerraformCloudSecrets = {
  githubToken: "", githubAuthMode: "none", tfeToken: "", tfeAgentPoolId: "", tfeOrganization: "",
  appAuthGatewayAdminToken: "", cloudflareToken: "", cloudflareAccountId: "", cloudflareZoneId: "",
  redactedValues: [],
};
const request = deployRequestSchema.parse({
  operation_id: "test-operation",
  operation_type: "update",
  sequence: "create",
  deployment_strategy: "terraform_cloud",
  app_id: "test-app",
  content_app_id: "2c958409-9353-40a5-8e6d-915fd29a4c13",
  app_key: "research",
  site_key: "external",
  keycloak_realm: "external",
  domain: "example.test",
  source_repository: "https://github.com/example/shell",
  production_hostname: "signal.example.test",
  preview_hostname: "signal-preview.example.test",
  terraform_workspace_production: "research",
  terraform_workspace_preview: "research-preview",
});

for (const [stepName, workspace] of [["prod-deploy", "research"], ["preview-deploy", "research-preview"]] as const) {
  test(`${stepName} forwards both hostnames and keeps the workspace and resource identities`, () => {
    const step = stepDefinitions[stepName];
    const values = resolveDeployValues(request, secrets);
    const vars = new Map(workspaceVars({
      request, step, values, secrets, buildVersion: "test", buildCommit: "test",
      buildTimestamp: "2026-01-01T00:00:00Z", openObserveSourceMapUploadEnabled: false,
    }).map(({ key, value }) => [key, value]));

    assert.equal(terraformWorkspaceFor(request, step), workspace);
    assert.equal(vars.get("project_name"), "research");
    assert.equal(vars.get("d1_prod_cache_name"), "research-prod-cache");
    assert.equal(vars.get("r2_dev_media_cache_name"), "research-dev-media-cache");
    assert.equal(vars.get("worker_production_hostname"), "signal.example.test");
    assert.equal(vars.get("worker_preview_hostname"), "signal-preview.example.test");
    assert.equal(vars.get("app_auth_app_slug_production"), "research");
    assert.equal(vars.get("app_auth_app_slug_preview"), "research-preview");
    assert.equal(vars.get("app_auth_base_url_production"), "https://signal.example.test");
    assert.equal(vars.get("app_auth_base_url_preview"), "https://signal-preview.example.test");
  });
}
