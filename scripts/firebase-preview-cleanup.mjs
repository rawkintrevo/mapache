import {execFileSync} from "node:child_process";
import {appendFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const API_ROOT = "https://firebasehosting.googleapis.com/v1beta1";
const PROJECT = "pi-agents-cloud";

function accessToken() {
  return execFileSync("gcloud", ["auth", "print-access-token"], {encoding: "utf8"}).trim();
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {Authorization: `Bearer ${accessToken()}`, ...(options.headers || {})},
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = {raw: text}; }
  if (!response.ok) throw new Error(`${options.method || "GET"} ${url} failed (${response.status}): ${JSON.stringify(body)}`);
  return body;
}

export function channelId(channel) {
  return channel.name?.split("/").at(-1) || channel.channelId;
}

export async function cleanup({project = PROJECT, requestFn = request, log = console.log} = {}) {
  if (project !== PROJECT) throw new Error(`Refusing to operate on unexpected project: ${project}`);
  const root = `${API_ROOT}/projects/${encodeURIComponent(project)}`;
  const sites = await listAllWith(root + "/sites", "sites", requestFn);
  const deleted = [];
  const skipped = [];
  for (const site of sites) {
    const siteId = site.name?.split("/").at(-1) || site.siteId;
    if (!siteId) throw new Error(`Hosting site has no ID: ${JSON.stringify(site)}`);
    const channels = await listAllWith(`${root}/sites/${encodeURIComponent(siteId)}/channels`, "channels", requestFn);
    for (const channel of channels) {
      const id = channelId(channel);
      if (!id || id === "live") {
        skipped.push(`${siteId}/${id || "<unknown>"}`);
        continue;
      }
      // Re-check the immutable channel ID immediately before deletion.
      if (channelId(channel) === "live") {
        skipped.push(`${siteId}/live`);
        continue;
      }
      const url = `${root}/sites/${encodeURIComponent(siteId)}/channels/${encodeURIComponent(id)}`;
      // Keep the safety check adjacent to the destructive request.
      if (url.split("/").at(-1) === "live") throw new Error("Refusing to delete the live channel");
      await requestFn(url, {method: "DELETE"});
      deleted.push(`${siteId}/${id}`);
      log(`Deleted preview channel ${siteId}/${id}`);
    }
  }
  return {sites: sites.length, deleted, skipped};
}

async function listAllWith(url, key, requestFn) {
  const items = [];
  let pageToken = "";
  do {
    const separator = url.includes("?") ? "&" : "?";
    const page = await requestFn(`${url}${separator}pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    items.push(...(page[key] || []));
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  return items;
}

export function formatSummary(result) {
  return [
    "### Firebase preview channel cleanup",
    `- Hosting sites scanned: ${result.sites}`,
    `- Preview channels deleted: ${result.deleted.length}`,
    `- Channels preserved: ${result.skipped.length}`,
    "",
    result.deleted.length ? `Deleted:\n${result.deleted.map((item) => `- ${item}`).join("\n")}` : "No preview channels needed deletion.",
    "",
    "All `live` channels were preserved. Deleted preview URLs are no longer available; future preview deployments may recreate channels.",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cleanup().then((result) => {
    console.log(formatSummary(result));
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${formatSummary(result)}\n`);
    }
  }).catch((error) => {
    console.error(error.stack || error);
    process.exitCode = 1;
  });
}
