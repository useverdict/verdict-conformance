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

def requestFacts (bundle : SemanticBundle) (request : BundleRequest) : List Fact :=
  let context := request.contextFacts.filter fun fact =>
    bundle.declarations.predicates.any fun decl => decl.name == fact.predicate && decl.acceptContext
  if bundle.level == "physical-sql" then
    projectTables bundle.declarations.entities bundle.declarations.tables bundle.physicalTables context
  else unique (bundle.groundFacts ++ context)

def evalRequest (bundle : SemanticBundle) (request : BundleRequest) :
    Except String (List (String × OperationResult)) := do
  let facts ← evalCore (reachableRules bundle.rules.all request) (requestFacts bundle request) request.runtimeBindings
  pure (request.operations.map fun (id, op) => (id, evalOperation facts op))

def evalBundle (bundle : SemanticBundle) :
    Except String RequestResults := do
  validateBundle bundle
  bundle.requests.mapM fun request => do
    let results ← evalRequest bundle request
    pure (request.id, results)

end VerdictSpec
