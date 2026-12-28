import VerdictSpec.Core

namespace VerdictSpec

private def requireValid (condition : Bool) (message : String) : Except String Unit :=
  if condition then pure () else throw message

private def declarationsLookup (declarations : Declarations) (name : String) : Option PredicateDecl :=
  declarations.predicates.find? (·.name == name)

private def declaredTypes (declarations : Declarations) : List String :=
  ["string", "int", "bool", "timestamptz"] ++ declarations.entities

private def globalTypes (declarations : Declarations) : List (String × String) :=
  declarations.globals.map fun g => (g.name, g.typeName)

private def distinct [BEq α] (items : List α) : Bool :=
  (unique items).length == items.length

private def checkTerm (decls : Declarations) : RuleTerm → Except String (Option String)
  | .const value => pure (some value.typeName)
  | .global name typeName => do
    requireValid ((globalTypes decls).lookup name == some typeName) "Invalid global reference"
    pure (some typeName)
  | .var _ typeName => do
    requireValid ((declaredTypes decls).contains typeName) "Invalid variable type"
    pure (some typeName)
  | .wildcard typeName => do
    requireValid (typeName.elim true (declaredTypes decls).contains) "Invalid wildcard type"
    pure typeName

private def checkAtom (decls : Declarations) (predicate : String) (terms : List RuleTerm) :
    Except String Unit := do
  let actual ← terms.mapM (checkTerm decls)
  if (predicate == "allow" || predicate == "deny") && (declarationsLookup decls predicate).isNone then
    match actual with
    | [some actor, some "string", some resource] =>
      requireValid (decls.entities.contains actor && decls.entities.contains resource)
        "Invalid authorization atom"
    | _ => throw "Invalid authorization atom"
  else
    let some decl := declarationsLookup decls predicate | throw "Unknown predicate"
    requireValid (actual.length == decl.argTypes.length &&
      (actual.zip decl.argTypes).all (fun (a, b) => a.elim true (· == b)))
      "Invalid predicate argument types"

mutual
  private def checkCondition (decls : Declarations) : ConditionAst → Except String Unit
    | .atom p terms | .not p terms => checkAtom decls p terms
    | .cmp op l r => do
      let left ← checkTerm decls l
      let right ← checkTerm decls r
      requireValid (left.isSome && left == right) "Comparison operand types must match"
      match op with
      | .eq | .neq => pure ()
      | _ => requireValid (["int", "timestamptz", "string"].contains (left.getD "")) "Invalid ordering comparison type"
    | .and items | .or items => checkConditions decls items

  private def checkConditions (decls : Declarations) : List ConditionAst → Except String Unit
    | [] => pure ()
    | c :: cs => do
      checkCondition decls c
      checkConditions decls cs
end

mutual
  private def allTerms : ConditionAst → List RuleTerm
    | .and items | .or items => allItemTerms items
    | leaf => leafTerms leaf
  private def allItemTerms : List ConditionAst → List RuleTerm
    | [] => []
    | c :: cs => allTerms c ++ allItemTerms cs
end

private def checkRule (decls : Declarations) (group : String) (rule : RuleAst) : Except String Unit := do
  requireValid (if group == "helpers" then
      (declarationsLookup decls rule.predicate).any (·.kind == "derived")
    else rule.predicate == group) "Invalid rule head predicate"
  checkAtom decls rule.predicate rule.terms
  if let some body := rule.body then checkCondition decls body
  let variables := (rule.terms ++ rule.body.elim [] allTerms).flatMap termVars
  requireValid (variables.all fun (name, typeName) =>
    variables.all fun (other, ty) => name != other || typeName == ty) "Conflicting variable type"
  requireValid (ruleSafe rule) "Unsafe rule"

private def checkFact (decls : Declarations) (context : Bool) (fact : Fact) : Except String Unit := do
  let some decl := declarationsLookup decls fact.predicate | throw "Unknown fact predicate"
  requireValid (decl.kind == "fact" && (!context || decl.acceptContext)) "Invalid fact predicate"
  checkAtom decls fact.predicate (fact.terms.map .const)

mutual
  private def checkWhere (columns : List String) : WhereAst → Except String Unit
    | .isNull column | .isNotNull column | .cmp column _ _ =>
      requireValid (columns.contains column) "Unknown where column"
    | .and items | .or items => checkWhereItems columns items
  private def checkWhereItems (columns : List String) : List WhereAst → Except String Unit
    | [] => pure ()
    | c :: cs => do
      checkWhere columns c
      checkWhereItems columns cs
end

