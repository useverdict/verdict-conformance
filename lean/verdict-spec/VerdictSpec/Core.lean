import VerdictSpec.Types

namespace VerdictSpec

inductive PatternTerm where
  | exact (value : GroundValue)
  | any (typeName : Option String)
  deriving Repr, DecidableEq

def PatternTerm.matches (term : PatternTerm) (actual : GroundValue) : Bool :=
  match term with
  | .exact expected => expected == actual
  | .any typeName => typeName.elim true (· == actual.typeName)

/-- A wildcard is an existential match at its tuple position. -/
structure Pattern where
  predicate : String
  terms : List PatternTerm
  deriving Repr, DecidableEq

def Pattern.matches (pattern : Pattern) (fact : Fact) : Bool :=
  pattern.predicate == fact.predicate &&
  pattern.terms.length == fact.terms.length &&
  (pattern.terms.zip fact.terms).all fun (expected, actual) =>
    expected.matches actual

structure GroundRule where
  head : Fact
  positive : List Pattern
  negative : List Pattern
  deriving Repr, DecidableEq

abbrev Strata := List (List GroundRule)

def present (facts : List Fact) (pattern : Pattern) : Bool :=
  facts.any pattern.matches

def enabled (lower known : List Fact) (rule : GroundRule) : Bool :=
  rule.positive.all (present known) &&
  rule.negative.all (fun p => !present lower p)

def enabledHead (lower known : List Fact) (rules : List GroundRule) (fact : Fact) : Bool :=
  rules.any fun r => r.head == fact && enabled lower known r

/-- Each successful step consumes one candidate head. Only completed lower strata
    are inspected by negative premises. -/
def saturate (lower : List Fact) (rules : List GroundRule) :
    Nat → List Fact → List Fact → List Fact
  | 0, known, _ => known
  | fuel + 1, known, remaining =>
    match remaining.find? (enabledHead lower known rules) with
    | none => known
    | some fact => saturate lower rules fuel (fact :: known) (remaining.filter (· != fact))

def headUniverse (rules : List GroundRule) : List Fact :=
  unique (rules.map GroundRule.head)

def possibleRules (lower : List Fact) (rules : List GroundRule) : List GroundRule :=
  let heads := unique (rules.map fun r => r.head.predicate)
  rules.filter fun r => r.positive.all fun p => heads.contains p.predicate || present lower p

def evalStratum (lower : List Fact) (rules : List GroundRule) : List Fact :=
  let rules := possibleRules lower rules
  let pending := (headUniverse rules).filter (fun f => !lower.contains f)
  saturate lower rules pending.length lower pending

def evalGround (strata : Strata) (facts : List Fact) : List Fact :=
  match strata with
  | [] => facts
  | rules :: rest => evalGround rest (evalStratum facts rules)

/-- Declarative derivations use existential positive witnesses and the absence
    of any matching tuple in completed lower strata. -/
inductive Derives (lower : Fact → Prop) (rules : List GroundRule) : Fact → Prop where
  | base (fact : Fact) : lower fact → Derives lower rules fact
  | rule (r : GroundRule) (member : r ∈ rules) (witness : Pattern → Fact)
      (matching : ∀ p ∈ r.positive, p.matches (witness p) = true)
      (premises : ∀ p ∈ r.positive, Derives lower rules (witness p))
      (negative : ∀ p ∈ r.negative, ∀ f, lower f → p.matches f = false) :
      Derives lower rules r.head

def ProgramDerives : Strata → (Fact → Prop) → Fact → Prop
  | [], base => base
  | rules :: rest, base => ProgramDerives rest (Derives base rules)

abbrev Variable := String × String
abbrev VariableBindings := List (Variable × GroundValue)

def termValue (bindings : VariableBindings) (globals : Bindings) : RuleTerm → Option GroundValue
  | .const value => some value
  | .var name typeName => bindings.lookup (name, typeName)
  | .global name _ => globals.lookup name
  | .wildcard _ => none

def patternTerm (bindings : VariableBindings) (globals : Bindings) : RuleTerm → Option PatternTerm
  | .wildcard typeName => some (.any typeName)
  | term => (termValue bindings globals term).map .exact

def termVars : RuleTerm → List (String × String)
  | .var name typeName => [(name, typeName)]
  | _ => []

def termConstants : RuleTerm → List GroundValue
  | .const value => [value]
  | _ => []

def leafTerms : ConditionAst → List RuleTerm
  | .atom _ terms | .not _ terms => terms
  | .cmp _ left right => [left, right]
  | _ => []

/- Distribute conjunction over disjunction so each alternative is grounded
    independently, including variables local to a single alternative. -/
