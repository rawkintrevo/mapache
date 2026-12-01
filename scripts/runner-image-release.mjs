import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

const RELEASE_CATALOG_PATH = fileURLToPath(new URL("../functions/runnerReleases.json", import.meta.url));
const RELEASE_CATALOG = JSON.parse(readFileSync(RELEASE_CATALOG_PATH, "utf8"));
const SUPPORTED_VARIANTS = new Set(Object.keys(RELEASE_CATALOG.runners || {}));

function normalizeVariant(variant) {
  const cleanVariant = String(variant || "").trim();
  if (!SUPPORTED_VARIANTS.has(cleanVariant)) throw new Error(`unsupported runner image variant: ${cleanVariant || "missing"}`);
  return cleanVariant;
}

function normalizeSha(sourceSha) {
  const sha = String(sourceSha || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("runner image source revision must be a 40-character commit SHA");
  return sha;
}

function runnerImagePackage(variant) {
  const cleanVariant = normalizeVariant(variant);
  const packageName = RELEASE_CATALOG.runners[cleanVariant]?.package;
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(packageName || "")) throw new Error(`runner image package is invalid: ${cleanVariant}`);
  return `${RELEASE_CATALOG.registry}/${packageName}`;
}

function runnerImageReference(variant, tag) {
  const cleanTag = String(tag || "").trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(cleanTag)) throw new Error("runner image tag is invalid");
  return `${runnerImagePackage(variant)}:${cleanTag}`;
}

function immutableRunnerTag(variant, sourceSha) {
  normalizeVariant(variant);
  return `sha-${normalizeSha(sourceSha)}`;
}

function pullRequestRunnerTag(variant, pullRequestNumber, sourceSha) {
  const number = String(pullRequestNumber || "").trim();
  if (!/^\d+$/.test(number)) throw new Error("pull request number is required for preview runner tags");
  normalizeVariant(variant);
  return `pr-${number}-${normalizeSha(sourceSha).slice(0, 12)}`;
}

function compatibilityRunnerTag(variant) {
  normalizeVariant(variant);
  return String(RELEASE_CATALOG.stableTag || "stable");
}

function releaseRecord({variant, tag, digest, sourceSha, buildUrl = null, resolvedInputs = null} = {}) {
  const image = runnerImageReference(variant, tag);
  const cleanDigest = String(digest || "").trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(cleanDigest)) throw new Error("runner image digest must be a SHA-256 digest");
  return {
    schemaVersion: 1,
    imageName: runnerImagePackage(variant),
    tag: String(tag),
    image,
    digest: cleanDigest,
    immutableReference: `${runnerImagePackage(variant)}@${cleanDigest}`,
    sourceCommit: normalizeSha(sourceSha),
    buildUrl: buildUrl || null,
    resolvedInputs: resolvedInputs || null,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = new Map(process.argv.slice(2).map((arg) => {
    const [key, ...value] = arg.replace(/^--/, "").split("=");
    return [key, value.join("=")];
  }));
  const variant = args.get("variant");
  const tag = args.get("compatibility") ?
    compatibilityRunnerTag(variant) : args.get("pr") ?
      pullRequestRunnerTag(variant, args.get("pr"), args.get("sha")) :
      immutableRunnerTag(variant, args.get("sha"));
  console.log(args.get("package") ? runnerImagePackage(variant) : args.get("image") ? runnerImageReference(variant, tag) : tag);
}

export {
  RELEASE_CATALOG,
  SUPPORTED_VARIANTS,
  compatibilityRunnerTag,
  immutableRunnerTag,
  normalizeSha,
  normalizeVariant,
  pullRequestRunnerTag,
  releaseRecord,
  runnerImagePackage,
  runnerImageReference,
};
