# Changelog

## Unreleased

Changes since 0.4.0.

### Added

- **Statecharts in the aide.** A `chart_` entity with `st_` states and `tr_`
  transitions describes a UX flow, with compound states, guards, effects and
  final states. Scenarios list events and Bantay works out the path. Flat
  `st_`/`tr_` graphs without a chart keep working. See `docs/statecharts.md`
  and `examples/chat-send`.
- **`bantay statechart`.** `validate` checks charts and scenario events,
  `scenarios` prints covering scenarios, and `lean` writes and builds Lean
  proofs, and `xstate` exports a chart for XState.
- **Lean proofs.** Invariants with `prover: lean` are proved in Lean 4 during
  `bantay check`. The Lean project is built in Bantay's cache
  (`$BANTAY_CACHE_DIR`, else `$XDG_CACHE_HOME/bantay`, else `~/.cache/bantay`),
  never in the project. Bantay uses an installed toolchain's own `lake`, or
  `$BANTAY_LAKE`, and never elan's proxy, so a check never downloads a
  toolchain. Without Lean these invariants fail, so a requested proof never
  passes silently.
- **Lean in generated CI.** When the aide uses `prover: lean`, `bantay ci`
  adds a cached Lean install (pinned elan and toolchain) to the GitHub Actions
  workflow, and a Lean section to the generic instructions.
- **ELK layout in the visualizer.** Charts are laid out with ELK, compound
  states are drawn as groups, and edges are rerouted when a card is dragged.
- **`bantay reverse` reads data models.** It finds Pydantic, TypeScript,
  Prisma and Drizzle models and API response types, and its prompt asks for
  `de_` data entities and `creates=`/`updates=` on transitions.
- **Walkthrough wiring.** Screen navigation components render their wireframe
  and state variant, and the walkthrough binds a transition's trigger to the
  matching component.

### Changed

- The aide primitive now comes from the `@bantay/aide` package instead of
  being embedded in the CLI.
- New runtime dependency: `elkjs`, pinned to 0.12.2.
- `bantay check --diff` treats changes to `.aide` files as statechart changes.
- `visualize --output` uses an absolute path as given and creates missing
  parent directories. Before, an absolute path was joined onto the project
  path.

### Removed

- **GitLab CI generation.** `bantay ci --gitlab` now prints a notice to stderr
  and the generic instructions, which can be copied into `.gitlab-ci.yml`.
