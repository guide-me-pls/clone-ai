export function checkArtifacts(required, artifacts) {
  const missing = required.filter(path => !artifacts.some(artifact => artifact.path === path));
  return { ok: missing.length === 0, missing };
}
