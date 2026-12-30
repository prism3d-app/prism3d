# The web app signs in with passkeys on local profiles

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-15

## Context and Problem Statement

Who must sign in before using the Prism3D web app, how do they prove who they are, and how does a workshop know who belongs to it?

## Decision Drivers

- A desktop slicer can reach a printer without Prism3D. The web app cannot be left open on that account.
- The workshop does not need its own password database.
- Signing in with Google, Apple or GitHub needs each workshop to register itself with that provider: a client id, a secret and its exact return address. A self-hosted workshop at its own address cannot share one registration. That is more setup than a workshop owner should face.
- Some deployments already run an identity server. Aurora uses Kanidm at `idm.aurora.burdick.io` for other services.
- A public provider such as Google accepts anyone. Being able to sign in there does not make a person part of the workshop.
- Prism3D stores no email address, real name or picture.
- Browsers offer passkeys only on HTTPS at a domain name, or on `localhost`. Many workshops are opened at a bare address such as `http://192.168.1.20:8080`.

## Considered Options

- Passkeys on local profiles, joined with a one-time code, with providers optional in deployment configuration
- Local profiles linked only to provider sign-ins, joined with a one-time code
- One configured OIDC issuer, and anyone it accepts may operate the workshop
- An allow list of email addresses or domains for each provider
- Local usernames and passwords, or a PIN for each profile
- A sign-in service run by the project, registered once with each provider for every workshop
- No sign-in, relying on the private network

## Decision Outcome

Chosen option: "Passkeys on local profiles, joined with a one-time code, with providers optional in deployment configuration", because a passkey proves who someone is with nothing to register and no password to keep, and only a code from someone already in decides that they belong.

**Passkeys:**
- A person signs in with a passkey: a key pair their device or password manager keeps. Prism3D stores the credential id and public key, and a label the person chose for it, such as "Ada's phone". It stores nothing else about the device or the person.
- The passkey belongs to the workshop's address. Signing in asks for no name: the browser offers the passkeys it holds for that address.
- A person who wants a passkey on another device relies first on their platform: Apple and Google sync passkeys across a person's devices, and browsers can sign in with a phone nearby by showing a QR code.
- Otherwise, a signed-in person makes an "Add a device" code for their own profile. Entering it on another device makes a new passkey on the same profile. The code works once and ends after ten minutes.
- A profile may hold several passkeys. A person can rename or remove their own. People settings lists each profile's passkeys, so anyone in the workshop can remove a lost one. A profile's last passkey cannot be removed; remove the profile instead, which someone else who can still sign in has to do.

**The address:**
- Sign-in can be required only at an address where browsers offer passkeys: HTTPS at a domain name, or `localhost`. A bare IP address, `127.0.0.1` included, is not one.
- Prism3D does not make or install certificates.
- A passkey works only at the domain name it was made at. A workshop that moves to a new domain name keeps answering at the old one until each person has added a passkey at the new one, with an "Add a device" code made at the old one, and has signed in there with it. A provider sign-in is linked by issuer and subject, not by address, so it works at the new one once the deployment's public address and the provider's return address are changed together. A provider that gives each return address its own subject is the exception: there the person signs in another way and links the provider again.
- Whether sign-in is required is one workshop setting, not one for each address. A new workshop starts open, and while it is open its screens say so: anyone who can reach it can operate it.
- The switch that requires sign-in can be turned on only from settings opened at an address where browsers offer passkeys. Opened at any other address, settings shows the switch as it is stored, does not let it be turned on, says why, and links the guide to giving the workshop such an address: a reverse proxy with a certificate or a Tailscale HTTPS name.
- Only a signed-in person can turn the switch on, so a workshop is never closed with no one who can sign in. The first person makes their profile with the setup code while the workshop is still open, then turns it on. So sign-in and entering a code work while the workshop is open too: an open workshop lets everyone in, but does not stop anyone signing in.
- Once sign-in is required, it is required at every address the workshop answers on. People sign in, with a passkey or a provider, only at an address where browsers offer passkeys, so a session never travels over plain HTTP to another machine. At any other address the login screen signs no one in, and links to the workshop's public address.

**Providers, optional:**
- A deployment may also list identity providers in a providers file it mounts, from Helm values or a Compose file. They are never edited in settings or stored in the database. Each provider names the file or the environment variable its client secret is read from, so the providers file holds no secret. An OIDC provider is an issuer URL, a client id and a client secret. Any issuer works, and the code names no brand. GitHub's sign-in is OAuth 2.0, so it is a provider of that kind. Configuration may name Google, Apple or GitHub as presets that fill the protocol fields.
- The login screen offers each configured provider beside passkeys. A provider sign-in is linked to one profile by the provider's issuer and its subject, the opaque account id it gives. Prism3D asks the provider for no name, email address or picture. A provider identity linked to no profile is refused, unless it brings a valid code, or a signed-in person is linking it to their own profile. Then it is linked to that profile only.
- Removing a provider from the configuration keeps the sign-ins linked to it. Putting the provider back, with the same issuer, makes them work again.

