# Model parts in the browser as a feature tree that people and an agent edit together

- Status: proposed
- Deciders: coffeehorn
- Date: 2026-12-27

## Context and Problem Statement

How does a person design a printable part in Prism3D? What is saved, where does the modeling run, and how can an AI agent help without CAD depending on one?

## Decision Drivers

- A person can do full CAD by hand: a blank sketch, constraints and dimensions. Agent-led modeling is equally important. Neither is a reduced mode of the other.
- No feature requires AI ([ADR 0027](0027-one-ai-provider.md)). Providers are already connected in Settings.
- The person watches the agent work, gives feedback, and can take over at any step.
- Workspace by Prism3D includes CAD and may run with no printers and no filament inventory.
- Many starting points are downloads that hold only triangles.
- Prism3D often runs on a small server, away from the browser.

## Considered Options

For what is saved:

- A feature tree with named parameters
- Code that describes the shape
- The document of an embedded or forked CAD program

For where modeling runs:

- In the browser
- On the server
- Both

For how an agent connects:

- The providers already connected in Settings, from a panel in CAD
- The person's own agent over the Model Context Protocol (MCP)

## Decision Outcome

Chosen options: **a feature tree with named parameters**, modeled **in the browser**, with an agent that uses **the providers already connected in Settings**.

### The app

