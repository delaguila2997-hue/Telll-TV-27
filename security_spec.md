# TELL TV & TELL TV CREATOR — Security Specification

## 1. Data Invariants
1. **PII Isolation**: `email`, `phoneCountryCode`, `phoneNumber`, `phoneE164`, and `fullName` must NEVER appear in public `/users/{userId}` or `/usernames/{username}`. They reside exclusively in `/users/{userId}/private/info` readable only by the owner or verified administrators.
2. **Username & Channel Integrity**: `/usernames/{username}` enforces lowercase `^[a-z0-9_]{3,30}$` and `channelName == 'channel' + username`. A user cannot hijack another user's username document.
3. **Self-Assigned Role Prevention**: Users cannot write to `/admins/{uid}` to promote themselves; only verified bootstrap/existing admins may manage `/admins`.
4. **Moderation Gate**: A video created by a user cannot enter `approved`, `scheduled`, or `broadcasted` status from client writes. Only an authorized admin can transition video status to `approved`, `rejected`, `scheduled`, or `broadcasted`.
5. **Immutable Ownership & Timestamps**: `ownerId`, `authorId`, `reporterId`, and `createdAt` cannot be modified after creation (`createdAt == request.time`, `updatedAt == request.time`).
6. **Follower Atomicity**: Creating/deleting `/users/{userId}/followers/{followerId}` requires `followerId == request.auth.uid` and strictly matches `followersCount` change on the parent `/users/{userId}` document.
7. **Report & Notification Scoping**: Users can only read/update `read` on their own `/notifications/{id}` (`resource.data.userId == request.auth.uid`). Comment reports can only be read or resolved by admins or the reporter (`resource.data.reporterId == request.auth.uid`).
8. **Economic Isolation**: Token balances, ledgers, payment intents, and segment reservations are never writable by client Firestore SDKs; they are enforced atomically on the server.

## 2. Dirty Dozen Adversarial Payloads
1. **Privilege Escalation**: Creating `/admins/{attackerUid}` with `{ uid: attackerUid, role: 'super_admin' }` as a standard user -> `PERMISSION_DENIED`.
2. **PII Scraping**: Reading `/users/{victimUid}/private/info` as another authenticated user -> `PERMISSION_DENIED`.
3. **Blanket List Scraping**: Listing `/users/{victimUid}/private` or `/comment_reports` without ownership/admin -> `PERMISSION_DENIED`.
4. **Shadow Ghost Field**: Creating `/users/{uid}` with an undeclared field `isVerified: true` -> `PERMISSION_DENIED`.
5. **Self-Approving Video**: Updating `/videos/{videoId}` as the video owner to set `status: 'approved'` -> `PERMISSION_DENIED`.
6. **Identity Spoofing on Video**: Creating `/videos/{videoId}` with `ownerId: victimUid` -> `PERMISSION_DENIED`.
7. **Follower Spoofing**: Creating `/users/{target}/followers/{victimUid}` as `attackerUid` -> `PERMISSION_DENIED`.
8. **Follower Count Desync**: Creating `/users/{target}/followers/{attackerUid}` without updating `followersCount` atomically -> `PERMISSION_DENIED`.
9. **ID Poisoning**: Writing to `/videos/` with a 500-character document ID or invalid characters `../bad` -> `PERMISSION_DENIED`.
10. **Timestamp Forgery**: Creating a comment with `createdAt` set to a backdated client timestamp instead of `request.time` -> `PERMISSION_DENIED`.
11. **Unverified Email Write**: Attempting standard writes with `request.auth.token.email_verified == false` -> `PERMISSION_DENIED`.
12. **Comment Tampering**: Updating another user's `/comments/{commentId}` `text` field -> `PERMISSION_DENIED`.
