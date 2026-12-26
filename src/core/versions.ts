/** Stable wire identifiers shared by current v30 saves. Validate gameplay separately. */
export function gameVersions() {
  return { schemaVersion: 22 as const, rulesVersion: 'pace-v27' as const };
}
