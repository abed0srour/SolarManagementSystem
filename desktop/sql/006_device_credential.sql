-- Offline sign-in cache. DEVICE-LOCAL ONLY (desktop). Never synced, never in the cloud,
-- excluded from the schema fingerprint, and NOT part of supabase/migrations.
--
-- One row per person who has signed in online on this device and enabled offline sign-in.
--   passwordHash  scrypt hash of the password (never the password)
--   sealed        AES-256-GCM blob (key from Electron safeStorage/DPAPI) holding the device's own Supabase
--                 refresh token and the claims (role, permissions, tenant) the person had when last verified online
--   lastOnlineVerifiedAt  last time Supabase confirmed the account is still good; offline sign-in stops 7 days after it
--   failedAttempts / lockedUntil  wrong-password backoff
--   revokedAt     set when Supabase rejected the account (deactivated, session revoked, store suspended)
CREATE TABLE IF NOT EXISTS "DeviceCredential" (
  "id"                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "email"                text        NOT NULL,
  "userId"               text        NOT NULL,
  "tenantId"             text        NOT NULL,
  "passwordHash"         text        NOT NULL,
  "sealed"               text        NOT NULL,
  "lastOnlineVerifiedAt" timestamptz NOT NULL,
  "failedAttempts"       integer     NOT NULL DEFAULT 0,
  "lockedUntil"          timestamptz,
  "revokedAt"            timestamptz,
  "createdAt"            timestamptz NOT NULL DEFAULT now(),
  "updatedAt"            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "DeviceCredential_email_key" ON "DeviceCredential" (lower("email"));
