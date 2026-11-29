# Invariants

Rules this project must never break. Generated from personal-agent.aide.

## Statechart

- [ ] **inv_outbound_needs_your_yes**: Nothing is sent, bought, booked or posted without your signed yes, and each yes covers one action
  - Threat: The agent acts in your real accounts on its own, or reuses one approval for a second action
- [ ] **inv_jev_before_your_yes**: Jev has allowed every action before you're asked to approve it, including an edited one
  - Threat: You approve an action that isn't one of the agent's sanctioned decisions
- [ ] **inv_reads_through_jev**: Every read runs only after Jev has allowed it
  - Threat: A tool call skips the decision layer because it looked harmless
- [ ] **inv_task_can_always_end**: Every task can always end, by finishing or by you cancelling it
  - Threat: A task gets stuck with no way to finish or stop it
- [ ] **inv_task_all_reachable**: Every state of a task can be reached
  - Threat: A status is designed that no task can ever be in
- [ ] **inv_task_transitions_fire**: Every transition of a task can actually happen
  - Threat: A button or event is drawn that can never do anything
- [ ] **inv_one_checkin_per_heartbeat**: At most one check-in is posted per heartbeat
  - Threat: The agent posts again and again, or posts at night
- [ ] **inv_big_model_after_router**: A heartbeat's check-in comes only after the router woke the big model
  - Threat: Every heartbeat runs the big model and the mini stays busy
- [ ] **inv_checkin_all_reachable**: Every check-in state can be reached
  - Threat: Quiet hours or the brief are drawn but never happen
- [ ] **inv_checkin_transitions_fire**: Every check-in transition can actually happen
  - Threat: A check-in path is drawn that can never run
- [ ] **inv_schedule_can_always_stop**: Every reminder, routine or watch can always be stopped
  - Threat: A routine keeps running after you want it gone
- [ ] **inv_schedule_transitions_fire**: Every schedule transition can actually happen
  - Threat: A watch can never stop, or a reminder can never finish
- [ ] **inv_memory_can_always_forget**: Any memory entry can always be forgotten
  - Threat: Something you told it to forget comes back
- [ ] **inv_memory_transitions_fire**: Every memory transition can actually happen
  - Threat: The nightly pass or an edit is drawn but can't run
