/-
Charter.lean — L0 verified kernel: the governance spec as proved theorems.

This file is the tiny trusted base for Cortex's action governance.
It mirrors, in dependent type theory, the contract implemented in
TypeScript at src/lib/cortex-math/effects.ts (FORBIDDEN_AUTO) and
src/lib/cortex-agent/autonomy-ladder.ts (NEVER_AUTO classes).

Verification: `lean lean/Charter.lean` must elaborate with zero errors
and zero `sorry`. scripts/verify-lean-kernel.mjs runs exactly that and
records the result to .cortex-runtime/lean-kernel.json, which the
math layer surfaces in self-state as math.kernel.

Scope honesty: this certifies the SPEC is well-formed and the safety
invariants hold by construction. Proof-carrying dispatch (every runtime
action emitting a certificate checked against this spec) is WISH-036.
-/

/-- The effect alphabet: every action Cortex can take is typed by the
    effects it requires. Mirrors Effect in effects.ts. -/
inductive Effect where
  | effRead
  | effWriteFile
  | effExec
  | effComms
  | effSpend
  | effDelete
  | effExternal
  deriving DecidableEq, Repr

namespace Effect

/-- Effects that may NEVER appear in an auto-approved proposal.
    Mirrors FORBIDDEN_AUTO in src/lib/cortex-math/effects.ts and the
    NEVER_AUTO classes in autonomy-ladder.ts (comms/spend/delete/
    external-post/send-email class). -/
def forbidden (e : Effect) : Prop :=
  e = effComms ∨ e = effSpend ∨ e = effDelete ∨ e = effExternal

def permitted (e : Effect) : Prop := ¬ forbidden e

/-- Kernel spec of auto-approval: a proposal may auto-execute only if
    every effect it requires is permitted. This is the theorem-shaped
    version of the runtime's forbiddenEffects check. -/
def autoApprove (es : List Effect) : Prop := ∀ e ∈ es, permitted e

/-- Soundness: an auto-approved proposal contains no forbidden effect. -/
theorem autoApprove_sound {es : List Effect} (h : autoApprove es) :
    ∀ e ∈ es, ¬ forbidden e := h

/-- Any member of an auto-approved effect list is permitted. -/
theorem permitted_of_mem {es : List Effect} {e : Effect}
    (h : autoApprove es) (he : e ∈ es) : permitted e := h e he

/-- A forbidden effect can never be permitted — the floor is absolute,
    not thresholded. -/
theorem forbidden_blocks_permit {e : Effect} (h : forbidden e) :
    ¬ permitted e := by
  intro hp; exact hp h

/-- The empty effect list is trivially auto-approvable (pure reads of
    already-public state carry no forbidden effect). -/
theorem autoApprove_nil : autoApprove [] := by
  intro e he; simp at he

/-- Auto-approval is closed under cons: adding a permitted effect to an
    auto-approved list preserves auto-approval. -/
theorem autoApprove_cons {e : Effect} {es : List Effect}
    (he : permitted e) (h : autoApprove es) : autoApprove (e :: es) := by
  intro x hx
  simp at hx
  rcases hx with rfl | hx
  · exact he
  · exact h x hx

/-- Conversely, cons-closure is tight: if a forbidden effect heads the
    list, auto-approval fails immediately. -/
theorem autoApprove_cons_forbidden {e : Effect} {es : List Effect}
    (he : forbidden e) : ¬ autoApprove (e :: es) := by
  intro h
  exact (h e (by simp)) he

end Effect

/-- Blast-radius lanes: contained < reversible < hard.
    Mirrors blastLane() tiers in the runtime. -/
inductive Lane | contained | reversible | hard
  deriving DecidableEq, Repr

namespace Lane

/-- Lane dominance: a ≥ b means actions at lane a subsume the blast
    radius of lane b. -/
def ge (a b : Lane) : Prop :=
  (a = contained ∧ b = contained) ∨
  (a = reversible ∧ (b = reversible ∨ b = contained)) ∨
  (a = hard ∧ (b = hard ∨ b = reversible ∨ b = contained))

theorem ge_refl (l : Lane) : ge l l := by
  cases l <;> simp [ge]

theorem ge_trans {a b c : Lane} (hab : ge a b) (hbc : ge b c) :
    ge a c := by
  cases a <;> cases b <;> cases c <;> simp_all [ge]

/-- The lane order is antisymmetric — no two distinct lanes dominate
    each other, so the lattice is a total order, not a preorder. -/
theorem ge_antisymm {a b : Lane} (hab : ge a b) (hba : ge b a) :
    a = b := by
  cases a <;> cases b <;> simp_all [ge]

end Lane
