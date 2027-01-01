---
id: settings.sign-in
title: Workshop sign-in
---

Everyone must sign in, even to check stock, watch a shared camera or read installed Help. If you open a bookmark while signed out, sign in to return to that page. Signing in never repeats an action such as saving a change.

## Who can sign in?

On a new installation, [set up the first Admin](help:help.first-sign-in). After that, an Admin can [invite people and change access](help:settings.people). An invite creates a **User**, not an Admin.

## How do I sign in?

Use your passkey at the [workshop address](help:help.https-address) or the provider you used to join. An Admin can check the list in **Settings → General → Sign-in**. Only the person running the installation can [configure providers](help:help.sign-in-providers). If you’ve lost your way in, [regain access](help:help.regain-access) instead of joining again.

### Personal and shared browsers

For returning sign-in with a passkey or Prism3D Identity, check **Remember this browser for 14 days** only on a browser you trust. If you leave it unchecked, the session ends after 15 minutes of inactivity and lasts at most eight hours. Use the sidebar’s **Sign out** when you finish; closing a tab is not sign-out. The checkbox does not apply to providers configured directly by the workshop.

The Workshop warns you two minutes before a shared session ends. Choose **Stay signed in** to reset the inactivity timer. This cannot extend the eight-hour limit. Save your work before the session ends. If your session ends while a page is open, sign in again to return to that page. You don't need to enter your name or another setup code.

**Sign out** ends the visit in other tabs using this browser too. It leaves your
passkeys and sessions in other browsers alone. Save work in
all tabs first. If you use Back or Forward to return to a workshop page, the
workshop checks your access before showing it again. If it can't check, choose
**Retry** when the connection returns. Unsaved edits may be gone.

[CAD](help:cad.start-design#go-on-with-unsaved-work) and [Slicer](help:slicer.open-model#recover-unsaved-changes) only keep recoverable drafts on a remembered browser. On a shared browser, edits are only in the open tab. Save your work to Library before you leave; it won't be offered as a draft when you sign in again.

You can’t change workshop access or manage passkeys or recovery from a shared session. To do that, sign out and use your local passkey on a trusted browser with **Remember this browser for 14 days** checked.

### Sign in through Prism3D Identity

If your workshop offers Google or GitHub through Prism3D Identity, keep the original Workshop tab open. Open Prism3D Identity from the sign-in card, check that it shows the right Workshop address and action, then confirm the code from the original tab. Return to that tab to finish. Never enter a workshop invite or setup code on the Identity or provider site.

Using Google or GitHub does not grant access by itself. An existing member must use the online account already linked to their Workshop profile. If you're joining with an invitation or setting up a new Workshop, enter the local code in the Workshop tab and create the passkey it asks for after confirmation.

If Prism3D Identity is unavailable, return to the Workshop and use a local passkey. An online approval isn’t a substitute when the workshop asks for fresh local proof.

If you open Filament through the Home Assistant sidebar, Home Assistant verifies your account instead. Connecting a workshop to Home Assistant for sensor readings doesn’t change how you sign in.