**Profiles:**
- A person is a local profile: an opaque id and a name the person chooses. It holds no email address, real name or picture.
- A profile's ways in are its passkeys and its linked provider sign-ins.
- A signed-in person links a configured provider to their own profile by signing in with it, and can unlink one while the profile keeps another way in.

**Codes:**
- Until first setup commits, the service prints a setup code in its log at start, such as `Setup code: 7KQM-2RX9-TB4H`. The first person enters it with the name they chose and makes a local passkey, even if they first confirm a configured provider account. The Host records initialization with that profile. A setup code never works again, even if the roster later becomes empty.
- A signed-in person can create an invite code. Whoever enters it gets a new profile the same way. An invite code works once, ends after seven days, and can be withdrawn before then.
- A signed-in person can create a recovery code for someone else's profile, for when that person has lost every passkey. Entering it makes a new passkey on that profile, so their name and history stay. A recovery code works once and ends after one day.
- Removing a profile withdraws the invite and recovery codes it made, and any code made for it.
- Only a hash of each code is kept.
- How a workshop recovers when no one can sign in any more, for instance after its old domain name was retired before anyone added a passkey at the new one, or after the only provider anyone used was removed, is a later decision.

**Who may do what:**
- Every profile may operate the workshop, invite people, issue recovery codes and remove any profile. There is no role split yet. Roles, such as one that can watch prints but not start them, come in a later decision.
- Removing a profile ends its sessions and removes its passkeys and linked sign-ins. A profile cannot be removed while no other profile could sign in, so a workshop is never left with no one who can.
- A shared device, such as a tablet by the printers, is just another device: each person signs in on it. A device that stays signed in as the workshop rather than a person is a later decision.

**Across the bundle:**
- One sign-in covers everything Prism3D serves on its origin, the bundled filament app included: moving from the workshop to filament never asks again ([ADR 0022](0022-filament-product.md)). Bundled, the profiles are Prism3D's. On Compose and Helm, standalone Filament keeps its own profiles, with the same code and its own configuration.
- Sign-in protects the web app and its API. It does not decide whether a desktop slicer can reach a printer. The server still owns the printer connection. Integrations that call the public filament API do not sign in as people; they use client credentials the filament service issues ([ADR 0021](0021-public-filament-api.md)).

### Home Assistant Apps