private def checkMapping (decls : Declarations) (tables : List PhysicalTable)
    (mapping : TableMappingDecl) : Except String Unit := do
  let some decl := declarationsLookup decls mapping.predicate | throw "Unknown mapped predicate"
  requireValid (decl.kind == "fact" && mapping.columns.map MappingColumn.termType == decl.argTypes)
    "Invalid table mapping"
  let some table := tables.find? (·.tableName == mapping.tableName) | throw "Unknown mapped table"
  let columns := table.columns.map PhysicalColumn.name
  requireValid (mapping.columns.all (fun c => columns.contains c.column)) "Unknown mapped column"
  for mapped in mapping.columns do
    let some physical := table.columns.find? (·.name == mapped.column) | throw "Unknown mapped column"
    let entity := decls.entities.contains mapped.termType
    if entity || mapped.termType == "string" then
      requireValid (["text", "varchar", "uuid"].contains physical.sqlType) "Invalid physical type"
    if mapped.termType == "int" then
      requireValid (["integer", "bigint", "timestamptz:s", "timestamptz:ms"].contains physical.sqlType)
        "Invalid physical type"
    if entity then
      for row in table.rows do
        match (row.lookup mapped.column).join with
        | none | some (.string _) | some (.identity _ _) => pure ()
        | _ => throw "Invalid entity cell"
  if let some whereClause := mapping.whereClause then checkWhere columns whereClause

private def checkOperation (decls : Declarations) : Operation → Except String Unit
  | .prove goal => do
    let some decl := declarationsLookup decls goal.predicate | throw "Unknown proof predicate"
    requireValid (goal.terms.map GroundValue.typeName == decl.argTypes) "Invalid proof goal"
  | .query predicate args => do
    let some decl := declarationsLookup decls predicate | throw "Unknown query predicate"
    requireValid (args.length == decl.argTypes.length) "Invalid query arity"
    requireValid ((args.zip decl.argTypes).all fun (arg, ty) =>
      match arg with
      | .bound value => value.typeName == ty
      | .free _ typeName => typeName.elim true (· == ty)) "Invalid query argument type"
  | .enumerate _ _ resourceType | .sqlEnumerate _ _ resourceType _ =>
    requireValid (decls.entities.contains resourceType) "Invalid resource type"
  | _ => pure ()

private def checkRequest (decls : Declarations) (request : BundleRequest) : Except String Unit := do
  let types := globalTypes decls
  for (name, value) in request.runtimeBindings do
    requireValid (types.lookup name == some value.typeName) "Invalid runtime binding"
  for (name, _) in types do
    requireValid ((request.runtimeBindings.lookup name).isSome) "Missing global binding"
  for fact in request.contextFacts do checkFact decls true fact
  for (_, op) in request.operations do checkOperation decls op

def validateBundle (bundle : SemanticBundle) : Except String Unit := do
  requireValid (bundle.version == 1 && ["deductive", "physical-sql"].contains bundle.level)
    "Invalid bundle header"
  let capabilities := ["core-deductive", "core-mapped-pg", "core-mapped-sqlite", "pg-stdsql",
    "aot-specialized", "aot-shared", "sql-inline", "correlated", "timestamptz", "int64-full"]
  requireValid (bundle.capabilities.all capabilities.contains) "Invalid capabilities"
  let decls := bundle.declarations
  if bundle.level == "deductive" then
    requireValid (decls.tables.isEmpty && bundle.physicalTables.isEmpty) "Invalid deductive bundle"
  else requireValid bundle.groundFacts.isEmpty "Invalid physical-sql bundle"
  requireValid (distinct (decls.predicates.map PredicateDecl.name) &&
    distinct (decls.globals.map GlobalDecl.name)) "Duplicate declaration"
  for decl in decls.predicates do
    requireValid ((decl.name != "allow" && decl.name != "deny" || decl.argTypes.length != 3) &&
      ["fact", "derived"].contains decl.kind && decl.argTypes.all (declaredTypes decls).contains)
      "Invalid predicate declaration"
  for global in decls.globals do
    requireValid ((declaredTypes decls).contains global.typeName) "Invalid global declaration"
  for rule in bundle.rules.helpers do checkRule decls "helpers" rule
  for rule in bundle.rules.allows do checkRule decls "allow" rule
  for rule in bundle.rules.denies do checkRule decls "deny" rule
  let _ ← sourceStrata bundle.rules.all
  for fact in bundle.groundFacts do checkFact decls false fact
  requireValid (distinct (bundle.physicalTables.map PhysicalTable.tableName)) "Duplicate table name"
  for mapping in decls.tables do checkMapping decls bundle.physicalTables mapping
  for request in bundle.requests do checkRequest decls request

end VerdictSpec
