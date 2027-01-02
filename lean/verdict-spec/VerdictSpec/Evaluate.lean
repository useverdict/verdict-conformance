import VerdictSpec.Invariant
import VerdictSpec.Validate
import VerdictSpec.Mapping

namespace VerdictSpec

def resourceOfType (typeName : String) (value : GroundValue) : Bool :=
  value.typeName == typeName

def authorizedResources (facts : List Fact) (actor : GroundValue)
    (action resourceType : String) : List GroundValue :=
  facts.filterMap fun fact =>
    match fact.terms with
    | [a, .string op, resource] =>
      if fact.predicate == "allow" && a == actor && op == action &&
          resourceOfType resourceType resource && evalAuthorize facts actor action resource
      then some resource else none
    | _ => none

def queryProjection : List QueryArg → List GroundValue → Bindings → Option (List GroundValue)
  | [], [], _ => some []
  | .bound expected :: args, actual :: terms, bindings =>
    if expected == actual then queryProjection args terms bindings else none
  | .free name typeName :: args, actual :: terms, bindings =>
    if !(typeName.elim true (· == actual.typeName)) then none else
      match bindings.lookup name with
      | some expected =>
        if expected == actual then queryProjection args terms bindings else none
      | none => (queryProjection args terms ((name, actual) :: bindings)).map (actual :: ·)
  | _, _, _ => none

def queryMatches (args : List QueryArg) (terms : List GroundValue) (bindings : Bindings) : Bool :=
  (queryProjection args terms bindings).isSome

def evalOperation (facts : List Fact) : Operation → OperationResult
  | .prove goal => .boolean (facts.contains goal)
  | .pairedExists pairs actions => .tuples (canonicalTuples (pairs.map fun (actor, resource) =>
      [actor, resource] ++ actions.map fun action => .bool (evalAuthorize facts actor action resource)))
  | .authorize actor action resource => .boolean (evalAuthorize facts actor action resource)
  | .enumerate actor action resourceType =>
    .values (canonicalValues (authorizedResources facts actor action resourceType))
  | .filter actor action candidates =>
    .values (candidates.filter (evalAuthorize facts actor action))
  | .sqlExists _ actor action domain =>
    .values (canonicalValues (domain.filter (evalAuthorize facts actor action)))
  | .sqlEnumerate actor action resourceType domain =>
    .values (canonicalValues (domain.filter fun resource =>
      resourceOfType resourceType resource && evalAuthorize facts actor action resource))
  | .query predicate args =>
    .tuples (canonicalTuples (facts.filterMap fun fact =>
      if fact.predicate == predicate then queryProjection args fact.terms [] else none))

def evalRequest (bundle : SemanticBundle) (request : BundleRequest) :
    Except String (List (String × OperationResult)) := do
  let facts ← evalCore (reachableRules bundle request) (requestFacts bundle request) request.runtimeBindings
  pure (request.operations.map fun (id, op) =>
    match op with
    | .prove goal => (id, .boolean (proofDecision bundle facts goal))
    | _ => (id, evalOperation facts op))

def evalBundle (bundle : SemanticBundle) :
    Except String RequestResults := do
  validateBundle bundle
  bundle.requests.mapM fun request => do
    let results ← evalRequest bundle request
    pure (request.id, results)


def queryTypes (args : List QueryArg) (types : List String) : List String :=
  let columns := (args.zip types).filterMap fun (arg, ty) =>
    match arg with
    | .free name _ => some (name, ty)
    | _ => none
  (unique (columns.map Prod.fst)).filterMap columns.lookup

def typedResult (bundle : SemanticBundle) (request : BundleRequest)
    (op : Operation) (actual : OperationResult) : Bool :=
  match op, actual with
  | .authorize .., .boolean _ => true
  | .prove goal, .proof w => witnessShape bundle request goal w
  | .enumerate _ _ ty, .values vs | .sqlEnumerate _ _ ty _, .values vs =>
    canonicalValues vs == vs && vs.all (·.typeName == ty)
  | .filter _ _ domain, .values vs => vs.all fun v => domain.any (·.typeName == v.typeName)
  | .sqlExists _ _ _ domain, .values vs =>
    canonicalValues vs == vs && vs.all fun v => domain.any (·.typeName == v.typeName)
  | .query p args, .tuples ts =>
    canonicalTuples ts == ts && bundle.declarations.predicates.any fun d =>
      d.name == p && ts.all (fun t => t.map GroundValue.typeName == queryTypes args d.argTypes)
  | .pairedExists pairs actions, .tuples ts =>
    canonicalTuples ts == ts && ts.all fun t => pairs.any fun (a,r) =>
      t.map GroundValue.typeName == [a.typeName,r.typeName] ++ List.replicate actions.length "bool"
  | _, _ => false

def exactOperation (bundle : SemanticBundle) (request : BundleRequest)
    (op : Operation) (expected actual : OperationResult) : Bool :=
  expected == actual || match op, expected, actual with
    | .prove goal, .boolean value, .proof w =>
      w.value == value && verifyAssumedProofWitness bundle request goal w
    | _, _, _ => false

def guardedConformsOperation (bundle : SemanticBundle) (request : BundleRequest)
    (op : Operation) (expected actual : OperationResult) : Bool :=
  if holdsAllInvariants bundle request then exactOperation bundle request op expected actual
  else expected == actual || typedResult bundle request op actual

def compareOperations (check : Operation → OperationResult → OperationResult → Bool) :
    List (String × Operation) → List (String × OperationResult) → List (String × OperationResult) → Bool
  | [], [], [] => true
  | (id,op)::ops, (refId,expected)::refs, (actualId,actual)::results =>
    id == actualId && id == refId && check op expected actual && compareOperations check ops refs results
  | _, _, _ => false

def guardedConformsRequest (bundle : SemanticBundle) (request : BundleRequest)
    (actual : List (String × OperationResult)) : Bool :=
  match evalRequest bundle request with
  | .error _ => false
  | .ok expected => compareOperations (guardedConformsOperation bundle request) request.operations expected actual

def guardedConformsBundle (bundle : SemanticBundle) (actual : RequestResults) : Bool :=
  bundle.requests.length == actual.length && (bundle.requests.zip actual).all fun (request, id, ops) =>
    request.id == id && guardedConformsRequest bundle request ops

end VerdictSpec
