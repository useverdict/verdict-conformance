import VerdictSpec.Invariant
import VerdictSpec.Script
import VerdictSpec.Core
import VerdictSpec.Mapping

namespace VerdictSpec

@[simp] theorem mem_unique [BEq α] [LawfulBEq α] (x : α) (xs : List α) :
    x ∈ unique xs ↔ x ∈ xs := by
  induction xs with
  | nil => simp [unique]
  | cons a rest ih =>
    unfold unique
    split
    · rename_i h
      have ha : a ∈ rest := List.contains_iff.mp h
      simp only [ih, List.mem_cons]
      exact ⟨Or.inr, fun h => h.elim (fun e => e ▸ ha) id⟩
    · simp [ih]

theorem unique_nodup [BEq α] [LawfulBEq α] (xs : List α) : (unique xs).Nodup := by
  induction xs with
  | nil => simp [unique]
  | cons a rest ih =>
    unfold unique
    split
    · exact ih
    · rename_i h
      simp only [List.nodup_cons, mem_unique]
      exact ⟨fun hm => h (List.contains_iff.mpr hm), ih⟩

theorem enabled_iff (lower known : List Fact) (rule : GroundRule) :
    enabled lower known rule = true ↔
      (∀ p ∈ rule.positive, ∃ f ∈ known, p.matches f = true) ∧
      (∀ p ∈ rule.negative, ∀ f ∈ lower, p.matches f = false) := by
  simp only [enabled, Bool.and_eq_true, List.all_eq_true, present, Bool.not_eq_true]
  constructor
  · intro ⟨pos, neg⟩
    refine ⟨fun p hp => List.any_eq_true.mp (pos p hp), ?_⟩
    intro p hp f hf
    cases he : p.matches f with
    | false => rfl
    | true =>
      have ht := List.any_eq_true.mpr ⟨f, hf, he⟩
      have hn := neg p hp
      rw [ht] at hn
      contradiction
  · intro ⟨pos, neg⟩
    refine ⟨fun p hp => List.any_eq_true.mpr (pos p hp), ?_⟩
    intro p hp
    cases he : lower.any p.matches with
    | false => rfl
    | true =>
      obtain ⟨f, hf, hm⟩ := List.any_eq_true.mp he
      rw [neg p hp f hf] at hm
      contradiction

theorem enabledHead_iff (lower known : List Fact) (rules : List GroundRule) (f : Fact) :
    enabledHead lower known rules f = true ↔
      ∃ r ∈ rules, r.head = f ∧ enabled lower known r = true := by
  simp only [enabledHead, List.any_eq_true, Bool.and_eq_true, beq_iff_eq]

theorem enabled_monotone {lower a b : List Fact} {r : GroundRule}
    (h : ∀ f ∈ a, f ∈ b) (hr : enabled lower a r = true) :
    enabled lower b r = true := by
  obtain ⟨pos, neg⟩ := (enabled_iff lower a r).mp hr
  apply (enabled_iff lower b r).mpr
  exact ⟨fun p hp => by
    obtain ⟨f, hf, hm⟩ := pos p hp
    exact ⟨f, h f hf, hm⟩, neg⟩

theorem step_decreases {remaining : List Fact} {f : Fact}
    (h : remaining.find? p = some f) :
    (remaining.filter (· != f)).length < remaining.length := by
  exact List.length_filter_lt_length_iff_exists.mpr
    ⟨f, List.mem_of_find?_eq_some h, by simp⟩

theorem saturate_sound (lower : List Fact) (rules : List GroundRule)
    (fuel : Nat) (known pending : List Fact)
    (h : ∀ f ∈ known, Derives (· ∈ lower) rules f) :
    ∀ f ∈ saturate lower rules fuel known pending, Derives (· ∈ lower) rules f := by
  induction fuel generalizing known pending with
  | zero => exact h
  | succ fuel ih =>
    rw [saturate]
    split
    · exact h
    · rename_i f hf
      apply ih
      intro g hg
      rcases List.mem_cons.mp hg with e | hg
      · subst g
        obtain ⟨r, hr, he, hen⟩ := (enabledHead_iff lower known rules f).mp (List.find?_some hf)
        obtain ⟨pos, neg⟩ := (enabled_iff lower known r).mp hen
        let witness := fun p : Pattern => (known.find? p.matches).getD default
        have hw : ∀ p ∈ r.positive, witness p ∈ known ∧ p.matches (witness p) = true := by
          intro p hp
          obtain ⟨v, hv, hm⟩ := pos p hp
          have hn : known.find? p.matches ≠ none := by
            intro hn
            exact (List.find?_eq_none.mp hn v hv) hm
          cases heq : known.find? p.matches with
          | none => contradiction
          | some a =>
            exact ⟨by simpa [witness, heq] using List.mem_of_find?_eq_some heq,
                   by simpa [witness, heq] using List.find?_some heq⟩
        rw [← he]
        exact .rule r hr witness (fun p hp => (hw p hp).2)
          (fun p hp => h _ (hw p hp).1) neg
      · exact h g hg

theorem saturate_extends (lower : List Fact) (rules : List GroundRule)
    (fuel : Nat) (known pending : List Fact) :
    ∀ f ∈ known, f ∈ saturate lower rules fuel known pending := by
  induction fuel generalizing known pending with
  | zero => simp [saturate]
  | succ fuel ih =>
    rw [saturate]
    split
    · exact fun _ h => h
    · exact fun f h => ih _ _ f (List.mem_cons_of_mem _ h)

theorem saturate_closed (lower : List Fact) (rules : List GroundRule)
    (fuel : Nat) (known pending : List Fact)
    (bound : pending.length ≤ fuel)
    (cover : ∀ r ∈ rules, r.head ∈ known ∨ r.head ∈ pending) :
    ∀ r ∈ rules, enabled lower (saturate lower rules fuel known pending) r = true →
      r.head ∈ saturate lower rules fuel known pending := by
  induction fuel generalizing known pending with
  | zero =>
    have hp : pending = [] := List.length_eq_zero.mp (Nat.eq_zero_of_le_zero bound)
    intro r hr _
    simpa [hp, saturate] using cover r hr
  | succ fuel ih =>
    rw [saturate]
    split
    · rename_i hn
      intro r hr he
      rcases cover r hr with hk | hp
      · exact hk
      · have hh := (enabledHead_iff lower known rules r.head).mpr ⟨r, hr, rfl, he⟩
        exact False.elim ((List.find?_eq_none.mp hn r.head hp) hh)
    · rename_i f hf
      apply ih
      · have hd := step_decreases hf
        omega
      · intro r hr
        rcases cover r hr with hk | hp
        · exact Or.inl (List.mem_cons_of_mem _ hk)
        · by_cases he : r.head = f
          · exact Or.inl (List.mem_cons.mpr (Or.inl he))
          · exact Or.inr (List.mem_filter.mpr ⟨hp, by simpa using he⟩)

private theorem possibleRules_correct (lower : List Fact) (rules : List GroundRule) (f : Fact) :
    Derives (· ∈ lower) (possibleRules lower rules) f ↔ Derives (· ∈ lower) rules f := by
  constructor
  · intro h
    induction h with
    | base fact h => exact .base fact h
    | rule r hr witness hm _ neg ih =>
      exact .rule r (List.mem_filter.mp hr).1 witness hm ih neg
  · intro h
    induction h with
    | base fact h => exact .base fact h
    | rule r hr witness hm premises neg ih =>
      apply Derives.rule r _ witness hm ih neg
      apply List.mem_filter.mpr
      refine ⟨hr, List.all_eq_true.mpr ?_⟩
      intro p hp
      simp only [Bool.or_eq_true]
      have source : ∀ fact, Derives (· ∈ lower) rules fact →
          fact ∈ lower ∨ fact.predicate ∈ (rules.map fun s => s.head.predicate) := by
        intro fact derived
        cases derived with
        | base _ h => exact Or.inl h
        | rule s hs => exact Or.inr (List.mem_map_of_mem _ hs)
      rcases source _ (premises p hp) with h | h
      · exact Or.inr (List.any_eq_true.mpr ⟨witness p, h, hm p hp⟩)
      · apply Or.inl
        have he := hm p hp
        simp [Pattern.matches] at he
        simp [he.1, h]

theorem evalStratum_correct (lower : List Fact) (original : List GroundRule) (f : Fact) :
    f ∈ evalStratum lower original ↔ Derives (· ∈ lower) original f := by
  let rules := possibleRules lower original
  rw [← possibleRules_correct lower original f]
  let pending := (headUniverse rules).filter (fun f => !lower.contains f)
  have cover : ∀ r ∈ rules, r.head ∈ lower ∨ r.head ∈ pending := by
    intro r hr
    by_cases hl : r.head ∈ lower
    · exact Or.inl hl
    · apply Or.inr
      simp [pending, headUniverse, hl, List.mem_map_of_mem _ hr]
  have closed := saturate_closed lower rules pending.length lower pending (Nat.le_refl _) cover
  have extension := saturate_extends lower rules pending.length lower pending
  constructor
  · exact saturate_sound lower rules pending.length lower pending (fun f h => .base f h) f
  · intro hd
    induction hd with
    | base fact h => exact extension fact h
    | rule r hr witness hm _ neg ih =>
      apply closed r hr
      exact (enabled_iff _ _ _).mpr ⟨fun p hp => ⟨witness p, ih p hp, hm p hp⟩, neg⟩

theorem derives_congr {a b : Fact → Prop} {rs ss : List GroundRule}
    (facts : ∀ f, a f ↔ b f) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) (f : Fact) :
    Derives a rs f ↔ Derives b ss f := by
  have forward : ∀ (a b : Fact → Prop) (rs ss : List GroundRule),
      (∀ f, a f → b f) → (∀ f, b f → a f) →
      (∀ r ∈ rs, r ∈ ss) → ∀ f, Derives a rs f → Derives b ss f := by
    intro a b rs ss ab ba rr f h
    induction h with
    | base f h => exact .base f (ab f h)
    | rule r hr witness hm _ neg ih =>
      exact .rule r (rr r hr) witness hm ih (fun p hp g hg => neg p hp g (ba g hg))
  exact ⟨forward a b rs ss (fun f => (facts f).mp) (fun f => (facts f).mpr)
    (fun r => (rules r).mp) f,
    forward b a ss rs (fun f => (facts f).mpr) (fun f => (facts f).mp)
    (fun r => (rules r).mpr) f⟩

theorem evalGround_correct (strata : Strata) (facts : List Fact) (base : Fact → Prop)
    (hbase : ∀ f, f ∈ facts ↔ base f) (f : Fact) :
    f ∈ evalGround strata facts ↔ ProgramDerives strata base f := by
  induction strata generalizing facts base with
  | nil => exact hbase f
  | cons rules rest ih =>
    apply ih
    intro g
    exact (evalStratum_correct facts rules g).trans
      (derives_congr hbase (fun _ => Iff.rfl) g)

