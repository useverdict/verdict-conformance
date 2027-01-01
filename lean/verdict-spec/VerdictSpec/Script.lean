import VerdictSpec.Evaluate

namespace VerdictSpec

inductive OwnerTag where
  | program | untagged | user (tag : String)
  deriving DecidableEq, Repr

instance : BEq OwnerTag := ⟨fun a b => decide (a = b)⟩
instance : LawfulBEq OwnerTag where
  eq_of_beq := of_decide_eq_true
  rfl := decide_eq_true rfl

inductive ScriptPatternTerm where
  | exact (value : GroundValue)
  | wildcard
  | qualified (typeName : String)
  | named (name : String) (typeName : Option String)
  deriving Repr

structure ScriptDelete where
  predicate : Option String
  terms : List ScriptPatternTerm
  tags : List String
  deriving Repr

structure ScriptInsert where
  predicate : String
  terms : List GroundValue
  tags : List String
  deriving Repr

structure MutableRule where
  rule : RuleAst
  tags : List String
  deriving Repr

inductive ScriptStep where
  | setPolicy (policy : SemanticBundle) (mutableRules : List MutableRule)
  | mutate (deletes : List ScriptDelete) (inserts : List ScriptInsert)
  | letGlobal (name : String) (value : GroundValue)
  | evaluate (request : BundleRequest)
  deriving Repr

structure ScriptBundle where
  version : Nat
  seed : String
  steps : List ScriptStep
  deriving Repr

-- A finite relation represents the graph of the fact-to-owner map.
abbrev Store := List (Fact × OwnerTag)

def activeFacts (store : Store) := unique (store.map Prod.fst)

def matchTerms : List ScriptPatternTerm → List GroundValue → Bindings → Bool
  | [], [], _ => true
  | term :: terms, value :: values, bindings =>
    match term with
    | .exact v => v == value && matchTerms terms values bindings
    | .wildcard => matchTerms terms values bindings
    | .qualified ty => ty == value.typeName && matchTerms terms values bindings
    | .named name ty =>
      ty.elim true (· == value.typeName) &&
      (bindings.lookup name).elim true (· == value) &&
      matchTerms terms values ((name, value) :: bindings)
  | _, _, _ => false

def ScriptDelete.matches (d : ScriptDelete) (fact : Fact) : Bool :=
  d.predicate.elim true fun p => p == fact.predicate && matchTerms d.terms fact.terms []

def ScriptDelete.removes (d : ScriptDelete) (owner : OwnerTag) : Bool :=
  match owner with
  | .program => false
  | .untagged => d.tags.isEmpty
  | .user tag => d.tags.isEmpty || d.tags.contains tag

def applyDelete (store : Store) (d : ScriptDelete) : Store :=
  store.filter fun (fact, owner) => !(d.matches fact && d.removes owner)

def ScriptInsert.entries (i : ScriptInsert) : Store :=
  let fact : Fact := ⟨i.predicate, i.terms⟩
  if i.tags.isEmpty then [(fact, .untagged)] else i.tags.map fun t => (fact, .user t)

def applyInsert (store : Store) (i : ScriptInsert) : Store :=
  if i.entries.all store.contains then store else unique (store ++ i.entries)

def applyBatch (store : Store) (deletes : List ScriptDelete) (inserts : List ScriptInsert) :=
  inserts.foldl applyInsert (deletes.foldl applyDelete store)

abbrev RuleStore := List (RuleAst × OwnerTag)

def activeRules (rules : RuleStore) : RuleGroups :=
  let all := unique (rules.map Prod.fst)
  ⟨all.filter (fun r => r.predicate != "allow" && r.predicate != "deny"),
    all.filter (·.predicate == "allow"), all.filter (·.predicate == "deny")⟩

def applyRuleDelete (rules : RuleStore) (d : ScriptDelete) : RuleStore :=
  rules.filter fun (_, owner) => d.predicate.isSome || !d.removes owner

