# OIDC sign-in and client key unlock

Design for [Wodge #54](https://github.com/anthonyfrederick3/Wodge/issues/54), pending implementation.

## Identity binding

Use server-side OpenID Connect authorization code flow with PKCE (S256). Configure one trusted issuer per deployment at launch. Resolve provider metadata from the configured issuer and pin the callback to the deployment's configured public origin. Bind a short-lived, single-use state and nonce to the initiating browser. The server exchanges the code, verifies the signed ID token with a maintained OIDC library, and checks issuer, audience, expiry, and nonce before continuing. Provider tokens and client credentials stay on the server. Bind accounts by the verified pair of issuer and subject. Email and display name are profile hints and can change.

For existing accounts, bind the pair during an explicitly initiated account-linking flow with an authenticated AstroNote session and fresh proof of a locally held secret. An unlinked provider login can enroll through the new-account flow only where deployment registration policy permits it. For migration to SSO-only, link and test existing accounts before disabling passphrase sign-in.

## Encryption key unlock

OIDC establishes the right to attempt access to an account. The browser unlocks the account key with the existing high-entropy recovery key, generated locally. Reuse the recovery wrapper and recovery signing key in the current account model.

1. After the provider callback, issue a single-use, short-lived unlock grant bound to the initiating browser and account. The grant permits a recovery-key challenge for this account only and grants no access to data or device enrollment.
2. The browser derives the recovery keys locally, proves possession by signing the challenge, unwraps the account key, and verifies that the derived account public key matches the server record. The challenge is bound to the grant and has a distinct purpose from ordinary recovery.
3. On successful proof the server consumes the grant and continues through signed device registration or restoration. The ordinary session credential stays in browser memory. Browser reload discards it and starts a new application sign-in, even if the identity provider can reuse its own session. Desktop follows the native session policy in #62.
4. New SSO-only accounts create their account key and recovery key in the browser. Store the public recovery verifier and the recovery-wrapped account key. Allow passphrase fields to be absent. The user saves the recovery key before completing enrollment.

The recovery key never reaches the server, and an identity provider login alone cannot decrypt content. An existing account with both sign-in methods can keep both wrappers. A passphrase recovery flow may create or replace a passphrase only if passphrase sign-in is enabled. In SSO-only deployments the recovery key unlocks data after verified OIDC sign-in. Losing the key requires authorized re-provisioning and a fresh identity under the rules in #51.

## Deployment policy

Expose enabled sign-in methods in the public runtime configuration. Reject production startup if both methods are disabled or if OIDC is enabled without complete issuer and client configuration. Enforce the flags in the server handlers, including direct calls to password signup, challenge, password recovery, and credential-change routes. Preserve safe key recovery in each mode. Keep provider configuration secrets and OAuth tokens out of runtime configuration, logs, and browser storage.

Verify stale and replayed authorization responses, browser binding, invalid token claims, account-linking conflicts, direct calls to disabled routes, existing-account migration, and client key unlock for both new and linked accounts. Exercise reload and recovery flows in SSO-only and dual-mode deployments.

[OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html) · [OAuth 2.0 Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700.html)
