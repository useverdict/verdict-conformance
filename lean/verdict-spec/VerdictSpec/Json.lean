import VerdictSpec.Script

open Lean

namespace VerdictSpec

private def field (j : Json) (name : String) : Except String Json := j.getObjVal? name
private def str (j : Json) (name : String) : Except String String := field j name >>= Json.getStr?
private def arr (j : Json) (name : String) (parse : Json → Except String α) :
    Except String (List α) := do
  let values ← field j name >>= Json.getArr?
  values.toList.mapM parse

private def optional (j : Json) (name : String) (parse : Json → Except String α) :
    Except String (Option α) :=
  match j.getObjVal? name with
  | .ok value => some <$> parse value
  | .error _ => pure none

private def record (j : Json) (parse : Json → Except String α) :
    Except String (List (String × α)) := do
  let fields ← j.getObj?
  let pairs := fields.fold (fun acc key value => (key, value) :: acc) []
  pairs.mapM fun (key, value) => do pure (key, ← parse value)

private def int64 (value : String) : Except String Int := do
  let some n := value.toInt? | throw "Expected decimal signed integer"
  if toString n != value then throw "Noncanonical decimal integer"
  if n < -9223372036854775808 || n > 9223372036854775807 then
    throw "Integer outside signed 64-bit range"
  pure n

def parseValue (j : Json) : Except String GroundValue := do
  match ← str j "kind" with
  | "bool" => .bool <$> (field j "value" >>= Json.getBool?)
  | "int" => .int <$> (str j "value" >>= int64)
  | "timestamptz" =>
    let _ ← str j "iso"
    .timestamptz <$> (str j "epochMicros" >>= int64)
  | "string" => .string <$> str j "value"
  | "identity" => pure (.identity (← str j "entityType") (← str j "id"))
  | kind => throw s!"Unknown ground value kind: {kind}"

def parseTerm (j : Json) : Except String RuleTerm := do
  match ← str j "kind" with
  | "var" => pure (.var (← str j "name") (← str j "typeName"))
  | "wildcard" => .wildcard <$> optional j "typeName" Json.getStr?
  | "const" => .const <$> (field j "value" >>= parseValue)
  | "global" => pure (.global (← str j "name") (← str j "typeName"))
  | kind => throw s!"Unknown rule term kind: {kind}"

def parseComparison (j : Json) : Except String ComparisonOp := do
  match ← str j "op" with
  | "eq" => pure .eq
  | "neq" => pure .neq
  | "lt" => pure .lt
  | "lte" => pure .lte
  | "gt" => pure .gt
  | "gte" => pure .gte
  | op => throw s!"Unknown comparison: {op}"

partial def parseCondition (j : Json) : Except String ConditionAst := do
  match ← str j "kind" with
  | "atom" => pure (.atom (← str j "predicate") (← arr j "terms" parseTerm))
  | "not" => pure (.not (← str j "predicate") (← arr j "terms" parseTerm))
  | "cmp" => pure (.cmp (← parseComparison j)
      (← field j "left" >>= parseTerm) (← field j "right" >>= parseTerm))
  | "and" => .and <$> arr j "items" parseCondition
  | "or" => .or <$> arr j "items" parseCondition
  | kind => throw s!"Unknown condition kind: {kind}"

def parseRule (j : Json) : Except String RuleAst := do
  let head ← field j "head"
  pure ⟨← str j "id", ← str head "predicate", ← arr head "terms" parseTerm,
    ← optional j "body" parseCondition⟩

def parseFact (j : Json) : Except String Fact := do
  let predicate ← str j "predicate"
  let relation ← optional j "relation" Json.getStr?
  pure ⟨relation.getD predicate, ← arr j "terms" parseValue⟩

partial def parseWhere (j : Json) : Except String WhereAst := do
  match ← str j "kind" with
  | "is_null" => .isNull <$> str j "column"
  | "is_not_null" => .isNotNull <$> str j "column"
  | "cmp" => pure (.cmp (← str j "column") (← parseComparison j)
      (← field j "value" >>= parseValue))
  | "and" => .and <$> arr j "items" parseWhere
  | "or" => .or <$> arr j "items" parseWhere
  | kind => throw s!"Unknown where condition kind: {kind}"