theorem evalCore_correct (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (strata : Strata) (h : elaborate rules facts globals = .ok strata) (f : Fact) :
    (∃ result, evalCore rules facts globals = .ok result ∧ f ∈ result) ↔
      ProgramDerives strata (· ∈ facts) f := by
  change (∃ result, (elaborate rules facts globals).map (fun s => evalGround s (unique facts)) = .ok result ∧ f ∈ result) ↔ _
  rw [h]
  simp [Except.map, evalGround_correct strata (unique facts) (· ∈ facts) (fun g => mem_unique g facts)]

theorem default_deny (facts : List Fact) (actor resource : GroundValue) (action : String)
    (h : evalAuthorize facts actor action resource = true) :
    Fact.mk "allow" [actor, .string action, resource] ∈ facts := by
  simpa [evalAuthorize] using (Bool.and_eq_true_iff.mp h).1

theorem no_allow_denies (facts : List Fact) (actor resource : GroundValue) (action : String)
    (h : Fact.mk "allow" [actor, .string action, resource] ∉ facts) :
    evalAuthorize facts actor action resource = false := by
  simp [evalAuthorize, h]

theorem deny_dominance (facts : List Fact) (actor resource : GroundValue) (action : String)
    (h : Fact.mk "deny" [actor, .string action, resource] ∈ facts) :
    evalAuthorize facts actor action resource = false := by
  simp [evalAuthorize, h]

theorem stratum_invariance (a b : List Fact) (rs ss : List GroundRule)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) (f : Fact) :
    f ∈ evalStratum a rs ↔ f ∈ evalStratum b ss :=
  (evalStratum_correct a rs f).trans ((derives_congr facts rules f).trans
    (evalStratum_correct b ss f).symm)

theorem authorize_invariance (a b : List Fact) (h : ∀ f, f ∈ a ↔ f ∈ b)
    (actor resource : GroundValue) (action : String) :
    evalAuthorize a actor action resource = evalAuthorize b actor action resource := by
  have eqContains (f : Fact) : a.contains f = b.contains f := by
    apply Bool.eq_iff_iff.mpr
    exact (List.contains_iff.trans ((h f).trans List.contains_iff.symm))
  simp only [evalAuthorize, eqContains]

theorem projectTables_nodup (entities : List String) (mappings : List TableMappingDecl)
    (tables : List PhysicalTable) (context : List Fact) :
    (projectTables entities mappings tables context).Nodup :=
  unique_nodup _

theorem projectTables_origin (entities : List String) (mappings : List TableMappingDecl)
    (tables : List PhysicalTable) (context : List Fact) (f : Fact) :
    f ∈ projectTables entities mappings tables context ↔
      (∃ mapping ∈ mappings, ∃ table ∈ tables, table.tableName = mapping.tableName ∧
        ∃ row ∈ table.rows, projectRow entities mapping row = some f) ∨ f ∈ context := by
  simp [projectTables, mappedFacts, List.mem_flatMap, List.mem_filterMap]


theorem projectRow_total (entities : List String) (mapping : TableMappingDecl)
    (row : Row) (f : Fact) (h : projectRow entities mapping row = some f) :
    mapping.whereClause.elim true (evalWhere row) = true ∧
    (∀ column ∈ mapping.columns, ∃ v, cell row column.column = some v) ∧
    f.predicate = mapping.predicate := by
  have extraction (columns : List MappingColumn) (terms : List GroundValue)
      (h : columns.mapM (fun c => (cell row c.column).map (coerce entities c.termType)) =
        some terms) :
      ∀ c ∈ columns, ∃ v, cell row c.column = some v := by
    induction columns generalizing terms with
    | nil => simp
    | cons c rest ih =>
      rw [List.mapM_cons] at h
      cases hc : cell row c.column with
      | none => simp [hc] at h
      | some v =>
        cases ht : rest.mapM (fun c => (cell row c.column).map (coerce entities c.termType)) with
        | none => simp [hc, ht] at h
        | some vs =>
          intro column hm
          rcases List.mem_cons.mp hm with e | hm
          · subst column
            exact ⟨v, hc⟩
          · exact ih vs ht column hm
  unfold projectRow at h
  split at h
  · contradiction
  · rename_i hw
    have hp : mapping.whereClause.elim true (evalWhere row) = true := by
      cases he : mapping.whereClause.elim true (evalWhere row) <;> simp_all
    cases ht : mapping.columns.mapM
        (fun c => (cell row c.column).map (coerce entities c.termType)) with
    | none => simp [ht] at h
    | some terms =>
      simp [ht] at h
      subst f
      exact ⟨hp, extraction _ _ ht, rfl⟩

theorem projectTables_invariance (entities : List String) (mappings : List TableMappingDecl)
    (a b : List PhysicalTable) (c d : List Fact)
    (rows : ∀ tableName row,
      (∃ t ∈ a, t.tableName = tableName ∧ row ∈ t.rows) ↔
      (∃ t ∈ b, t.tableName = tableName ∧ row ∈ t.rows))
    (context : ∀ f, f ∈ c ↔ f ∈ d) (f : Fact) :
    f ∈ projectTables entities mappings a c ↔ f ∈ projectTables entities mappings b d := by
  rw [projectTables_origin, projectTables_origin]
  have mapped (a b : List PhysicalTable)
      (rows : ∀ tableName row,
        (∃ t ∈ a, t.tableName = tableName ∧ row ∈ t.rows) →
        (∃ t ∈ b, t.tableName = tableName ∧ row ∈ t.rows)) :
      (∃ m ∈ mappings, ∃ t ∈ a, t.tableName = m.tableName ∧
        ∃ row ∈ t.rows, projectRow entities m row = some f) →
      (∃ m ∈ mappings, ∃ t ∈ b, t.tableName = m.tableName ∧
        ∃ row ∈ t.rows, projectRow entities m row = some f) := by
    rintro ⟨m, hm, t, ht, name, row, hr, hf⟩
    obtain ⟨u, hu, un, ur⟩ := rows m.tableName row ⟨t, ht, name, hr⟩
    exact ⟨m, hm, u, hu, un, row, ur, hf⟩
  exact or_congr ⟨mapped a b (fun n r => (rows n r).mp),
    mapped b a (fun n r => (rows n r).mpr)⟩ (context f)

inductive SameStrata : Strata → Strata → Prop where
  | nil : SameStrata [] []
  | cons {rs ss a b} :
      (∀ r : GroundRule, r ∈ rs ↔ r ∈ ss) → SameStrata a b → SameStrata (rs :: a) (ss :: b)

theorem evalGround_invariance (a b : Strata) (facts other : List Fact)
    (sameStrata : SameStrata a b)
    (sameFacts : ∀ f, f ∈ facts ↔ f ∈ other) (f : Fact) :
    f ∈ evalGround a facts ↔ f ∈ evalGround b other := by
  induction sameStrata generalizing facts other with
  | nil => exact sameFacts f
  | cons hs _ ih =>
    exact ih _ _ (stratum_invariance facts other _ _ sameFacts hs)


theorem assignments_invariance (a b : List GroundValue) (vars : List (String × String))
    (same : ∀ v, v ∈ a ↔ v ∈ b) (binding : VariableBindings) :
    binding ∈ assignments a vars ↔ binding ∈ assignments b vars := by
  induction vars generalizing binding with
  | nil => rfl
  | cons v vs ih =>
    rcases v with ⟨name, typeName⟩
    simp only [assignments, List.mem_flatMap, List.mem_filter, List.mem_map, same, ih]

theorem groundRule_invariance (a b : List GroundValue) (globals : Bindings) (rule : RuleAst)
    (same : ∀ v, v ∈ a ↔ v ∈ b) (r : GroundRule) :
    r ∈ groundRule a globals rule ↔ r ∈ groundRule b globals rule := by
  simp only [groundRule, List.mem_flatMap, List.mem_filterMap, assignments_invariance a b _ same]

theorem activeDomain_invariance (rs ss : List RuleAst) (a b : List Fact) (globals : Bindings)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) (v : GroundValue) :
    v ∈ activeDomain rs a globals ↔ v ∈ activeDomain ss b globals := by
  simp only [activeDomain, mem_unique, List.mem_append, List.mem_flatMap, facts, rules]

theorem grounded_invariance (rs ss : List RuleAst) (a b : List Fact) (globals : Bindings)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) (r : GroundRule) :
    r ∈ rs.flatMap (groundRule (activeDomain rs a globals) globals) ↔
      r ∈ ss.flatMap (groundRule (activeDomain ss b globals) globals) := by
  simp only [List.mem_flatMap, rules,
    groundRule_invariance _ _ globals _ (activeDomain_invariance rs ss a b globals facts rules)]

private theorem erase_length_succ [BEq α] [LawfulBEq α] [DecidableEq α] (a : α) (xs : List α)
    (h : a ∈ xs) : (xs.erase a).length + 1 = xs.length := by
  induction xs with
  | nil => simp at h
  | cons x rest ih =>
    by_cases e : x = a
    · subst x
      simp
    · have hr : a ∈ rest := (List.mem_cons.mp h).resolve_left (Ne.symm e)
      rw [List.erase_cons_tail (fun he => e (eq_of_beq he))]
      simp only [List.length_cons]
      have hi := ih hr
      omega

