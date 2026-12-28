/**
 * Security Rules Structural Verification Test Suite (Dirty Dozen)
 * Verifies that firestore.rules enforces all 12 adversarial invariants from security_spec.md.
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';

const rules = fs.readFileSync('firestore.rules', 'utf8');

const checks: Array<[string, RegExp]> = [
  ['Global default deny catch-all', /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/],
  ['Admin email verification gate', /request\.auth\.token\.email_verified == true/],
  ['Split PII private subcollection', /match \/private\/\{docId\}/],
  ['Non-blanket user list rule', /allow list: if \(isVerified\(\) && resource\.data\.status == 'active'\) \|\| isAdmin\(\);/],
  ['Shadow field rejection via hasOnly', /data\.keys\(\)\.hasOnly\(/],
  ['Self-approve video blocked', /existing\(\)\.status in \['uploading', 'processing'\] && incoming\(\)\.status in \['processing', 'pending_review'\]/],
  ['Identity spoofing blocked on video create', /incoming\(\)\.ownerId == request\.auth\.uid/],
  ['Follower spoofing blocked', /followerId == request\.auth\.uid && userId != request\.auth\.uid/],
  ['Follower count atomic getAfter', /getAfter\(\/databases\/\$\(database\)\/documents\/users\/\$\(userId\)\)\.data\.followersCount/],
  ['ID poisoning guard', /function isValidId\(id\)/],
  ['Server timestamp enforcement', /incoming\(\)\.createdAt == request\.time/],
  ['Comment ownership & soft delete guard', /existing\(\)\.authorId == request\.auth\.uid && existing\(\)\.status == 'active'/],
  ['Exclusive delaguila2997@gmail.com Creator gate', /request\.auth\.token\.email\.lower\(\) == 'delaguila2997@gmail\.com'/],
  ['1437 daily 1-minute slot limit on videos', /data\.segmentNumber <= 1437/],
  ['65s max duration limit on videos', /data\.durationSeconds <= 65/],
  ['Private reservations list restricted to owner or admin', /match \/reservations\/\{reservationId\}[\s\S]*?allow list: if isAdmin\(\) \|\| \(isSignedIn\(\) && resource\.data\.ownerId == request\.auth\.uid\);/],
  ['Private slots restricted strictly to admin', /match \/slots\/\{slotId\}[\s\S]*?allow get, list: if isAdmin\(\);/],
  ['Private videos list restricted to owner or admin', /match \/videos\/\{videoId\}[\s\S]*?allow list: if isAdmin\(\) \|\| \(isSignedIn\(\) && resource\.data\.ownerId == request\.auth\.uid\);/],
];

for (const [name, pattern] of checks) {
  assert.match(rules, pattern, `Missing security invariant: ${name}`);
}
assert.doesNotMatch(rules, /function isAdmin\(\)[^}]*exists\(/, 'isAdmin must not allow /admins collection privilege escalation');
assert.doesNotMatch(rules, /match \/slots\/\{slotId\}\s*\{[^}]*allow get, list: if true;/, '/slots must never be publicly readable');

console.log(`Verified ${checks.length}/${checks.length} security rule invariants + exclusive admin & privacy invariants.`);
