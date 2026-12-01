/**
 * package-info.ts — This package's own version, read from its package.json when the adapter starts.
 *
 * initialize (agentInfo), the MCP handshake (clientInfo) and the instrumentation scope of the spans report it, so a
 * release changes all of them through `npm version` alone. dist/ and src/ both sit one level below package.json, in a
 * clone and in node_modules alike, and npm packs package.json into every tarball, whatever `files` lists.
 */
import { readFileSync } from 'node:fs';

/** Reported when package.json cannot be read (a dist/ copied without it): no release ever has this number. */
export const UNKNOWN_VERSION = '0.0.0-unknown';

/** The non-blank string `version` of the package.json at `url`, trimmed; UNKNOWN_VERSION otherwise. Never throws. */
export function readPackageVersion(url: URL): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(url, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string') {
      const version = parsed.version.trim();
      if (version !== '') {
        return version;
      }
    }
  } catch {
    // No file, or no JSON in it: a version label is not worth stopping the adapter for.
  }
  return UNKNOWN_VERSION;
}

/** This package's version, read once at start-up. */
export const PACKAGE_VERSION = readPackageVersion(new URL('../package.json', import.meta.url));
