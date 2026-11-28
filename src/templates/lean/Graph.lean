/-
  Bantay statechart proofs: the generic part.

  Bantay flattens each chart_ in the .aide into a finite graph whose nodes
  are leaf states (atomic and final) and whose edges are the moves a
  transition can make, one edge per guard outcome. This file defines what
  the rules mean on such a graph and proves, once, that a small certificate
  Bantay emits is enough to establish each rule. The per-chart files only
  supply data and certificates; every check on them runs in Lean's kernel
  via `decide`.

  Written by Bantay. Do not edit: regenerated on every `bantay check`.
-/
namespace Bantay

structure Edge (S T : Type) where
  src : S
  tr : T
  dst : S
deriving DecidableEq, Repr

section
variable {S T : Type}

/-- States reachable from `init` by following edges in `E`. -/
inductive Reachable (init : S) (E : List (Edge S T)) : S → Prop
  | init : Reachable init E init
  | step {e : Edge S T} : Reachable init E e.src → e ∈ E → Reachable init E e.dst

/-- From `s`, some path along `E` ends in a state where `final` holds. -/
inductive CanFinish (E : List (Edge S T)) (final : S → Bool) : S → Prop
  | done {s : S} : final s = true → CanFinish E final s
  | step {e : Edge S T} : e ∈ E → CanFinish E final e.dst → CanFinish E final e.src

/-- Monitor for "after only fires once before has fired since the last after".
    The flag is true when `before` has fired since the last `after`. -/
def precNext (isBefore isAfter : T → Bool) (e : Edge S T) (f : Bool) : Bool :=
  if isBefore e.tr then true else if isAfter e.tr then false else f

/-- Reachable (state, flag) pairs of the graph run alongside the monitor. -/
inductive PrecReach (init : S) (E : List (Edge S T)) (isBefore isAfter : T → Bool) : S → Bool → Prop
  | init : PrecReach init E isBefore isAfter init false
  | step {e : Edge S T} {f : Bool} :
      PrecReach init E isBefore isAfter e.src f → e ∈ E →
      PrecReach init E isBefore isAfter e.dst (precNext isBefore isAfter e f)

variable [DecidableEq S] [DecidableEq T]

/-! ### Certificates (all checked by `decide`) -/

/-- Every state in `inv` is `init` or has a predecessor edge from a state in `inv` of smaller rank. -/
def reachCert (all : List S) (init : S) (E : List (Edge S T)) (inv : S → Bool)
    (pred : S → Option (Edge S T)) (rank : S → Nat) : Bool :=
  all.all fun s => !inv s || decide (s = init) ||
    match pred s with
    | some e => decide (e ∈ E) && decide (e.dst = s) && inv e.src && decide (rank e.src < rank s)
    | none => false

/-- Every transition in `trs` has a witness edge in `E` that starts in `inv`. -/
def fireCert (trs : List T) (E : List (Edge S T)) (inv : S → Bool) (wit : T → Edge S T) : Bool :=
  trs.all fun t => decide (wit t ∈ E) && decide ((wit t).tr = t) && inv (wit t).src

/-- `inv` holds at `init` and is closed under every edge. -/
def invCert (init : S) (E : List (Edge S T)) (inv : S → Bool) : Bool :=
  inv init && E.all fun e => !inv e.src || inv e.dst

/-- Every state in `inv` is final or has an edge, staying in `inv`, to a state closer to a final one. -/
def finishCert (all : List S) (E : List (Edge S T)) (final : S → Bool) (inv : S → Bool)
    (succ : S → Option (Edge S T)) (dist : S → Nat) : Bool :=
  all.all fun s => !inv s || final s ||
    match succ s with
    | some e => decide (e ∈ E) && decide (e.src = s) && inv e.dst && decide (dist e.dst < dist s)
    | none => false

/-- `inv` holds at (init, false), is closed under monitored edges, and no edge
    marked `after` leaves a pair whose flag is false. -/
def precCert (init : S) (E : List (Edge S T)) (isBefore isAfter : T → Bool)
    (inv : S → Bool → Bool) : Bool :=
  inv init false && E.all fun e => [false, true].all fun f =>
    !inv e.src f || ((!isAfter e.tr || f) && inv e.dst (precNext isBefore isAfter e f))

/-! ### Soundness of the certificates -/

theorem reachable_of_cert (all : List S) (hall : ∀ s, s ∈ all)
    (init : S) (E : List (Edge S T)) (inv : S → Bool)
    (pred : S → Option (Edge S T)) (rank : S → Nat)
    (h : reachCert all init E inv pred rank = true) :
    ∀ s, inv s = true → Reachable init E s := by
  have key : ∀ n, ∀ s, rank s < n → inv s = true → Reachable init E s := by
    intro n
    induction n with
    | zero => intro s hs; exact absurd hs (Nat.not_lt_zero _)
    | succ n ih =>
      intro s hs hinv
      have hs' := List.all_eq_true.mp h s (hall s)
      by_cases hi : s = init
      · subst hi; exact .init
      · cases hp : pred s with
        | none => simp [hinv, hi, hp] at hs'
        | some e =>
          simp [hinv, hi, hp] at hs'
          obtain ⟨⟨⟨he, hd⟩, hsinv⟩, hr⟩ := hs'
          have hsrc := ih e.src (by omega) hsinv
          rw [← hd]
          exact .step hsrc he
  intro s hinv
  exact key (rank s + 1) s (Nat.lt_succ_self _) hinv

