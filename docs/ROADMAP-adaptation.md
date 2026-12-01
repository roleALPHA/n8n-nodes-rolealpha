# Roadmap: n8n follows roleALPHA, along the whole chain

**Goal.** When something changes in roleALPHA, n8n follows without anybody doing much, and
the **whole chain** of a value stream stays executable: from what starts it, through every
step, hand-over and decision, to its last step. The measure: *how much manual work is left
after a change in the model, and is every step of the chain still covered?*

## What "the chain" is

A value stream in roleALPHA is a chain of steps (`HAS_SUBPROCESS`, ordered by `DEPENDS_ON`).
For n8n, every link of the chain has four parts:

| Part | Question | In roleALPHA today | In n8n today |
|---|---|---|---|
| **Entry** | What starts the step? | `frequency` only | Scheduler (frequency), the table *Agent Event Routes* (collection + status → step) and special workflows |
| **Executor** | Who does it? | Responsible role and who fills it, deciding role for a gate | Runner (agents), Teams card (people) |
| **Exit** | When is it done, what does it leave behind? | – | The status the agent or the card sets on the record |
| **Next** | Where does it go on? | `DEPENDS_ON`; gate outcomes only as text in the criteria | Implicit: the exit status of one step is the entry status of the next |

So today the chain lives in four places: the order in roleALPHA, the status values in
Directus, the rows of the route table, and special workflows built by hand. Adaptation breaks
where these drift apart, and nobody sees it until a record gets stuck.

**Example: Pressearbeit** (roleALPHA GmbH, 1 December 2026)

| Step | Entry in n8n | Gap |
|---|---|---|
| PR: Themenfindung (event-driven) | none (the old workflow *Marketing: PR – Themenfindung* is inactive) | no entry |
| PR: Pressemitteilung | `mk_pressemitteilungen` / `entwurf` → run | – |
| PR: Brand-Review | `mk_pressemitteilungen` / `review` → run | – |
| PR: Freigabe (gate) | `mk_pressemitteilungen` / `zur_freigabe` → card | outcomes go, recycle, kill and hold are only text in the criteria, with no `DEPENDS_ON.ausgang` and no recycle edge back to *PR: Pressemitteilung* |
| PR: Versand | no route; the hand-built workflow *Marketing: PR – Versand* is not bound to the step | not bound |
| PR: Resonanz (weekly) | Scheduler by frequency | – |

## Principle

- **roleALPHA is the one description of the chain.** n8n runs only generic parts (router,
  runner, scheduler, cards) and adapters to systems. Who, what, in which order and with which
  outcome is read from roleALPHA.
- **A chain check proves coverage.** After every change and every night, a check without a
  model compares the chain in roleALPHA with what n8n can run, and names each gap per step.
- **Gaps are closed by themselves where it is safe, otherwise handed on.**
  - Deterministic fixes (a route from the model, a card for a gate, deactivating a retired
    step) run under the autonomy level of the value stream (phase 1).
  - The rest goes as a task with the list of gaps to the agent of the role responsible for
    the workflows. Today that agent works in Paperclip and is approved by Teams card.
  - The task is done when the check is green.

## Phase 1: release by risk (0.14.0, PR #15, done)

- **The autonomy level lives in roleALPHA:** a policy `automation:autonomie-<n>` that
  `APPLIES_TO` a value stream holds for everything below it.
- **What runs by itself:** at level 3 deactivations and ready templates, at level 4 also free
  model answers. Code and missing credentials always wait for approval.
- **Safety net:** an undo record and a signed undo link before every change, one digest per
  run, and limits per run.
- **Still to do:** the live loop no longer uses the builder's mail path. It goes: change →
  Paperclip agent → Teams card → *Freigegebene Workflow-Entwürfe anwenden*. Autonomy and undo
  have to be wired into that loop: drafts of an allowed class are applied there without a
  card, with an undo button on the card.

## Phase 2: the chain check (no change in roleALPHA needed)

- **Responsibility: Get Value Stream.** Reads the tree along `HAS_SUBPROCESS`: order, gates
  with their outcome edges, responsible and deciding roles with who fills them, systems
  (`SUPPORTED_BY`), frequency and status.
- **Workflow Builder: Check Chain.** Compares that tree with what n8n runs: route rows,
  frequency and scheduler, cards, managed workflows, and other workflows that name the step.
  The gaps it finds, per step:
  - no entry: no frequency, no route, no hand-over;
  - no executor: no active agent and no person with an address in the responsible role;
  - a gate without a deciding person, without a card route, or with outcomes that are not
    modelled as edges;
  - a route to a step that is unknown, retired or of another value stream;
  - a step served only by a workflow nobody bound to it;
  - a hand-over that cannot be checked yet (see phase 3).
- **Where the result goes:**
  - after every *Detect Changes*, for the value streams it touches;
  - nightly for all;
  - as the task text for the Paperclip agent, whose task is done when the check is green;
  - as a short report to the owner (`OWNS`) or the accountable role of the value stream.
- **Rules fill what is clear without a model:** route rows for gates (card) and for steps whose
  entry is known; deactivation of routes to retired steps. They run under phase 1.

## Phase 3: entry and exit in roleALPHA

- **[rA-app]** The relationship `SUPPORTED_BY` (step → EA application) gets the attributes
  `eingang` (what of this system starts the step, e.g. `mk_pressemitteilungen:entwurf`) and
  `ausgang` (what the step leaves when done, e.g. `mk_pressemitteilungen:review`).
- **Model data, no code:** gate outcomes go onto `DEPENDS_ON.ausgang`, an attribute that
  already exists (go → Versand, recycle → Pressemitteilung). The attribute is there today; only
  the edges are missing.
- **Then:**
  - the router reads its routes from roleALPHA (**Find Steps by Trigger**), and the route table
    becomes a cache;
  - the check can prove every hand-over (`ausgang` of a step = `eingang` of its successor);
  - a new or reordered step needs no n8n change at all.

## Phase 4: hand-overs that are not a status

- **Wake the successors:** for steps without a record status (reports, research, a
  scheduler-driven step that leads to another), *Wait: Plan After Run* wakes the agents of the
  successors along `DEPENDS_ON`.
- **Gate routing:** after a gate, the decided outcome picks the edge with the matching
  `ausgang`.

## Phase 5: systems, contexts, objectives and limits at run time

- **Systems:** credentials and the data tool follow `SUPPORTED_BY`.
- **Contexts:** replicates (`assignedAgentUuids`, `supplements`) decide who runs the step in
  which context.
- **Objectives:** `CONTRIBUTES_TO` and `CASCADING` form a prompt section of their own.
- **Decision limits:** `DECIDES_ON.limitAmount` is honoured by Check Approver.

## Phase 6: the state of the chain in roleALPHA

- **[rA-app]** Each step shows in roleALPHA whether its chain link is covered ("automated by",
  with gaps), so whoever changes the model sees the effect there.
- **[rA-app]** A tenant webhook for model changes replaces polling.
- **Later:** a shared core `@rolealpha/agent-core` for n8n, the Paperclip connector and
  claude-runner.

Points marked **[rA-app]** need a change in roleALPHA itself and are planned there.