For every [Home Assistant App](0006-helm-and-compose.md#product-and-distribution-are-separate-choices), whichever release it packages, Home Assistant replaces local authentication, not authorization. There is no local setup, sign-in or sign-out, passkey, invite, People administration, recovery flow or open mode. A manual Home Assistant connection in a Compose or Helm installation does **not** select this policy.

Accept human requests only through trusted Supervisor ingress. Discard caller-supplied internal identity headers and never expose the private listener. Use the verified stable Home Assistant user ID for personal data, not a display name. Map verified administrators to Admin and regular users to Member. Enforce current grants and resource ownership on the server. Neither access to a sidebar panel nor the App's Core API credential proves a person's authority.

Require a supported Supervisor identity and group contract. Reject direct, missing, duplicate or unverifiable identity and unavailable authorization rather than silently admitting a Guest or Admin. Verify role changes, disabled accounts and expired ingress sessions against fixtures. Home Assistant owns recovery. [Integration clients](0021-public-filament-api.md) never inherit a human session.

### Consequences

- Good, because a workshop owner registers nothing anywhere: passkeys work as soon as the workshop has a proper address.
- Good, because there is no password to steal or reset, and a passkey only works at the address it was made for.
- Good, because a stolen browser session is not the same thing as a slicer talking to a printer.
- Good, because Prism3D holds no email address, real name or picture, only the name each person chose for their profile.
- Good, because a deployment that already has an identity server can still use it.
- Bad, because sign-in needs HTTPS at a domain name, which a workshop opened at a bare local address does not have.
- Bad, because a new person needs a code from someone already in, and a person who loses every passkey needs a recovery code from someone else.
- Bad, because moving the workshop to a new domain name means everyone adds a passkey there, and signs in with it, before the old name is retired.
- Bad, because, until roles exist, anyone signed in can remove anyone else or take over their profile with a recovery code.

### Confirmation

Review rejects:
- a password or PIN store, a login implementation special-cased to one brand, and providers edited in settings;
- storing an email address, real name or picture, or asking a provider for them;
- certificates made or installed by Prism3D;
- while sign-in is required, an API route that reads or changes a printer without a signed-in profile;
- a change that makes the printer protocol itself wait on that sign-in.

Tests show that a passkey is made only with a valid setup, invite, "Add a device" or recovery code; that each code works once, for what it was made for, and not after it ends or is withdrawn; that a profile's last passkey cannot be removed; that a provider sign-in is unlinked only while the profile keeps another way in; that a profile is not removed while no other profile could sign in; that sign-in cannot be turned on from an address where browsers offer no passkeys, or by anyone not signed in, and once on is required at every address, with no one signed in at an address where browsers offer no passkeys; that a provider identity with no linked profile and no code is refused, while one a signed-in person links is linked to their profile only; and that removing a profile withdraws the codes it made and the codes made for it.

## Pros and Cons of the Options

### Passkeys on local profiles, joined with a one-time code, with providers optional in deployment configuration

- Good, because nothing has to be registered with an outside service, and Prism3D stores no email address, real name, picture or password.
- Bad, because it needs a proper HTTPS address, and there are codes, profiles and passkeys to build and keep.

### Local profiles linked only to provider sign-ins, joined with a one-time code

- Good, because any provider can be offered safely.
- Bad, because every workshop has to register itself with a provider before anyone can sign in.

### One configured OIDC issuer, and anyone it accepts may operate the workshop

- Good, because it matches the issuer the cluster already uses, and needs nothing else.
- Bad, because with a public provider such as Google, anyone with an account there could operate the workshop.

### An allow list of email addresses or domains for each provider

- Good, because only the people listed could sign in.
- Bad, because the deployment would hold personal information, and a list of email addresses at that.

### Local usernames and passwords, or a PIN for each profile

- Good, because it would work at any address.
- Bad, because Prism3D would then store and reset secrets, and a PIN sent over plain HTTP is weak.

### A sign-in service run by the project, registered once with each provider for every workshop

- Good, because "Sign in with Google" would need no setup.
- Bad, because every workshop would depend on a central service that sees every sign-in.

### No sign-in, relying on the private network

- Good, because the first screen would be smaller.
- Bad, because anyone who can open the address could control the workshop.

## More Information

[ADR 0011](0011-settings.md) records where settings are stored. Providers are deployment configuration, not a setting. Whether sign-in is required is a setting. Profiles, passkeys, linked sign-ins and codes are the service's own data.

## Amendments

Append only. Do not edit the sections above. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

~~None.~~

### Separate admission, identity and workshop permissions

Proposed for [#365](https://github.com/prism3d-app/prism3d/issues/365). This amendment describes the target policy, not the permissions of an existing installation. See the [capability matrix and upgrade procedure](../development/workshop-permissions.md).

> Every profile may operate the workshop, invite people, issue recovery codes and remove any profile. There is no role split yet. Roles, such as one that can watch prints but not start them, come in a later decision.

~~Every profile may operate the workshop, invite people, issue recovery codes and remove any profile. There is no role split yet. Roles, such as one that can watch prints but not start them, come in a later decision.~~

Passkeys and linked providers still prove identity. The host owns the current workshop grants for that local profile ([ADR 0010](0010-running-services.md)). There are two signed-in roles. A **Member** can prepare, queue and start their own work on an available, authorized printer without anyone else's approval. An **Admin** can also manage the shared queue, people, equipment, integrations and automation. **Guest** is the signed-out view, not an account. Check the action and resource on the server, not a role cached in the browser or session. Neither role grants another person's credentials, [project membership or downloads](0023-project-app.md#workshop-permissions-and-project-access).

> A new workshop starts open, and while it is open its screens say so: anyone who can reach it can operate it.

~~A new workshop starts open, and while it is open its screens say so: anyone who can reach it can operate it.~~

With **Require sign-in** off, a signed-out visitor can view **Printers** and **Filament** without changing workshop data or operating equipment. Use the same pages as signed-in people, not a separate status dashboard. Hide **Library** and **Workspace** and require sign-in for direct access. With the switch on, both read-only pages also require sign-in. In either mode a person can sign in and use their own grants. Only an Admin can change the switch. Keep the address and sign-in safety checks above.

> A signed-in person can create an invite code.
>
> A signed-in person can create a recovery code for someone else's profile, for when that person has lost every passkey.
>
> People settings lists each profile's passkeys, so anyone in the workshop can remove a lost one.

~~A signed-in person can create an invite code.~~

~~A signed-in person can create a recovery code for someone else's profile, for when that person has lost every passkey.~~

~~People settings lists each profile's passkeys, so anyone in the workshop can remove a lost one.~~

Only an Admin can invite a new workshop Member or change another profile's workshop access. Promotion is a separate decision. Manage passkeys and linked identities on one's own profile only. A workshop grant must not let anyone mint a sign-in for another person. Replace cross-profile recovery codes with [personal recovery and a deployment-only way to restore administration](../development/workshop-permissions.md#recovery).

> A profile cannot be removed while no other profile could sign in, so a workshop is never left with no one who can.

~~A profile cannot be removed while no other profile could sign in, so a workshop is never left with no one who can.~~

The first setup creates an Admin atomically. Preserve at least one Admin with a usable way in across removals, demotions, suspensions and credential changes. Serialize these decisions, including concurrent changes by two Admins. Never elect an Admin by sign-in order on an existing workshop.

### Google and GitHub sign-in presets

> Configuration may name Google, Apple or GitHub as presets that fill the protocol fields.

~~Configuration may name Google, Apple or GitHub as presets that fill the protocol fields.~~

For [#1414](https://github.com/prism3d-app/prism3d/issues/1414), the built-in presets are Google and GitHub. Operators can still configure other OpenID Connect and OAuth 2.0 providers explicitly. Removing Sign in with Apple does not affect passkeys stored on Apple devices.

### Private from first start

> With **Require sign-in** off, a signed-out visitor can view **Printers** and **Filament** without changing workshop data or operating equipment.

~~With **Require sign-in** off, a signed-out visitor can view **Printers** and **Filament** without changing workshop data or operating equipment.~~

For [#1446](https://github.com/prism3d-app/prism3d/issues/1446), remove Guest and the switch, including the switch-specific checks above. An empty workshop allows setup, not browsing. Only **Admin** and **User** exist. User replaces Member throughout, including verified Supervisor mappings. Suspension is a separate state. Apply the [permission contract](../development/workshop-permissions.md) to every protected request, stream and pending action. Keep explicitly credentialed integrations, including scoped OBS links, separate from human access.

> Sign-in can be required only at an address where browsers offer passkeys: HTTPS at a domain name, or `localhost`.
>
> Prism3D does not make or install certificates.

~~Sign-in can be required only at an address where browsers offer passkeys: HTTPS at a domain name, or `localhost`.~~

~~Prism3D does not make or install certificates.~~

Sign-in is mandatory regardless of passkey availability. [Automatic HTTPS](../development/workshop-connectivity.md) requires operator consent, not a hosted account. The browser must verify the intended workshop before any code or credential is used. No companion or plaintext fallback.

> A profile's ways in are its passkeys and its linked provider sign-ins.

~~A profile's ways in are its passkeys and its linked provider sign-ins.~~

Keep local passkeys and direct providers. Add [browser approval](../development/workshop-sessions.md#pairing) and optional [Prism3D Identity](../development/hosted-sign-in.md) with installation-specific subjects. No online identity grants membership. Use revocable browser sessions distinct from credentials, not a second permanent browser password. The [session contract](../development/workshop-sessions.md) supersedes the earlier device, last-key and recovery rules.

### Enforce private workshops in every release

> Whether sign-in is required is a setting.
>
> Map verified administrators to Admin and regular users to Member.

~~Whether sign-in is required is a setting.~~

~~Map verified administrators to Admin and regular users to Member.~~

[#1429](https://github.com/prism3d-app/prism3d/issues/1429) implements the admission and role rules of [Private from first start](#private-from-first-start). Sign-in is unconditional. There is no policy setting, API or separate open-workshop check. A fresh SQLite or PostgreSQL installation starts private. As specified in [ADR 0035](0035-workshop-and-creator-identities.md#passwordless-workshop-access), the first **Admin** needs the startup code and a verified local passkey. A provider link is optional. Invitations create **Users**. Never nominate an existing profile, import an earlier alpha or interpret a failed lookup as permission to set up.

Only the local setup, sign-in, invitation and recovery flows and non-sensitive probes are public to visitors. A protected page returns through sign-in to a validated local destination. Never replay a write. Reject unauthenticated API, asset, media and stream requests without workshop data. Verify the profile and current [workshop permissions](../development/workshop-permissions.md) on the server. A User can monitor shared printers; operation, resource ownership and administration are separate checks.

For Supervisor ingress, map a verified active human in `system-admin` to Admin and `system-users` to User. Reject unverifiable identity without local fallback. [Filament clients](0021-public-filament-api.md#independent-machine-credentials), [Spoolman addresses](0014-spoolman-compatible-api.md) and [OBS links](../development/README.md#streaming-overlays) authorize only their own operations. The public overlay renderer contains no workshop data. No integration grant creates a browser session or vice versa.

The automatic HTTPS, first-Admin passkey requirement after provider verification, linked identities and new browser session flows described in the wider proposal are separate work, not part of #1429.
