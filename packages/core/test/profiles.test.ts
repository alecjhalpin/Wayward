// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TIERS, loadLicenseAllowlist, loadProfile, type ModelSpec } from '../src/models/profiles.ts';

// PLAN §4: every model a profile can pick must carry an allowlisted license.
test('every profile model is on the license allowlist', () => {
  const allowed = loadLicenseAllowlist();
  for (const tier of TIERS) {
    const profile = loadProfile(tier);
    const specs: ModelSpec[] = [...profile.pilot.candidates];
    if (typeof profile.grounder === 'object') specs.push(profile.grounder);
    if (typeof profile.thinker === 'object') specs.push(profile.thinker);
    assert.ok(specs.length > 0, `${tier} lists no models`);
    for (const spec of specs) assert.ok(allowed.includes(spec.license), `${tier}: ${spec.name} has license ${spec.license}, not on the allowlist`);
  }
});
