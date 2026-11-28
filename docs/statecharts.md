# Statecharts in the aide

A UX flow is a statechart: screens are states, user actions and system
events are events, and some states contain others (everything that can
happen "while the agent is working" lives inside one box). Bantay reads
the chart from plain aide entities, checks rules against it, can prove
those rules in Lean 4, and lays it out with ELK for the visualizer.

See `examples/chat-send` for a complete project.

## Writing a chart

```yaml
chart_chat_send:            # the chart; initial is its first state
  props: { initial: st_channel }

st_channel:                 # a compound state: it has children
  parent: chart_chat_send
  props: { initial: st_idle }
st_idle:
  parent: st_channel
  props: { screen: screen_channel, comp_composer: empty }

st_sent:
  parent: chart_chat_send
  props: { type: final }

tr_submit:
  parent: chart_chat_send
  props: { from: st_drafting, to: st_agent, event: SUBMIT, guard: has_text }
tr_submit_empty:            # no `to`: stays put
  parent: chart_chat_send
  props: { from: st_drafting, event: SUBMIT, guard: "!has_text" }
tr_delivered:
  parent: chart_chat_send
  props: { from: st_sending, to: st_sent, event: DELIVERED, effect: send }
tr_cancel:                  # on a compound state: applies to every state inside it
  parent: chart_chat_send
  props: { from: st_agent, to: st_channel, event: CANCEL }
```

Rules of the chart, as in SCXML where they overlap:

- A state with children is compound and needs `initial`. Entering it enters that child.
- The innermost transition for an event wins; ties go to the one written first.
- A guard is a name or `!name`. Effects are a comma list of names.
- Final states have no outgoing transitions.
- Parallel and history states are not supported yet.

Flat `st_`/`tr_` graphs without a `chart_` keep working as before.

## Scenarios

Write the events; Bantay works out the path.

```yaml
sc_send_approved:
  parent: cuj_send
  props:
    name: Approve and send
    events: TYPE, SUBMIT [has_text], DRAFT_READY, APPROVE, DELIVERED
```

`bantay check` fails if a scenario's events cannot play out, or if it also
has a `path` that disagrees. `bantay statechart scenarios` prints a set
of scenarios that together cover every transition.

## Rules

Put statechart invariants under `## Statechart` in invariants.md, and say
which rule in the matching `inv_` entity:

```yaml
inv_send_needs_approval:
  parent: invariants
  props:
    statement: A message is only sent after the person approves it
    category: statechart
    chart: chart_chat_send
    rule: precedence
    before: approve        # an event, an effect or a transition id
    after: send
    prover: lean           # optional
```

| rule | holds when |
|---|---|
| `all_reachable` | every state can be reached from the start |
| `no_dead_ends` | from every reachable state, a final state can still be reached |
| `every_transition_fires` | every transition can fire from some reachable state |
| `precedence` | `after` only happens once `before` has happened since the last `after` |

When a rule fails, the check prints the path that breaks it.

## Lean

With `prover: lean`, `bantay check` also writes a Lake project to
Bantay's cache (`~/.cache/bantay/lean/<hash of the project path>`, or
under `$XDG_CACHE_HOME` or `$BANTAY_CACHE_DIR`) and runs `lake build`
there. Nothing is written into your project, and anything in that
directory that Bantay did not generate is removed before the build. The
invariant passes only if Lean accepts the proof. If `lake` is not
installed the invariant fails; a requested proof never passes silently.

Bantay runs `lake` from an installed elan toolchain (the default one),
never through elan's `lake` proxy, which could download a toolchain. Set
`BANTAY_LAKE` to point at a specific `lake`.

How it works: TypeScript flattens the chart to its leaf states and
computes a certificate (a spanning tree, distances to a final state, or
an inductive invariant over a one-bit monitor for `precedence`). Lean
checks the certificate with `decide`, and `Bantay/Graph.lean` proves
once, for every chart, that a valid certificate implies the rule. No
Mathlib, no downloads.

What is trusted: the flattening of nested states into leaf edges is done
in TypeScript and covered by tests, not proved in Lean. The Lean theorems
are about the flattened graph.

## Layout

The visualizer lays charts out with ELK's layered algorithm when it
generates the HTML: cycles are broken, crossings reduced, edges routed
orthogonally, and compound states drawn as boxes around their children.
The HTML carries the coordinates, not the layout engine, so it stays a
single file. Dragging a card falls back to the visualizer's own edge
routing for that card's edges.