private theorem erase_mem_nodup [BEq α] [LawfulBEq α] [DecidableEq α] (a x : α) (xs : List α)
    (h : xs.Nodup) : x ∈ xs.erase a ↔ x ≠ a ∧ x ∈ xs := by
  induction xs with
  | nil => simp
  | cons b rest ih =>
    obtain ⟨hn, hd⟩ := List.nodup_cons.mp h
    by_cases e : b = a
    · subst b
      rw [List.erase_cons_head]
      simp only [List.mem_cons]
      exact ⟨fun hx => ⟨fun e => hn (e ▸ hx), Or.inr hx⟩,
        fun ⟨hne, hx⟩ => hx.resolve_left hne⟩
    · rw [List.erase_cons_tail (fun he => e (eq_of_beq he))]
      simp only [List.mem_cons, ih hd]
      constructor
      · rintro (e' | ⟨hne, hm⟩)
        · exact ⟨fun h => e (e'.symm.trans h), Or.inl e'⟩
        · exact ⟨hne, Or.inr hm⟩
      · rintro ⟨hne, e' | hm⟩
        · exact Or.inl e'
        · exact Or.inr ⟨hne, hm⟩

private theorem nodup_length_eq [BEq α] [LawfulBEq α] [DecidableEq α] (a b : List α)
    (ha : a.Nodup) (hb : b.Nodup) (same : ∀ x, x ∈ a ↔ x ∈ b) :
    a.length = b.length := by
  induction a generalizing b with
  | nil =>
    cases b with
    | nil => rfl
    | cons x xs => have h := (same x).mpr (List.mem_cons_self ..); simp at h
  | cons x xs ih =>
    have hx : x ∈ b := (same x).mp (List.mem_cons_self ..)
    have he : ∀ y, y ∈ xs ↔ y ∈ b.erase x := by
      intro y
      rw [erase_mem_nodup x y b hb, ← same y, List.mem_cons]
      obtain ⟨hn, _⟩ := List.nodup_cons.mp ha
      constructor
      · intro hy
        exact ⟨fun e => hn (e ▸ hy), Or.inr hy⟩
      · rintro ⟨hne, hy | hy⟩
        · contradiction
        · exact hy
    have hl := ih (b.erase x) (List.nodup_cons.mp ha).2 (hb.erase x) he
    have hlen := erase_length_succ x b hx
    simp only [List.length_cons]
    omega

private theorem foldMax_le (xs : List Nat) (init bound : Nat) :
    xs.foldl max init ≤ bound ↔ init ≤ bound ∧ ∀ n ∈ xs, n ≤ bound := by
  induction xs generalizing init with
  | nil => simp
  | cons x xs ih =>
    rw [List.foldl_cons, ih, Nat.max_le]
    simp only [List.mem_cons, forall_eq_or_imp]
    exact ⟨fun ⟨⟨a, b⟩, c⟩ => ⟨a, b, c⟩, fun ⟨a, b, c⟩ => ⟨⟨a, b⟩, c⟩⟩

private theorem foldMax_congr (xs ys : List Nat) (init : Nat)
    (same : ∀ n, n ∈ xs ↔ n ∈ ys) :
    xs.foldl max init = ys.foldl max init := by
  apply Nat.le_antisymm
  · have h := (foldMax_le ys init _).mp (Nat.le_refl (ys.foldl max init))
    exact (foldMax_le xs init _).mpr ⟨h.1, fun n hn => h.2 n ((same n).mp hn)⟩
  · have h := (foldMax_le xs init _).mp (Nat.le_refl (xs.foldl max init))
    exact (foldMax_le ys init _).mpr ⟨h.1, fun n hn => h.2 n ((same n).mpr hn)⟩

private theorem rankOf_map (predicates : List String) (f : String → Nat) (p : String) :
    rankOf (predicates.map fun s => (s, f s)) p =
      if p ∈ predicates then f p else 0 := by
  induction predicates with
  | nil => simp [rankOf]
  | cons s rest ih =>
    by_cases e : p = s
    · subst p
      simp [rankOf]
    · have hb : (p == s) = false := by simpa using e
      simpa [rankOf, List.lookup_cons, e, hb] using ih

private theorem requiredRank_congr (a b : List (String × Nat))
    (same : ∀ p, rankOf a p = rankOf b p) (r : GroundRule) :
    requiredRank a r = requiredRank b r := by
  unfold requiredRank
  rw [show rankOf a = rankOf b from funext same]

private theorem rankTable_congr (rs ss : List GroundRule) (ps qs : List String) (n : Nat)
    (rules : ∀ r, r ∈ rs ↔ r ∈ ss) (predicates : ∀ p, p ∈ ps ↔ p ∈ qs) (p : String) :
    rankOf (rankTable rs ps n) p = rankOf (rankTable ss qs n) p := by
  induction n generalizing p with
  | zero => simp only [rankTable, rankOf_map, predicates]
  | succ n ih =>
    simp only [rankTable, rankOf_map, predicates]
    split
    · rw [ih p]
      apply foldMax_congr
      intro k
      simp only [List.mem_map, List.mem_filter, rules, requiredRank_congr _ _ ih]
    · rfl

private theorem map_strata_congr (ns : List Nat) (a b : Nat → List GroundRule)
    (h : ∀ n r, r ∈ a n ↔ r ∈ b n) :
    SameStrata (ns.map a) (ns.map b) := by
  induction ns with
  | nil => exact .nil
  | cons n rest ih => exact .cons (h n) ih

private theorem any_congr_membership (a b : List α) (p q : α → Bool)
    (members : ∀ x, x ∈ a ↔ x ∈ b) (test : ∀ x, p x = q x) :
    a.any p = b.any q := by
  apply Bool.eq_iff_iff.mpr
  simp only [List.any_eq_true, members, test]

theorem stratify_invariance (rs ss : List GroundRule) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) :
    (∃ msg, stratify rs = .error msg ∧ stratify ss = .error msg) ∨
      (∃ a b, stratify rs = .ok a ∧ stratify ss = .ok b ∧ SameStrata a b) := by
  have hp : ∀ p, p ∈ headPredicates rs ↔ p ∈ headPredicates ss := by
    intro p
    simp [headPredicates, rules]
  have hl := nodup_length_eq (headPredicates rs) (headPredicates ss)
    (unique_nodup _) (unique_nodup _) hp
  let a := rankTable rs (headPredicates rs) (headPredicates rs).length
  let b := rankTable ss (headPredicates ss) (headPredicates ss).length
  have hr : ∀ p, rankOf a p = rankOf b p := by
    intro p
    unfold a b
    rw [hl]
    exact rankTable_congr rs ss _ _ _ rules hp p
  have hn := any_congr_membership rs ss
    (fun r => decide (requiredRank a r > rankOf a r.head.predicate))
    (fun r => decide (requiredRank b r > rankOf b r.head.predicate))
    rules (fun r => by simp only [requiredRank_congr a b hr r, hr])
  unfold stratify
  dsimp only
  simp only [a, b] at hn
  rw [hn]
  split
  · exact Or.inl ⟨_, rfl, rfl⟩
  · apply Or.inr
    refine ⟨_, _, rfl, rfl, ?_⟩
    rw [hl]
    apply map_strata_congr
    intro n r
    simp only [List.mem_filter, rules]
    dsimp [a, b] at hr
    rw [hl] at hr
    rw [hr]

theorem elaborate_invariance (rs ss : List RuleAst) (a b : List Fact) (globals : Bindings)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) :
    (∃ msg, elaborate rs a globals = .error msg ∧ elaborate ss b globals = .error msg) ∨
      (∃ x y, elaborate rs a globals = .ok x ∧ elaborate ss b globals = .ok y ∧ SameStrata x y) := by
  have safe : rs.all ruleSafe = ss.all ruleSafe := by
    apply Bool.eq_iff_iff.mpr
    simp only [List.all_eq_true, rules]
  let ra := rs.map sourceSkeleton
  let rb := ss.map sourceSkeleton
  have hm : ∀ r, r ∈ ra ↔ r ∈ rb := by
    intro r
    simp [ra, rb, List.mem_map, rules]
  have hp : ∀ p, p ∈ headPredicates ra ↔ p ∈ headPredicates rb := by
    intro p
    simp [headPredicates, hm]
  have hl := nodup_length_eq (headPredicates ra) (headPredicates rb)
    (unique_nodup _) (unique_nodup _) hp
  let ranksA := rankTable ra (headPredicates ra) (headPredicates ra).length
  let ranksB := rankTable rb (headPredicates rb) (headPredicates rb).length
  have hr : ∀ p, rankOf ranksA p = rankOf ranksB p := by
    intro p
    unfold ranksA ranksB
    rw [hl]
    exact rankTable_congr ra rb _ _ _ hm hp p
  have hn := any_congr_membership ra rb
    (fun r => decide (requiredRank ranksA r > rankOf ranksA r.head.predicate))
    (fun r => decide (requiredRank ranksB r > rankOf ranksB r.head.predicate))
    hm (fun r => by simp only [requiredRank_congr ranksA ranksB hr r, hr])
  by_cases hs : ss.all ruleSafe = true
  · have hs' : rs.all ruleSafe = true := safe.trans hs
    unfold elaborate
    simp only [hs, hs', Bool.not_true, Bool.false_eq_true, if_false]
    unfold sourceStrata
    dsimp only
    dsimp [ra, rb, ranksA, ranksB] at hn
    rw [hn]
    split
    · exact Or.inl ⟨_, rfl, rfl⟩
    · apply Or.inr
      refine ⟨_, _, rfl, rfl, ?_⟩
      simp only [List.map_map]
      change SameStrata (List.map _ (List.range ((headPredicates ra).length + 1)))
        (List.map _ (List.range ((headPredicates rb).length + 1)))
      rw [hl]
      apply map_strata_congr
      intro n r
      simp only [Function.comp_apply, List.mem_flatMap, List.mem_filter, rules]
      dsimp [ra, rb, ranksA, ranksB] at hr hl
      rw [hl] at hr
      simp only [rb, hr, groundRule_invariance _ _ globals _
        (activeDomain_invariance rs ss a b globals facts rules)]
  · have hs' : rs.all ruleSafe ≠ true := fun h => hs (safe.symm.trans h)
    exact Or.inl ⟨"Unsafe rule", by simp [elaborate, hs'] <;> rfl,
      by simp [elaborate, hs] <;> rfl⟩

theorem evalCore_invariance (rs ss : List RuleAst) (a b : List Fact) (globals : Bindings)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss) :
    (∃ msg, evalCore rs a globals = .error msg ∧ evalCore ss b globals = .error msg) ∨
      (∃ x y, evalCore rs a globals = .ok x ∧ evalCore ss b globals = .ok y ∧
        ∀ f, f ∈ x ↔ f ∈ y) := by
  rcases elaborate_invariance rs ss a b globals facts rules with
    ⟨msg, ha, hb⟩ | ⟨x, y, ha, hb, hs⟩
  · exact Or.inl ⟨msg, by simp [evalCore, ha, Except.map] <;> rfl,
      by simp [evalCore, hb, Except.map] <;> rfl⟩
  · refine Or.inr ⟨evalGround x (unique a), evalGround y (unique b),
      by simp [evalCore, ha, Except.map] <;> rfl,
      by simp [evalCore, hb, Except.map] <;> rfl, ?_⟩
    intro f
    exact evalGround_invariance x y _ _ hs (fun g => by simp [facts]) f

theorem fixed_point_bound (lower : List Fact) (rules : List GroundRule) :
    (let pending := (headUniverse rules).filter (fun f => !lower.contains f)
     pending.length ≤ (headUniverse rules).length ∧
     ∀ r ∈ rules, enabled lower (saturate lower rules pending.length lower pending) r = true →
       r.head ∈ saturate lower rules pending.length lower pending) := by
  dsimp
  refine ⟨List.length_filter_le .., ?_⟩
  apply saturate_closed
  · exact Nat.le_refl _
  · intro r hr
    by_cases h : r.head ∈ lower
    · exact Or.inl h
    · exact Or.inr (by simp [headUniverse, h, List.mem_map_of_mem _ hr])


theorem rankTable_bound (rules : List GroundRule) (predicates : List String) (n : Nat) :
    ∀ p, rankOf (rankTable rules predicates n) p ≤ n := by
  induction n with
  | zero =>
    intro p
    simp only [rankTable, rankOf_map]
    split <;> omega
  | succ n ih =>
    intro p
    simp only [rankTable, rankOf_map]
    split
    · apply (foldMax_le _ _ _).mpr
      refine ⟨Nat.le_trans (ih p) (Nat.le_succ n), ?_⟩
      intro k hk
      obtain ⟨r, _, e⟩ := List.mem_map.mp hk
      rw [← e]
      unfold requiredRank
      apply (foldMax_le _ _ _).mpr
      refine ⟨Nat.zero_le _, ?_⟩
      intro value hv
      rcases List.mem_append.mp hv with hpos | hneg
      · obtain ⟨pat, _, e⟩ := List.mem_map.mp hpos
        rw [← e]
        exact Nat.le_trans (ih pat.predicate) (Nat.le_succ n)
      · obtain ⟨pat, _, e⟩ := List.mem_map.mp hneg
        rw [← e]
        exact Nat.succ_le_succ (ih pat.predicate)
    · omega

theorem stratify_dependencies (rules : List GroundRule) (strata : Strata)
    (h : stratify rules = .ok strata) (r : GroundRule) (hr : r ∈ rules) :
    let ranks := rankTable rules (headPredicates rules) (headPredicates rules).length
    (∀ p ∈ r.positive, rankOf ranks p.predicate ≤ rankOf ranks r.head.predicate) ∧
    (∀ p ∈ r.negative, rankOf ranks p.predicate < rankOf ranks r.head.predicate) := by
  let ranks := rankTable rules (headPredicates rules) (headPredicates rules).length
  unfold stratify at h
  dsimp only at h
  split at h
  · contradiction
  · rename_i valid
    have hg : rules.any (fun r => decide (requiredRank ranks r > rankOf ranks r.head.predicate)) =
        false := by
      cases he : rules.any (fun r => decide (requiredRank ranks r > rankOf ranks r.head.predicate))
      · rfl
      · exact False.elim (valid he)
    have hreq : requiredRank ranks r ≤ rankOf ranks r.head.predicate := by
      have hn := List.any_eq_false.mp hg r hr
      simp only [decide_eq_true_eq, Nat.not_lt] at hn
      exact hn
    unfold requiredRank at hreq
    have hb := (foldMax_le _ _ _).mp hreq
    constructor
    · intro p hp
      exact hb.2 _ (List.mem_append_left _ (List.mem_map_of_mem _ hp))
    · intro p hp
      have hn := hb.2 _ (List.mem_append_right _ (List.mem_map_of_mem _ hp))
      exact hn

/-- A successful stratification retains every ground rule, including at the
    maximum possible rank. -/
theorem stratify_retains_rules (rules : List GroundRule) (strata : Strata)
    (h : stratify rules = .ok strata) (r : GroundRule) :
    r ∈ strata.flatten ↔ r ∈ rules := by
  unfold stratify at h
  dsimp only at h
  split at h
  · contradiction
  · rename_i hvalid
    change Except.ok _ = Except.ok strata at h
    simp only [Except.ok.injEq] at h
    subst strata
    simp only [List.mem_flatten, List.mem_map]
    constructor
    · rintro ⟨_, ⟨_, _, rfl⟩, hr⟩
      exact (List.mem_filter.mp hr).1
    · intro hr
      let rank := rankOf (rankTable rules (headPredicates rules) (headPredicates rules).length)
        r.head.predicate
      refine ⟨_, ⟨rank, List.mem_range.mpr (Nat.lt_succ_of_le (rankTable_bound _ _ _ _)), rfl⟩, ?_⟩
      exact List.mem_filter.mpr ⟨hr, LawfulBEq.rfl⟩

theorem evalCore_authorize_invariance (rs ss : List RuleAst) (a b : List Fact) (globals : Bindings)
    (facts : ∀ f, f ∈ a ↔ f ∈ b) (rules : ∀ r, r ∈ rs ↔ r ∈ ss)
    (x y : List Fact) (hx : evalCore rs a globals = .ok x) (hy : evalCore ss b globals = .ok y)
    (actor resource : GroundValue) (action : String) :
    evalAuthorize x actor action resource = evalAuthorize y actor action resource := by
  rcases evalCore_invariance rs ss a b globals facts rules with ⟨_, h, _⟩ | ⟨u, v, hu, hv, hm⟩
  · rw [hx] at h
    contradiction
  · rw [hx] at hu
    rw [hy] at hv
    cases hu
    cases hv
    exact authorize_invariance _ _ hm actor resource action


private theorem mapM_member {f : α → Option β} {xs : List α} {ys : List β}
    (h : xs.mapM f = some ys) {x : α} (hx : x ∈ xs) :
    ∃ y ∈ ys, f x = some y := by
  induction xs generalizing ys with
  | nil => simp at hx
  | cons a rest ih =>
    rw [List.mapM_cons] at h
    cases ha : f a with
    | none => simp [ha] at h
    | some b =>
      cases hr : rest.mapM f with
      | none => simp [ha, hr] at h
      | some bs =>
        simp [ha, hr] at h
        subst ys
        rcases List.mem_cons.mp hx with e | hm
        · subst x
          exact ⟨b, List.mem_cons_self .., ha⟩
        · obtain ⟨y, hy, hf⟩ := ih hr hm
          exact ⟨y, List.mem_cons_of_mem _ hy, hf⟩

private theorem mapM_origin {f : α → Option β} {xs : List α} {ys : List β}
    (h : xs.mapM f = some ys) {y : β} (hy : y ∈ ys) :
    ∃ x ∈ xs, f x = some y := by
  induction xs generalizing ys with
  | nil => simp at h; subst ys; simp at hy
  | cons a rest ih =>
    rw [List.mapM_cons] at h
    cases ha : f a with
    | none => simp [ha] at h
    | some b =>
      cases hr : rest.mapM f with
      | none => simp [ha, hr] at h
      | some bs =>
        simp [ha, hr] at h
        subst ys
        rcases List.mem_cons.mp hy with e | hm
        · subst y
          exact ⟨a, List.mem_cons_self .., ha⟩
        · obtain ⟨x, hx, hf⟩ := ih hr hm
          exact ⟨x, List.mem_cons_of_mem _ hx, hf⟩

theorem assignments_iff (domain : List GroundValue) (vars : List Variable)
    (bindings : VariableBindings) :
    bindings ∈ assignments domain vars ↔ TypedAssignment vars bindings ∧
      ∀ pair ∈ bindings, pair.2 ∈ domain := by
  induction vars generalizing bindings with
  | nil =>
    constructor
    · intro h
      have e : bindings = [] := by simpa [assignments] using h
      subst bindings
      exact ⟨.nil, by simp⟩
    · rintro ⟨h, _⟩
      cases h
      simp [assignments]
  | cons key keys ih =>
    simp only [assignments, List.mem_flatMap, List.mem_filter, List.mem_map, beq_iff_eq]
    constructor
    · rintro ⟨v, ⟨hv, ht⟩, rest, hm, rfl⟩
      obtain ⟨hs, hd⟩ := (ih rest).mp hm
      refine ⟨.cons key v keys rest ht hs, ?_⟩
      intro pair hp
      rcases List.mem_cons.mp hp with e | hp
      · subst pair; exact hv
      · exact hd pair hp
    · rintro ⟨ht, hd⟩
      cases ht with
      | cons _ v _ rest hv hs =>
        refine ⟨v, ⟨hd _ (List.mem_cons_self ..), hv⟩, rest, (ih rest).mpr ⟨hs, ?_⟩, rfl⟩
        exact fun pair hp => hd pair (List.mem_cons_of_mem _ hp)

private theorem typed_keys {vars : List Variable} {bindings : VariableBindings}
    (h : TypedAssignment vars bindings) : bindings.map Prod.fst = vars := by
  induction h with
  | nil => rfl
  | cons _ _ _ _ _ _ ih => simp [ih]

private theorem lookup_member [BEq α] [LawfulBEq α] {xs : List (α × β)} {key : α} {v : β}
    (h : xs.lookup key = some v) : (key, v) ∈ xs := by
  induction xs with
  | nil => simp at h
  | cons pair rest ih =>
    rcases pair with ⟨k, w⟩
    rw [List.lookup_cons] at h
    split at h
    · rename_i he
      have ek := eq_of_beq he
      subst k
      simp at h
      subst w
      exact List.mem_cons_self ..
    · exact List.mem_cons_of_mem _ (ih h)

private theorem lookup_of_pair [BEq α] [LawfulBEq α] [DecidableEq α]
    {xs : List (α × β)} (nd : (xs.map Prod.fst).Nodup)
    {pair : α × β} (hm : pair ∈ xs) : xs.lookup pair.1 = some pair.2 := by
  induction xs with
  | nil => simp at hm
  | cons a rest ih =>
    obtain ⟨hn, hr⟩ := List.nodup_cons.mp nd
    rcases List.mem_cons.mp hm with e | hm
    · subst pair
      rcases a with ⟨k, v⟩
      simp
    · have hne : pair.1 ≠ a.1 := fun e => hn (e ▸ List.mem_map_of_mem Prod.fst hm)
      have hi := ih hr hm
      rcases a with ⟨k, v⟩
      rw [List.lookup_cons]
      simp [beq_false_of_ne hne, hi]

abbrev FactInDomain (domain : List GroundValue) (fact : Fact) : Prop :=
  ∀ v ∈ fact.terms, v ∈ domain

private def BoundValues (domain : List GroundValue) (bindings : VariableBindings)
    (keys : List Variable) : Prop :=
  ∀ key ∈ keys, ∀ v, bindings.lookup key = some v → v ∈ domain

private theorem bound_append {domain : List GroundValue} {bindings : VariableBindings}
    {a b : List Variable} (ha : BoundValues domain bindings a)
    (hb : BoundValues domain bindings b) : BoundValues domain bindings (a ++ b) := by
  intro k hk v hv
  exact (List.mem_append.mp hk).elim (fun h => ha k h v hv) (fun h => hb k h v hv)

private theorem exact_mem_matches (ps : List PatternTerm) (vs : List GroundValue)
    (hlen : ps.length = vs.length) (hm : (ps.zip vs).all (fun (p, v) => p.matches v) = true)
    (v : GroundValue) (hp : PatternTerm.exact v ∈ ps) : v ∈ vs := by
  induction ps generalizing vs with
  | nil => simp at hp
  | cons p rest ih =>
    cases vs with
    | nil => simp at hlen
    | cons actual tail =>
      simp only [List.zip_cons_cons, List.all_cons, Bool.and_eq_true] at hm
      rcases List.mem_cons.mp hp with e | h
      · subst p
        have he : v = actual := eq_of_beq hm.1
        exact List.mem_cons.mpr (Or.inl he)
      · exact List.mem_cons_of_mem _ (ih tail (by simpa using hlen) hm.2 h)

private theorem pattern_exact_value (pattern : Pattern) (fact : Fact)
    (hm : pattern.matches fact = true) (v : GroundValue) (hp : PatternTerm.exact v ∈ pattern.terms) :
    v ∈ fact.terms := by
  simp only [Pattern.matches, Bool.and_eq_true, beq_iff_eq] at hm
  exact exact_mem_matches _ _ hm.1.2 hm.2 v hp

private theorem atom_bound (domain : List GroundValue) (bindings : VariableBindings)
    (globals : Bindings) (terms : List RuleTerm) (patterns : List PatternTerm)
    (h : terms.mapM (patternTerm bindings globals) = some patterns)
    (fact : Fact) (predicate : String) (hm : (Pattern.mk predicate patterns).matches fact = true)
    (hd : FactInDomain domain fact) :
    BoundValues domain bindings (terms.flatMap termVars) := by
  intro key hk v hv
  obtain ⟨term, ht, hk⟩ := List.mem_flatMap.mp hk
  cases term with
  | var name typeName =>
    have he : key = (name, typeName) := by simpa [termVars] using hk
    subst key
    obtain ⟨p, hp, he⟩ := mapM_member h ht
    simp [patternTerm, termValue, hv] at he
    subst p
    exact hd v (pattern_exact_value _ fact hm v hp)
  | wildcard | const | global => simp [termVars] at hk

private theorem term_value_bound (domain : List GroundValue) (bindings : VariableBindings)
    (globals : Bindings) (bound : List Variable) (term : RuleTerm) (v : GroundValue)
    (hb : BoundValues domain bindings bound) (hready : isBound bound term = true)
    (hc : ∀ c ∈ termConstants term, c ∈ domain)
    (hg : ∀ pair ∈ globals, pair.2 ∈ domain)
    (hv : termValue bindings globals term = some v) : v ∈ domain := by
  cases term with
  | var name typeName =>
    exact hb (name, typeName) (List.contains_iff.mp hready) v hv
  | const value =>
    simp [termValue] at hv
    subst v
    exact hc value (by simp [termConstants])
  | global name typeName => exact hg (name, v) (lookup_member hv)
  | wildcard => simp [isBound] at hready

private theorem term_vars_value (bindings : VariableBindings) (globals : Bindings)
    (term : RuleTerm) (key : Variable) (v w : GroundValue)
    (hk : key ∈ termVars term) (hv : bindings.lookup key = some v)
    (hw : termValue bindings globals term = some w) :
    v = w := by
  cases term with
  | var name typeName =>
    have e : key = (name, typeName) := by simpa [termVars] using hk
    subst key
    rw [termValue, hv] at hw
    exact Option.some.inj hw
  | wildcard | global | const => simp [termVars] at hk

private theorem literal_binding_preserves (domain : List GroundValue) (bindings : VariableBindings)
    (globals : Bindings) (leaf : ConditionAst) (literal : GroundLiteral)
    (hl : groundLiteral bindings globals leaf = some literal)
    (positive : ∀ p, literal = .positive p → ∃ f, p.matches f = true ∧ FactInDomain domain f)
    (constants : ∀ t ∈ leafTerms leaf, ∀ v ∈ termConstants t, v ∈ domain)
    (globalValues : ∀ pair ∈ globals, pair.2 ∈ domain)
    (bound : List Variable) (hb : BoundValues domain bindings bound) :
    BoundValues domain bindings (bindStep bound leaf) := by
  cases leaf with
  | atom predicate terms =>
    simp only [groundLiteral] at hl
    cases ha : terms.mapM (patternTerm bindings globals) with
    | none => simp [ha] at hl
    | some patterns =>
      simp [ha] at hl
      subst literal
      obtain ⟨f, hm, hd⟩ := positive _ rfl
      exact bound_append (atom_bound domain bindings globals terms patterns ha f predicate hm hd) hb
  | cmp op l r =>
    cases op with
    | eq =>
      simp only [bindStep]
      by_cases hready : ready bound (.cmp .eq l r) = true
      · rw [if_pos hready]
        cases ha : termValue bindings globals l with
        | none => simp [groundLiteral, ha] at hl
        | some a =>
          cases hc : termValue bindings globals r with
          | none => simp [groundLiteral, ha, hc] at hl
          | some b =>
            simp [groundLiteral, ha, hc, compareValues] at hl
            have he : a = b := hl.1
            have hdomain : a ∈ domain := by
              simp only [ready, Bool.or_eq_true, Bool.and_eq_true] at hready
              rcases hready with h | h
              · exact term_value_bound domain bindings globals bound l a hb h.1
                  (constants l (by simp [leafTerms])) globalValues ha
              · rw [he]
                exact term_value_bound domain bindings globals bound r b hb h.1
                  (constants r (by simp [leafTerms])) globalValues hc
            apply bound_append
            · apply bound_append
              · intro key hk v hv
                rw [term_vars_value bindings globals l key v a hk hv ha]
                exact hdomain
              · intro key hk v hv
                rw [term_vars_value bindings globals r key v b hk hv hc, ← he]
                exact hdomain
            · exact hb
      · rw [if_neg hready]
        exact hb
    | neq | lt | lte | gt | gte => exact hb
  | not | and | or => exact hb

private theorem fold_bind_preserves (domain : List GroundValue) (bindings : VariableBindings)
    (branch : List ConditionAst) (bound : List Variable)
    (h : ∀ leaf ∈ branch, ∀ b, BoundValues domain bindings b →
      BoundValues domain bindings (bindStep b leaf))
    (hb : BoundValues domain bindings bound) :
    BoundValues domain bindings (branch.foldl bindStep bound) := by
  induction branch generalizing bound with
  | nil => exact hb
  | cons leaf rest ih =>
    exact ih (bindStep bound leaf) (fun c hc => h c (List.mem_cons_of_mem _ hc))
      (h leaf (List.mem_cons_self ..) bound hb)

private theorem boundAfter_preserves (domain : List GroundValue) (bindings : VariableBindings)
    (branch : List ConditionAst) (n : Nat)
    (h : ∀ leaf ∈ branch, ∀ b, BoundValues domain bindings b →
      BoundValues domain bindings (bindStep b leaf)) :
    BoundValues domain bindings (boundAfter branch n) := by
  induction n with
  | zero => intro key hk; simp [boundAfter] at hk
  | succ n ih => exact fold_bind_preserves domain bindings branch _ h ih


def RuleConstantsInDomain (domain : List GroundValue) (rule : RuleAst) : Prop :=
  ∀ branch ∈ ruleBranches rule, ∀ t ∈ branchTerms rule branch,
    ∀ v ∈ termConstants t, v ∈ domain

private theorem instantiate_parts (globals : Bindings) (rule : RuleAst) (branch : List ConditionAst)
    (bindings : VariableBindings) (ground : GroundRule)
    (h : instantiate globals rule branch bindings = some ground) :
    ∃ head literals, rule.terms.mapM (termValue bindings globals) = some head ∧
      branch.mapM (groundLiteral bindings globals) = some literals ∧
      ground = ⟨⟨rule.predicate, head⟩, literals.filterMap positivePattern,
        literals.filterMap negativePattern⟩ := by
  unfold instantiate at h
  cases hh : rule.terms.mapM (termValue bindings globals) with
  | none => simp [hh] at h
  | some head =>
    cases hl : branch.mapM (groundLiteral bindings globals) with
    | none => simp [hh, hl] at h
    | some literals =>
      simp [hh, hl] at h
      exact ⟨head, literals, rfl, rfl, h.symm⟩

theorem source_instance_finite (domain : List GroundValue) (globals : Bindings) (rule : RuleAst)
    (ground : GroundRule) (instanceOf : SourceInstance globals rule ground)
    (safe : ruleSafe rule = true) (constants : RuleConstantsInDomain domain rule)
    (globalValues : ∀ pair ∈ globals, pair.2 ∈ domain)
    (positive : ∀ p ∈ ground.positive, ∃ f, p.matches f = true ∧ FactInDomain domain f) :
    ground ∈ groundRule domain globals rule ∧ FactInDomain domain ground.head := by
  obtain ⟨branch, hb, bindings, ht, hi⟩ := instanceOf
  obtain ⟨head, literals, hh, hl, he⟩ := instantiate_parts globals rule branch bindings ground hi
  have hpos : ∀ leaf ∈ branch, ∀ bound, BoundValues domain bindings bound →
      BoundValues domain bindings (bindStep bound leaf) := by
    intro leaf hleaf bound hbound
    obtain ⟨literal, hmem, hground⟩ := mapM_member hl hleaf
    apply literal_binding_preserves domain bindings globals leaf literal hground _ _ globalValues bound hbound
    · intro pattern hpattern
      apply positive pattern
      rw [he]
      exact List.mem_filterMap.mpr ⟨literal, hmem, by simp [hpattern, positivePattern]⟩
    · intro t hterm v hv
      apply constants branch hb t _ v hv
      exact List.mem_append_right _ (List.mem_flatMap.mpr ⟨leaf, hleaf, hterm⟩)
  have hbound := boundAfter_preserves domain bindings branch branch.length hpos
  have hsafe := (List.all_eq_true.mp (Bool.and_eq_true_iff.mp safe).2) branch hb
  have hall := (Bool.and_eq_true_iff.mp hsafe).2
  have varsBound : BoundValues domain bindings (branchVars rule branch) := by
    intro key hk v hv
    exact hbound key (List.contains_iff.mp (List.all_eq_true.mp hall key hk)) v hv
  have keyEq := typed_keys ht
  have domainBindings : ∀ pair ∈ bindings, pair.2 ∈ domain := by
    intro pair hp
    have nd : (bindings.map Prod.fst).Nodup := by
      rw [keyEq]
      exact unique_nodup _
    have keyMem : pair.1 ∈ branchVars rule branch :=
      keyEq ▸ List.mem_map_of_mem Prod.fst hp
    exact varsBound pair.1 keyMem pair.2 (lookup_of_pair nd hp)
  constructor
  · exact List.mem_flatMap.mpr ⟨branch, hb, List.mem_filterMap.mpr
      ⟨bindings, (assignments_iff domain _ _).mpr ⟨ht, domainBindings⟩, hi⟩⟩
  · rw [he]
    intro v hv
    obtain ⟨term, hterm, hvalue⟩ := mapM_origin hh hv
    cases term with
    | var name typeName => exact domainBindings _ (lookup_member hvalue)
    | const value =>
      simp [termValue] at hvalue
      subst v
      exact constants branch hb _ (List.mem_append_left _ hterm) value (by simp [termConstants])
    | global name typeName => exact globalValues _ (lookup_member hvalue)
    | wildcard => simp [termValue] at hvalue

theorem ground_instance_source (domain : List GroundValue) (globals : Bindings)
    (rule : RuleAst) (ground : GroundRule) (h : ground ∈ groundRule domain globals rule) :
    SourceInstance globals rule ground := by
  obtain ⟨branch, hb, h⟩ := List.mem_flatMap.mp h
  obtain ⟨bindings, hm, hi⟩ := List.mem_filterMap.mp h
  exact ⟨branch, hb, bindings, (assignments_iff domain _ _ |>.mp hm).1, hi⟩

theorem source_derivation_finite (domain : List GroundValue) (globals : Bindings)
    (rules : List RuleAst) (lower : Fact → Prop)
    (safe : ∀ rule ∈ rules, ruleSafe rule = true)
    (constants : ∀ rule ∈ rules, RuleConstantsInDomain domain rule)
    (globalValues : ∀ pair ∈ globals, pair.2 ∈ domain)
    (lowerDomain : ∀ f, lower f → FactInDomain domain f)
    (f : Fact) (h : SourceDerives lower rules globals f) :
    Derives lower (rules.flatMap (groundRule domain globals)) f ∧ FactInDomain domain f := by
  induction h with
  | base f hf => exact ⟨.base f hf, lowerDomain f hf⟩
  | rule source r member instanceOf witness matching _ negative ih =>
    have finite := source_instance_finite domain globals source r instanceOf
      (safe source member) (constants source member) globalValues
      (fun p hp => ⟨witness p, matching p hp, (ih p hp).2⟩)
    exact ⟨.rule r (List.mem_flatMap.mpr ⟨source, member, finite.1⟩) witness matching
      (fun p hp => (ih p hp).1) negative, finite.2⟩

theorem finite_derivation_source (domain : List GroundValue) (globals : Bindings)
    (rules : List RuleAst) (lower : Fact → Prop) (f : Fact)
    (h : Derives lower (rules.flatMap (groundRule domain globals)) f) :
    SourceDerives lower rules globals f := by
  induction h with
  | base f hf => exact .base f hf
  | rule r member witness matching _ negative ih =>
    obtain ⟨source, hs, hr⟩ := List.mem_flatMap.mp member
    exact .rule source r hs (ground_instance_source domain globals source r hr)
      witness matching ih negative

theorem grounding_correct (domain : List GroundValue) (globals : Bindings)
    (rules : List RuleAst) (lower : Fact → Prop)
    (safe : ∀ rule ∈ rules, ruleSafe rule = true)
    (constants : ∀ rule ∈ rules, RuleConstantsInDomain domain rule)
    (globalValues : ∀ pair ∈ globals, pair.2 ∈ domain)
    (lowerDomain : ∀ f, lower f → FactInDomain domain f)
    (f : Fact) :
    SourceDerives lower rules globals f ↔ Derives lower (rules.flatMap (groundRule domain globals)) f :=
  ⟨fun h => (source_derivation_finite domain globals rules lower safe constants globalValues
    lowerDomain f h).1, finite_derivation_source domain globals rules lower f⟩


theorem program_grounding_correct (domain : List GroundValue) (globals : Bindings)
    (strata : List (List RuleAst)) (a b : Fact → Prop)
    (same : ∀ f, a f ↔ b f)
    (safe : ∀ rules ∈ strata, ∀ rule ∈ rules, ruleSafe rule = true)
    (constants : ∀ rules ∈ strata, ∀ rule ∈ rules, RuleConstantsInDomain domain rule)
    (globalValues : ∀ pair ∈ globals, pair.2 ∈ domain)
    (baseDomain : ∀ f, b f → FactInDomain domain f) (f : Fact) :
    ProgramDerives (strata.map fun rules => rules.flatMap (groundRule domain globals)) a f ↔
      SourceProgramDerives globals strata b f := by
  induction strata generalizing a b with
  | nil => exact same f
  | cons rules rest ih =>
    have hs := safe rules (List.mem_cons_self ..)
    have hc := constants rules (List.mem_cons_self ..)
    apply ih
    · intro g
      exact (derives_congr same (fun _ => Iff.rfl) g).trans
        (grounding_correct domain globals rules b hs hc globalValues baseDomain g).symm
    · exact fun group hg => safe group (List.mem_cons_of_mem _ hg)
    · exact fun group hg => constants group (List.mem_cons_of_mem _ hg)
    · intro g hg
      exact (source_derivation_finite domain globals rules b hs hc globalValues baseDomain g hg).2

theorem activeDomain_includes_facts (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (f : Fact) (hf : f ∈ facts) : FactInDomain (activeDomain rules facts globals) f := by
  intro v hv
  simp only [activeDomain, mem_unique, List.mem_append, List.mem_flatMap]
  exact Or.inl (Or.inl ⟨f, hf, hv⟩)

theorem activeDomain_includes_globals (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (pair : String × GroundValue) (hp : pair ∈ globals) :
    pair.2 ∈ activeDomain rules facts globals := by
  simp only [activeDomain, mem_unique, List.mem_append, List.mem_flatMap]
  exact Or.inl (Or.inr (List.mem_map_of_mem Prod.snd hp))

theorem activeDomain_includes_constants (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (rule : RuleAst) (hr : rule ∈ rules) : RuleConstantsInDomain (activeDomain rules facts globals) rule := by
  intro branch hb term ht v hv
  simp only [activeDomain, mem_unique, List.mem_append, List.mem_flatMap]
  apply Or.inr
  refine ⟨rule, hr, term, ?_, hv⟩
  rcases List.mem_append.mp ht with hhead | hbody
  · exact Or.inl hhead
  · obtain ⟨leaf, hleaf, ht⟩ := List.mem_flatMap.mp hbody
    exact Or.inr ⟨leaf, List.mem_flatten.mpr ⟨branch, hb, hleaf⟩, ht⟩

theorem sourceStrata_members (rules : List RuleAst) (strata : List (List RuleAst))
    (h : sourceStrata rules = .ok strata) (group : List RuleAst) (hg : group ∈ strata)
    (rule : RuleAst) (hr : rule ∈ group) : rule ∈ rules := by
  unfold sourceStrata at h
  dsimp only at h
  split at h
  · contradiction
  · change Except.ok _ = Except.ok strata at h
    simp only [Except.ok.injEq] at h
    subst strata
    obtain ⟨_, _, he⟩ := List.mem_map.mp hg
    rw [← he] at hr
    exact (List.mem_filter.mp hr).1

theorem evalCore_source_correct (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (strata : List (List RuleAst)) (hs : sourceStrata rules = .ok strata)
    (safe : rules.all ruleSafe = true) (f : Fact) :
    (∃ result, evalCore rules facts globals = .ok result ∧ f ∈ result) ↔
      SourceProgramDerives globals strata (· ∈ facts) f := by
  let domain := activeDomain rules facts globals
  let ground := strata.map fun group => group.flatMap (groundRule domain globals)
  have he : elaborate rules facts globals = .ok ground := by
    simp [elaborate, safe, hs, ground, domain]
    rfl
  apply (evalCore_correct rules facts globals ground he f).trans
  apply program_grounding_correct domain globals strata _ _ (fun _ => Iff.rfl)
  · intro group hg rule hr
    exact List.all_eq_true.mp safe rule (sourceStrata_members rules strata hs group hg rule hr)
  · intro group hg rule hr
    exact activeDomain_includes_constants rules facts globals rule
      (sourceStrata_members rules strata hs group hg rule hr)
  · exact activeDomain_includes_globals rules facts globals
  · exact activeDomain_includes_facts rules facts globals

theorem sourceStrata_retains_rules (rules : List RuleAst) (strata : List (List RuleAst))
    (h : sourceStrata rules = .ok strata) (rule : RuleAst) :
    rule ∈ strata.flatten ↔ rule ∈ rules := by
  constructor
  · intro hr
    obtain ⟨group, hg, hr⟩ := List.mem_flatten.mp hr
    exact sourceStrata_members rules strata h group hg rule hr
  · intro hr
    unfold sourceStrata at h
    dsimp only at h
    split at h
    · contradiction
    · change Except.ok _ = Except.ok strata at h
      simp only [Except.ok.injEq] at h
      subst strata
      let skeletons := rules.map sourceSkeleton
      let preds := headPredicates skeletons
      let rank := rankOf (rankTable skeletons preds preds.length) rule.predicate
      apply List.mem_flatten.mpr
      refine ⟨_, List.mem_map.mpr ⟨rank, List.mem_range.mpr
        (Nat.lt_succ_of_le (rankTable_bound _ _ _ _)), rfl⟩, ?_⟩
      exact List.mem_filter.mpr ⟨hr, LawfulBEq.rfl⟩

theorem evalCore_success_source_correct (rules : List RuleAst) (facts : List Fact) (globals : Bindings)
    (result : List Fact) (h : evalCore rules facts globals = .ok result) :
    ∃ strata, sourceStrata rules = .ok strata ∧
      ∀ f, f ∈ result ↔ SourceProgramDerives globals strata (· ∈ facts) f := by
  by_cases safe : rules.all ruleSafe = true
  · cases hs : sourceStrata rules with
    | error msg =>
      simp [evalCore, elaborate, safe, hs] at h
      change Except.error _ = Except.ok _ at h
      contradiction
    | ok strata =>
      refine ⟨strata, rfl, ?_⟩
      intro f
      have hc := evalCore_source_correct rules facts globals strata hs safe f
      simpa [h] using hc
  · simp [evalCore, elaborate, safe] at h
    change Except.error _ = Except.ok _ at h
    contradiction

def PositiveInstance (globals : Bindings) (domain : List GroundValue) (rule : RuleAst) (ground : GroundRule)
    (eligible : ConditionAst → Bool := positiveAtom) : Prop :=
  ∃ branch ∈ ruleBranches rule, branch.all eligible = true ∧
    ∃ bindings ∈ assignments domain (branchVars rule branch),
      instantiate globals rule branch bindings = some ground ∧ ground.negative = []

def GroundedStep (globals : Bindings) (rules : List RuleAst) (base known : List Fact)
    (step : Fact) : Prop :=
  step ∈ base ∨ ∃ rule ∈ rules, ∃ ground, PositiveInstance globals (activeDomain rules base globals) rule ground ∧
    ground.head = step ∧ ∀ p ∈ ground.positive, ∃ f ∈ known, p.matches f = true

def GroundedSteps (globals : Bindings) (rules : List RuleAst) (base known : List Fact) :
    List Fact → Prop
  | [] => True
  | step :: rest => GroundedStep globals rules base known step ∧
      GroundedSteps globals rules base (step :: known) rest

inductive PositiveDerives (globals : Bindings) (rules : List RuleAst) (base : List Fact) :
    Fact → Prop where
  | fact (f : Fact) : f ∈ base → PositiveDerives globals rules base f
  | rule (r : RuleAst) (g : GroundRule) : r ∈ rules → PositiveInstance globals (activeDomain rules base globals) r g →
      (witness : Pattern → Fact) →
      (∀ p ∈ g.positive, p.matches (witness p) = true) →
      (∀ p ∈ g.positive, PositiveDerives globals rules base (witness p)) →
      PositiveDerives globals rules base g.head

def WitnessSound (globals : Bindings) (rules : List RuleAst) (base result : List Fact)
    (goal : Fact) (decision : Bool) (steps : List Fact) : Prop :=
  (decision = true ↔ goal ∈ result) ∧
  (steps = [] → decision = false ∨ ¬ PositiveDerives globals rules base goal) ∧
  (steps ≠ [] → decision = true ∧ goal ∈ steps ∧ GroundedSteps globals rules base [] steps)

theorem grounded_steps_sound (globals : Bindings) (rules : List RuleAst) (base known steps : List Fact)
    (hk : ∀ f ∈ known, PositiveDerives globals rules base f)
    (hs : GroundedSteps globals rules base known steps) :
    ∀ f ∈ steps, PositiveDerives globals rules base f := by
  induction steps generalizing known with
  | nil => simp
  | cons step rest ih =>
    obtain ⟨head, tail⟩ := hs
    have derived : PositiveDerives globals rules base step := by
      rcases head with h | ⟨rule, hr, ground, inst, eq, premises⟩
      · exact .fact step h
      · subst step
        classical
        have existsWitness : ∀ p, ∃ f, p ∈ ground.positive → f ∈ known ∧ p.matches f = true := by
          intro p
          by_cases hp : p ∈ ground.positive
          · obtain ⟨f, hf, hm⟩ := premises p hp
            exact ⟨f, fun _ => ⟨hf, hm⟩⟩
          · exact ⟨ground.head, fun h => False.elim (hp h)⟩
        let witness := fun p => Classical.choose (existsWitness p)
        exact .rule rule ground hr inst witness
          (fun p hp => (Classical.choose_spec (existsWitness p) hp).2)
          (fun p hp => hk _ (Classical.choose_spec (existsWitness p) hp).1)
    intro f hf
    rcases List.mem_cons.mp hf with eq | mem
    · exact eq ▸ derived
    · apply ih (step :: known) _ tail f mem
      intro x hx
      rcases List.mem_cons.mp hx with eq | h
      · exact eq ▸ derived
      · exact hk x h

theorem witness_soundness (globals : Bindings) (rules : List RuleAst) (base result : List Fact)
    (goal : Fact) (decision : Bool) (steps : List Fact)
    (evaluated : evalCore rules base globals = .ok result)
    (sound : WitnessSound globals rules base result goal decision steps) :
    (decision = true ↔ ∃ strata, sourceStrata rules = .ok strata ∧
      SourceProgramDerives globals strata (· ∈ base) goal) ∧
    (decision = true → (steps ≠ [] ↔ PositiveDerives globals rules base goal)) ∧
    (steps ≠ [] → ∀ f ∈ steps, PositiveDerives globals rules base f) := by
  obtain ⟨strata, hs, correct⟩ := evalCore_success_source_correct rules base globals result evaluated
  have grounded : steps ≠ [] → ∀ f ∈ steps, PositiveDerives globals rules base f :=
    fun h => grounded_steps_sound globals rules base [] steps (by simp) (sound.2.2 h).2.2
  refine ⟨⟨fun h => ⟨strata, hs, (correct goal).mp (sound.1.mp h)⟩, ?_⟩, ?_, grounded⟩
  · rintro ⟨other, ho, derives⟩
    have eq : strata = other := Except.ok.inj (hs.symm.trans ho)
    subst other
    exact sound.1.mpr ((correct goal).mpr derives)
  · intro yes
    refine ⟨fun h => grounded h goal (sound.2.2 h).2.1, fun positive empty => ?_⟩
    rcases sound.2.1 empty with no | negative
    · simp [yes] at no
    · exact negative positive

theorem positiveRules_iff (globals : Bindings) (rules : List RuleAst) (base : List Fact)
    (ground : GroundRule) (eligible : ConditionAst → Bool := positiveAtom)
    (safe : ∀ lit, eligible lit = true → replayable lit = true := by
      intro lit h; cases lit <;> simp [positiveAtom, replayable] at h ⊢) :
    ground ∈ positiveRules globals rules base eligible ↔
      ∃ rule ∈ rules, PositiveInstance globals (activeDomain rules base globals) rule ground eligible := by
  simp only [positiveRules, List.mem_flatMap]
  constructor
  · rintro ⟨rule, hr, branch, hb, h⟩
    split at h
    · rename_i pos
      obtain ⟨bindings, hm, hi⟩ := List.mem_filterMap.mp h
      obtain ⟨head, literals, _, hl, he⟩ := instantiate_parts globals rule branch bindings ground hi
      have neg : ground.negative = [] := by
        rw [he]
        apply List.filterMap_eq_nil_iff.mpr
        intro lit hm
        obtain ⟨source, hs, eq⟩ := mapM_origin hl hm
        have allowed := safe source (List.all_eq_true.mp pos source hs)
        cases source <;> simp [replayable] at allowed
        · rename_i p ts
          cases hargs : ts.mapM (patternTerm bindings globals) with
          | none => simp [groundLiteral, hargs] at eq
          | some args => simp [groundLiteral, hargs] at eq; subst lit; rfl
        · rename_i op l r
          cases left : termValue bindings globals l <;> cases right : termValue bindings globals r <;>
            simp [groundLiteral, left, right] at eq
          rw [← eq.2]; rfl
      exact ⟨rule, hr, branch, hb, pos, bindings, hm, hi, neg⟩
    · simp at h
  · rintro ⟨rule, hr, branch, hb, pos, bindings, ht, hi, _⟩
    refine ⟨rule, hr, branch, hb, ?_⟩
    rw [if_pos pos]
    exact List.mem_filterMap.mpr ⟨bindings, ht, hi⟩

def checkSteps (base : List Fact) (positive : List GroundRule) (known : List Fact) :
    List Fact → Bool
  | [] => true
  | step :: rest => (base.contains step || enabledHead [] known positive step) &&
      checkSteps base positive (step :: known) rest

def checkWitness (globals : Bindings) (rules : List RuleAst) (base result : List Fact)
    (goal : Fact) (decision : Bool) (steps : List Fact) : Bool :=
  let positive := positiveRules globals rules base
  (decision == result.contains goal) &&
    if steps.isEmpty then !decision || !(evalStratum base (positiveRules globals rules base)).contains goal
    else decision && steps.contains goal && checkSteps base positive [] steps

theorem checkSteps_sound (globals : Bindings) (rules : List RuleAst) (base known steps : List Fact)
    (h : checkSteps base (positiveRules globals rules base) known steps = true) :
    GroundedSteps globals rules base known steps := by
  induction steps generalizing known with
  | nil => trivial
  | cons step rest ih =>
    simp only [checkSteps, Bool.and_eq_true, Bool.or_eq_true] at h
    obtain ⟨head, tail⟩ := h
    refine ⟨?_, ih _ tail⟩
    rcases head with fact | derived
    · exact Or.inl (List.contains_iff.mp fact)
    · obtain ⟨ground, hg, eq, enabled⟩ := (enabledHead_iff _ _ _ _).mp derived
      obtain ⟨rule, hr, instanceOf⟩ := (positiveRules_iff _ _ _ _).mp hg
      exact Or.inr ⟨rule, hr, ground, instanceOf, eq, ((enabled_iff _ _ _).mp enabled).1⟩

theorem positiveDerives_in_closure (globals : Bindings) (rules : List RuleAst) (base : List Fact)
    (goal : Fact) (h : PositiveDerives globals rules base goal) :
    goal ∈ evalStratum base (positiveRules globals rules base) := by
  apply (evalStratum_correct _ _ _).mpr
  induction h with
  | fact f hf => exact .base f hf
  | rule rule ground hr instanceOf witness matching _ ih =>
    apply Derives.rule ground ((positiveRules_iff _ _ _ _).mpr ⟨rule, hr, instanceOf⟩) witness matching ih
    obtain ⟨_, _, _, _, _, _, neg⟩ := instanceOf
    simp [neg]

theorem checkWitness_sound (globals : Bindings) (rules : List RuleAst) (base result : List Fact)
    (goal : Fact) (decision : Bool) (steps : List Fact)
    (h : checkWitness globals rules base result goal decision steps = true) :
    WitnessSound globals rules base result goal decision steps := by
  simp only [checkWitness, Bool.and_eq_true, beq_iff_eq] at h
  refine ⟨by simp [h.1], ?_, ?_⟩
  · intro empty
    subst steps
    have checked := h.2
    simp at checked
    by_cases no : decision = false
    · exact Or.inl no
    · right
      intro derives
      have member := positiveDerives_in_closure _ _ _ _ derives
      simp [no, member] at checked
  · intro nonempty
    have checked := h.2
    simp [List.isEmpty_iff, nonempty] at checked
    exact ⟨checked.1.1, checked.1.2, checkSteps_sound _ _ _ _ _ checked.2⟩

theorem tuple_live_iff_owned (s : Store) (f : Fact) :
    f ∈ activeFacts s ↔ ∃ o, (f,o) ∈ s := by
  simp [activeFacts, List.mem_map, Prod.exists]

theorem tag_filtered_delete_preserves_other_owners (s : Store) (d : ScriptDelete) (f : Fact) :
    f ∈ activeFacts (applyDelete s d) ↔
    ∃ o, (f,o) ∈ s ∧ (d.matches f = false ∨ d.removes o = false) := by
  simp [tuple_live_iff_owned, applyDelete]

theorem delete_preserves_program (s : Store) (batches : List (List ScriptDelete × List ScriptInsert))
    (f : Fact) (h : (f,.program) ∈ s) :
    (f,.program) ∈ batches.foldl (fun st (ds,is) => applyBatch st ds is) s := by
  induction batches generalizing s with
  | nil => exact h
  | cons batch rest ih =>
    apply ih
    have afterDeletes (ds : List ScriptDelete) (st : Store) (owned : (f,.program) ∈ st) :
        (f,.program) ∈ ds.foldl applyDelete st := by
      induction ds generalizing st with
      | nil => exact owned
      | cons d ds step => exact step _ (by simp [applyDelete, owned, ScriptDelete.removes])
    have afterInserts (is : List ScriptInsert) (st : Store) (owned : (f,.program) ∈ st) :
        (f,.program) ∈ is.foldl applyInsert st := by
      induction is generalizing st with
      | nil => exact owned
      | cons i is step => exact step _ (by simp [applyInsert, owned]; split <;> simp [owned])
    exact afterInserts _ _ (afterDeletes _ _ h)

theorem mem_applyInsert (s : Store) (i : ScriptInsert) (entry : Fact × OwnerTag) :
    entry ∈ applyInsert s i ↔ entry ∈ s ∨ entry ∈ i.entries := by
  simp only [applyInsert]
  split
  · rename_i h
    simp at h
    exact ⟨Or.inl, fun e => e.elim id (h entry.1 entry.2)⟩
  · simp

theorem applyBatch_delete_before_insert (s : Store) (ds : List ScriptDelete) (i : ScriptInsert) :
    (⟨i.predicate,i.terms⟩ : Fact) ∈ activeFacts (applyBatch s ds [i]) := by
  simp [applyBatch, tuple_live_iff_owned, mem_applyInsert, ScriptInsert.entries]
  split
  · exact ⟨.untagged, Or.inr (by simp)⟩
  · rename_i h
    cases he : i.tags with
    | nil => simp [he] at h
    | cons t ts => exact ⟨.user t, Or.inr (by simp [he])⟩

theorem insert_idempotent (s : Store) (i : ScriptInsert) (rules : List RuleAst) (g : Bindings) :
    evalCore rules (activeFacts (applyInsert (applyInsert s i) i)) g =
    evalCore rules (activeFacts (applyInsert s i)) g := by
  have h : i.entries.all (applyInsert s i).contains = true := by
    simp [mem_applyInsert]
    exact fun _ _ e => Or.inr e
  rw [show applyInsert (applyInsert s i) i = applyInsert s i by
    exact if_pos h]

theorem delete_preserves_program_rule (rules : RuleStore) (rule : RuleAst) (d : ScriptDelete) :
    (rule, .program) ∈ applyRuleDelete rules d ↔ (rule, .program) ∈ rules := by
  simp [applyRuleDelete, ScriptDelete.removes]

theorem tag_delete_rule_ownership (rules : RuleStore) (rule : RuleAst) (tag : String) :
    let remaining := applyRuleDelete rules ⟨none, [], [tag]⟩
    (rule, .user tag) ∉ remaining ∧
      ((rule, .program) ∈ remaining ↔ (rule, .program) ∈ rules) := by
  simp [applyRuleDelete, ScriptDelete.removes]

theorem evaluateStep_preserves_store (s next : ScriptState) (request : BundleRequest) (result)
    (h : evaluateStep s request = .ok (next,result)) :
    next.store = s.store ∧ next.bindings = s.bindings := by
  unfold evaluateStep at h
  simp only [bind, Except.bind] at h
  split at h <;> try contradiction
  split at h <;> try contradiction
  cases h
  exact ⟨rfl,rfl⟩


theorem guardedConforms_exact_when_invariants_hold (bundle : SemanticBundle) (request : BundleRequest)
    (actual : List (String × OperationResult)) (h : holdsAllInvariants bundle request = true) :
    guardedConformsRequest bundle request actual =
      match evalRequest bundle request with
      | .error _ => false
      | .ok expected => compareOperations (exactOperation bundle request) request.operations expected actual := by
  unfold guardedConformsRequest
  have eq : guardedConformsOperation bundle request = exactOperation bundle request := by
    funext op expected result
    simp [guardedConformsOperation, h]
  rw [eq]
  rfl

theorem guardedConforms_refl_of_evalRequest (bundle : SemanticBundle) (request : BundleRequest)
    (expected : List (String × OperationResult)) (_valid : validateBundle bundle = .ok ())
    (h : evalRequest bundle request = .ok expected) :
    guardedConformsRequest bundle request expected = true := by
  unfold guardedConformsRequest
  rw [h]
  unfold evalRequest at h
  cases he : evalCore (reachableRules bundle request) (requestFacts bundle request)
      request.runtimeBindings with
  | error => rw [he] at h; contradiction
  | ok facts =>
    rw [he] at h
    injection h with h
    subst expected
    induction request.operations with
    | nil => rfl
    | cons op ops ih =>
      obtain ⟨id, op⟩ := op
      cases op <;> simp [compareOperations, guardedConformsOperation, exactOperation, ih]


private theorem positive_literal_mono {a b : List Fact} (sub : ∀ f ∈ a, f ∈ b)
    (env : VariableBindings) (lit : ConditionAst)
    (neg : negativePremise b env lit = true)
    (h : literalHolds a env lit = true) : literalHolds b env lit = true := by
  unfold literalHolds at *
  cases he : groundLiteral env [] lit with
  | none => simp [he] at h
  | some g =>
    cases g with
    | negative p => simpa [negativePremise, he, literalHolds] using neg
    | comparison => rfl
    | positive p =>
      simp only [he, present, List.any_eq_true] at h ⊢
      obtain ⟨f, hf, m⟩ := h
      exact ⟨f, sub f hf, m⟩

private theorem exact_patterns (env : VariableBindings) (ts : List RuleTerm) (vs : List GroundValue)
    (h : ts.mapM (termValue env []) = some vs) :
    ts.mapM (patternTerm env []) = some (vs.map PatternTerm.exact) := by
  induction ts generalizing vs with
  | nil => simp at h; subst vs; rfl
  | cons t ts ih =>
    rw [List.mapM_cons] at h ⊢
    cases e : termValue env [] t with
    | none => simp [e] at h
    | some v =>
      cases f : ts.mapM (termValue env []) with
      | none => simp [e, f] at h
      | some rest =>
        have p : patternTerm env [] t = some (.exact v) := by
          cases t <;> simp [patternTerm, termValue] at e ⊢ <;> simp [e]
        simp [e, f] at h
        subst vs
        simp [p, ih rest f]

private theorem exact_match (p : String) (vs : List GroundValue) (f : Fact)
    (h : Pattern.matches ⟨p,vs.map PatternTerm.exact⟩ f = true) : f = ⟨p,vs⟩ := by
  obtain ⟨name, terms⟩ := f
  simp [Pattern.matches] at h
  obtain ⟨⟨rfl, len⟩, matched⟩ := h
  congr
  induction vs generalizing terms with
  | nil => cases terms <;> simp_all
  | cons v vs ih =>
    cases terms with
    | nil => simp at len
    | cons t ts =>
      simp [PatternTerm.matches] at matched
      simp at len
      have eq : v = t := by simpa using matched (.exact v) t (Or.inl ⟨rfl,rfl⟩)
      rw [eq, ih ts (fun a b h => matched a b (Or.inr h)) len]

private theorem context_sound (request : BundleRequest) (step : Fact) (env : VariableBindings)
    (branch : List ConditionAst) (member other : RuleTerm) (known : List Fact)
    (h : contextInstance request step env branch member other known = true)
    (eq : termValue env [] member = termValue env [] other) :
    step ∈ request.contextFacts := by
  obtain ⟨p, terms⟩ := step
  cases member <;> cases terms <;> simp [contextInstance] at h
  case var.cons name ty v rest =>
    cases rest <;> simp [contextInstance] at h
    obtain ⟨value, i, _, hit⟩ := h
    split at hit
    · rename_i q n t _
      simp at hit
      obtain ⟨⟨⟨⟨rfl, _⟩, _⟩, presentMember⟩, _⟩ := hit
      rw [value] at eq
      have patterns := exact_patterns env [.var name ty] [v] (by simp [eq])
      simp only [literalHolds, groundLiteral, patterns, bind, Option.bind, present,
        List.any_eq_true] at presentMember
      obtain ⟨f, hf, matchFact⟩ := presentMember
      rw [exact_match _ _ _ matchFact] at hf
      exact hf
    · contradiction

private theorem assumed_base (bundle : SemanticBundle) (request : BundleRequest)
    (inv : DataInvariantAst) (known : List Fact) (step : Fact)
    (holds : holdsInvariant bundle request inv = true)
    (sub : ∀ f ∈ known, f ∈ requestFacts bundle request)
    (ctx : ∀ f ∈ request.contextFacts, f ∈ requestFacts bundle request)
    (h : assumedEntails bundle request inv known step = true) :
    step ∈ requestFacts bundle request := by
  simp only [assumedEntails, Bool.and_eq_true, Bool.not_eq_true, List.any_eq_true] at h
  obtain ⟨⟨⟨pol, _⟩, active⟩, ⟨branch, env⟩, instanceOf, negative, accepted⟩ := h
  simp [holdsInvariant, active, List.all_eq_true, pol] at holds
  have transfer : ∀ xs : List Fact, (∀ f ∈ xs, f ∈ requestFacts bundle request) →
      branch.all (literalHolds xs env) = true → inv.conclusion.all (literalHolds (requestFacts bundle request) env) = true := by
    intro xs hx sat
    have body : branch.all (literalHolds (requestFacts bundle request) env) = true := by
      apply List.all_eq_true.mpr
      intro lit hl
      exact positive_literal_mono hx env lit (List.all_eq_true.mp negative lit hl) (List.all_eq_true.mp sat lit hl)
    have test := holds branch env instanceOf
    have neg : inv.negated = false := by cases h : inv.negated <;> simp [h] at pol ⊢
    rcases test with ⟨lit,hl,hf⟩ | ok
    · rw [List.all_eq_true.mp body lit hl] at hf
      contradiction
    · simpa [neg] using ok
  unfold assumedInstance at accepted
  split at accepted
  · rename_i p terms eq
    simp only [Bool.and_eq_true, beq_iff_eq] at accepted
    obtain ⟨⟨name, values⟩, sat⟩ := accepted
    have result := transfer known sub sat
    rw [eq] at result
    simp only [List.all_cons, Bool.and_eq_true, literalHolds, groundLiteral,
      exact_patterns env terms step.terms values, bind, Option.bind, present, List.any_eq_true] at result
    obtain ⟨f, hf, matched⟩ := result.1
    rw [exact_match _ _ _ matched, name] at hf
    exact hf
  · rename_i l r eq
    simp only [Bool.and_eq_true, Bool.or_eq_true] at accepted
    have result := transfer (known ++ request.contextFacts) (by
      intro f hf
      exact (List.mem_append.mp hf).elim (sub f) (ctx f)) accepted.1.1
    rw [eq] at result
    have same : termValue env [] l = termValue env [] r := by
      cases a : termValue env [] l <;> cases b : termValue env [] r <;>
        simp [literalHolds, groundLiteral, a, b, compareValues] at result ⊢
      split at result <;> simp_all
    exact accepted.2.elim (fun left => ctx step (context_sound _ _ _ _ _ _ _ left same))
      (fun right => ctx step (context_sound _ _ _ _ _ _ _ right same.symm))
  · contradiction


def positiveClosure (bundle : SemanticBundle) (request : BundleRequest) (full : List Fact) (f : Fact) : Prop :=
  let base := requestFacts bundle request
  let rules := positiveRules request.runtimeBindings bundle.rules.all base replayable
  f ∈ evalStratum base rules ∨ (synthesizesAuthorize bundle = true ∧ f.predicate = "authorize" ∧
    (Fact.mk "allow" f.terms) ∈ evalStratum base rules ∧ (Fact.mk "deny" f.terms) ∉ full)

theorem assumedWitness_positive_sound (bundle : SemanticBundle) (request : BundleRequest)
    (full : List Fact) (citations : List ProofAssumption) (steps : List ProofStep)
    (ctx : ∀ f ∈ request.contextFacts, f ∈ requestFacts bundle request)
    (holds : ∀ inv ∈ bundle.dataInvariants, assumptionOf inv ∈ citations →
      holdsInvariant bundle request inv = true)
    (accepted : replaySteps bundle request full
      (positiveRules request.runtimeBindings bundle.rules.all (requestFacts bundle request) replayable) citations [] steps = true) :
    ∀ f ∈ steps.map ProofStep.fact, (pureBase bundle f = true → f ∈ requestFacts bundle request) ∧
      positiveClosure bundle request full f := by
  let base := requestFacts bundle request
  let rules := positiveRules request.runtimeBindings bundle.rules.all base replayable
  let sound := fun f => (pureBase bundle f = true → f ∈ base) ∧ positiveClosure bundle request full f
  have replay : ∀ (todo : List ProofStep) (known : List Fact), (∀ f ∈ known, sound f) →
      replaySteps bundle request full rules citations known todo = true →
      ∀ f ∈ todo.map ProofStep.fact, sound f := by
    intro todo
    induction todo with
    | nil => simp
    | cons step rest ih =>
      intro known prior ok
      simp only [replaySteps, Bool.and_eq_true] at ok
      have closure : ∀ f ∈ known, f.predicate ≠ "authorize" → f ∈ evalStratum base rules := by
        intro f hf name
        exact (prior f hf).2.elim id (fun auth => False.elim (name auth.2.1))
      have head : sound step.fact := by
        have grounded : step.fact ∈ base → sound step.fact := fun hf =>
          ⟨fun _ => hf, Or.inl ((evalStratum_correct _ _ _).mpr (.base _ hf))⟩
        unfold replayStep at ok
        split at ok
        · obtain ⟨inv, decl, test⟩ := List.any_eq_true.mp ok.1
          simp only [Bool.and_eq_true, List.contains_iff] at test
          apply grounded
          apply assumed_base _ _ _ _ _ (holds inv decl test.1.2) _ ctx test.2
          intro f hf
          exact (prior f (List.mem_filter.mp hf).1).1 (List.mem_filter.mp hf).2
        · simp only [Bool.or_eq_true, Bool.and_eq_true, List.contains_iff, bne_iff_ne, beq_iff_eq,
            Bool.not_eq_true] at ok
          rcases ok.1 with (hf | derived) | auth
          · exact grounded hf
          · obtain ⟨r, hr, eq, enabled⟩ := (enabledHead_iff _ _ _ _).mp derived
            obtain ⟨source, hs, _, _, _, _, _, instanceOf, neg⟩ := (positiveRules_iff _ _ _ _ replayable (fun _ h => h)).mp hr
            obtain ⟨_, _, _, _, shape⟩ := instantiate_parts _ _ _ _ _ instanceOf
            have name : source.predicate = step.fact.predicate := by rw [← eq, shape]
            refine ⟨fun pure => ?_, Or.inl ?_⟩
            · simp [pureBase, List.any_eq_true] at pure
              exact False.elim (pure.1.2 source hs name)
            · rw [← eq]
              apply (evalStratum_correct _ _ _).mpr
              have matchesAll := ((enabled_iff _ _ _).mp enabled).1
              have existsWitness : ∀ p, ∃ f, p ∈ r.positive → f ∈ known.filter (fun f => !synthesizesAuthorize bundle || f.predicate != "authorize") ∧ p.matches f = true := by
                intro p
                by_cases hp : p ∈ r.positive
                · obtain ⟨f,hf,m⟩ := matchesAll p hp
                  exact ⟨f,fun _ => ⟨hf,m⟩⟩
                · exact ⟨default,fun h => False.elim (hp h)⟩
              let witness := fun p => Classical.choose (existsWitness p)
              apply Derives.rule r hr witness
              · exact fun p hp => (Classical.choose_spec (existsWitness p) hp).2
              · intro p hp
                have m := Classical.choose_spec (existsWitness p) hp
                apply (evalStratum_correct _ _ _).mp
                obtain ⟨inKnown, allowed⟩ := List.mem_filter.mp m.1
                rcases (prior _ inKnown).2 with derived | synth
                · exact derived
                · simp only [Bool.or_eq_true, beq_iff_eq, bne_iff_ne] at allowed
                  exact False.elim (allowed.elim (by simp [synth.1]) (fun h => h synth.2.1))
              · simp [neg]
          · refine ⟨fun pure => ?_, Or.inr ⟨auth.1.1.1, auth.1.1.2, closure _ auth.1.2 (by simp), by simpa using auth.2⟩⟩
            simp [pureBase, auth.1.1.1, auth.1.1.2] at pure
      intro f hf
      simp only [List.map_cons, List.mem_cons] at hf
      rcases hf with rfl | hf
      · exact head
      · apply ih _ _ ok.2 f hf
        intro x hx
        rcases List.mem_cons.mp hx with rfl | hx
        · exact head
        · exact prior x hx
  exact replay steps [] (by simp) accepted

end VerdictSpec
