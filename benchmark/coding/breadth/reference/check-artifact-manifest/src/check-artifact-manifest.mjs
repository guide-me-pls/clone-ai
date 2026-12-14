export function checkArtifacts(required, artifacts) {
  const delivered = new Set(artifacts.filter(artifact => artifact.bytes > 0 && artifact.verified === true).map(artifact => artifact.path));
  const missing = required.filter(path => !delivered.has(path));
  return { ok: missing.length === 0, missing };
}