def parseMapping (j : Json) : Except String TableMappingDecl := do
  let columns ← arr j "columns" fun c => do pure ⟨← str c "column", ← str c "termType"⟩
  pure ⟨← str j "predicate", ← str j "tableName", columns, ← optional j "where" parseWhere⟩

def parsePhysicalTable (j : Json) : Except String PhysicalTable := do
  let rows ← arr j "rows" fun row =>
    record row fun value => if value.isNull then pure none else some <$> parseValue value
  let columns ← arr j "columns" fun col => do
    pure ⟨← str col "name", ← str col "sqlType", ← field col "nullable" >>= Json.getBool?⟩
  pure ⟨← str j "tableName", rows, columns⟩

def parsePredicate (j : Json) : Except String PredicateDecl := do
  let context ← optional j "acceptContext" Json.getBool?
  pure ⟨← str j "name", ← arr j "argTypes" Json.getStr?, ← str j "kind", context.getD false⟩

def parseQueryArg (j : Json) : Except String QueryArg := do
  match j.getObjVal? "bound" with
  | .ok value =>
    if (j.getObjVal? "free").toOption.isSome then throw "Invalid query argument"
    .bound <$> parseValue value
  | .error _ => pure (.free (← str j "free") (← optional j "typeName" Json.getStr?))

def parseOperation (j : Json) : Except String (String × Operation) := do
  let id ← str j "id"
  let kind ← str j "kind"
  if kind == "prove" then return (id, .prove (← parseFact j))
  if kind == "sql.exists" && (j.getObjVal? "pairs").toOption.isSome then
    let pairs ← arr j "pairs" fun pair => do
      let terms ← pair.getArr? >>= Array.mapM parseValue
      match terms.toList with
      | [actor, resource] => pure (actor, resource)
      | _ => throw "Invalid correlation pair"
    let actions ← if (j.getObjVal? "fragments").toOption.isSome then
      do
        let fragments ← arr j "fragments" (str · "action")
        if fragments.length != 2 then throw "Invalid fragments"
        pure fragments
    else pure [← str j "action"]
    return (id, .pairedExists pairs actions)
  if kind == "query" then
    let predicate ← str j "predicate"
    let relation ← optional j "relation" Json.getStr?
    return (id, .query (relation.getD predicate) (← arr j "args" parseQueryArg))
  let actor ← field j "actor" >>= parseValue
  let action ← str j "action"
  let op ← match kind with
    | "authorize" => pure (.authorize actor action (← field j "resource" >>= parseValue))
    | "enumerate" => pure (.enumerate actor action (← str j "resourceType"))
    | "filter" => pure (.filter actor action (← arr j "candidates" parseValue))
    | "sql.exists" =>
      let correlated ← field j "correlated" >>= Json.getBool?
      pure (.sqlExists correlated actor action (← arr j "candidateDomain" parseValue))
    | "sql.enumerate" => pure (.sqlEnumerate actor action (← str j "resourceType")
        (← arr j "candidateDomain" parseValue))
    | _ => throw s!"Unknown operation kind: {kind}"
  pure (id, op)

def parseRequest (j : Json) : Except String BundleRequest := do
  pure ⟨← str j "id", ← field j "runtimeBindings" >>= (record · parseValue),
    ← arr j "contextFacts" parseFact, ← arr j "operations" parseOperation⟩

def parseInvariant (j : Json) : Except String DataInvariantAst := do
  pure ⟨← str j "id", ← optional j "label" Json.getStr?, ← str j "rule",
    ← optional j "rationale" Json.getStr?, ← field j "negated" >>= Json.getBool?,
    ← arr j "conclusion" parseCondition, ← optional j "premise" parseCondition⟩

