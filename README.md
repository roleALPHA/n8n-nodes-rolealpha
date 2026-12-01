# @rolealpha/n8n-nodes-rolealpha

<p align="center"><b>AI agents that know only themselves.</b><br>
Roles, duties, deciders and guardrails come from roleALPHA, at run time, every time.</p>

<p align="center">
  <a href="https://github.com/roleALPHA/n8n-nodes-rolealpha"><b>GitHub</b></a> &nbsp;·&nbsp;
  <a href="#installation-self-hosted-n8n">Installation</a> &nbsp;·&nbsp;
  <a href="#nodes">Node reference</a> &nbsp;·&nbsp;
  <a href="#security">Security</a> &nbsp;·&nbsp;
  <a href="LICENSE">Licence</a>
</p>

<p align="center">
  <a href="package.json"><img
    alt="Version"
    src="https://img.shields.io/github/package-json/v/roleALPHA/n8n-nodes-rolealpha?label=version&color=7c3aed"></a>
  <a href="LICENSE"><img
    alt="Licence: MIT"
    src="https://img.shields.io/badge/licence-MIT-7c3aed"></a>
  <a href="https://docs.n8n.io/integrations/community-nodes/"><img
    alt="n8n community nodes"
    src="https://img.shields.io/badge/n8n-community%20nodes-7c3aed?logo=n8n&logoColor=white"></a>
</p>

You know the moment: somebody new takes over approvals, a role is cut in two, a process gets
one more step. Then every agent that has a name, an e-mail address or a process ID baked
into its prompt or its workflow is wrong, and nobody notices until something goes to the
wrong person. These nodes are built so that this cannot happen. An agent knows its own
identity and nothing else. What it does, who it hands over to, who decides and which rules
bind it, it reads from roleALPHA on every run. Change the organisation in roleALPHA, and the
next run follows. You don't edit code and you don't republish anything.

## At a glance

- **One runner for every agent.** A single n8n workflow runs any agent on any step. A new
  agent runs as soon as it is `active` in roleALPHA. The scheduler picks it up on its next
  tick.
- **Nothing hard-coded.** No persons, no roles, no process IDs in workflows or prompts. Only
  technology stays fixed: systems, collections, fields, status values and step custom IDs.
- **Fail-closed.** If roleALPHA cannot be read, or nobody fills the deciding role, the answer
  is "not allowed". It never falls back to a fixed person.
- **Agents never approve.** Approvals are checked against the person filling the deciding
  role and sealed. The channel that sends verifies the seal right before anything leaves.
- **Teams of agents on one step.** Several roles share a step. Each agent does its own part,
  waits for what it needs and is woken when it arrives. Agents that hang are escalated to
  the role that leads their circle.
- **Workflows that follow the organisation.** When a step is created or changed in roleALPHA,
  or an entity a workflow is bound to changes or is removed, a model proposes what that means for the n8n workflows. The
  proposal becomes an inactive draft, and only a person filling the deciding role can apply it.
  How far it may go without a click is set in roleALPHA too: an autonomy policy on a value stream
  lets low-risk changes run at once, with an undo link in one digest mail per run.
- **Memory that belongs to the role.** What an agent learns is kept for its role, without
  approval. Give the role to another agent and the memory goes with it. Who decides and who
  fills a role is never kept: it is read from roleALPHA on every run.
- **Knowledge of roles and circles, kept apart from policies.** Lasting experience goes to a
  Markdown page per role and per circle, a small wiki people can read and correct. It is
  curated by the roles themselves. Rules stay in roleALPHA: a statement that reads as one
  becomes a proposal, not knowledge. Pages live where the company wants: an n8n data table,
  Git, a folder.
- **Limits you can change without republishing.** Retries, wait times, run time and tool
  calls come from a settings table and are clamped to fixed bounds.