theorem all_reachable_of_cert (all : List S) (hall : ∀ s, s ∈ all)
    (init : S) (E : List (Edge S T)) (pred : S → Option (Edge S T)) (rank : S → Nat)
    (h : reachCert all init E (fun _ => true) pred rank = true) : ∀ s, Reachable init E s :=
  fun s => reachable_of_cert all hall init E (fun _ => true) pred rank h s rfl

theorem every_transition_fires_of_cert (all : List S) (hall : ∀ s, s ∈ all)
    (trs : List T) (htrs : ∀ t, t ∈ trs)
    (init : S) (E : List (Edge S T)) (inv : S → Bool)
    (pred : S → Option (Edge S T)) (rank : S → Nat) (wit : T → Edge S T)
    (hr : reachCert all init E inv pred rank = true) (hw : fireCert trs E inv wit = true) :
    ∀ t, ∃ e ∈ E, e.tr = t ∧ Reachable init E e.src := by
  intro t
  have ht := List.all_eq_true.mp hw t (htrs t)
  simp only [Bool.and_eq_true, decide_eq_true_eq] at ht
  obtain ⟨⟨hmem, htr⟩, hinv⟩ := ht
  exact ⟨wit t, hmem, htr, reachable_of_cert all hall init E inv pred rank hr _ hinv⟩

omit [DecidableEq S] [DecidableEq T] in
theorem inv_of_cert (init : S) (E : List (Edge S T)) (inv : S → Bool)
    (h : invCert init E inv = true) : ∀ s, Reachable init E s → inv s = true := by
  simp only [invCert, Bool.and_eq_true, List.all_eq_true] at h
  obtain ⟨h0, hE⟩ := h
  intro s hr
  induction hr with
  | init => exact h0
  | step _ he ih =>
    have := hE _ he
    simp [ih] at this
    exact this

theorem can_finish_of_cert (all : List S) (hall : ∀ s, s ∈ all)
    (E : List (Edge S T)) (final : S → Bool) (inv : S → Bool)
    (succ : S → Option (Edge S T)) (dist : S → Nat)
    (h : finishCert all E final inv succ dist = true) :
    ∀ s, inv s = true → CanFinish E final s := by
  have key : ∀ n, ∀ s, dist s < n → inv s = true → CanFinish E final s := by
    intro n
    induction n with
    | zero => intro s hs; exact absurd hs (Nat.not_lt_zero _)
    | succ n ih =>
      intro s hs hinv
      have hs' := List.all_eq_true.mp h s (hall s)
      cases hf : final s with
      | true => exact .done hf
      | false =>
        cases hp : succ s with
        | none => simp [hinv, hf, hp] at hs'
        | some e =>
          simp [hinv, hf, hp] at hs'
          obtain ⟨⟨⟨he, hsrc⟩, hdinv⟩, hd⟩ := hs'
          have hnext := ih e.dst (by omega) hdinv
          rw [← hsrc]
          exact .step he hnext
  intro s hinv
  exact key (dist s + 1) s (Nat.lt_succ_self _) hinv

theorem no_dead_ends_of_cert (all : List S) (hall : ∀ s, s ∈ all)
    (init : S) (E : List (Edge S T)) (final : S → Bool) (inv : S → Bool)
    (succ : S → Option (Edge S T)) (dist : S → Nat)
    (hi : invCert init E inv = true) (hf : finishCert all E final inv succ dist = true) :
    ∀ s, Reachable init E s → CanFinish E final s := by
  intro s hr
  exact can_finish_of_cert all hall E final inv succ dist hf s (inv_of_cert init E inv hi s hr)

omit [DecidableEq S] [DecidableEq T] in
theorem precedence_of_cert (init : S) (E : List (Edge S T)) (isBefore isAfter : T → Bool)
    (inv : S → Bool → Bool) (h : precCert init E isBefore isAfter inv = true) :
    ∀ s f, PrecReach init E isBefore isAfter s f →
      ∀ e ∈ E, e.src = s → isAfter e.tr = true → f = true := by
  simp only [precCert, Bool.and_eq_true, List.all_eq_true] at h
  obtain ⟨h0, hE⟩ := h
  have hinv : ∀ s f, PrecReach init E isBefore isAfter s f → inv s f = true := by
    intro s f hr
    induction hr with
    | init => exact h0
    | @step e f _ he ih =>
      have := hE e he f (by cases f <;> simp)
      simp [ih] at this
      exact this.2
  intro s f hr e he hsrc ha
  have hs := hinv s f hr
  have := hE e he f (by cases f <;> simp)
  subst hsrc
  simp [hs, ha] at this
  exact this.1

end
end Bantay