mutual
  def branches : ConditionAst → List (List ConditionAst)
    | .and items => conjunctions items
    | .or items => alternatives items
    | leaf => [[leaf]]

  def conjunctions : List ConditionAst → List (List ConditionAst)
    | [] => [[]]
    | item :: rest =>
      (branches item).flatMap fun left => (conjunctions rest).map (left ++ ·)

  def alternatives : List ConditionAst → List (List ConditionAst)
    | [] => []
    | item :: rest => branches item ++ alternatives rest
end

def ruleBranches (rule : RuleAst) : List (List ConditionAst) :=
  rule.body.elim [[]] branches

def activeDomain (rules : List RuleAst) (facts : List Fact) (globals : Bindings) : List GroundValue :=
  unique (facts.flatMap Fact.terms ++ globals.map Prod.snd ++
    rules.flatMap fun r => (r.terms ++ (ruleBranches r).flatten.flatMap leafTerms).flatMap termConstants)

def branchTerms (rule : RuleAst) (branch : List ConditionAst) : List RuleTerm :=
  rule.terms ++ branch.flatMap leafTerms

def branchVars (rule : RuleAst) (branch : List ConditionAst) : List Variable :=
  unique ((branchTerms rule branch).flatMap termVars)

def isBound (bound : List Variable) : RuleTerm → Bool
  | .const _ | .global _ _ => true
  | .var name typeName => bound.contains (name, typeName)
  | .wildcard _ => false

def isVariable : RuleTerm → Bool
  | .var _ _ => true
  | _ => false

def isWildcard : RuleTerm → Bool
  | .wildcard _ => true
  | _ => false

def ready (bound : List Variable) : ConditionAst → Bool
  | .atom _ _ => true
  | .not _ terms => terms.all fun t => isWildcard t || isBound bound t
  | .cmp .eq l r =>
    (isBound bound l && (isBound bound r || isVariable r)) ||
      (isBound bound r && isVariable l)
  | .cmp _ l r => isBound bound l && isBound bound r
  | _ => false

def bindStep (bound : List Variable) (leaf : ConditionAst) : List Variable :=
  match leaf with
  | .atom _ terms => terms.flatMap termVars ++ bound
  | .cmp .eq l r =>
    if ready bound leaf then termVars l ++ termVars r ++ bound else bound
  | _ => bound

/-- Every ready binding is propagated. A conjunction with n literals needs at
    most n rounds to propagate dependencies between its positive binders. -/
def boundAfter (branch : List ConditionAst) : Nat → List Variable
  | 0 => []
  | n + 1 => branch.foldl bindStep (boundAfter branch n)

def safeBranch (rule : RuleAst) (branch : List ConditionAst) : Bool :=
  let bound := boundAfter branch branch.length
  branch.all (ready bound) && rule.terms.all (isBound bound) &&
    (branchVars rule branch).all bound.contains

def ruleSafe (rule : RuleAst) : Bool :=
  !rule.terms.any isWildcard && (ruleBranches rule).all (safeBranch rule)

def assignments (domain : List GroundValue) : List Variable → List VariableBindings
  | [] => [[]]
  | key :: rest =>
    (domain.filter (fun value => value.typeName == key.2)).flatMap fun value =>
      (assignments domain rest).map ((key, value) :: ·)

inductive GroundLiteral where
  | positive (pattern : Pattern)
  | negative (pattern : Pattern)
  | comparison
  deriving Repr

def groundLiteral (bindings : VariableBindings) (globals : Bindings) :
    ConditionAst → Option GroundLiteral
  | .atom predicate terms => do
    let args ← terms.mapM (patternTerm bindings globals)
    some (.positive ⟨predicate, args⟩)
  | .not predicate terms => do
    let args ← terms.mapM (patternTerm bindings globals)
    some (.negative ⟨predicate, args⟩)
  | .cmp op left right => do
    let a ← termValue bindings globals left
    let b ← termValue bindings globals right
    if compareValues op a b then some .comparison else none
  | _ => none

def positivePattern : GroundLiteral → Option Pattern
  | .positive p => some p
  | _ => none

def negativePattern : GroundLiteral → Option Pattern
  | .negative p => some p
  | _ => none

def instantiate (globals : Bindings) (rule : RuleAst) (branch : List ConditionAst)
    (bindings : VariableBindings) : Option GroundRule := do
  let head ← rule.terms.mapM (termValue bindings globals)
  let literals ← branch.mapM (groundLiteral bindings globals)
  some ⟨⟨rule.predicate, head⟩, literals.filterMap positivePattern,
    literals.filterMap negativePattern⟩

def groundRule (domain : List GroundValue) (globals : Bindings) (rule : RuleAst) : List GroundRule :=
  (ruleBranches rule).flatMap fun branch =>
    (assignments domain (branchVars rule branch)).filterMap (instantiate globals rule branch)

/-- Source instances quantify over any typed values, independently of the
    finite active domain used by the evaluator. -/