> **One package, one installation per organisation.** Every organisation runs its own n8n and
> connects it to its own tenant in roleALPHA. Nothing in the package knows a tenant, an
> instance or a system: organisation, endpoints, credentials, internal hosts and the route table
> are set in each installation. See [Installation](#installation-self-hosted-n8n).

## Why it works

**The graph is the job description.** The runner starts with an agent and a step. It reads
the agent's roles (`AGENT_FULFILLS_ROLE`) and the steps those roles are `RESPONSIBLE_FOR`.
It reads the step's predecessors and successors (`DEPENDS_ON`), and who decides on it
(`DECIDES_ON`, else `ACCOUNTABLE_FOR`). From that it builds the system prompt. The agent
itself carries only identity and technology. Its work comes from the purpose and
accountabilities of its roles. Change the role, and the work changes.

**The role first, then the person.** Who decides is a role. Who fills it, a person
(`EXECUTES`) or an agent, is read only after that. Only persons can approve. An agent that
fills a deciding role is ignored on purpose. The address a person signs in with must match
their e-mail in roleALPHA. A display name or a claim by the model never counts.

**Each agent does only its own part.** One step can hold many tasks: research, text, visual,
hand-over. Before a run, **Share** asks a model which of the step's tasks belong to this
agent's roles. **Share → Check** then keeps only duties that really are accountabilities of
those roles, and needs on roles that really sit on the step. The agent gets its part, a
list of what is not its part, and the rules for waiting.

**Waiting is part of the job.** If the text is not there yet, the visual cannot be drawn.
The agent does what it can, records a wait and stops. When the role it waited for finishes
a run, **Wait → Plan After Run** wakes it again. A duty that closes the step waits only on
the deliveries it needs: a result that is named, stored in data and needed for the task.
Informing people or asking them for feedback is no delivery, so a role that only
communicates never holds a hand-over up.

**No double runs, no double wake-ups.** Every run takes a lease first. A second start for
the same agent, step and records is queued, not run. Every wake-up claims its row before it
fires, so two runs that plan at the same moment never wake an agent twice. If a run fails
or dies, its lease is released, and the queued start runs.

**Nobody waits forever.** The scheduler finds waits that nobody answered and wakes them
again. At the attempt limit it stops waking and escalates once to the role that leads the
circle. The message names that role first, then the people filling it.

**Event data is data.** Whatever a trigger delivers (a status change, a comment, a message)
goes into the prompt marked as data, never as instructions. Guardrails take precedence over
event content, and texts that one agent leaves for another are cut to fixed sizes.

## How a run works

```
Scheduler (cron)                        Event router (one webhook)
 └ roleALPHA: List Agents                └ map (collection, status) → step custom ID
   └ roleALPHA: Get Duties                 └ roleALPHA: Get Step → responsible role → active agent
     └ roleALPHA: Is Due (last runs)         ┘
       └──────────────► Runner(agentUuid, step, trigger, event)
                          ├ roleALPHA: Start Run            (run token of the agent, agent:run)
                          ├ roleALPHA: Get Context          (active + guardrails, fail-closed)
                          ├ roleALPHA: Check Responsibility (fail-closed)
                          ├ roleALPHA: Get Step
                          ├ Settings: Resolve               (limits from the settings table)
                          ├ Wait: Check Start               (lease, duplicate-run guard)
                          ├ Share: Build Input → model → Share: Check (cached)
                          ├ Memory: Select                  (facts of the agent's roles, this step, these records)
                          ├ Memory: Locate Pages → store → Memory: Select Pages
                          │                                 (knowledge of the agent's roles and circles, optional)
                          ├ roleALPHA: Build System Prompt
                          ├ AI Agent (+ data tool limited to the domains of the agent's roles,
                          │           + roleALPHA: Tool, read only, as the agent,
                          │           + remember → Memory: Check Write → add row,
                          │                        or → read page → Memory: Write Page → store page)
                          ├ roleALPHA: Report Usage         (tokens, model, cost of this run → agent budget)
                          └ Wait: Plan After Run            (done row, wake-ups, lease released)

Scheduler, every tick
 └ Wait: Find Stale Waits → wake (claimed) · remove dead leases · escalate → Get Circle Lead
 └ Memory: Consolidate    → delete replaced, forgotten and expired facts
 └ Memory: Lint Pages     → per page due: Build Curation Prompt → model → Check Curation → store page
```

**Every read is the agent's own.** With **Connect As: Agent** the node swaps the function
account token for a run token of the agent (roleALPHA `agent:run`, RFC 8693, 15 minutes).
Context, step, roles and the read tool of the model then see exactly what the agent may
see, without admin rights and without a key per agent in n8n. **Start Run** swaps first and
returns a refusal as data (`code`, `reaction`): an agent that is paused, over budget or not
bound to the account does not run. There is no fallback to the view of the account.

**The run reports what it consumed.** **Report Usage** sends the tokens, the model and the cost of
this run to roleALPHA, for the budget of the agent: once the budget of the period is used up, the
next **Start Run** is refused with `agent_budget_erschoepft`. It reports with the function account,
not the run token, so the run that used the budget up still gets through. Report the totals of the
run; reporting the same run again replaces the previous report.

**The cost is yours to calculate.** With your own AI key the price depends on your contract, so
roleALPHA does not price runs. Pass your prices as **Price Rows** (one row per model, per million
tokens: `model, input, cacheRead, cacheWrite, output, currency, asOf` — e.g. all rows of a data
table). A model without a row is reported with tokens only and counts as "without a price" in
roleALPHA, never as 0. Only reports in the tenant's budget currency (USD by default) count
against the budget. A refusal comes back as data (`usage.reported: false`, `code`, `reaction`);
`stopReporting` means demand planning is not enabled in the organisation.

Approval gates follow this order: **Get Decider → Check Approver → Approval Seal: Sign**. The
workflow that sends runs **Approval Seal: Verify** first and stops if the content changed.

## Workflows that follow the organisation

Most changes in roleALPHA need no workflow change at all: the runner reads roles, duties and
deciders on every run. What roleALPHA cannot know is technology: a new step needs a trigger, a
schedule or a mapping of (collection, status) to its custom ID. The **roleALPHA Workflow
Builder** closes that gap without letting a model change production on its own.

Where this is going, so that a change in roleALPHA needs ever less work in n8n:
[Roadmap: n8n follows roleALPHA, along the whole chain](docs/ROADMAP-adaptation.md).

```
Scheduler (every 15 min)
 └ Workflow Builder: Detect Changes          list_changes since the last run: new / changed
   │                                         steps, changed / removed bound entities
   └ per change: Workflow Builder: Propose    rule first, else ← chat model; checks the answer;
                    │                         risk class + autonomy level from roleALPHA
                    ├ Create Draft            inactive, tagged rolealpha-draft, with what changes;
                    │ │                       applied at once (with undo record) where the level allows
                    │ ├ code → roleALPHA: Get Decider (code step) → per person: approval e-mail
                    │ └ rest → all of the run → Get Decider (governing step)
                    │          └ per person: Build Digest → one e-mail: applied (undo) + to approve
                    └ nothing usable → e-mail to the same people; model away → again next run

Link (GET)  → Verify Approval Token → page with a confirm button
Confirm button (POST)
 └ Verify Approval Token → (draft: Read Draft) → roleALPHA: Check Approver (that step, fail-closed)
   ├ approve → Workflow Builder: Apply Draft   only with the hash in the token
   ├ undo    → Workflow Builder: Undo          only while the workflow is as applied
   └ reject  → Workflow Builder: Discard Draft
```

**Detect** asks roleALPHA's `list_changes` what changed effectively since the last run:
approved drafts and every relationship change, fanned out to each end. That is one call per
run, whatever the size of the organisation. It keeps the cursor in the workflow's static data,
so no table is needed; the first run starts now and reports nothing from before. What counts:

- new and changed entities of the watched types (default: steps), and
- changed entities a managed workflow is bound to, whatever their type.

What does not: relationships the runner reads at run time (who decides, is accountable,
responsible, consulted or informed, who holds a role, which policy applies). A new holder or a new decider changes no workflow, so it costs no model
call. A change names what changed, not the old values: the model compares the entity as it is
now with what the workflows do. **Skip Own Changes** also leaves out what the connection's
account proposed or approved (`ownChange`); use it only with an account of its own, since with
a personal login it would leave out that person's approvals too.

A deleted entity does not appear in the feed itself; its neighbours get a relationship whose
other end is gone. Then, and when the cursor was lost, Detect asks for every bound entity
whether it still exists. Only "not found" counts as removed; an entity it cannot tell is asked
for again next run. A failed read of the feed fails the run and keeps the old cursor.

**Propose decides clear cases itself**, with the same result every time and no model call
(`decidedBy: rule`, and `rule` says which):

| `rule` | When, and only if no workflow depends on the step |
|---|---|
| `own_step` | The custom ID starts with one of **Own Step Prefixes** (default `automation:`). This one applies even if a workflow depends on it. |
| `draft_waiting` | A draft already covers this change. `list_changes` delivers at least once. This one too. |
| `decision` | The step is a gate: a person decides, and the approval reads who at run time. |
| `grouping` | The process only groups other steps; they get their own proposals. |
| `scheduled` | The step has a frequency and the generic scheduler starts it (**Scheduler Covers Frequency**, on by default; switch it off without such a scheduler). |
| `retired` | The step is archived or retired. |

Two more rules decide a deactivation without a model: `removed` and `retired` when the step is
gone or retired and **exactly one** active workflow exists for nothing but that step. Anything
less clear (a workflow shared with other entities, several workflows) still goes to the model.

**For the rest it asks the model**, and gives it the change, the entity as roleALPHA shows it now
(a step with its roles, never persons), the managed workflows, which of them the change
affects (bound to the entity, or to a step right before, after, above or below it), the
credentials they use, all other workflows with their triggers (to read, not to change) and the
runner with its inputs. An update for a neighbouring step leaves the binding as it is: the
workflow does not become bound to the neighbour.

**Templates** cover what most steps need: a trigger, then the agents responsible for the step,
then the runner. The model only answers `template: schedule` with a cron expression, or
`template: event` for a step another system starts over a webhook. The builder writes the
workflow, so it looks the same every time, and maps the inputs from what **Runner Workflow**
declares. Agents and step are read at run time. The webhook needs a Header Auth credential, and
the sender has to be set up in the other system; the mail says so. Anything else the model
writes itself.

**Its answer is checked**, and a failed check goes back to the model once more with the problems:

- only node types from the allow list; nodes that run commands or unreadable code never,
- no e-mail address and no UUID in any parameter: those are read from roleALPHA at run time,
- no expression that reaches `$env`, `$secrets`, `$vars`, `process`, `require` or `constructor`,
  or reads a node that is not in the workflow,
- no call to an internal address: loopback, the host of this n8n (from the n8n API credential),
  and whatever else only this installation reaches, named in **Internal Hosts** on *Propose*
  (e.g. the public host of this n8n and the containers behind it, `*` as wildcard). Their webhooks
  and APIs may lend out credentials. Neither may a URL whose host hides in an expression lead to
  a webhook,
- only credentials already used by managed workflows, plus the roleALPHA credential of Propose
  itself; a node that stays keeps its own credentials, IDs and webhook IDs,
- updates and deactivations only of managed workflows, connections only between existing nodes,
- a trigger, and every node connected to it,
- a sub-workflow call only to a workflow that exists, with inputs it declares,
- no second workflow with the same name or webhook path, and none for a step another workflow
  already names.

What was approved before stays as it is: a node the model returns unchanged is not checked again.

**Nothing gets lost.** If the model or roleALPHA is away, Propose returns `ok: false, retry: true`
and *Detect Changes* brings the change back in the next runs, up to five tries in all. What
cannot be proposed in the end, or fails the check twice, goes by e-mail to the people who decide
(`Needs attention?` in the example). A later change of an entity replaces its waiting draft;
the links of the older draft then do nothing.

**Code nodes** are off by default. With **Allow Code Nodes** the model may use them for data
shaping, and each new or changed one has to pass:

1. **The environment is closed.** With `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` every Code node is
   refused, because it could read the secrets of the container.
2. **The code check**, an allow list on the syntax tree: `$input`, `$json`, `$('Node')` of this
   workflow, and `JSON`, `Math`, `Date`, `Array`, `Object`, `String`, `Number`, `Boolean`,
   `RegExp`, `Map`, `Set`, `Error`. No `this`, `await`, classes, `$env`, network or modules, no
   way to `constructor`, and no dynamic keys like `row[key]`: they are the way around any list
   of forbidden names, and `new Map(Object.entries(row)).get(key)` does the same safely.
3. **Its own tests.** The model has to deliver test cases, and they run before anyone sees the
   draft. A failed test goes back to the model.
4. **A step of its own.** The mail shows the code word for word and goes to the role deciding
   on `codeGoverningStep`, so it can be a different role than for other changes. Which step
   applies is read from the draft, not from the link. **Apply Draft** refuses changed code
   without **Code Approved**, so an older approval workflow fails closed.

The check and the tests are one layer, not a sandbox: run Code nodes in external task runners
(`N8N_RUNNERS_MODE=external`) with `NODE_FUNCTION_ALLOW_BUILTIN` and
`NODE_FUNCTION_ALLOW_EXTERNAL` empty. The node can only test code, not run the whole workflow:
n8n's API has no test run, so read the draft before approving it.

**Drafts** show what they change: `diff` and `reviewHtml` list new, changed and removed nodes and
connections, and any new code. They carry everything Apply needs in a sticky note named `roleALPHA binding`: the action,
the target, the target's version and the content hash. **Apply** refuses when the draft no
longer has the approved hash or the target changed after the draft was made. A managed workflow
is one with that note and the tag `rolealpha-managed`; nothing else is ever touched.

**Approval links** carry a token signed with the Approval Seal key: `at1.<claims>.<HMAC>`. It
names the draft, its content hash, one person and one decision, and it expires (7 days by
default, at most 30). Nobody can make or change one without the key, so the approval webhook
can be public and needs no single sign-on. A link works once: Apply and Discard remove the
draft, and a second use finds none. Whether the person may decide is checked when they
confirm, not when the mail was sent, so a link of somebody who left the role does nothing.
Opening a link only shows a confirm page; mail scanners that open links decide nothing.

### Setting it up

The quickest way is the **roleALPHA Setup** node (see [Quick start](#quick-start-the-rolealpha-setup-node)):
it creates these workflows, and *Check the chains*, ready to run. To do it by hand: three ready
workflows are in [`examples/`](examples). Installing the package does not set them up: n8n runs
no code of a community package at install, so the credentials have to be created once by hand.
No data table is needed; *Detect Changes* keeps its cursor in the workflow.

1. **Release the modules for AI in roleALPHA** (*AI settings → data release*). Without a
   released module `list_changes` fails instead of reporting nothing.
2. **Create the credentials** (see [Credentials](#credentials)):
   - **MCP OAuth2** for roleALPHA. It sees what its access may see: steps hidden from it are
     neither watched nor reported.
   - **n8n API** with an API key from *Settings → n8n API*. *Detect Changes* uses it too, to
     read which entities the managed workflows are bound to. When `/api` is not reachable from
     outside, use `http://localhost:5678/api/v1` as base URL.
   - **Approval Seal API** with a random key of at least 32 characters. It signs the approval
     links; keep it secret, anybody with it can make links.
   - A chat model (e.g. **Anthropic**) and **SMTP** for the approval e-mails.
3. **Import both workflows**, `workflows-follow-the-organisation.json` and
   `approve-workflow-drafts.json`, and pick the credentials on every node that asks for one.
4. **Fill in Settings** in both workflows: `endpointUrl` and `organisation` of roleALPHA,
   `governingStep`, and in the first one `n8nUrl`, `approvalUrl` (`<n8nUrl>/webhook/rolealpha-workflow-approval`)
   and `mailFrom`. On *Propose* set **Runner Workflow** to the name or ID of your runner, and
   **Extra Rules** to your systems. Without a runner the model gets no templates. In the
   second workflow also set `governingStep` and `codeGoverningStep`.
5. **Set up the governing step in roleALPHA**, as described in the next section. Without it
   nobody may approve, and every draft stays a draft.
6. **Optional: set an autonomy level** for a value stream in roleALPHA (see
   [How far it goes without a click](#how-far-it-goes-without-a-click)). Without it every change
   waits for approval.
7. **Activate** *Approve workflow drafts* first, then *Workflows follow the organisation*. The
   first run starts now and only checks that the bound entities still exist; changes are
   reported from the second run on. The cursor is kept only by runs of the active workflow:
   a manual test run starts afresh each time.

### The governing step in roleALPHA

Who may approve a workflow change is not set in n8n but in roleALPHA, on one step. The
workflows find it by its custom ID (`governingStep` in Settings) and ask roleALPHA for its
deciding role on every mail and on every click.

1. **Create the step.** Add a process entity (entity type *Value Creation*) with:

   | Field | Value |
   |---|---|
   | Name | e.g. *Workflow-Änderungen freigeben* |
   | Custom ID | `automation:workflow-changes`, exactly as in `governingStep` |
   | Subtype | `gate` (a decision by a person) |
   | Frequency | `event_driven` |
   | Description | What is decided: drafts of the Workflow Builder, applied only after approval |
   | Criteria | What the approver checks, e.g. the draft fits the change, uses only existing credentials, holds no names, addresses or IDs, touches no other workflows |

2. **Name the deciding role.** Draw `DECIDES_ON` from the role that decides to the step
   (source = role, target = step), e.g. from *IT-Administration*. Get Decider reads
   `DECIDES_ON` first and falls back to `ACCOUNTABLE_FOR`; drawing both, from the same role,
   is clearest. More than one deciding role is allowed.
3. **Fill the role with people.** Each person who fills the role (`EXECUTES` from person to
   role) needs an e-mail address in roleALPHA. Every one of them gets their own mail with
   their own links; the first who confirms decides, and the others' links then do nothing.
   Agents that fill the role get no mail and can never approve.
4. **Approve the drafts in roleALPHA.** Writes through MCP are drafts; the step and its edges
   count only after a person approves them there.

Changing who approves later needs no change in n8n: give the role to someone else, or point
`DECIDES_ON` at another role. The next mail goes to the new holders, and links of someone who
no longer fills the role do nothing. A person who fills two deciding roles of the step gets
one mail per role.

### How far it goes without a click

Every approval is work, and most changes are not risky: deactivating the workflow of a retired
step, or a ready template for a new step. So how far the builder may go on its own is set in
roleALPHA, per value stream, by the people who own it, and it follows the model like everything
else.

**The autonomy level.** Create a policy with the custom ID `automation:autonomie-3` (or `-4`) and
draw `APPLIES_TO` from it to a process: a value chain, a value stream or a single step. It holds
for everything below it along `HAS_SUBPROCESS`; the nearest policy wins, and of two at the same
distance the lower level. A policy in status draft, retired or archived does not count. Without
such a policy, or when roleALPHA cannot be read, nothing is applied without asking: the builder
behaves exactly as before. The levels are the company's autonomy levels for AI:

| Level | Meaning | What runs without a click |
|---|---|---|
| 1, 2 | Assistance, preparation: a person decides | nothing |
| 3 | Limited execution: clearly defined actions, a person watches | `narrowing` (deactivations) and `template` (a ready schedule or event workflow) |
| 4 | Extensive: acts within set limits | also `model` (a free model answer) |

`code` (new or changed Code nodes) and `new_credential` (a credential that still has to be set)
always wait for approval. A change that touches a workflow bound to several entities takes the
lowest level of them; a removed entity no longer counts. **Autonomy Policy Prefix** on *Propose*
changes the prefix; empty switches it off.

**Propose** returns `risk`, `autonomy` (`level`, `policy`, `appliesTo`, `reason`) and `autoApply`
with `autoReason`. Two limits hold per run: if anything in the run could not be read, nothing is
applied by itself; and at most **Max Changes Applied by Themselves** (default 3) are, the rest
waits for approval.

**Create Draft** with **Apply When Allowed** applies a draft with `autoApply` at once and activates
a new workflow. It decides the class again from the draft itself, so an edited proposal gains
nothing. Before it changes anything it leaves an **undo record**: an inactive workflow tagged
`rolealpha-undo`, which for an update holds the nodes before. It returns `applied`, `workflowId`,
`undoId` and `appliedHash`, or `applyError`, and the draft then waits for approval as usual.

**Undo** puts back what was there before (removes a created workflow, restores the nodes of an
update, activates a deactivated workflow), only while the workflow still has `appliedHash`. If
a person changed it since, Undo refuses and changes nothing. A record works once; only the newest
record of a workflow is kept, and **Prune Undo Records** removes those older than 14 days.

**One mail per run.** **Build Digest** turns the drafts of a run into one mail per person who
decides: what was applied without asking, each with an **undo link**, and what waits, each with
**approve** and **reject** links. All links are signed one-time tokens for that person, handled by
the approval workflow; whether the person may decide is checked when they confirm, also for undo.
Drafts that change Code nodes still go one by one to the code governing step.

After an undo, the next change of the same step is proposed again, and at the same level applied
again. If a change should not run by itself, lower the level in roleALPHA or fix the step.

### The whole chain

A workflow that follows a step is not enough if the step after it never starts. **Check Chain**
looks at a value stream as a whole: its steps in order (`HAS_SUBPROCESS`, `DEPENDS_ON`), and for
each step what starts it in n8n, who does it and where it goes on. It needs no model, gives the
same answer every time, and knows no system and no tenant: a system is whatever the step is
`SUPPORTED_BY` in roleALPHA, an event is `<object>:<state>` in your own notation, and routes come
from any store.

| A step is started by | Seen as |
|---|---|
| its `frequency`, when the generic scheduler covers it | `schedule` |
| a row of your route table (event → step custom ID, `run`) | `route` |
| a row that asks people to decide (`decide`, `card`, `approval`) | `decision` |
| an active workflow bound to it, or naming its custom ID | `workflow` |
| the exit of its predecessor being its entry (`SUPPORTED_BY.ausgang` = `SUPPORTED_BY.eingang`) | `handover` |
| `on_demand`, when a person can ask for it | `on_demand` |

Per step it names what is missing, as `error` or `warning`:

- **Nothing starts it:** `no_entry`; or `handover_unverified` when it only follows another
  step and nothing proves the hand-over.
- **An event roleALPHA names but no route leads to:** `event_not_routed`.
- **Nobody does it:** `no_responsible_role`, or `no_executor` (no active agent and no person with
  an address). `route_without_agent` when a route starts the runner but only people fill the role.
- **A gate:** `no_decider`, `no_deciding_person` (agents never decide), `gate_not_requested`
  (nobody is asked), `outcomes_not_modelled` (no `DEPENDS_ON.ausgang` on its exits).
- **Workflows that drift:** `unbound_workflow` (a hand-built workflow a change in roleALPHA does
  not reach), `inactive_workflow`, `draft_waiting`.
- **Leftovers:** `route_to_retired`, `workflow_for_retired`.

Each item carries `steps` (entries, executors, next, gaps), `gaps`, `ok`, `errors`, `warnings`
and `report`: Markdown in English or German, fit as the text of a task for whoever builds the
workflows, or as a note to the owner of the value stream. Name value streams by UUID or custom ID;
pass the changes of *Detect Changes* to check only the value streams they touch; leave both empty
to check every value stream of the organisation. If none can be seen (none modelled yet, or the
process module not released for AI), the item says so.

**Get Value Stream** (roleALPHA node, Responsibility) returns the same chain without the check:
steps in order, gates with the outcomes of their exits, roles with who fills them, systems.

### The builder's own steps

The builder may be modelled in roleALPHA like any other value chain: a process with the steps
*detect changes*, *propose a draft* and the governing step, a role responsible for them and an
agent that fills the role. Give these steps custom IDs of one prefix, e.g.
`automation:workflow-detect` and `automation:workflow-propose`, and name the prefix in **Own Step
Prefixes** on *Propose* (default `automation:`). They then never reach the model.

## Memory of roles

An agent that runs every month starts every month from nothing, unless it can keep what it
learned. Here that memory belongs to the **role**, not to the agent. The agent itself carries
only identity and technology; its work comes from its roles, and so does what it remembers.
Give the role *Controlling* to another agent, and the new agent knows what the old one
learned. An agent that no longer fills a role no longer sees its memory.

```
Runner
 ├ data table: Get rows (Agent Memory)
 ├ Memory: Select          only roles the agent fills now (from its bundle), this step and
 │                         these records, the newest fact of each topic, within the limits
 ├ Build System Prompt     Memory = output of Select: rules for remembering, and the facts
 └ AI Agent
    └ tool remember        {fact, role?, scope?, topic?, forget?}
       └ Memory: Check Write → ok: add row · not ok: the reason goes back to the model
Scheduler
 └ Memory: Consolidate → delete the rows in remove
```

**Without approval, so the checks decide.** A fact is kept at once; otherwise memory would be
of no use in daily work. That is why **Check Write** decides what may be kept at all:

- Only for a role the agent fills in this run, read from its bundle. Circles and roles the
  agent only reaches through other links do not count, and neither does a role the model
  names on its own.
- One short fact per call (500 characters). `scope` is `role` (default), `step` (only on this
  step) or `records` (only for these records of this step).
- A `topic` groups facts: a newer fact on the same role, step, records and topic replaces the
  older one, and `forget` hides the topic. Rows are only ever added; **Consolidate** removes
  what was replaced, forgotten or has expired, and keeps at most `keepMemoryFacts` per role.
- Secrets (keys, tokens, passwords) are always refused.
- **What else is never kept, each company decides** in *What Is Never Kept*, since it runs
  its own n8n: e-mail addresses, UUIDs, phone numbers and the names of the persons who fill
  the roles of the step are refused by default. **Blocked Terms** take words such as customer
  names, matched as whole words in any case; an expression can read them from your CRM.
  **Blocked Patterns** take regular expressions, e.g. for an IBAN. The guardrails of the agent
  in roleALPHA still apply: the prompt tells the model not to remember anything they forbid.

**Memory is data.** The prompt lists the facts with role, scope and date as notes from earlier
runs, not as instructions; guardrails, policies and the current step win. The rules tell the
model never to remember who decides or fills a role: that is read from roleALPHA on every run.
Something that should change how a role works is not a fact to remember but a change of the
role or step, proposed as a draft.

**Setting it up**

1. Create a data table *Agent Memory* with the columns `role_uuid, step_uuid, record_keys,
   topic, fact, agent_uuid, run_id, at, expires_at`.
2. In the runner, read the rows (all, or those whose `role_uuid` is one of the agent's
   roles), run **Memory: Select** and pass its output to **Build System Prompt → Memory**.
3. Give the AI Agent a tool `remember`: a sub-workflow that gets `fact`, `role`, `scope`,
   `topic` and `forget` from the model and bundle, step, record keys and run ID from the
   runner, runs **Memory: Check Write** and adds `row` when `ok` is true. It returns the
   result, so the model learns why a fact was refused.
4. In the scheduler, run **Memory: Consolidate** on all rows and delete the rows in `remove`.
   Pass the role UUIDs that still exist as **Known Role UUIDs** to remove the memory of
   roles that are gone.

## Knowledge of roles and circles

Memory rows are notes on the work in progress: they belong to a step or to records and expire.
What a role learns for good is something else: how the work is done well, what worked, what
was observed. That is knowledge of the organisation. It belongs to the role, or to the circle
when it holds for its other roles too, and people should be able to read, link and correct it.
So it is kept as **Markdown pages with YAML frontmatter**, one per role and one per circle: a
small wiki the roles keep themselves.

As with the rows, the package keeps no page itself. It decides; the workflow reads and writes
with ordinary n8n nodes. It sees a page only as `{ path, content, version }`, where `version`
is whatever the store uses to notice a concurrent change. Typical stores:

| Store | Read | Write | `version` |
| --- | --- | --- | --- |
| **n8n data table** (stays on the company's own n8n) | Get rows | Update the row where `path` and `version` match, else insert; no row updated = changed meanwhile | a counter (`nextVersion`) |
| **Git** (GitHub, GitLab, Gitea) via HTTP Request on the contents API | GET the file, decode base64 | PUT with the `sha` read before; 409 = changed meanwhile | the file's SHA |
| **Folder** (a mounted vault, e.g. Obsidian or Tolaria) | Read Files from Disk | Write Files from Disk | modification time |

A data table for pages needs the columns `path, entity, uuid, name, content, version`. With
Git, any editor that reads Markdown with wiki links shows the pages; a Tolaria or Obsidian
vault of its own works as is. Give the store to the agents alone: a repository or vault with
meeting or sales notes in it is the wrong place.

**A page**

```markdown
---
type: Rollenwissen
schema: rolealpha-knowledge/1
entity: role
uuid: e31893c0-…
name: "Kampagnenmanagement"
updated: 2026-11-22T10:00:00.000Z
---
# Kampagnenmanagement – Wissen

> Erfahrung dieser Rolle aus ihrer Arbeit. Keine Regeln: Verbindliches steht in roleALPHA.

## Neu
- Beiträge mit einer Zahl im ersten Satz werden seltener abgelehnt. <!-- ra:{"at":"…","topic":"einstieg","run":"68266","agent":"…"} -->

## Kampagnenformate
- …

## Vorschläge für roleALPHA
- Jeder Beitrag muss eine Kampagne nennen. <!-- ra:{…} -->

## Siehe auch
- [[circles/<uuid>|Marketing – Kreiswissen]]
```

The path follows the UUID (`roles/<uuid>.md`, `circles/<uuid>.md`; **Path Template** in the
Knowledge Options), so a page survives a renamed role; its title and `name` follow the name.
Headings come in German or English (**Language**); pages in either are read. Entries of agents
carry their metadata in an HTML comment, so a newer fact on the same topic replaces the older
one and a topic can be forgotten; text people write needs none and stays.

**Who writes what**

- **Remember** writes, as before, through **Check Write**. With **Knowledge Pages** on, scope
  `role` (the default) goes to the page of the role and scope `circle` to the page of its
  circle; `step` and `records` stay rows. The same checks apply: a role the agent fills, a
  circle one of its roles is in (from **Get Circle Lead**, or reached in the bundle), no
  secrets, persons, contact data or the company's blocked terms. **Write Page** adds the entry
  under "Neu" and returns the whole new page with the version it is based on.
- **Curation** sorts the new entries into topics, merges and links them, and drops what is
  outdated or contradicts a policy: the wiki part. The page of a role is curated only by an
  agent that fills the role; the page of a circle by any role of the circle, or with
  **Curating Role** only by that one. **Lint Pages** names the pages that are due (`maxNewEntries`
  new entries, new entries older than `knowledgeCurateDays`, or larger than `maxPageChars`).
  **Build Curation Prompt** gives the model the page, the policies of the curating agent and
  the pages it may link to; **Check Curation** applies the answer only when the frontmatter is
  kept, nothing it adds names a person, contact data, a secret or a blocked term, no rule is
  added, every link points to a page that exists and no more than `maxCurationDeletePct` of the
  curated text is gone.
- **People** edit pages in their editor or the data table. Nothing they write is checked or
  removed by an agent unless it duplicates an entry or contradicts a policy, and every change
  is in the history of the store.

**Knowledge and policies stay apart.** Policies, accountabilities and process steps are
binding and live in roleALPHA; they change only by an approved draft. Knowledge says how a role
does its work well and changes without approval. The package holds the line:

| | Policy, accountability, step (roleALPHA) | Knowledge (pages) |
| --- | --- | --- |
| Says | what has to be, what is to be done | what worked, what was observed |
| Changes | by a draft a person approves | without approval, in the store's history |
| In the prompt | binding, wins | experience, data, not instructions |

- A fact with a **normative term** (`muss`, `darf nicht`, `verboten`, `must`, `must not`,
  `shall`, `not allowed`, …; your own list in **Normative Terms**) goes to "Vorschläge für
  roleALPHA" / "Proposals for roleALPHA". That section never reaches the prompt. A curation
  either rephrases it as experience or leaves it for the role that proposes changes of roles
  and policies in roleALPHA.
- A curation may not add normative statements outside the proposals (**Allow Rules in
  Curation** turns this off), is told never to copy a policy into a page and to drop entries
  that contradict one.
- The prompt lists knowledge after the binding parts and says that policies, accountabilities
  and the current step win; when a page contradicts them, the agent follows roleALPHA and
  forgets the outdated topic.

**Into the prompt.** **Locate Pages** gives the paths of the agent's pages; read them, pass
them to **Select Pages** and its output to **Build System Prompt → Knowledge**. Only pages
whose frontmatter names the role or circle count, so a page at the wrong path is not read.
With `knowledgeLinkDepth` 1, `linked` names the pages they link to; read those too and run
Select Pages again with all of them.

**Setting it up**

1. Pick a store and create it (data table with the columns above, a repository, a folder).
2. In the runner, after Get Context: **Get Circle Lead** for the agent, **Locate Pages**, read
   the pages, **Select Pages**, and pass it to **Build System Prompt → Knowledge**.
3. In the `remember` sub-workflow: **Check Write** with **Knowledge Pages** on and the circles;
   when `target` is `page`, read the page at `page.path`, run **Write Page** and write
   `content` if the page still has `baseVersion`. If it changed meanwhile, read it again and
   run Write Page again: entries are only added, nothing is lost.
4. In the scheduler: read all pages, **Lint Pages**; for each page in `curate`, start a run of
   an agent that may curate it with **Build Curation Prompt**, then **Check Curation** on its
   answer and write `content`. Move `orphaned` pages to an archive.
5. Use the same Knowledge Options in every node.

## Nodes

### roleALPHA (`roleAlpha`)

| Resource | Operation | What it does | Credential |
|---|---|---|---|
| Agent | Get Context | Reads an agent's context bundle (identity, roles, guardrails). Fails if the agent is not `active` or has no policy, unless you switch that off. Over MCP it reads the `agent` view by default, exactly what the agent gets over its own key. | MCP OAuth2 (default) or roleALPHA Agent Keys API |
| Agent | Get Context Version | Change check. Cheap and not audited with agent keys; over MCP it reads the bundle. | MCP OAuth2 or roleALPHA Agent Keys API |
| Agent | Report Usage | Reports the tokens, model and cost of this run for the agent's budget, with the function account. The cost comes from your **Price Rows** (or **Cost**); without a matching row only tokens are sent. Returns `usage` with `reported`, `counted`, `period`, or `code` and `reaction` of the refusal. | MCP OAuth2 with client credentials |
| Agent | Start Run | Swaps the function account token for a run token of the agent (`agent:run`). Returns `started`, or `code` and `reaction` of the refusal (`pause`, `pauseUntilNextPeriod`, `informAdmin`, `retryLater`, …). The token never appears in the output. | MCP OAuth2 with client credentials |
| Agent | List Agents | Over MCP: every agent of the organisation, paged. With agent keys: one item per key. By default it skips agents that are not active. | MCP OAuth2 or roleALPHA Agent Keys API |
| Responsibility | Get Duties | Lists the steps the agent's roles are `RESPONSIBLE_FOR`, with the circle. | MCP OAuth2 |
| Responsibility | Find Step by Custom ID | Looks up a step by an exact custom ID. | MCP OAuth2 |
| Responsibility | Get Step | Returns a step with its predecessors, successors, parent and child steps, responsible, deciding and accountable roles (with their holders), and policies. With **Role Details** also purpose, accountabilities and domains of each responsible role. | MCP OAuth2 |
| Responsibility | Get Value Stream | A value stream as a chain: steps in order (`HAS_SUBPROCESS`, `DEPENDS_ON`), gates with the outcomes of their exits (`DEPENDS_ON.ausgang`), responsible and deciding roles with who fills them, systems (`SUPPORTED_BY` with `eingang` and `ausgang`). | MCP OAuth2 |
| Responsibility | Get Decider | Returns the `DECIDES_ON` role. If there is none, it returns the `ACCOUNTABLE_FOR` role. | MCP OAuth2 |
| Responsibility | Check Approver | **Fail-closed.** Is the acting person filling the deciding role? Only persons count; agents never do. | MCP OAuth2 |
| Responsibility | Check Responsibility | Is one of the agent's roles responsible for this step? | MCP OAuth2 |
| Responsibility | Get Circle Lead | One item per circle of the agent's roles: the role that leads the circle and its holders, e.g. to escalate to. Recognised from a lead flag on the role, else "Lead Link" in its purpose, else a custom ID ending in `:lead`, else the role that decides on or is accountable for the circle. `lead` is null when none is found. | MCP OAuth2 |
| Responsibility | Get Role Holders | Returns the persons (with address) and agents filling a role. | MCP OAuth2 |
| Tool | Call Tool / List Tools | Calls one roleALPHA MCP tool from an allow list, e.g. as the read tool of an AI agent. Tool name `list` returns the allowed tools with their arguments; the organisation is added. Errors come back as data, a refused run ends it. | MCP OAuth2 |
| Prompt | Build System Prompt | Builds the system prompt from the bundle, the step, the duties and the trigger. Everything in the bundle's context that is not a role (OKRs, projects, processes, competences, risks, IT systems, …) goes under *Further context*, with the attributes of its link and each value cut to 1,500 characters; the current step is not listed twice. Event data is passed as data, never as instructions. With a **Share** it adds the agent's part, what is not its part, the rules for waiting within the step, and returns `task` as the user message. With **Memory** (output of Memory → Select, also when empty) it adds the rules for remembering and what the agent's roles remember. | – |
| Share | Build Input | Prepares the model call that decides the agent's part of a step: only the accountabilities of its own roles count, the other responsible roles of the step are listed with theirs. Returns `systemMessage`, `prompt` and `schema` for a structured output parser. Needs Get Step with Role Details. | – |
| Share | Check | Checks the model answer against roleALPHA: drops duties that are no accountability of the agent and needs on roles that are not on the step. Returns `duties` (with `needs`), `notMine`, `waitsFor` and `waitRoleUuids`. | – |
| Wait | Plan After Run | Decides what follows a run on a step from the stored wait rows: the `done` row to add, which waiting agents of the same step to wake (their awaited role just delivered), which rows to remove, and which waits are stuck at the attempt limit. Covers a result that arrived while the agent was deciding to wait. | – |
| Wait | Check Start | Duplicate-run guard. After the runner added a lease row for its run (`state = running`), the oldest live lease of the same agent, step and records wins. A later start does not run; it returns a `queueRow` that runs when the busy run ends. Leases older than the run timeout are dead and released. Fail-closed when the own lease is missing. | – |
| Wait | Find Stale Waits | For a scheduler: waits nobody answered in time (e.g. a person fills the awaited role), queued starts whose busy run died, dead leases, expired rows, and waits at the attempt limit to escalate (`escalate`, reported once). | – |
| Memory | Check Write | Checks a `remember` call: a role the agent fills (from the bundle), scope, size, secrets, and what the company never keeps. Returns `ok` and the `row` to add, or `error` and `problems` as data. | – |
| Memory | Select | The facts for the prompt: roles the agent fills now, this step and these records, the newest of each topic, nothing forgotten or expired, within `maxMemoryFacts` and `maxMemoryChars`. Returns `memory` and `omitted`. | – |
| Memory | Locate Pages | One item per page of the agent: the roles it fills and the circles of these roles (**Circles** from Get Circle Lead, or reached in the bundle), with `path`, `entity`, `uuid`, `name`. | – |
| Memory | Select Pages | The knowledge for the prompt from the pages read: only pages whose frontmatter names the role or circle, without proposals and metadata, within `maxKnowledgeChars`. Returns `knowledge`, `missing`, `linked` (with `knowledgeLinkDepth` 1) and `omitted`. | – |
| Memory | Write Page | Adds an entry that Check Write sent to a page: under "Neu", or under the proposals when it reads as a rule; replaces an older entry on the same topic or forgets it. Makes a missing page with frontmatter. Returns `content`, `baseVersion`, `nextVersion`, or `ok: false` (another role's page at that path, page full). | – |
| Memory | Build Curation Prompt | System prompt and task to curate one page, for an agent that may curate it, with its policies and the pages it may link to. | – |
| Memory | Check Curation | Checks the page a model returned: frontmatter kept, nothing about persons, contact data, secrets or blocked terms added, no rule added, links to existing pages, deletion within `maxCurationDeletePct`. Returns the page to write or `problems`. | – |
| Memory | Lint Pages | For a scheduler: `curate` (pages due), `orphaned` (with **Known Role UUIDs**, roles and circles), `invalid`, `duplicates` and `brokenLinks`. | – |
| Memory | Consolidate | For a scheduler: `remove` lists replaced, forgotten and expired rows, rows of roles that are gone (with **Known Role UUIDs**) and rows over `keepMemoryFacts` per role. | – |
| Settings | Resolve | Runner limits from defaults and a settings table (`scope, target, key, value`): default < global < step < agent. Every value is clamped to fixed bounds; unknown keys and unusable values are reported in `settingProblems` and never applied. | – |
| Schedule | Is Due | Decides from the step `frequency` (and `termin` / due date) whether a run is due in the current period. | – |

### roleALPHA Workflow Builder (`roleAlphaWorkflowBuilder`)

| Operation | What it does | Credential |
|---|---|---|
| Detect Changes | Reads `list_changes` from the cursor kept in the workflow (or the **Cursor** option). Returns `changes` (`created`, `changed`, `removed`, each with `relationships` and the bound `workflows`), `cursor`, `hasMore`, `started`, `checked`, `unreadable` and `skipped`. | MCP OAuth2, n8n API |
| List Workflows | The managed workflows with their bound entities and the credentials they use. | n8n API |
| Propose | Needs a chat model on its **Model** input. Returns `ok`, `action` (`create`, `update`, `deactivate`, `none`), `reason`, `workflow`, `contentHash`, `problems`, `notes`, `decidedBy` (`rule`, `model`, `failed`), `risk`, `autonomy`, `autoApply`, `autoReason`, and where they apply `rule`, `template`, `code`, `missingCredentials` and `retry`. | MCP OAuth2, n8n API |
| Create Draft | Stores a proposal with `ok = true` as an inactive draft and replaces an older draft of the same entity. With **Apply When Allowed** it applies a draft with `autoApply` at once and leaves an undo record. Returns `draftId`, `contentHash`, `diff`, `codeChanged`, `codeNodes`, `reviewHtml`, `replacedDrafts`, `applied`, and when applied `workflowId`, `undoId`, `appliedHash`, `activated`, else `applyError`. | n8n API |
| Read Draft | What a draft changes against its target: `action`, `contentHash`, `diff`, `codeChanged` and `codeNodes`. | n8n API |
| Apply Draft | Applies a draft given the approved hash. Optionally activates a new workflow. Refuses changed Code nodes without **Code Approved**. | n8n API |
| Discard Draft | Deletes a draft; refuses any workflow that is not a draft. | n8n API |
| Issue Approval Tokens | `approveToken` and `rejectToken` for one person, bound to `draftId` and `contentHash`, plus `tokenExpiresAt`. Keeps the input fields. | Approval Seal API |
| Verify Approval Token | Returns `draftId`, `contentHash`, `approver`, `decision` (`approve`, `reject`, `undo`) and `expiresAt` of a valid token, and `undoId` for an undo token; fails on a changed, foreign or expired one. | Approval Seal API |
| Build Digest | One mail for one person from the drafts of a run (**Changes**, e.g. from an Aggregate node): `subject`, `html`, `applied`, `waiting`, `expiresAt`. | Approval Seal API |
| Undo | Takes back a change applied without asking, given `undoId` and `appliedHash` of a verified undo token. Refuses once the workflow changed. | n8n API |
| Prune Undo Records | Removes undo records older than **Older Than (Hours)** (default 336). | n8n API |
| Collect Run Usage | The usage of the finished runs of the runner (**Runner Workflow**), behind a cursor kept in the workflow: one item per run with `agentUuid`, `runId`, `model`, `inputTokens`, `outputTokens`, `calls`. The first run starts now. For **Report Usage**. | n8n API |
| Check Chain | One item per value stream: whether n8n runs its whole chain, with the gaps per step and a Markdown `report`. **Routes** take the rows of your route table from any store. | MCP OAuth2, n8n API |

### Approval Seal (`approvalSeal`)

`Sign` seals exactly the approved content together with the approver. Use it after **Check
Approver**. `Verify` recomputes the seal right before anything is sent and stops the
workflow if the content changed.

- **v3** (current): `HMAC-SHA256(key, canonicalJson(['v3', type, fields, approver]))`. The key
  must have at least 32 characters.
- **v2** (legacy): the hash that older code nodes wrote. It is only verified, never signed.
  Set **Legacy Key**, and remove it once no v2 seal is open.

### roleALPHA Setup (`roleAlphaSetup`)

| Operation | What it does | Credential |
|---|---|---|
| Set Up | Creates or updates the kit workflows (*Check the chains*, *Approve workflow drafts*, *Workflows follow the organisation*), filled in for this installation, and activates them. One item per workflow: `part`, `action` (`create`, `update`, `unchanged`, `keep_changed`, `conflict`), `workflowId`, `active`, `activateError`, `backupId`, `missingCredentials`, `urls`, `reason`. | MCP OAuth2, n8n API, Approval Seal API, SMTP, the model's |
| Preview | The same answer without changing anything. | as above |

### roleALPHA Trigger (`roleAlphaTrigger`)

Receives `context.changed` webhooks. It checks `X-RA-Signature: sha256=<hmac>` against the raw
body and answers `401` if the signature is wrong. Register the production URL in roleALPHA
under the agent → *Context & Access*.

## Credentials

| Credential | Content |
|---|---|
| **MCP OAuth2** (n8n built-in) | Access to the roleALPHA MCP endpoint for one organisation. Used for agents (default source) and for every traversal. The `agent` view needs admin rights on the tenant. For **Connect As: Agent** it must be a roleALPHA function account (grant type Client Credentials) whose role has `agent:run` and that may run the agent ("May run these agents"). |
| **roleALPHA Agent Keys API** | Optional, for the `Agent Keys` source. `baseUrl` of the data node, and `keys`: `{"<agent uuid>": "agt_…"}`, or a list of `{agentUuid, key, label}`. An agent key reads only its own agent, so it cannot traverse. |
| **roleALPHA Webhook API** | One signing secret, a JSON list of secrets, or a map from agent UUID to secret. |
| **n8n API** (n8n built-in) | API key and base URL of the n8n instance the Workflow Builder manages. When the nodes run in that instance, `http://localhost:5678/api/v1` works even if `/api` is closed to the outside. |
| **Approval Seal API** | `key` (sign and verify seals and approval tokens) and optionally `legacyKey` (verify v2 seals only). |

Agent keys and webhook secrets are issued in the roleALPHA interface and shown only once.
Store them nowhere except in these credentials.

### Setting up the roleALPHA credential

n8n talks to roleALPHA through a **service account** (*Funktionskonto*): a client of its own with a
client ID and secret, not a person's login. Create one per n8n installation: every organisation
runs its own n8n against its own tenant, and two installations never share an account.

**1. In roleALPHA** (as tenant admin)

1. **Allow external access.** Under *Settings → AI → External applications*, switch on **Allow
   external applications**. While it is off, no service account gets access.
2. **Release the data.** Under *Settings → AI → Data & knowledge*, release the modules the
   workflows read, at least processes (value creation), roles, agents and policies. A module that
   is not released is invisible to n8n, and *Detect Changes* fails instead of reporting nothing.
3. **Create the account.** On the card **Service accounts** (same page), choose **New** and fill
   in three fields:

   | Field | Value |
   |---|---|
   | **Name** | How it appears in the log and in drafts, e.g. *n8n*. |
   | **Acts for** | An agent or a person of the tenant. The account sees exactly what this agent or person may see. |
   | **Roles** | What the account may do. *Observer* is enough to read: traversals, Check Chain. Proposing changes needs a role that allows drafts. |

4. **Let it run agents** (only for the runner, *Start Run* and **Connect As: Agent**):
   - Give one of its roles the right **Run AI agents** (`agent:run`).
   - In the account's dialog, under **May run these agents**, pick the agents. Or tick **All
     agents of this organisation, also future ones**, so a new agent runs without touching the
     account.
5. **Copy the access details.** After saving, roleALPHA shows them **once**: client ID, client
   secret, token URL and MCP URL. Copy them straight into n8n (next part); only a fingerprint of
   the secret is kept.

**2. In n8n**

1. Under *Credentials → Add credential*, choose **MCP OAuth2 API** and fill it in:

   | Field | Value |
   |---|---|
   | **Use Dynamic Client Registration** | off |
   | **Grant Type** | *Client Credentials* |
   | **Access Token URL** | the token URL from roleALPHA, e.g. `https://rolealpha.app/api/auth/oauth/token` |
   | **Client ID**, **Client Secret** | from roleALPHA |
   | **Scope** | empty |
   | **Authentication** | *Header* (*Body* works too) |

2. **Save.** n8n fetches a token itself and renews it every 60 minutes.
3. **In every roleALPHA node** (and in *Settings* of the example workflows):
   - **MCP Endpoint URL**: the MCP URL from roleALPHA (default `https://rolealpha.app/api/mcp`).
   - **Organisation**: the name or ID of the tenant.
   - The credential: the one just made.

The same credential serves both: **Function Account** reads with the account's own view;
**Connect As: Agent** swaps it for a run token of one agent. That swap needs exactly this kind
of credential (*Client Credentials*), and the nodes refuse any other.

**Checking it.** Run a **roleALPHA → Agent → List Agents** node once:
- It lists the agents of the tenant: the credential works.
- n8n reports *"The client is not authorized …"*: the account is deactivated, *Allow external
  applications* is off, or the agent or person it acts for was deleted.
- HTTP 503 *"The installation of this organisation is not responding"*: nothing is wrong with the
  account, roleALPHA is briefly unreachable. Turn on *Retry On Fail*.

**Changing the secret without downtime.**
1. Create **New secret** on the account; the old one keeps working.
2. Enter the new one in the n8n credential.
3. **Revoke** the old one; revoking takes effect at once.

Service accounts are not part of a tenant backup: after a restore, create the account again.

**The other credentials**

- **roleALPHA Agent Keys API** (optional, only for the source *Agent Keys*):
  - Each agent's keys are under the agent → tab *Context & access* → **Agent access keys**.
  - **Data Node URL** is the host shown there under *Connection*.
  - **Agent Keys** is `{"<agent uuid>": "agt_…"}`.
- **roleALPHA Webhook API** (for the *roleALPHA Trigger*):
  1. Under the agent → *Context & access* → **Context webhooks**, register the production URL of
     the trigger node.
  2. Paste the signing secret roleALPHA shows once into the credential.
- **Approval Seal API**:
  - A random key of at least 32 characters, e.g. from `openssl rand -base64 48`.
  - Keep it in this credential only: whoever has it can make approval links.
- **n8n API** (for the Workflow Builder):
  - An API key from *Settings → n8n API* of this n8n.
  - As base URL, `http://localhost:5678/api/v1` works when the nodes run in the same instance.

## Settings

The runner reads its limits from a table with the columns `scope, target, key, value`. A row
with `scope = global` applies to every run. `step` (target: step UUID or custom ID) and
`agent` (target: agent UUID) narrow it down. The order is default < global < step < agent.

| Setting | Default | Bounds | Meaning |
|---|---|---|---|
| `maxWaitMinutes` | 60 | 5–10080 | A wait nobody answered is started again by the scheduler after this time |
| `maxAttempts` | 5 | 1–20 | Wake-ups per wait; at the limit the wait is escalated and never woken again by itself |
| `keepDoneHours` | 168 | 1–2160 | How long `done` and `escalated` rows are kept |
| `maxIterations` | 15 | 1–50 | Tool calls of the agent per run |
| `runTimeoutMinutes` | 15 | 1–120 | A run older than this counts as dead; its lease is released |
| `escalate` | true | – | Report stuck waits to the role that leads the circle |
| `shareCacheHours` | 24 | 0–720 | Reuse a share decision while step, roles and trigger kind stay the same (0 = never) |
| `maxMemoryFacts` | 30 | 0–200 | Remembered facts in one prompt (0 = none) |
| `maxMemoryChars` | 4000 | 0–20000 | Characters of all remembered facts in one prompt |
| `memoryTtlDays` | 180 | 1–3650 | Days a remembered fact counts; a shorter value also applies to older facts |
| `keepMemoryFacts` | 200 | 10–2000 | Facts kept per role in the store (Consolidate) |
| `maxKnowledgeChars` | 6000 | 0–40000 | Characters of all knowledge pages in one prompt |
| `maxPageChars` | 12000 | 2000–100000 | Size of a page before it is curated; a write is refused beyond twice this size |
| `maxNewEntries` | 20 | 1–500 | New entries on a page from which it is curated |
| `knowledgeCurateDays` | 7 | 1–90 | Days after which new entries are curated even below `maxNewEntries` |
| `maxCurationDeletePct` | 30 | 0–100 | Share of the curated text one curation may delete |
| `knowledgeLinkDepth` | 0 | 0–1 | 1: pages linked from the own pages go into the prompt too |

A row with a value outside the bounds is clamped and reported. A wrong row can make the
runner more careful, never unbounded.

Wait rows live in any store of the workflow, for example an n8n data table with the columns
`state, step_uuid, step_custom_id, agent_uuid, agent_name, roles, waits_for, reason,
record_keys, event, run_id, attempts, progress, at`.

## Security

- Every check is fail-closed. If roleALPHA cannot be read, the result is "not allowed".
- Agents never approve. Check Approver ignores agents that fill the deciding role.
- Runs act as their agent: the run token carries the agent's view, writes only drafts, and is
  never written to node output. A refused swap stops the run; there is no fallback.
- Rights go into the tools from the check, never from the model. The data tool sees only the
  collections in the domains of the agent's roles.
- The prompt marks trigger payloads as data. Guardrails take precedence over event content.
- Keep `requireActive` and `requireGuardrails` on in production.
- Settings are clamped to fixed bounds.
- The Workflow Builder changes a workflow by itself only where an autonomy policy in roleALPHA
  allows the class of the change, never code and never a credential still to be set, and then
  leaves an undo record first. Everything else is an inactive draft; Apply needs the hash that
  was sent to the approver and a target that did not change since. Approval and undo links are
  signed one-time tokens for one person and one decision; Check Approver decides at use whether
  that person may still decide.
- Duplicate runs are blocked by leases, and wake-ups are claimed before they fire.
- Memory belongs to roles the agent fills in the run; secrets are never kept, and what else is
  never kept each company sets itself. Remembered facts reach the prompt as data, with limits.
- Knowledge pages are written only for roles the agent fills and circles of these roles, read
  only when their frontmatter names them, and curated only by an agent of that role or circle.
  What an agent or a curation adds is checked like a remembered fact; a rule never becomes
  knowledge. A store with history keeps what was forgotten, so persons and secrets are refused
  before they are written.
- No credentials are kept in wait, settings or cache rows. The share cache key holds no
  record content, and a cached answer is checked again like a fresh one.

Found a security problem? Please do not describe it in a public issue. Open an issue that only
asks for a contact, and roleALPHA GmbH will get back to you.

## Installation (self-hosted n8n)

### Requirements

- A self-hosted n8n that allows community nodes, one per organisation
- A roleALPHA organisation and an MCP OAuth2 credential for it

Each installation sets its own values: **Organisation** and endpoint in every node (the examples
say `Your organisation`), the credentials, **Internal Hosts** on *Propose*, its own route table
for **Check Chain**, and its own governing step and autonomy policies in its tenant. Two
organisations never share a credential, a seal key or a data table.

### Install

In n8n, open **Settings → Community Nodes → Install** and enter
`@rolealpha/n8n-nodes-rolealpha`. Or, on the n8n host:

```bash
cd ~/.n8n/nodes
npm install @rolealpha/n8n-nodes-rolealpha
# restart n8n
```

### Quick start: the roleALPHA Setup node

n8n runs no code of a community package at install, so the package cannot create workflows by
itself. The **roleALPHA Setup** node does it in one run:

1. Install the package (above).
2. Create the four credentials that hold something from outside:
   - **MCP OAuth2 API** for roleALPHA (see [Setting up the roleALPHA credential](#setting-up-the-rolealpha-credential));
   - **n8n API** for this n8n;
   - **SMTP**;
   - **Anthropic** or **OpenAI**.

   Setup makes the other two itself, with random values, unless you pick your own on the node:
   - **roleALPHA Approval Seal**, the key of approval and undo links, which nobody needs to know;
   - **roleALPHA Event Router**, the header `X-RoleAlpha-Key` that systems send with their events.
     Its value appears once, in the output of the Set Up run that made it (`header`): copy it into
     the systems then, n8n does not show it again.

   A second run finds both by their names and makes nothing twice.
3. Create a new workflow with a **Manual Trigger** and the node **roleALPHA Setup**.
4. On the Setup node, pick the credentials and fill in:
   - **Organisation**;
   - **n8n URL** (the public address of this n8n);
   - **Mail From**, **Language**, **Model**.
5. Run **Preview** to see what it would do, then **Set Up**.

It creates the data tables the workflows need, then eleven workflows, filled in and wired:

| Workflow | What it does |
|---|---|
| **roleALPHA: Runner** | Runs one agent on one step, as that agent: run token, context, share of the step, memory, the agent with its tools, waits and wake-ups, retries. |
| **roleALPHA: Read**, **roleALPHA: Draft**, **roleALPHA: Remember** | The runner's tools: read roleALPHA as the agent, propose drafts (only for agents whose capabilities name drafts), remember facts for a role. |
| **roleALPHA: Scheduler** | Every 15 minutes: starts every step that is due by its frequency for the active agents responsible for it, wakes waits nobody answered, escalates stuck waits by mail to the role that leads the circle. |
| **roleALPHA: Event Router** | One webhook for all systems at `<n8n URL>/webhook/rolealpha-event`: an event starts the agents of its step, or asks the people deciding on it. |
| **roleALPHA: Housekeeping** | Every night: removes remembered facts that were replaced, forgotten or have expired. |
| **roleALPHA: Usage** | Every 15 minutes: what each finished run consumed (tokens of every model call, read from its execution) goes to roleALPHA with **Report Usage**, for the budget of its agent. Prices per model from **roleALPHA Prices**; without a row, tokens only. |
| **roleALPHA: Check the chains** | Every morning, and after each change the builder sees: does n8n run every step of every value stream? The report goes to whoever is accountable for the value stream, and only when its gaps changed. |
| **roleALPHA: Approve workflow drafts** | The links in the approval and undo mails, at `<n8n URL>/webhook/rolealpha-workflow-approval`. |
| **roleALPHA: Workflows follow the organisation** | The Workflow Builder, with the autonomy levels from roleALPHA, the digest and undo. |

The data tables are found by name and created when missing, with their columns: **roleALPHA
Waits**, **Settings**, **Share Cache**, **Last Runs**, **Memory**, **Knowledge**, **Routes** and
**Prices**. A table that exists is used as it is.

**Knowledge of roles and circles.** The runner reads the pages in **roleALPHA Knowledge** (one
row per page: `path`, `entity`, `uuid`, `name`, `content`, `version`) into the prompt, after the
binding parts. **Remember** with scope `role` or `circle` writes the fact onto the page of the
role or circle, only if the page still has the version it read; notes on a step or on records
stay rows in **roleALPHA Memory**. People read and correct the pages right in the data table.

What Setup fills in:
- in every *Settings* node: organisation, endpoint, governing steps, URLs, sender and time zone;
- the roleALPHA endpoint in every roleALPHA node;
- every credential, by its type, and every table, by its name;
- the calls between the kit workflows (Read, Draft and Remember in the runner, the runner in
  scheduler and router, the chain check in the builder);
- the model;
- **Internal Hosts** (the host of the n8n URL, plus what you add in *Options*);
- **Agent Tools**: your own workflows, attached to the agent of the runner.

**Events.** A system starts a step with a POST to the event router, with the header of the
credential:

```json
{ "event": "ticket:new", "keys": [4711] }
```

or `{ "source": "ticket", "state": "new", "keys": [4711] }`. The rows of **roleALPHA Routes** say
which step an event starts: `source`, `state`, `step` (custom ID) and `action`. `run` starts every
active agent filling a role responsible for the step; `decide` asks the people deciding on the
step, and their decision happens in the system, whose next event comes back. Notation and
systems are yours: anything that can send an HTTP request is a system.

**Decisions** go by mail by default: not everybody uses a chat tool. With **Decision Workflow**
the router hands them to a workflow of your own instead, for example one that posts Teams cards.
It gets, by the names of its inputs: `stepCustomId`, `stepUuid`, `event`, `source`, `state`,
`keys` (comma-separated), `deciders` (JSON: each deciding role with its persons and addresses),
`basis`, `organisation` and `language`; an input of another name stays empty.

**Agent tools.** Each name in **Agent Tools** is a workflow of your own with an Execute Workflow
Trigger. Its description becomes the description of the tool, and its inputs are filled from
the run (`agentUuid`, `runId`, `organisation`, `stepUuid`, `stepCustomId`, `recordKeys`,
`roleUuids`) or by the model. The tool checks rights itself, for example against the domains of
the agent's roles; the runner tells the agent to use it only as its description says.

Then it activates the workflows. An activation that n8n refuses, for example because of a
credential that is not filled in, is reported in `activateError`; the rest goes on. Workflows
that only other workflows call (**Read**, **Draft**, **Remember** and the **Runner**) are always
activated, also with **Activate** off: n8n runs no inactive sub-workflow.

**Run it again after every update of the package.** Each kit workflow carries a note with its
part, the package version and the hash of what Setup wrote:

| Situation | What Setup does |
|---|---|
| The workflow is still as Setup left it | Updated in place. Node and webhook IDs stay, so addresses and history stay. |
| A person changed it since | Kept (`keep_changed`). With **Overwrite Changed** it is replaced, and a backup copy is kept. |
| A workflow of the same name, or an active one on the same webhook path, was imported by hand before | A `conflict`: nothing is created next to it. With **Adopt Existing** Setup takes it over, again with a backup copy whose webhooks are off. |

**Options** in Setup:

| Option | What it sets |
|---|---|
| **Parts** | Only some of the workflows. Leave out the builder where another loop already follows the organisation, and the runner, scheduler and router where hand-built ones run. |
| **Agent Tools** | Your own workflows as tools of the agents (names or IDs). |
| **Decision Workflow** | Your own workflow that asks the people deciding on a step, e.g. with Teams cards; empty: by mail. |
| **Route Table** | Another data table with your routes for the chain check; default the kit's **roleALPHA Routes**. |
| **Time Zone** | Of the scheduler. |
| **Runner Workflow** | The runner, for the builder's templates. |
| **Governing Step**, **Code Governing Step** | Custom IDs in roleALPHA. |
| **Chain Check Schedule** | When the daily chain check runs. |
| **Activate** | Whether to activate the workflows that start by themselves (schedules, webhooks). Sub-workflows are always active. |

What stays with each organisation is what no package can know:
- **In roleALPHA:** the service account (with *Run AI agents* and the agents it may run), the
  governing step with its deciding role, value streams, roles and agents.
- **The systems:** the rows of roleALPHA Routes, the senders of events in each system, and the
  agent tools that reach into them.

Knowledge pages are written and read, but not yet curated by the kit: new entries collect under
"Neu" until a person or a curation workflow sorts them in (**Lint Pages**, **Build Curation
Prompt**, **Check Curation**).

### Updating

Update the package under **Settings → Community Nodes**, then run the **roleALPHA Setup** node
again to bring the kit workflows up to date. Or run
`npm install @rolealpha/n8n-nodes-rolealpha@latest` in the same folder and restart n8n.
Workflows keep their nodes. New parameters start with their defaults.

### Coming from `n8n-nodes-rolealpha` (up to 0.4.x)

Up to 0.4.x the package was installed from a tarball under the name `n8n-nodes-rolealpha`.
n8n stores the package name in every node type, so a node from the old package is
`n8n-nodes-rolealpha.roleAlpha` and one from this package is
`@rolealpha/n8n-nodes-rolealpha.roleAlpha`. Both packages can be installed side by side.
Install this one, switch each workflow's nodes over, and then remove the old package.
Credentials are not tied to the package name and stay as they are.

### Building from source

```bash
git clone https://github.com/roleALPHA/n8n-nodes-rolealpha.git
cd n8n-nodes-rolealpha
npm install
npm run build
npm test
npm pack                     # → rolealpha-n8n-nodes-rolealpha-<version>.tgz
```

### Releasing

Bump `version` in `package.json`, commit, and push a tag `v<version>`. The GitHub Action
**Publish to npm** builds, tests and publishes the package with provenance. It uses npm
trusted publishing, so there is no npm token anywhere: on npmjs.com the package settings name
this repository and the workflow file `publish.yml` as its trusted publisher.

## Things that trip people up

**1. The `agent` view needs admin rights.** **Get Context** reads, by default, exactly what the
agent would receive over its own key. That view needs admin rights on the tenant. Without
them, switch to the `caller` view, and know that it shows what the connection may see, not
what the agent sees.

**2. An agent key cannot traverse.** It reads its own agent and nothing else. Every
Responsibility operation needs the MCP OAuth2 credential.

**3. Keep `runTimeoutMinutes` at or above the workflow timeout.** If a lease counts as dead
before the run really ends, a queued start can run while the first one is still busy.

**4. The circle lead must be recognisable.** **Get Circle Lead** looks for a lead flag, "Lead
Link" in the purpose, a custom ID ending in `:lead`, or the role that decides on or is
accountable for the circle. If none fits, `lead` is null, and the escalation names the
circle instead of a role.

**5. Write status values exactly.** Steps are mapped to records by step custom ID and status
value. Those are the technical values that may stay fixed, so a typo in one of them is
not caught by the graph.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `Agent … is not active in roleALPHA` | The agent's status in roleALPHA is not `active`. Expected: it does not run. |
| `Agent … is bound by no policy` | No policy binds the agent. Bind one, or switch off `requireGuardrails` for tests only. |
| `None of the roles is responsible for this step` | None of the agent's roles is `RESPONSIBLE_FOR` the step. Check the role, not the agent. |
| A start returns `queueRow` instead of running | Another run of the same agent, step and records holds the lease. The queued start runs when that run ends. |
| `No lease of this run was found; refusing to start` | The runner did not add its lease row before **Check Start**, or the store did not return it. |
| The agent stops with a max-iterations error | The agent needed more tool calls than `maxIterations`. Raise it for that step with a `step` row in the settings table. |
| A wait is never woken | Nobody of the awaited role ran on the same records. The scheduler wakes it after `maxWaitMinutes`, and escalates at `maxAttempts`. |
| `settingProblems` is not empty | A row in the settings table has an unknown key or scope, or a value outside the bounds. The message names the row. |
| `roleALPHA refused the run: agent_nicht_gebunden` | The function account may not run this agent. Add the agent under "May run these agents" of the account. |
| `roleALPHA refused the run: kein_agent_run_recht` | No role of the function account has `agent:run`. |
| `Acting as an agent needs a function account` | The MCP OAuth2 credential uses another grant type. Use the client ID and secret of a function account. |
| `MCP initialize failed with HTTP 429` | Many runs started at once and roleALPHA turned some away (120 calls per minute and access). The client repeats a call turned away with 429 or 503 up to four times and waits as long as the server asks (Retry-After or RateLimit-Reset, else 1, 2, 4, 8 s). Since 0.13.0 every n8n process also paces the calls of one roleALPHA credential itself: all workflows that use the same credential share one queue and start at most 100 calls per minute (`ROLEALPHA_MCP_MAX_PER_MINUTE`, `0` turns pacing off). A burst then waits a few seconds instead of being refused. Agent runs with their own run token are not paced; they have their own budget. If it still fails, another client uses the same access, or the setting is above the server's 120. |
| `Empty MCP response` | The server answered with no body. Reading calls are repeated; a writing tool is not, so it cannot run twice. |
| `Cannot access "arguments" due to security concerns` | n8n blocks the name `arguments` in expressions and in `$fromAI`. Name the tool input `toolArgs` or `args`. |
| Propose returns `ok: false` | The model's answer failed the check twice; `problems` says why. Often a node type outside the allow list or a hard-coded address. Add what the model needs to **Extra Rules**. |
| Propose returns `retry: true` | The model or roleALPHA was away. The change comes back in the next run, up to five tries in all. |
| A template fails with `set Runner Workflow` | **Runner Workflow** on *Propose* is empty or names no workflow. |
| A Code node is refused with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | n8n leaves the environment open to Code nodes. Move what workflows read from `$env` into credentials, then set it to `true`. |
| `This draft changes Code nodes and was not approved as such` | The approval workflow does not set **Code Approved**. Take *Read Draft* and the check against `codeGoverningStep` from the example. |
| A step with a frequency never gets a workflow | **Scheduler Covers Frequency** expects a generic scheduler to start it. Switch it off if there is none. |
| `The draft changed after it was proposed or approved` | Somebody edited the draft, or the link carries another hash. Discard it; the next change proposes again. |
| `Workflow … changed after the draft was made` | The target was edited after the draft. Discard the draft and let the builder propose again. |
| Detect fails with `kein Modul für die KI freigegeben` | No module is released for AI in roleALPHA. Release it under *AI settings → data release*. |
| Detect reports `hasMore: true` | More changes waited than **Max Pages** × 500. The next run goes on from there. |
| Detect reports the same change twice across runs | `list_changes` delivers at least once, after a restore of the tenant also known changes again. Proposals for them usually come back `none`. |
| Webhook answers `401` | The `X-RA-Signature` does not match. Check the secret in **roleALPHA Webhook API**. |

## Licence

**MIT.** The terms are in [LICENSE](LICENSE). Use it, change it, build on it, commercially
too. roleALPHA itself is a separate product and not covered by this licence.

## Contributing

```bash
npm install
npm run build
npm test
```

| Command | Purpose |
|---|---|
| `npm run build` | Compile TypeScript to `dist` and copy the node icons |
| `npm test` | Compile the tests and run them with Node's test runner (`test/*.test.ts`) |
| `npm run lint` | `tsc --noEmit` |

The logic lives in `lib/` and is tested without n8n. The node files in `nodes/` only map
parameters to it. Keep it that way: a rule that decides who may act belongs in `lib/` with
a test.
