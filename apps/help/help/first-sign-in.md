---
id: help.first-sign-in
title: Sign in for the first time
---

The workshop is private from the first visit. Setting up a new installation makes **one Admin**. If you're joining someone else's workshop, ask the Admin for an invite instead. If your profile already exists, [regain access](help:help.regain-access) rather than creating another.

## Find the setup code

Keep access private during setup. The person running the installation can find the configured [workshop address](help:help.https-address) and the separate setup code in the sign-in service's log. Use a private terminal. Run only the line for your product, substituting your Compose project name and complete list of `-f` files, or your Kubernetes namespace and workload name.

```sh
# Compose: workshop, then standalone Filament
docker compose -p workshop -f compose.yaml logs prism3d | grep -E "workshop_origin=|Setup code:"
docker compose -p inventory -f compose.filament.yaml logs filament | grep -E "workshop_origin=|Setup code:"
```

```sh
# Helm: release workshop in workshop, or inventory in inventory
kubectl -n workshop logs statefulset/prism3d-workshop -c prism3d | grep -E "workshop_origin=|Setup code:"
kubectl -n inventory logs deployment/filament-inventory -c filament | grep -E "workshop_origin=|Setup code:"
```

Use the newest address and setup code. Open `/login` at the exact address in `workshop_origin`. If it says `on_host_only=true`, open it in a browser on the server itself. For HTTPS, check that the browser shows that exact origin without a certificate warning. Only then look for **Set up this workshop** or **Set up Filament**.

To open a configured HTTPS address on a phone, the operator can show an address-only QR in the deployment terminal. Run only the line for your installation:

```sh
docker compose -p workshop -f compose.yaml exec prism3d prism3d workshop-address
docker compose -p inventory -f compose.filament.yaml exec filament filament-service workshop-address
```

```sh
kubectl -n workshop exec -it statefulset/prism3d-workshop -c prism3d -- prism3d workshop-address
kubectl -n inventory exec -it deployment/filament-inventory -c filament -- filament-service workshop-address
```

Scanning only opens the address. It does not sign you in or transfer the setup code. Compare the address shown by your browser with the one in the terminal. If the certificate is not trusted, stop before entering a code. The command prints no QR for an address that can only be used on the server.

Until first setup finishes, each start replaces the code. If you lost it, restart the sign-in service when it's safe. Don't share logs, codes or screenshots.

## Create the first profile

1. On your own computer or phone, enter **Setup code** and **Your name**. Choose **Set up with a passkey** and follow the browser prompt. If you choose a [configured provider](help:help.sign-in-providers) instead, confirm your account, then choose **Make a passkey** back in the workshop. Setup isn't complete until you make this local passkey. It lets you sign in even when the provider is offline.
2. Check that you can open **Settings → General → People** as Admin. Save a [personal recovery code](help:help.regain-access) and test a fresh sign-in before closing your first session.
3. Check [Workshop sign-in](help:settings.sign-in) in a signed-out window. Open a bookmark to a workshop page. You should see sign-in before any workshop data.

Cancelling the prompt doesn't use the code. Try again, or open the [workshop address](help:help.https-address) in a browser that supports passkeys and start over. If the code fails, check the installation and newest log entry.

Once setup succeeds, restarting won't issue another setup code, even if no profiles remain. If [no Admin can sign in](help:help.regain-access), use the recovery instructions instead. If you expected existing profiles but see setup, stop and [check the restored data](help:help.backups) before continuing.

## Invite people and check permissions

An Admin chooses **Create invite code** in **People** and sends the link or code privately to one person. Both work for the same invitation. It can be used once within seven days unless withdrawn.

1. On your own computer or phone, open the link and check the workshop address with your Admin. Opening it doesn’t use up the invitation. With a manual code, choose **Have an invite code?** on the sign-in page. If `/login` takes you straight to a provider, open `/login?stay=1` instead.
2. If the browser is already signed in, return to the workshop or sign out before joining. An invitation is for a new person. To return to an existing profile, [regain access](help:help.regain-access) instead.
3. Enter the name people will see and choose how to join. Follow the prompts to create a passkey or verify your account. Cancelling a prompt doesn’t use the invitation. If it’s expired, withdrawn or already used, ask the Admin for a new one.

- An invite creates a **User**. Users can update stock, monitor shared printers and watch their shared cameras. Operating a printer needs separate permission.
- **Admins** also manage people, equipment and shared connections. Keep at least one Admin who can sign in. Neither role gives you someone else's private files.

In **People**, choose **Change access** for the person. For a User, check whether access includes future printers. Choose no printers for monitoring without printer controls. Choose **Review access** and compare the changes before saving. **Save access** signs the person out and revokes outstanding codes. Have them sign in again and check their access without sending a printer command.
