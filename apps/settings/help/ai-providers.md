---
id: settings.ai-providers
title: Manage AI providers
---

Open **Settings → General → AI providers** in Workspace or in an installation that supports invoice reading. Users and Admins can connect a provider for their own profile. Connecting a provider does not choose a model or send a file.

## Who can use a connection?

- **Your profile** means only you can use the connection. Your API key or ChatGPT sign-in is not shared with other profiles.
- A **Shared local service** is a compatible server on your network that needs no key. Only an Admin can add, change or remove it. Each signed-in person can choose their own models from it.

Choose **Add a provider** and select the provider. Check the address and who can use the connection before confirming a local server. If Prism3D cannot save a key, ask the person running the workshop to check the installation’s settings key.

## Choose a model

Fetching the list of models does not send a file or ask a model to generate a reply. Some providers list only model names. Seeing a model in the list does not guarantee it can read pictures, call tools or stream a reply.

Connecting a provider does not give it access to Library or CAD. Opening, editing and saving a design by hand sends nothing to a model. If you send text or pictures to a provider, its own retention rules apply. Stopping a request cannot take back data already sent.

If ChatGPT stops accepting your sign-in, sign in again on that connection. A usage limit is different: wait for your plan's allowance to reset or choose another model. Signing in again does not reset the allowance.

If your installation includes invoice reading, open **Settings → Filament → Model for reading invoices** (**Invoice reading** in Filament by Prism3D). [Check your preferred and backup models](help:filament.invoice-models#check-the-model-before-importing) before sharing purchase documents. Standalone Workspace does not have invoice settings. A shared service does not make your choice the default for other people.

## Change or remove a provider

Select a saved provider to edit its connection, sign in again or remove it. A failed check does not replace a working connection.

For invoice reading, removing a provider or changing its address clears invoice-model choices on that connection. If the preferred model disappears, a remaining backup becomes the preferred model. For a shared service this affects everyone who chose an invoice model on it.
