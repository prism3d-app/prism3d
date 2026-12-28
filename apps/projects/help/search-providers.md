---
id: projects.search-providers
title: Choose a Discover search provider
---

In **Settings → Library → Search providers**, Members and Admins can set up search for their own profiles. A provider runs the search. [Communities](help:projects.discover-communities) limit which sites appear in the results.

## Set up a provider

- For **SearXNG**, choose **Manage** and [select your search engines](help:projects.built-in-search). You don’t need a personal key.
- For **Brave Search** or **Tavily**, choose **Add**, enter your own API key and choose **Test and save**. Projects automatically encrypts the key for your profile. The key is not shown again. Tests and searches go to the selected provider and may incur charges.

If **Add** is disabled and you see **Encryption key unavailable**, ask the operator to restore hosted search below. You can still use SearXNG if installed or [import a file from your device](help:projects.import) without search.

## Set your default

Beside **Default for Discover**, choose **Change**. If a summary opens, choose **Choose default** or **Change default**. Select an available provider and **Save**. **No default** starts with the first provider you can use.

Saving doesn’t submit a search. On your next visit to **Workspace → Discover**, check **Search with**. Switching there lasts only for that visit.

## If a hosted connection stops working

Open **Manage → Test connection**. If you’ve reached a request limit, wait before retrying. To change a refused key, choose **Edit connection → Replace key**, then **Test and save**. A failed replacement leaves the saved key in place.

**Remove key** disconnects only that provider for your profile. If your default is unavailable, choose another or clear the default.

## Restore hosted search

Projects creates its encryption key automatically. You don’t need to supply one to start searching. The encryption key is never sent to a search provider.

1. As the workshop operator, check that Projects can read and write its private storage. Correct the permissions if needed.
2. If you moved or upgraded a workshop with saved connections, stop Projects and restore the original `discover.key` from your [protected backup](help:help.backups#protect-the-keys). Projects only unlocks connections with a mounted recovery secret when the private file is absent. If the private file is damaged, preserve it separately before remounting the original secret. Never enter this key in Settings.
3. Restart Projects and reload **Settings → Library → Search providers**. If the workshop has no saved connections, choose **Add** to set up the first one.
4. If the workshop has saved connections, have someone use **Manage → Test connection** on a known working connection before anyone adds or replaces keys. An enabled **Add** button alone does not prove the original encryption key was restored.
