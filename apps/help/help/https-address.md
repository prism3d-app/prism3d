---
id: help.https-address
title: Give your workshop an HTTPS address
---

Choose a name people can keep using, before making passkeys or printing labels. Use a separate name for each installation, including standalone Filament. The address need not be open to the internet.

## Point the name at the proxy

1. Have your DNS service point the name at a reverse proxy with a certificate your devices trust. For a private name on a domain you control, you can prove ownership through DNS. Another option is [Tailscale](help:help.tailscale).
2. Forward the whole site from `/` to the bundled proxy. Preserve the host name, cookies, redirects, uploads, WebSockets and streaming responses. Keep the app and database ports private.
3. Tell Prism3D the exact address people open, including a nonstandard port if needed. Use an origin like `https://workshop.example.com`, without a path. This setting does not install a certificate.

With **Compose**, send traffic from a proxy on the same machine to `127.0.0.1:8080` for the workshop or `127.0.0.1:18080` for standalone Filament by default. Set `PRISM3D_PUBLIC_URL` for the workshop or `FILAMENT_STANDALONE_PUBLIC_URL` for standalone Filament. Your existing proxy or certificate manager can keep handling issuance and renewal. With **Helm**, route your HTTPS ingress to port 80 of the chart's Service and set `publicUrl` for either product.

Apply the settings by [recreating the same installation](help:help.upgrades). Open `/login` at the chosen address on another device. Check the name and certificate before entering a code. If asked to go to another address, compare the configured origin with the browser address.

## Use a private CA on an offline network

A certificate from a publicly trusted issuer is preferred because it doesn't need extra setup on phones. If your network is offline, resolve a stable hostname in your local DNS. For a dedicated Caddy serving the workshop, set `auto_https disable_redirects` in the global options and `tls internal` in the HTTPS site instead of loading certificate files. Caddy issues the certificate locally without opening HTTP or contacting a public issuer. Keep Caddy's data directory so its local CA survives restarts.

Before signing in, install **only the public CA certificate** on each device, obtained from your workshop operator through a trusted channel. On iPhone or iPad, after installing the certificate profile, go to **Settings → General → About → Certificate Trust Settings** and enable full trust for that root certificate. Do not copy the CA's private key or click through a browser certificate warning. If you can't install the public CA certificate, use in-person `localhost` access on the workshop machine or have the operator configure a publicly trusted certificate.

## Why are passkeys missing?

Passkeys need HTTPS at a domain name. For local use, HTTP at `localhost` also works, but only on that machine. A bare IP address, even over HTTPS, won't work for passkeys. [Workshop sign-in](help:settings.sign-in) is still required. Check the configured address before you enter any code.

## Change an existing name

Passkeys made at the old name won't work at the new one. Plan a short change window, separate from any upgrade.

1. Prepare the new certificate and provider callback addresses. Keep a way to restore the old settings and name.
2. Have each person sign in at the old name and make their own [Add a device code](help:help.regain-access). Each code lasts ten minutes.
3. Change the public address on the same installation. At the new name, each person opens `/login`, chooses **Adding a device?** and uses their code to add a passkey.
4. Test a fresh Admin sign-in. If a code expires, use an already linked provider or a saved personal recovery code, or revert the address change. Check old labels and replace those pointing to the old address.
