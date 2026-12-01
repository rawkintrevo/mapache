const SUPPORTED_VARIANT = "gcp-runner";
const STANDARD_VARIANTS = Object.freeze(["gcp-runner", "remote-vm-runner"]);
const ALL_VARIANTS = STANDARD_VARIANTS;

function normalizeFiles(files) {
  return [...new Set((files || []).map((file) => String(file).trim()).filter(Boolean))];
}

function imageVariantForFile(file) {
  const match = file.match(/(?:Dockerfile|cloudbuild)\.(gcp-runner|remote-vm-runner)(?:\.yaml)?$/);
  if (match) return match[1];
  return null;
}

function affectedRunnerVariants(files, options = {}) {
  const changed = normalizeFiles(files);
  const explicit = normalizeFiles(options.variants).filter((variant) => ALL_VARIANTS.includes(variant));
  const affected = new Set(explicit);
  const runnerFiles = changed.filter((file) => file.startsWith("session-runner/"));
  const catalogChanged = changed.some((file) => file === "functions/runnerCatalog.json" || file === "functions/runnerCatalog.helpers.js");
  const releaseContractChanged = changed.some((file) => [
    "functions/runnerReleases.json",
    "scripts/runner-image-release.mjs",
    "scripts/affected-runner-images.mjs",
    "scripts/generate-runner-catalog.mjs",
    ".github/workflows/runner-images.yml",
  ].includes(file));

  if (catalogChanged) affected.add(SUPPORTED_VARIANT);
  if (releaseContractChanged) for (const variant of ALL_VARIANTS) affected.add(variant);
  for (const file of runnerFiles) {
    const directVariant = imageVariantForFile(file);
    if (directVariant) affected.add(directVariant);
    else if (file.startsWith("session-runner/seeded-skills/")) affected.add("gcp-runner");
    else {
      affected.add("gcp-runner");
      affected.add("remote-vm-runner");
    }
  }
  return ALL_VARIANTS.filter((variant) => affected.has(variant));
}

function parseArgs(argv) {
  const values = new Map();
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    values.set(key, rest.join("="));
  }
  return values;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  const files = (args.get("files") || "").split(",");
  const variants = affectedRunnerVariants(files, {
    variants: (args.get("variants") || "").split(","),
  });
  console.log(JSON.stringify(variants));
}

export {ALL_VARIANTS, STANDARD_VARIANTS, SUPPORTED_VARIANT, affectedRunnerVariants, imageVariantForFile};