inductive TypedAssignment : List Variable → VariableBindings → Prop where
  | nil : TypedAssignment [] []
  | cons (key : Variable) (value : GroundValue) (keys : List Variable) (rest : VariableBindings) :
    value.typeName = key.2 → TypedAssignment keys rest →
      TypedAssignment (key :: keys) ((key, value) :: rest)

def SourceInstance (globals : Bindings) (rule : RuleAst) (ground : GroundRule) : Prop :=
  ∃ branch ∈ ruleBranches rule, ∃ bindings,
    TypedAssignment (branchVars rule branch) bindings ∧
    instantiate globals rule branch bindings = some ground

inductive SourceDerives (lower : Fact → Prop) (rules : List RuleAst) (globals : Bindings) :
    Fact → Prop where
  | base (f : Fact) : lower f → SourceDerives lower rules globals f
  | rule (source : RuleAst) (r : GroundRule) (member : source ∈ rules)
      (instanceOf : SourceInstance globals source r) (witness : Pattern → Fact)
      (matching : ∀ p ∈ r.positive, p.matches (witness p) = true)
      (premises : ∀ p ∈ r.positive, SourceDerives lower rules globals (witness p))
      (negative : ∀ p ∈ r.negative, ∀ f, lower f → p.matches f = false) :
      SourceDerives lower rules globals r.head

def SourceProgramDerives (globals : Bindings) :
    List (List RuleAst) → (Fact → Prop) → Fact → Prop
  | [], base => base
  | rules :: rest, base => SourceProgramDerives globals rest (SourceDerives base rules globals)

mutual
  def dependencies : ConditionAst → List (String × Bool)
    | .atom predicate _ => [(predicate, false)]
    | .not predicate _ => [(predicate, true)]
    | .cmp _ _ _ => []
    | .and items | .or items => dependencyItems items
  def dependencyItems : List ConditionAst → List (String × Bool)
    | [] => []
    | item :: rest => dependencies item ++ dependencyItems rest
end

def sourceSkeleton (rule : RuleAst) : GroundRule :=
  let deps := rule.body.elim [] dependencies
  ⟨⟨rule.predicate, []⟩, (deps.filter (! ·.2)).map (fun d => ⟨d.1, []⟩),
    (deps.filter (·.2)).map (fun d => ⟨d.1, []⟩)⟩

def rankOf (ranks : List (String × Nat)) (predicate : String) : Nat :=
  (ranks.lookup predicate).getD 0

def requiredRank (ranks : List (String × Nat)) (rule : GroundRule) : Nat :=
  let positive := rule.positive.map fun p => rankOf ranks p.predicate
  let negative := rule.negative.map fun p => rankOf ranks p.predicate + 1
  (positive ++ negative).foldl max 0

def headPredicates (rules : List GroundRule) : List String :=
  unique (rules.map fun r => r.head.predicate)

def rankTable (rules : List GroundRule) (predicates : List String) :
    Nat → List (String × Nat)
  | 0 => predicates.map (·, 0)
  | n + 1 =>
    let old := rankTable rules predicates n
    predicates.map fun predicate =>
      let dependencies := (rules.filter (·.head.predicate == predicate)).map (requiredRank old)
      (predicate, dependencies.foldl max (rankOf old predicate))

def stratify (rules : List GroundRule) : Except String Strata := do
  let predicates := headPredicates rules
  let ranks := rankTable rules predicates predicates.length
  if rules.any (fun r => requiredRank ranks r > rankOf ranks r.head.predicate) then
    throw "Program is not stratified"
  else
    pure ((List.range (predicates.length + 1)).map fun n =>
      rules.filter fun r => rankOf ranks r.head.predicate == n)

def sourceStrata (rules : List RuleAst) : Except String (List (List RuleAst)) := do
  let skeletons := rules.map sourceSkeleton
  let predicates := headPredicates skeletons
  let ranks := rankTable skeletons predicates predicates.length
  if skeletons.any (fun r => requiredRank ranks r > rankOf ranks r.head.predicate) then
    throw "Program is not stratified"
  else
    pure ((List.range (predicates.length + 1)).map fun n =>
      rules.filter fun r => rankOf ranks r.predicate == n)

def elaborate (rules : List RuleAst) (facts : List Fact) (globals : Bindings) : Except String Strata := do
  if !rules.all ruleSafe then throw "Unsafe rule"
  let strata ← sourceStrata rules
  let domain := activeDomain rules facts globals
  pure (strata.map fun rs => rs.flatMap (groundRule domain globals))

def evalCore (rules : List RuleAst) (facts : List Fact) (globals : Bindings) : Except String (List Fact) := do
  let strata ← elaborate rules facts globals
  pure (evalGround strata (unique facts))

def evalAuthorize (facts : List Fact) (actor : GroundValue) (action : String)
    (resource : GroundValue) : Bool :=
  let terms := [actor, .string action, resource]
  facts.contains ⟨"allow", terms⟩ && !facts.contains ⟨"deny", terms⟩

end VerdictSpec