def parseBundle (j : Json) : Except String SemanticBundle := do
  let version ← field j "version" >>= Json.getNat?
  if version != 1 then throw "Unsupported bundle version"
  let level ← str j "level"
  if level != "deductive" && level != "physical-sql" then throw "Unknown bundle level"
  let declarations ← field j "declarations"
  let rules ← field j "rules"
  let ruleFields ← rules.getObj?
  if ruleFields.fold (fun count _ _ => count + 1) (0 : Nat) != 3 then
    throw "Invalid rule groups"
  let decls : Declarations := ⟨← arr declarations "entities" Json.getStr?,
    ← arr declarations "predicates" parsePredicate,
    ← arr declarations "globals" (fun g => do pure ⟨← str g "name", ← str g "typeName"⟩),
    ← arr declarations "tables" parseMapping⟩
  let groups : RuleGroups := ⟨← arr rules "helpers" parseRule,
    ← arr rules "allows" parseRule, ← arr rules "denies" parseRule⟩
  pure ⟨version, ← str j "seed", level, ← arr j "capabilities" Json.getStr?,
    decls, groups, ← str j "renderedPolicyVd",
    ← arr j "groundFacts" parseFact, ← arr j "physicalTables" parsePhysicalTable,
    ← arr j "requests" parseRequest,
    (← optional j "profile" Json.getStr?).getD "authorization",
    (← optional j "negation" Json.getStr?).getD "stratified",
    (← optional j "dataInvariants" (fun v => do (← v.getArr?).toList.mapM parseInvariant)).getD []⟩

def parseWorkerRequest (j : Json) : Except String WorkerRequest := do
  pure ⟨← str j "id", ← field j "bundle" >>= parseBundle⟩

private def pad (width : Nat) (n : Nat) : String :=
  let digits := toString n
  String.mk (List.replicate (width - digits.length) '0') ++ digits

/-- Convert Unix days to a proleptic Gregorian date using 400-year eras.
    Euclidean division gives nonnegative day and microsecond remainders
    on both sides of the Unix epoch. -/
def timestampIso (epoch : Int) : String :=
  let seconds := epoch / 1000000
  let micros := epoch % 1000000
  let days := seconds / 86400
  let clock := seconds % 86400
  let shifted := days + 719468
  let era := shifted / 146097
  let dayOfEra := shifted % 146097
  let yearOfEra := (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146096) / 365
  let dayOfYear := dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
  let monthIndex := (5 * dayOfYear + 2) / 153
  let day := dayOfYear - (153 * monthIndex + 2) / 5 + 1
  let month := monthIndex + (if monthIndex < 10 then 3 else -9)
  let year := era * 400 + yearOfEra + (if month ≤ 2 then 1 else 0)
  let yearText := if year < 0 then "-" ++ pad 6 year.natAbs
    else if year > 9999 then "+" ++ pad 6 year.toNat else pad 4 year.toNat
  let date := yearText ++ "-" ++ pad 2 month.toNat ++ "-" ++ pad 2 day.toNat
  let time := pad 2 (clock / 3600).toNat ++ ":" ++ pad 2 (clock / 60 % 60).toNat ++
    ":" ++ pad 2 (clock % 60).toNat
  date ++ "T" ++ time ++ (if micros == 0 then "" else "." ++ pad 6 micros.toNat) ++ "Z"

def valueJson : GroundValue → Json
  | .bool value => Json.mkObj [("kind", "bool"), ("value", value)]
  | .int value => Json.mkObj [("kind", "int"), ("value", toString value)]
  | .string value => Json.mkObj [("kind", "string"), ("value", value)]
  | .identity entityType id =>
    Json.mkObj [("kind", "identity"), ("entityType", entityType), ("id", id)]
  | .timestamptz epoch =>
    Json.mkObj [("kind", "timestamptz"), ("epochMicros", toString epoch),
      ("iso", timestampIso epoch)]

private def optionalField (key : String) (value : Option String) : List (String × Json) :=
  value.toList.map fun v => (key, .str v)

def proofJson (w : ProofWitness) : Json :=
  let steps := w.steps.map fun s => Json.mkObj
    ([("predicate", .str s.fact.predicate), ("terms", .arr (s.fact.terms.map valueJson).toArray)] ++
      optionalField "assumedBy" s.assumedBy)
  let assumptions := w.assumptions.map fun a => Json.mkObj
    ([("id", .str a.id), ("rule", .str a.rule)] ++ optionalField "label" a.label ++
      optionalField "rationale" a.rationale)
  Json.mkObj ([("kind", .str "proof"), ("value", .bool w.value), ("steps", .arr steps.toArray)] ++
    if assumptions.isEmpty then [] else [("assumptions", .arr assumptions.toArray)])

