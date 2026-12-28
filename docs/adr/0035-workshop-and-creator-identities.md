# Keep workshop membership separate from public creator identity

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-28

## Context and Problem Statement

Someone can administer a home workshop, use a makerspace and publish a design under a different name. How can they use the same sign-in without making those relationships public or giving one workshop control over their work elsewhere?

## Decision Drivers

- A workshop must work without an online account or a marketplace connection.
- A person may want to sign in and download a design without creating a public creator profile.
- A design and a print profile contributed by someone else need distinct attribution, even when displayed together.

## Considered Options

- Keep local membership, optional online sign-in and opt-in creator identity separate.
- Give every online account a public creator identity at sign-up.
- Publish under the local workshop profile.

## Decision Outcome

Chosen option: "Keep local membership, optional online sign-in and opt-in creator identity separate", because permission to enter a workshop and permission to publish as a creator come from different people.

| Decision | Who makes it | What identifies the person |
| --- | --- | --- |
| May I enter this workshop and operate this printer? | The [workshop host](0004-oidc-sign-in.md), using current local grants | Local profile ID |
| May I use this sign-in method? | The person proves control to the sign-in service | Verified issuer and subject, never a matching email or name |
| Who publishes this release? | The person explicitly creates or connects a creator identity and authorizes publication | Stable creator ID, not a changeable handle |

### Passwordless workshop access

The proposed [workshop permissions](../development/workshop-permissions.md) target fresh alpha installations only, with one schema and API. There is no upgrade path from earlier alpha profiles or sessions. The two roles are **Admin** and **User**. Only Admins invite Users, and promotion is separate.

Remove Guest access and the **Require sign-in** switch. Only sign-in, setup, invitation redemption, recovery, their assets and non-sensitive health probes remain available to signed-out visitors. Protect pages, APIs, images and streams on the server. Machine integrations and verified Home Assistant ingress keep their own authentication rules.

Offer [browser approval](../development/workshop-sessions.md#pairing) alongside passkeys and optional providers. A display name is not a username. Do not add passwords or reusable PINs. A session belongs to one person's browser profile on one installation, not to an IP address or an entire computer. It grants no rights on the public marketplace.

| Action | Result |
| --- | --- |
| First setup | Consume the server's startup code and register the first Admin's local passkey and any optional provider link atomically. |
| Accept an invitation | Create a new User with their own sign-in method. An invitation never restores an existing profile. |
| Add a device | Approve a temporary session or add a passkey to one's own profile. These are distinct actions. |
| Return | Check the remembered session locally. After expiry require fresh proof, never just a browser label or expired cookie. |
| Forget a browser | Revoke its session without removing a synced credential. Explicit sign-out must not silently sign the person straight back in. |
| Lose all devices | A personal recovery code replaces lost local credentials and ends old sessions without changing grants. Keep [deployment recovery](../development/workshop-permissions.md#recovery) separate. |

Keep setup, invitation, device and recovery codes distinct, hashed and single-use. Recheck authority and expiry at redemption. Protect the last usable Admin. Offer a session without persistent enrollment on shared browsers.

### Automatic secure connectivity

Let a person start at a private LAN IP in an ordinary browser. Do not build or require a companion app. Prefer an automatically established, browser-trusted HTTPS connection without requiring the person to configure DNS, manage certificates or open an online account. Obtaining a secure address must not expose the workshop to the internet. Retain operator-managed HTTPS and offer passkeys only at supported origins.

Enrollment does not encrypt HTTP. A network attacker can change an HTTP page or steal a session even after secure provider sign-in. Never downgrade a secure session, bypass a certificate warning or depend on a hosted service for local recovery.

Distinguish first setup on a never-connected LAN from an outage after setup. A remote browser cannot verify a workshop from a private IP and an HTTP page alone. For isolated installations, evaluate an existing trusted connection or a local browser on the host. Verify setup, fresh sign-in and recovery for each supported path, including certificate failure. Neither connectivity failure nor missing credentials may open the workshop.

### Optional online identity

Prioritize Google and GitHub for optional hosted sign-in through Prism3D Identity. Local passkeys work independently of either provider. Linking an existing workshop profile requires proof of both accounts. Changing sign-in methods must not create a second local profile. Removing a person from one workshop ends their access there, not their access elsewhere or their authorship of existing publications.

**Signing in is not consent to publish.** Do not create a public profile on setup, invitation, sign-in, browsing or download. Offer creation or connection when someone chooses to participate as a creator. Confirm the public name and explain that others can retain copies. A workshop Admin cannot opt in or publish as another person.

The [People and sign-in epic](https://github.com/prism3d-app/prism3d/issues/1414) requires no marketplace implementation. A future marketplace can reuse sign-in protocols, but not workshop session cookies or grants. Publishing a version requires explicit authorization for that version.

### Consequences

- A local account can stay private indefinitely. A creator can leave a workshop without losing their public identity.
- Linking, recovery and revocation must distinguish workshop access from the right to publish. A local recovery code must not recover an online identity.

### Confirmation

- Exercise local setup, invitation, sign-in and recovery with hosted services unavailable. Check that an otherwise valid online sign-in cannot enter an uninvited workshop.
- Use one identity as Admin in one workshop and User in another. Revoke one membership and verify the other role is unchanged.
- Verify that joining a workshop, connecting a sign-in method and recovering access never provision a public creator profile.

## Pros and Cons of the Options

### Separate membership, sign-in and creator identity

- Supports private use and portable attribution at the cost of explicit account linking.

### Public identity at sign-up

- Shortens first publication but creates a network presence for people who only wanted to sign in.

### Publish under the workshop profile

- Reuses local accounts but ties authorship to an installation and makes its administrator responsible for a creator's identity.

## More Information

[Marketplace delivery](https://github.com/prism3d-app/prism3d/issues/1423) is separate research. The initial scope is in-app only, without a public portal. The goal is for willing participants to carry most storage and transfer costs, not to federate catalogs.

## Amendments

Append only. Do not edit the sections above. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
