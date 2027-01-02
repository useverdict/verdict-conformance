import VerdictSpec.Mapping
import VerdictSpec.Validate
namespace VerdictSpec

def requestFacts (bundle : SemanticBundle) (request : BundleRequest) : List Fact :=
  let context := request.contextFacts.filter fun fact =>
    bundle.declarations.predicates.any fun decl => decl.name == fact.predicate && decl.acceptContext
  if bundle.level == "physical-sql" then
    projectTables bundle.declarations.entities bundle.declarations.tables bundle.physicalTables context
  else unique (bundle.groundFacts ++ context)


def proofDecision (bundle : SemanticBundle) (facts : List Fact) (goal : Fact) : Bool :=
  match goal.predicate, goal.terms with
  | "authorize", [actor, .string action, resource] =>
    if synthesizesAuthorize bundle then evalAuthorize facts actor action resource else facts.contains goal
  | _, _ => facts.contains goal

def invariantLeaves (inv : DataInvariantAst) : List ConditionAst :=
  inv.conclusion ++ (inv.premise.elim [[]] branches).flatten

def invariantActive (bundle : SemanticBundle) (request : BundleRequest) (inv : DataInvariantAst) : Bool :=
  (invariantLeaves inv).all fun leaf =>
    (dependencies leaf).all fun (p, _) =>
      !bundle.declarations.predicates.any (fun d => d.name == p && d.acceptContext) ||
      request.contextFacts.any (·.predicate == p)

def literalHolds (facts : List Fact) (env : VariableBindings) (c : ConditionAst) : Bool :=
  match groundLiteral env [] c with
  | some (.positive p) => present facts p
  | some (.negative p) => !present facts p
  | some .comparison => true
  | none => false

def invariantInstances (facts : List Fact) (inv : DataInvariantAst) :=
  let domain := unique (facts.flatMap Fact.terms ++
    ((invariantLeaves inv).flatMap leafTerms).flatMap termConstants)
  (inv.premise.elim [[]] branches).flatMap fun branch =>
    let vars := unique (((branch ++ inv.conclusion).flatMap leafTerms).flatMap termVars)
    (assignments domain vars).map fun env => (branch, env)

def holdsInvariant (bundle : SemanticBundle) (request : BundleRequest) (inv : DataInvariantAst) : Bool :=
  let facts := requestFacts bundle request
  !invariantActive bundle request inv || (invariantInstances facts inv).all fun (branch, env) =>
    !branch.all (literalHolds facts env) || inv.conclusion.all (literalHolds facts env) != inv.negated

def holdsAllInvariants (bundle : SemanticBundle) (request : BundleRequest) : Bool :=
  bundle.dataInvariants.all (holdsInvariant bundle request)

def assumptionOf (inv : DataInvariantAst) : ProofAssumption :=
  ⟨inv.id, inv.label, inv.rule, inv.rationale⟩

def contextInstance (request : BundleRequest) (step : Fact) (env : VariableBindings)
    (branch : List ConditionAst) (member other : RuleTerm) (known : List Fact) : Bool :=
  match member, step.terms with
  | .var name ty, [value] =>
    termValue env [] other == some value && (List.range branch.length).any fun i =>
      match branch[i]? with
      | some (.atom p [.var n t]) =>
        p == step.predicate && n == name && t == ty &&
        literalHolds request.contextFacts env (.atom p [member]) &&
        (branch.eraseIdx i).all (literalHolds known env)
      | _ => false
  | _, _ => false

def assumedInstance (bundle : SemanticBundle) (request : BundleRequest) (inv : DataInvariantAst)
    (known : List Fact) (step : Fact) (branch : List ConditionAst) (env : VariableBindings) : Bool :=
  match inv.conclusion with
  | [.atom p terms] =>
    p == step.predicate && terms.mapM (termValue env []) == some step.terms &&
      branch.all (literalHolds known env)
  | [.cmp .eq l r] =>
    branch.all (literalHolds (known ++ request.contextFacts) env) &&
    bundle.declarations.predicates.any (fun d => d.acceptContext && d.name == step.predicate) &&
      (contextInstance request step env branch l r known || contextInstance request step env branch r l known)
  | _ => false

/-- Absence in a partial certificate cannot establish a negative premise. -/
def negativePremise (facts : List Fact) (env : VariableBindings) (lit : ConditionAst) :=
  match groundLiteral env [] lit with
  | some (.negative _) => literalHolds facts env lit
  | _ => true