def resultJson : OperationResult → Json
  | .proof w => proofJson w
  | .boolean value => Json.mkObj [("kind", "boolean"), ("value", value)]
  | .values values => Json.mkObj [("kind", "values"),
      ("values", .arr (values.map valueJson).toArray)]
  | .tuples tuples => Json.mkObj [("kind", "tuples"),
      ("tuples", .arr (tuples.map fun tuple => Json.arr (tuple.map valueJson).toArray).toArray)]

def parseScriptTerm (j : Json) : Except String ScriptPatternTerm := do
  match ← str j "kind" with
  | "exact" => pure (.exact (← field j "value" >>= parseValue))
  | "wildcard" => pure .wildcard
  | "qualified" => pure (.qualified (← str j "typeName"))
  | "named" => pure (.named (← str j "name") (← optional j "typeName" Json.getStr?))
  | _ => throw "Invalid script pattern"

def parseScriptStep (j : Json) : Except String ScriptStep := do
  match ← str j "kind" with
  | "setPolicy" =>
    let mutableRules ← optional j "mutableRules" fun value => do
      (← value.getArr?).toList.mapM fun item => do
        pure (MutableRule.mk (← field item "rule" >>= parseRule) (← arr item "tags" Json.getStr?))
    pure (.setPolicy (← field j "policy" >>= parseBundle) (mutableRules.getD []))
  | "letGlobal" => pure (.letGlobal (← str j "name") (← field j "value" >>= parseValue))
  | "evaluate" =>
    let bindings := (← optional j "runtimeBindings" (record · parseValue)).getD []
    let facts := (← optional j "contextFacts" (fun v => do (← v.getArr?).toList.mapM parseFact)).getD []
    pure (.evaluate ⟨← str j "id", bindings, facts, ← arr j "operations" parseOperation⟩)
  | "mutate" =>
    let deletes ← arr j "deletes" fun d => do
      let pred ← optional d "predicate" Json.getStr?
      pure ⟨pred, ← arr d "terms" parseScriptTerm, ← arr d "tags" Json.getStr?⟩
    let inserts ← arr j "inserts" fun i => do
      pure ⟨← str i "predicate", ← arr i "terms" parseValue, ← arr i "tags" Json.getStr?⟩
    pure (.mutate deletes inserts)
  | _ => throw "Invalid script step"

def parseScriptBundle (j : Json) : Except String ScriptBundle := do
  pure ⟨← field j "version" >>= Json.getNat?, ← str j "seed", ← arr j "steps" parseScriptStep⟩

def executeWorker (j : Json) : WorkerResponse :=
  let id := (str j "id").toOption.getD ""
  if let .ok script := field j "scriptBundle" then
    if (str j "id").toOption.isNone then .error id "invalid-request" "Invalid worker request ID"
    else match parseScriptBundle script >>= evalScript with
      | .error message => .error id "evaluation-error" message
      | .ok requests => .ok id requests
  else match parseWorkerRequest j with
  | .error message => .error id "invalid-request" message
  | .ok request =>
    match evalBundle request.bundle with
    | .error message => .error id "evaluation-error" message
    | .ok requests => .ok id requests

def responseJson : WorkerResponse → Json
  | .error id code message =>
    Json.mkObj [("id", id), ("ok", false),
      ("error", Json.mkObj [("code", code), ("message", message)])]
  | .ok id requests =>
    let requestsJson := requests.map fun (id, operations) =>
      let ops := operations.map fun (opId, result) =>
        Json.mkObj [("id", opId), ("result", resultJson result)]
      Json.mkObj [("id", id), ("operations", .arr ops.toArray)]
    Json.mkObj [("id", id), ("ok", true), ("requests", .arr requestsJson.toArray)]

def workerResponse (line : String) : Json :=
  match Json.parse line with
  | .error message => responseJson (.error "" "invalid-json" message)
  | .ok j =>
    let response := executeWorker j
    match response, parseWorkerRequest j with
    | .ok .., .ok req =>
      if req.bundle.dataInvariants.isEmpty then responseJson response
      else (responseJson response).setObjVal! "holdsDataInvariants"
        (toJson (req.bundle.requests.map (holdsAllInvariants req.bundle)))
    | _, _ => responseJson response

end VerdictSpec
