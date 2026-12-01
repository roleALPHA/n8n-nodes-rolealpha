# Roadmap: n8n adapts to roleALPHA by itself

**Goal.** When something changes in roleALPHA, n8n follows without anybody doing much. Roles,
value streams, objectives and contexts are the means. The measure is simple: *how much manual
work is left after a change in the model?*

## Where a change goes today

| Path | What happens | Manual work |
|---|---|---|
| **A: run time** | The runner reads holders, deciders, RACI, policies, duties and agent status on every run. The generic scheduler starts every step with a `frequency`. | none |
| **B: rule** | Propose decides clear cases without a model (`own_step`, `draft_waiting`, `decision`, `grouping`, `scheduled`, `retired`). Most of them mean: no workflow needed. | none |
| **C: model and approval** | Everything else: a model or a template proposes, the proposal becomes an inactive draft, a person approves it by link. | one click per change, and more |

Manual work is left in these places:

1. **Every change on path C needs a separate approval**, even a fixed template or a pure
   deactivation, where a mistake does little harm and is easy to undo.
2. **Event-driven steps:** which event of which system starts which step lives in the event
   router in n8n, not in roleALPHA. Every new step means a webhook workflow and a sender set up
   in the other system.
3. **Hand-overs between the steps of a value stream:** Wait wakes only within one step. That
   step B follows step A (`DEPENDS_ON`) does not start a run. Gate outcomes
   (`DEPENDS_ON.ausgang`: go, hold, recycle, kill) are not read.
4. **Systems and credentials:** which systems a step uses is known in roleALPHA
   (`SUPPORTED_BY`, process → EA application) but not read.
5. **Contexts:** a new site or customer as a replicate (`isReplikat`, `assignedAgentUuids`,
   `supplements`) is not read.
6. **Feedback:** whoever changes roleALPHA does not see there what n8n made of it. Missing
   details come by e-mail instead of where they are filled in.
7. **Delay:** the feed is polled every 15 minutes.

## Principle

- **Move as much as possible onto path A.** A workflow then only describes the edge to
  technology (trigger, system), never the organisation.
- **Release what is left by risk, not across the board** (lessons from the Paperclip
  connector, and the autonomy levels of the company skill *KI-Agenten in der Organisation*):
  - narrowing is fast;
  - deterministic widening runs by itself, with an undo link;
  - only free model answers, code and new credentials need a click first.
- **The autonomy level lives in roleALPHA**, so it follows the model too.

## Phase 1: release by risk instead of one click per change (0.14.0)

Needs no change in roleALPHA.

- **Autonomy level from roleALPHA.**
  - Source: a policy with custom ID `automation:autonomie-<1..4>` (prefix configurable) that
    `APPLIES_TO` a process or value stream.
  - Inheritance: down `HAS_SUBPROCESS`. The nearest level up the tree wins; within one level,
    the lowest.
  - Not counted: a policy that is draft, retired, archived or inactive.
  - Fallback: without a readable policy nothing runs by itself, exactly as today.
- **Risk class of every checked proposal**, and the level from which it runs without a click
  (the levels follow the skill: 3 = clearly defined actions under watch, 4 = acts within
  limits):

  | Class | When | Applied by itself from level |
  |---|---|---|
  | `narrowing` | Deactivation | 3 |
  | `template` | A `schedule` or `event` template, no Code node, every credential known | 3 |
  | `model` | A free model answer without code, every credential known | 4 |
  | `code` | New or changed Code nodes | never |
  | `new_credential` | A credential was left out and still has to be set | never |

- **Guard rails:**
  - at most `maxAutoChangesPerPass` (default 3) per run;
  - a run in which any proposal failed to read applies nothing by itself;
  - every applied change keeps its hash.
- **Undo.**
  - Every change applied by itself leaves an inactive undo record (tag `rolealpha-backup`).
  - **Undo** restores the state before, only while the workflow still has the hash it got at
    apply.
  - The undo link is a signed one-time token like the approval link. Whether the person may
    decide is checked when they confirm.
- **Digest:** one mail per run to each person who decides on the governing step. It lists what
  was applied by itself (with undo links) and what waits for approval (with approve and reject
  links).

## Phase 2: events from the model, not from the router

- **[rA-app]** The relationship `SUPPORTED_BY` (process → EA application) gets an attribute
  `ausloeser`, e.g. `ticket.status=closed`: this system starts the step on this event.
- **Responsibility: Find Steps by Trigger** (system, event) returns the steps and their active
  agents, read at run time. The generic event router needs no mapping table any more.
- **New builder rule `event_routed`:** the step has a trigger and the application a sender, so
  no workflow is needed, like `scheduled`.
- **Senders per system instead of per step:** a table EA application → sender and credential
  in the settings.

## Phase 3: value streams at run time

- **Wake the successors:** Wait: Plan After Run wakes the agents of the successor steps
  (`DEPENDS_ON`, incoming) after a run that closes its step. It reuses the leases and claims
  of `lib/waits.ts`.
- **Gate routing:** after a gate, the approved `ergebnis` picks the successor edge with the
  matching `ausgang`.
- **New builder rule `handover`:** the step is reached by a hand-over and needs no trigger of
  its own. New, reordered or removed steps in a value stream then need no workflow change.
- **Get Value Stream:** the tree along `HAS_SUBPROCESS` with order, roles, agents and coverage.
  It serves as context for the builder and as a coverage report for the owner (`OWNS`).

## Phase 4: systems, contexts, objectives and limits at run time

- **Systems:** credentials and the data tool of a run follow `SUPPORTED_BY` of the step. A new
  system on a step changes no workflow.
- **Replicates:** an optional `contextUuid` on the runner says who fills the role in that
  context (`assignedAgentUuids`, `assignedPersonUuids`). `supplements` go into the prompt, and
  memory and knowledge get `scope: context`. A new context needs no workflow.
- **Objectives:** `CONTRIBUTES_TO` and `CASCADING` of the step and its roles become a prompt
  section of their own, below the policies. A changed objective counts from the next run.
- **Decision limits:** Check Approver honours `DECIDES_ON.limitAmount` and `limitCurrency`. An
  amount above the limit goes to the role above.

## Phase 5: feedback into the model, and faster

- **Missing details as drafts in roleALPHA:** when a step lacks a custom ID, trigger or system,
  the builder proposes it as a draft in roleALPHA, where people approve anyway, instead of
  sending a mail.
- **[rA-app]** The automation state of each step is visible in roleALPHA: "automated by", with
  a link to the workflow and its state (run time, template, draft waiting).
- **[rA-app]** A tenant-wide webhook for model changes replaces polling. Detect Changes stays
  as the fallback.
- **Later:** the run-time abilities of phases 3 and 4 move into a shared core
  `@rolealpha/agent-core` for n8n, the Paperclip connector and claude-runner.

Points marked **[rA-app]** need a change in roleALPHA itself and are planned there.