structure ScriptState where
  policy : SemanticBundle
  store : Store
  rules : RuleStore
  bindings : Bindings

def evaluateStep (state : ScriptState) (request : BundleRequest) :
    Except String (ScriptState × (String × List (String × OperationResult))) := do
  let bindings := request.runtimeBindings ++ state.bindings.filter fun (name, _) =>
    !(request.runtimeBindings.lookup name).isSome
  let request := {request with runtimeBindings := bindings}
  let snapshot := {state.policy with rules := activeRules state.rules, groundFacts := activeFacts state.store, requests := [request]}
  validateBundle snapshot
  let result ← evalRequest snapshot request
  pure (state, request.id, result)

private def checkTags (tags : List String) : Except String Unit := do
  if tags.any (fun tag => tag.isEmpty || tag.startsWith "_") then throw "Reserved tag"

private def checkDelete (policy : SemanticBundle) (d : ScriptDelete) : Except String Unit := do
  if d.tags.length > 1 then throw "Expected at most one delete tag"
  checkTags d.tags
  let some predicate := d.predicate | do
    if d.tags.isEmpty || !d.terms.isEmpty then throw "Invalid tag delete"
    return
  let some decl := policy.declarations.predicates.find? (·.name == predicate) | throw "Unknown predicate"
  if decl.kind != "fact" || d.terms.length != decl.argTypes.length then throw "Invalid delete"
  let mut names : List (String × String) := []
  for (term, ty) in d.terms.zip decl.argTypes do
    match term with
    | .wildcard => pure ()
    | .exact v => if v.typeName != ty then throw "Invalid delete type"
    | .qualified t => if t != ty then throw "Invalid delete type"
    | .named n t =>
      if n.isEmpty || t.getD ty != ty || (names.lookup n).getD ty != ty then throw "Invalid delete type"
      names := (n, ty) :: names

def evalScript (bundle : ScriptBundle) : Except String RequestResults := do
  if bundle.version != 1 then throw "Invalid script version"
  let mut current : Option ScriptState := none
  let mut results := []
  for step in bundle.steps do
    if let .setPolicy policy mutableRules := step then
      if policy.level != "deductive" || !policy.requests.isEmpty then throw "Invalid script policy"
      let store := current.elim [] (·.store.filter (·.2 != .program))
      let store := unique (store ++ policy.groundFacts.map (·, OwnerTag.program))
      let bindings := current.elim [] (·.bindings)
      validateBundle policy
      let mut rules := current.elim [] (·.rules.filter (·.2 != .program))
      rules := rules ++ policy.rules.all.map (·, OwnerTag.program)
      for item in mutableRules do
        checkTags item.tags
        let owners := if item.tags.isEmpty then [OwnerTag.untagged] else item.tags.map OwnerTag.user
        rules := rules ++ owners.map (item.rule, ·)
      rules := unique rules
      validateBundle {policy with rules := activeRules rules, groundFacts := activeFacts store}
      current := some ⟨policy, store, rules, bindings⟩
    else
      let some state := current | throw "Missing policy"
      match step with
      | .mutate deletes inserts =>
        for d in deletes do checkDelete state.policy d
        for i in inserts do
          checkTags i.tags
        validateBundle {state.policy with groundFacts := inserts.map fun i => ⟨i.predicate, i.terms⟩}
        current := some {state with store := applyBatch state.store deletes inserts, rules := deletes.foldl applyRuleDelete state.rules}
      | .letGlobal name value =>
        unless state.policy.declarations.globals.any (fun g => g.name == name && g.typeName == value.typeName) do
          throw "Invalid binding"
        current := some {state with bindings := (name,value) :: state.bindings.filter (·.1 != name)}
      | .evaluate request =>
        let (next, result) ← evaluateStep state request
        current := some next
        results := result :: results
      | .setPolicy _ _ => pure ()
  if current.isNone then throw "Missing policy"
  pure results.reverse

end VerdictSpec
