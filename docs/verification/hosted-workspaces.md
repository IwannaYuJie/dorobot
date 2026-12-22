# Hosted sign-in configuration

This build has no hosted sign-in adapter. Ordinary self-hosting with
`OMB_PUBLIC_URL` keeps pairing and email sign-in. Any hosted setting
(`OMB_ADMIN_URL`, `OMB_ADMIN_WORKSPACE` or `OMB_ADMIN_MEMBERSHIP`) still
selects the hosted sign-in authority.

Run the isolated checks with temporary homes and fake engines.

```sh
pnpm exec vitest run server/edition.test.ts server/hosted-access.test.ts server/hosted-models-api.test.ts server/email-signin.test.ts server/sessions.test.ts server/request-auth.test.ts
```

The hosted fixture checks that readiness and hosted sign-in return 503,
an existing paired device cannot sign in, and attempts to issue a pairing
code or use email return 403. It checks service trust by default and local
owner access with the explicit loopback setting. The model fixture verifies
saved choices and conversation history over local loopback.