CAD is its own app ([ADR 0010](0010-running-services.md#the-apps)), in [Workspace by Prism3D and the full Prism3D](0006-helm-and-compose.md#product-and-distribution-are-separate-choices). It needs Projects for files. It needs neither Printers, Filament nor Production, and does not look them up. Load it only when someone opens a design. It opens from Workspace ([#1244](https://github.com/prism3d-app/prism3d/issues/1244)).

CAD is not offered at phone screen size.

Where CAD and the [slicer](0034-slicing.md) do the same thing, they look and work the same. They share the 3D view, its controls and measuring.

CAD has no backend module. Projects stores its files and conversations, and the host runs its model requests.

Material, supports and print settings belong to the slicer. A fit, such as a 0.2 mm gap between a lid and its case, is a named parameter in the design.

### The design

A design is an ordered list of steps, such as sketch, extrude, shell, fillet and hole, with named parameters the steps can use. It is a `source` file in Projects, with the [revisions, origin, lock and branches](0023-project-app.md) of any other file.

A new design needs no project to start. The first Save asks the person to choose one or name a new one. Until then the design stays in that browser, for that person only, until they save or discard it. It has no time limit, unlike a [device file in the slicer](0034-slicing.md#the-plate-editor), because an original design may exist nowhere else. Tell the person that clearing the browser's data deletes it.

Every change goes through one set of commands. The person's tools and the agent's tools are the same commands, checked the same way. A step that fails says why, and the last good result stays in view. The agent sends commands, never code to run.

The saved design does not depend on the engine's internal names for faces and edges. A step that can no longer find its face or edge fails visibly. It does not move to another one.

The list of step types is open, so a [plugin](0003-compile-time-crates.md#plugins) could add one later. Each step records its type and version. A design with a step that is not available still opens and shows its last saved result.

### The engine

The engine is WebAssembly in the design's [session worker](0008-frontend-composition.md#one-worker-per-open-model-session), behind an interface we own. The server does no modeling.

The engine covers solid modeling, sketch constraints and cutting triangle meshes. More than one library may supply these. Which ones is not part of this decision, and a saved design does not depend on them.

### Working with an agent

- **In turns, in one history.** While the agent has the turn, only it can change the design. The person can still look around, measure, select, read the steps and write to the agent. Between turns, only the person can. This keeps an agent from working to a size the person is changing.
- **The person can take over at any step.** Pause and Stop both wait for the step the agent is on, keep its finished steps and let the person edit. Pause keeps the agent's plan. Resume gives it the turn again and first tells it what the person changed. Stop ends the turn.
- **For the whole session.** The agent keeps working when the person changes browser tabs or opens another section of Prism3D. A browser may slow or suspend a hidden tab. Closing the design or the tab, or a reload, stops the agent. The draft is kept.
- **Inside the person's session.** The agent uses that session's edit lock and access. It cannot slice, print, delete a project or change settings.
- **Any model, at any time.** The agent panel lists the models from the person's own connections and shared local services. The person can change the model during a conversation. CAD has no preferred or backup model and never switches by itself. If a model fails, say why and let the person choose another.
- **Only what it needs.** The page sends the design, its measurements, pictures of the model, the conversation, and the files or pictures the person added to it. The panel says so in plain text. After a change of model, the new provider receives the conversation so far.
- **Without a provider,** the panel links to Settings → General → AI providers. The rest of CAD is unaffected.

The page runs the exchange. It asks the host for the model's next step, applies the returned commands in the worker, and sends back the result. The host keeps the credentials and stores no part of the design or conversation.

### Conversations

A conversation is private to the person who started it. That person can delete it, or make it visible to everyone signed in to the workspace. While a design is unsaved, its conversation stays in the browser with it. Deleting one does not change the design. Someone who continues a shared conversation uses their own provider connection.

### Downloaded models

Offer both:

- **Edit on top.** The 3MF, STL or STEP is a fixed first step, and later steps add to it or cut it. Its own dimensions are not parameters.
- **Rebuild.** The person or the agent makes a new parametric design with the original as a guide. Save it as a new file in the same model, with the exact revision it was made from as its input. The original does not change.

Both keep the original's credit. Never present a mesh as if it held editable CAD history. A result cut from triangles is a mesh, so do not offer it as an exact STEP file.

### Consequences

- Good, because a person and an agent can each continue the other's work.
- Good, because CAD works with no AI provider, no printers and no load on the server.
- Good, because a design can outlive a change of engine.
- Bad, because we build and maintain a sketch editor and a feature editor.
- Bad, because a large part is limited by the memory and speed of the person's device.
- Bad, because the agent stops when the tab closes.
- Bad, because the host's AI code reads one file per request today. An agent needs tool calls and streamed replies for each kind of provider.

### Confirmation

- A test draws, dimensions, changes and saves a part with no AI provider, printer or filament inventory.
- A test applies the same change from the screen and from the agent and gets the same design.
- A test shows that the person cannot change the design during the agent's turn, and can after Pause or Stop.
- A test edits a paused design and shows that the agent's first request after Resume includes the edit.
- A test moves to another section and back while a stand-in agent works, and finds the same session.
- A test shows that another profile cannot read a private conversation, and that a shared one is continued with the reader's own connection.
- A test starts a design without a project, reloads and finds it again, and shows that another profile in the same browser does not and that nothing was uploaded to Projects before Save.
- A test shows that a rebuilt design names the revision it was made from.
- Review rejects modeling on the server, a second way to connect an AI provider, running code a model wrote, a tool only the agent has, and a CAD feature that requires Printers or Filament.

## Pros and Cons of the Options

### A feature tree with named parameters

- Good, because a person can read and edit it on screen, and an agent can edit it with checked commands.
- Bad, because a shape its steps cannot describe cannot be made.

### Code

- Good, because models already write it well, and it can describe any shape.
- Bad, because editing by hand becomes programming, and we would run code a model wrote.

### An embedded or forked CAD program

- Good, because it has the most features soonest.
- Bad, because its interface and structure do not fit our [elements](0008-frontend-composition.md) and [designs](0031-figma-source-of-truth.md).

### Modeling in the browser

- Good, because editing stays responsive and costs the server nothing.
- Bad, because work stops with the tab.

### Modeling on the server, or in both places

- Good, because an agent could continue after the tab closes.
- Bad, because it loads a small server, and running it in both places needs the same results from each.

### The providers already connected in Settings

- Good, because there is one place to connect AI, with one set of rules for keys and access.
- Bad, because we build the agent's exchange for each kind of provider.

### The person's own agent over MCP

- Good, because it uses a subscription and tools the person already has.
- Bad, because it is a second way to set up AI, with its own access rules, beside the one Prism3D has.

## More Information

[#1115](https://github.com/prism3d-app/prism3d/issues/1115) tracks the work. [ADR 0008](0008-frontend-composition.md) covers the worker and navigation, and [ADR 0023](0023-project-app.md) covers files.

## Amendments

While this record is proposed, edit the sections above in place ([Proposed until Milestone 1](README.md#proposed-until-milestone-1)). Once it is accepted, this section is append only and the sections above are not edited. An amendment quotes the sentence it changes, strikes that sentence here, and states the replacement. Leave "None." in place until the first amendment, then strike it.

None.
