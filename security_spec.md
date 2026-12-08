# Security Specification — Relay Multi-Account Continuity

## 1. Data Invariants
1. **Strict Ownership**: Every document under `/users/{userId}/...` can only be read, created, updated, or deleted by the authenticated, email-verified user whose `request.auth.uid == userId`.
2. **Identity Integrity**: `ownerId` in every document MUST equal `request.auth.uid` on create and MUST remain immutable on update.
3. **Path Variable Hardening**: All path IDs (`userId`, `accountId`, `sessionId`, `messageId`, `eventId`) MUST pass `isValidId()` (`^[a-zA-Z0-9_\\-]+$`, <= 128 chars).
4. **Parent Verification**: Creating a `ChatMessage` under `/users/{userId}/chatSessions/{sessionId}/messages/{messageId}` verifies the parent `chatSession` exists and belongs to `request.auth.uid`, and `incoming().sessionId == sessionId`.
5. **PII Isolation**: `ClaudeAccount.email` is strictly scoped inside `/users/{userId}/claudeAccounts/{accountId}` with `isVerifiedOwner(userId)` — never exposed globally or via blanket `isSignedIn()` rules.
6. **Temporal Integrity & Immutability**: `createdAt` must equal `request.time` on create and remain unchanged on update; `updatedAt` must equal `request.time` on create and update.
7. **Strict Key & Size Enforcement**: Every entity enforces `hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update, and `.size()` bounds on every string.

## 2. Dirty Dozen Adversarial Payloads
1. Unauthenticated read/write to `/users/u1/claudeAccounts/a1` -> `PERMISSION_DENIED`
2. Unverified email (`email_verified: false`) writing to `/users/u1/claudeAccounts/a1` -> `PERMISSION_DENIED`
3. Cross-user read (`uid: u2` reading `/users/u1/claudeAccounts/a1`) -> `PERMISSION_DENIED`
4. Identity spoofing (`uid: u1` creating account with `ownerId: "u2"`) -> `PERMISSION_DENIED`
5. Path ID poisoning (`accountId` > 128 chars or containing invalid characters) -> `PERMISSION_DENIED`
6. Shadow update (`affectedKeys` includes unexpected field `isAdmin: true`) -> `PERMISSION_DENIED`
7. Value poisoning (`label` string > 80 chars or invalid `status` enum) -> `PERMISSION_DENIED`
8. Timestamp forgery (`createdAt` != `request.time` on create) -> `PERMISSION_DENIED`
9. Immutable field tampering (changing `ownerId` or `createdAt` on update) -> `PERMISSION_DENIED`
10. Orphaned message creation (writing message to non-existent `sessionId`) -> `PERMISSION_DENIED`
11. Cross-session message spoofing (`incoming().sessionId != sessionId`) -> `PERMISSION_DENIED`
12. Query scraping (`allow list` without `resource.data.ownerId == request.auth.uid` or path binding) -> `PERMISSION_DENIED`