def assumedEntails (bundle : SemanticBundle) (request : BundleRequest) (inv : DataInvariantAst)
    (known : List Fact) (step : Fact) : Bool :=
  !inv.negated && inv.premise.isSome && invariantActive bundle request inv &&
    (invariantInstances (requestFacts bundle request) inv).any fun (branch, env) =>
      branch.all (negativePremise (requestFacts bundle request) env) &&
      assumedInstance bundle request inv known step branch env

def positiveAtom : ConditionAst → Bool
  | .atom .. => true
  | _ => false

def replayable : ConditionAst → Bool
  | .atom .. | .cmp .. => true
  | _ => false

def positiveRules (globals : Bindings) (rules : List RuleAst) (base : List Fact)
    (eligible : ConditionAst → Bool := positiveAtom) : List GroundRule :=
  let domain := activeDomain rules base globals
  rules.flatMap fun rule =>
    (ruleBranches rule).flatMap fun branch =>
      if branch.all eligible then
        (assignments domain (branchVars rule branch)).filterMap (instantiate globals rule branch)
      else []

def pureBase (bundle : SemanticBundle) (f : Fact) : Bool :=
  bundle.declarations.predicates.any (fun d => d.name == f.predicate && d.kind == "fact") &&
  !bundle.rules.all.any (·.predicate == f.predicate) &&
  (!synthesizesAuthorize bundle || f.predicate != "authorize")

def replayStep (bundle : SemanticBundle) (request : BundleRequest) (full : List Fact)
    (positive : List GroundRule) (citations : List ProofAssumption) (known : List Fact)
    (step : ProofStep) : Bool :=
  match step.assumedBy with
  | some id => bundle.dataInvariants.any fun inv =>
      inv.id == id && citations.contains (assumptionOf inv) &&
        assumedEntails bundle request inv (known.filter (pureBase bundle)) step.fact
  | none => (requestFacts bundle request).contains step.fact ||
      enabledHead [] (known.filter (fun f => !synthesizesAuthorize bundle || f.predicate != "authorize")) positive step.fact ||
      (synthesizesAuthorize bundle && step.fact.predicate == "authorize" &&
        known.contains ⟨"allow",step.fact.terms⟩ && !full.contains ⟨"deny",step.fact.terms⟩)

def replaySteps (bundle : SemanticBundle) (request : BundleRequest) (full : List Fact)
    (positive : List GroundRule) (citations : List ProofAssumption) (known : List Fact) :
    List ProofStep → Bool
  | [] => true
  | step :: rest => replayStep bundle request full positive citations known step &&
      replaySteps bundle request full positive citations (step.fact :: known) rest

def witnessShape (bundle : SemanticBundle) (request : BundleRequest) (goal : Fact)
    (w : ProofWitness) : Bool :=
  let ids := w.assumptions.map ProofAssumption.id
  let steps := w.steps.map ProofStep.fact
  (w.value || w.steps.isEmpty && w.assumptions.isEmpty) &&
    (steps.isEmpty || steps.contains goal) && unique ids == ids &&
    (w.assumptions.isEmpty || unique steps == steps) &&
    w.assumptions.all (fun a => bundle.dataInvariants.any fun inv =>
      assumptionOf inv == a && invariantActive bundle request inv) &&
    w.steps.all (fun s => s.assumedBy.elim true ids.contains &&
      (bundle.declarations.predicates.any (fun d => d.name == s.fact.predicate &&
        d.argTypes == s.fact.terms.map GroundValue.typeName) ||
      (bundle.profile != "general" && ["allow","deny","authorize"].contains s.fact.predicate &&
        match s.fact.terms with
        | [.identity a _, .string _, .identity r _] =>
          bundle.declarations.entities.contains a && bundle.declarations.entities.contains r
        | _ => false)))

def verifyAssumedProofWitness (bundle : SemanticBundle) (request : BundleRequest)
    (goal : Fact) (w : ProofWitness) : Bool :=
  let base := requestFacts bundle request
  let rules := reachableRules bundle { request with operations := [("goal", .prove goal)] }
  match evalCore rules base request.runtimeBindings with
  | .error _ => false
  | .ok full =>
    witnessShape bundle request goal w && w.value == proofDecision bundle full goal &&
    (if w.steps.isEmpty then !w.value || !w.assumptions.isEmpty ||
      !proofDecision bundle (evalStratum base (positiveRules request.runtimeBindings rules base)) goal
    else replaySteps bundle request full (positiveRules request.runtimeBindings rules base replayable) w.assumptions [] w.steps)

end VerdictSpec
