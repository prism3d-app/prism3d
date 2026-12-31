---
id: settings.people
title: Manage people and devices
---

Open **Settings → General → Your sign-in** to see your own passkeys, linked accounts, and recovery controls. Admins open **Your sign-in** next to their name in **People**; Users choose **Manage your sign-in**. Only Admins can invite Users and change workshop access from **People**, and they cannot manage another profile’s passkeys or recovery.

## Add a device

On a remembered browser, sign in with your passkey and choose **Add a device** under **Your sign-in**. On the new device, open the sign-in page, expand **Adding a device?** and enter the one-time code before it expires. Create a passkey when prompted.

Use **Rename** to give each passkey a name you recognize. If you lose a device, remove its passkey from the list. If you have only one passkey, add another before removing it.

## Sign out another browser

In **Your sign-in**, choose **This browser** under **Signed-in browsers** to open the list. Check the sign-in time as well as the name. Two browsers can use the same passkey, so its name alone doesn’t identify a device.

On a remembered browser, choose **Sign out** beside another browser or **Sign out of all other browsers** and confirm. If asked to sign in again, use **Sign out** in the sidebar, sign in with your passkey and choose **Remember this browser for 14 days**. Return here within five minutes.

Your current browser stays signed in. On a shared browser you can see only this session. Use the sidebar to sign out here.

Signing out doesn’t remove a passkey or disconnect an online account. If someone else can use a lost passkey, remove it too. That ends every session using it, including those using synced copies.

## Link Google or GitHub

If your workshop uses Prism3D Identity, you can add an online way to sign in without creating another workshop profile. You’ll need internet access, a remembered browser and a local passkey. Your role, printer access and passkeys stay the same.

1. In **Your sign-in → Linked accounts**, choose **Link Google** or **Link GitHub** and confirm. If asked, choose **Use a passkey** and follow the browser prompt.
2. Keep Settings open and choose **Open review in a new tab**. Check the workshop address, the account and the **Link online sign-in** action. Only enter the comparison code from your own Settings tab. If anything differs, choose **Cancel request** in Settings.
3. Approve at Prism3D Identity and return to the original tab. Check which provider appears in **Linked accounts**. Linking applies only to this workshop.

If the request expires, start again. If the connection drops, check **Your sign-in** before retrying. An account already linked to another profile can’t merge the two. You can still sign in with your local passkey when the online service is down.

## Disconnect an online sign-in

Sign in with a local passkey on a personal browser and select **Remember this browser for 14 days**. Within five minutes, open **Your sign-in → Linked accounts**, choose **Disconnect** beside the account you want to remove, then confirm.

This Workshop stops accepting that online account for your profile and ends sessions that used it here. Your current passkey session, profile and other sign-in methods stay intact. Nothing changes at Google or GitHub, and you can disconnect even if the provider is unavailable.

If you can’t use your local passkey, [regain access](help:help.regain-access) before trying to disconnect.

## Recover your profile

Choose **Recovery code** while you still have access. Save the code somewhere private, offline. It is shown once and replaces your previous code.

If you lose access, open **Adding a device?** on the sign-in page. Enter the recovery code in **Device or recovery code** and create a replacement passkey.

> [!WARNING]
> Using a recovery code replaces all your passkeys and signs you out of other sessions. To keep your existing passkeys, use **Add a device** instead.

If no Admin can sign in, ask the person running the installation to [recover Admin access](help:help.regain-access#when-no-admin-can-sign-in).

## Invite a User

In **People**, choose **Create invite code**. Choose **Copy link** or **Copy code** and send it privately to one person. If copying fails, select the link or code and copy it yourself. You don’t need email setup. The invitation creates a **User**, not an Admin.

If you send the code, include the workshop address. The recipient chooses **Have an invite code?** on the sign-in page. See [how to join a workshop](help:help.first-sign-in#invite-people-and-check-permissions).

The link and code are two ways to use the same invitation. Copy what you need before switching tabs. People shows the details only when you create the invitation, for up to five minutes. Choose **Done** after copying. Opening the link doesn’t use it up. It works once, for up to seven days.

Check the expiry in the pending list. **Withdraw** cancels both the link and the code, even if someone already opened the invitation. If you lose the details or share them with the wrong person, withdraw the invitation and make a new one. Withdrawing an invitation can’t remove someone who has already joined.

## Change access

On a remembered browser, choose **Change access** beside a name. Everyone joins as a User after setup. Choose **Admin** only for someone who should also manage people, equipment and shared settings.

If Printers is installed, decide which local printers a User can operate:

- **All local printers** includes printers you add later.
- **Only these printers** covers just the printers you select.
- **No printers** allows monitoring without printer controls.

Choose **Review access**. Compare the current and proposed access before you choose **Save access**. Saving signs the person out of every browser and cancels outstanding codes, including invitations they issued. If your workshop has a Print queue, pending work is held for an Admin to review. Running machines aren’t stopped.

If you change your own access, sign in again. The workshop won’t let you suspend or demote the only Admin who can sign in.

Choose **Suspended** to stop someone signing in without removing their profile or passkeys. To restore access, choose the role and printer access to give back. Earlier sessions and codes won’t work again.

If another Admin changed access first, review the current settings and decide again. If you don’t know whether the change was saved, choose **Check People**. Wait for the updated list before making another change.

## Remove someone

In **People**, check the name and access, then choose **Remove** and confirm. This signs the person out immediately. They need a new invitation to return. If they’re the only Admin who can sign in, make someone else an Admin first.

If their access changed while the confirmation was open, the workshop refuses the removal. Review their current access before deciding again.

If the workshop didn’t answer, the removal may already have happened. Choose **Check People** and wait for the updated list. If the person is gone, you’re done. If the list can’t load, reconnect and check again.
