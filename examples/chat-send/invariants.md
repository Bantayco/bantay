# Invariants

Rules this project must never break. Generated from bantay.aide.

## Statechart

- [ ] **inv_send_needs_approval**: A message is only sent after the person approves it
  - Threat: The agent sends a message the person never saw
- [ ] **inv_chat_all_reachable**: Every state of the send flow can be reached
  - Threat: A screen is designed and built that no one can get to
- [ ] **inv_chat_no_dead_ends**: The person can always finish, by sending or declining
  - Threat: The person gets stuck on a screen with no way forward
- [ ] **inv_chat_transitions_fire**: Every transition in the send flow can actually happen
  - Threat: A button is drawn that can never do anything
