---
id: projects.model-communities
title: Connect search and model communities
---

To find a public model, connect a **search provider**. To verify your MyMiniFactory account, use **Connected accounts**. Neither gives Prism3D access to download your models. Settings and Discover require your own Prism3D profile, even in an open workshop.

## Set up Discover

Open **Settings → Library → Search providers**. Choose one way to search:

- **Built-in search:** [Choose engines for SearXNG](help:projects.built-in-search), then use **Test connection**. Look for **Ready**. You don't need a personal key.
- **Hosted search:** [Connect Brave Search or Tavily](help:projects.search-providers#set-up-a-provider) with your own API key. Check for **Connected** after **Test and save**. If your workshop offers **Serper**, check that you're eligible for its business service before connecting. Tests, searches and additional pages may use credits.

In **Workspace → Discover**, select the provider under **Search with**, keep one site selected under **Search in**, and search for a public term such as `spool holder`. Check the provider shown with the results. Changing the provider doesn't send the query. Press **Search** to try another one.

> [!NOTE]
> Built-in search isn't offline. The engines you selected receive the submitted search and site filters. With hosted search, your chosen provider receives them instead. Previews may load from Brave's image proxy. Don't include private project details in a search.

## Use a community site

MakerWorld, Printables, Thingiverse, MyMiniFactory and Snapmaker Space are search filters. The workshop's list may differ. You can [add a public domain](help:projects.discover-communities) for your profile. A filter doesn't connect an account.

Choose **Open on site** to review the listing and license. To [bring a community download into Library](help:projects.import#bring-in-a-community-download), choose **Import this model** in Discover and download the files yourself on the original site. Never give Prism3D the site's password, verification code, cookies or access token. A [Prusa Connect connection](help:printers.connect#use-prusa-connect) is for printers, not a Printables library sync.

## Verify MyMiniFactory

1. In **Settings → General → Connected accounts**, choose **Connect** beside **MyMiniFactory**. If setup is required, ask your operator to [enable MyMiniFactory](help:projects.model-communities#enable-myminifactory-as-an-operator).
2. Review the permission before choosing **Continue on MyMiniFactory**. The site's `basic` permission can include private information and acting on your behalf. Prism3D only verifies access. It doesn't fetch your library or change anything on the site. You can cancel and still search.
3. Sign in and complete verification on MyMiniFactory. Return in the same browser and Prism3D profile within ten minutes. Only the latest attempt can complete.
4. Look for **Connected**. Use **Test connection** and check the time of the last check. For expired access, choose **Reconnect**. A failed replacement doesn't undo an existing connection.

**Disconnect** removes the local grant and cancels pending sign-in, not imported models. To withdraw authorization on the site too, manage application access at MyMiniFactory or contact its support.

## Restore search

- **Partly available** means some engines didn't answer. Keep useful results, or retry later. For a request limit, wait before testing again. There is no automatic switch to another provider.
- For a refused hosted key, [replace it and test again](help:projects.search-providers#if-a-hosted-connection-stops-working). Revoke retired keys at the provider.
- If SearXNG isn't installed, choose hosted search or ask the operator to restore built-in search. Manual downloads and imports don't depend on search.

## Enable search as an operator

[Restore built-in search](help:projects.built-in-search#restore-built-in-search) for SearXNG or [restore hosted search](help:projects.search-providers#restore-hosted-search) for personal API keys. Neither requires a community account.

## Enable MyMiniFactory as an operator

1. [Register a web application with MyMiniFactory](https://www.myminifactory.com/pages/for-developers). Register the workshop’s exact HTTPS origin followed by `/api/projects/community-accounts/myminifactory/callback`. For example, `https://workshop.example/api/projects/community-accounts/myminifactory/callback`. The browser returns through the workshop; don't publish the Projects service separately.
2. Mount the issued client ID and secret as read-only files named `client-id` and `client-secret` in `/run/project-connectors` for Projects. Projects automatically protects grants with a separate `community.key`. Back it up securely. Keep secrets, callback queries and authorization headers out of shared logs.
3. Recreate Projects with the mount. Open **Connected accounts** at the registered workshop address and check that **Connect** is available. If not, check the file permissions and workshop address. For a failed return, verify the origin and callback, then start a fresh attempt.
