---
id: help.regain-access
title: Regain access to your workshop
---

Check that you're at the right installation and using the original account. Try another device with your passkey, or a provider you already used for this profile. An invite creates a new profile; it won't bring back your old one.

## While you can still sign in

On the new browser at the same [workshop address](help:help.https-address),
choose **Approve from another browser**. **Sign in this time only** doesn't
remember the browser or give it permission to approve another browser. Use
**Add a passkey** for a personal browser you trust.

On a personal browser that's already signed in, scan the QR code or open
**Settings → General → Your sign-in → Approve a browser** and enter the
matching code. Check the address, action and code on both browsers before
choosing **Approve with your passkey**. Scanning or entering a code alone
doesn't grant access. On one phone, use the typed code in the other browser.

Finish in the original tab within five minutes of starting the request, including
time spent waiting for approval. If you chose **Add a passkey**, select
**Create a passkey** in the original tab and finish the browser's prompt there.
If you already have a synced passkey, use ordinary
passkey sign-in instead. If anything doesn't match, deny the request. You can
also cancel on the browser that started it and make a new request.

### Use a device or recovery code

Within five minutes of signing in with your passkey on a remembered browser, open **Settings → General → Your sign-in**. Only you can make these codes. Each is shown once.

- **Add a device** gives you ten minutes to enroll another passkey. It leaves the old keys working.
- **Recovery code** gives you a personal, single-use backup. Store it offline somewhere you can reach without this device. Making a new one replaces the old one.

## Replace a lost passkey

On the new device, open `/login` and choose **Adding a device?**. Enter your code in **Device or recovery code**, choose **Add a passkey** and finish the browser prompt.

A personal recovery code replaces **all** previous passkeys and ends your other sessions. Save a new recovery code. If you used a device code instead, check the spare key works and **Remove** the lost key from your passkey list.

If refused, check that the code hasn't been used or revoked. A change of access can invalidate codes. Ask an Admin to check your access. An Admin can't make you a personal recovery code or take over your profile.

## When no Admin can sign in

Only the person running the deployment should do this. First fix the [HTTPS address](help:help.https-address) if passkeys aren't available, or restore a [sign-in provider](help:help.sign-in-providers). Use [first sign-in](help:help.first-sign-in) only if setup has never finished.

If profiles are unexpectedly missing, [check the restored data](help:help.backups) before creating a new Admin. An empty People list doesn't reset setup. If the service can't verify that setup finished, it won't issue a recovery code. Check the Host database and restore a consistent backup rather than starting with a new database.

In a private terminal in the existing, initialized sign-in container, run **one** command:

```sh
# Workshop: prism3d container
prism3d permissions recover-admin

# Standalone Filament: filament container
filament-service permissions recover-admin
```

Use Compose `exec` with your original project and files, or `kubectl exec` with your namespace, pod and container. Don't start another server. Keep the output private and don't record it.

Within ten minutes, open `/login?stay=1` to stay on the sign-in page even with a single provider. Choose **Have an invite code?** and enter the code and a new name. Join with a new passkey or a provider account not already linked. The code works once; running the command again replaces it.

This creates a **new Admin**. It doesn't reset setup, transfer private data or revoke existing access. Review profiles and permissions in **People**, secure the new profile and test signing in again.
