import Lean

namespace VerdictSpec

inductive GroundValue where
  | bool (value : Bool)
  | int (value : Int)
  | timestamptz (epochMicros : Int)
  | string (value : String)
  | identity (entityType id : String)
  deriving DecidableEq, Repr, Inhabited

instance : BEq GroundValue := ⟨fun a b => decide (a = b)⟩
instance : LawfulBEq GroundValue where
  eq_of_beq := of_decide_eq_true
  rfl := decide_eq_true rfl

def GroundValue.typeName : GroundValue → String
  | .bool _ => "bool"
  | .int _ => "int"
  | .timestamptz _ => "timestamptz"
  | .string _ => "string"
  | .identity entityType _ => entityType

def GroundValue.rank : GroundValue → Nat
  | .bool _ => 0
  | .int _ => 1
  | .timestamptz _ => 2
  | .string _ => 3
  | .identity _ _ => 4

def lexCompare [Ord α] : List α → List α → Ordering
  | [], [] => .eq
  | [], _ :: _ => .lt
  | _ :: _, [] => .gt
  | a :: as, b :: bs =>
    match compare a b with
    | .eq => lexCompare as bs
    | order => order

def compareUtf8 (a b : String) : Ordering :=
  lexCompare a.toUTF8.data.toList b.toUTF8.data.toList

def GroundValue.order (a b : GroundValue) : Ordering :=
  match a, b with
  | .bool x, .bool y => compare x y
  | .int x, .int y | .timestamptz x, .timestamptz y => compare x y
  | .string x, .string y => compareUtf8 x y
  | .identity t x, .identity u y =>
    match compareUtf8 t u with
    | .eq => compareUtf8 x y
    | other => other
  | x, y => compare x.rank y.rank

instance : Ord GroundValue := ⟨GroundValue.order⟩

inductive ComparisonOp where
  | eq | neq | lt | lte | gt | gte
  deriving DecidableEq, Repr

def compareValues (op : ComparisonOp) (a b : GroundValue) : Bool :=
  match op with
  | .eq => a == b
  | .neq => a != b
  | _ =>
    let ordered := match a, b with
      | .int _, .int _ | .string _, .string _ | .timestamptz _, .timestamptz _ => true
      | _, _ => false
    ordered && match op, compare a b with
    | .lt, .lt | .lte, .lt | .lte, .eq
    | .gt, .gt | .gte, .gt | .gte, .eq => true
    | _, _ => false

structure Fact where
  predicate : String
  terms : List GroundValue
  deriving DecidableEq, Repr, Inhabited

instance : BEq Fact := ⟨fun a b => decide (a = b)⟩
instance : LawfulBEq Fact where
  eq_of_beq := of_decide_eq_true
  rfl := decide_eq_true rfl

inductive RuleTerm where
  | var (name typeName : String)
  | wildcard (typeName : Option String)
  | const (value : GroundValue)
  | global (name typeName : String)
  deriving Repr, BEq

inductive ConditionAst where
  | atom (predicate : String) (terms : List RuleTerm)
  | not (predicate : String) (terms : List RuleTerm)
  | cmp (op : ComparisonOp) (left right : RuleTerm)
  | and (items : List ConditionAst)
  | or (items : List ConditionAst)
  deriving Repr, BEq

structure RuleAst where
  id : String
  predicate : String
  terms : List RuleTerm
  body : Option ConditionAst
  deriving Repr, BEq

abbrev Bindings := List (String × GroundValue)
abbrev Row := List (String × Option GroundValue)

inductive WhereAst where
  | isNull (column : String)
  | isNotNull (column : String)
  | cmp (column : String) (op : ComparisonOp) (value : GroundValue)
  | and (items : List WhereAst)
  | or (items : List WhereAst)
  deriving Repr

structure MappingColumn where
  column : String
  termType : String
  deriving Repr

structure TableMappingDecl where
  predicate : String
  tableName : String
  columns : List MappingColumn
  whereClause : Option WhereAst
  deriving Repr

structure PhysicalColumn where
  name : String
  sqlType : String
  nullable : Bool
  deriving Repr

structure PhysicalTable where
  tableName : String
  rows : List Row
  columns : List PhysicalColumn := []
  deriving Repr

structure PredicateDecl where
  name : String
  argTypes : List String
  kind : String
  acceptContext : Bool := false
  deriving Repr

inductive QueryArg where
  | bound (value : GroundValue)
  | free (name : String) (typeName : Option String)
  deriving Repr

inductive Operation where
  | authorize (actor : GroundValue) (action : String) (resource : GroundValue)
  | enumerate (actor : GroundValue) (action resourceType : String)
  | filter (actor : GroundValue) (action : String) (candidates : List GroundValue)
  | sqlExists (correlated : Bool) (actor : GroundValue) (action : String) (candidateDomain : List GroundValue)
  | sqlEnumerate (actor : GroundValue) (action resourceType : String)
      (candidateDomain : List GroundValue)
  | prove (goal : Fact)
  | pairedExists (pairs : List (GroundValue × GroundValue)) (actions : List String)
  | query (predicate : String) (args : List QueryArg)
  deriving Repr

structure BundleRequest where
  id : String
  runtimeBindings : Bindings
  contextFacts : List Fact
  operations : List (String × Operation)
  deriving Repr

structure GlobalDecl where
  name : String
  typeName : String
  deriving Repr

structure Declarations where
  entities : List String
  predicates : List PredicateDecl
  globals : List GlobalDecl
  tables : List TableMappingDecl
  deriving Repr

structure RuleGroups where
  helpers : List RuleAst
  allows : List RuleAst
  denies : List RuleAst
  deriving Repr

def RuleGroups.all (rules : RuleGroups) : List RuleAst :=
  rules.helpers ++ rules.allows ++ rules.denies

structure DataInvariantAst where
  id : String
  label : Option String
  rule : String
  rationale : Option String
  negated : Bool
  conclusion : List ConditionAst
  premise : Option ConditionAst
  deriving Repr

structure ProofAssumption where
  id : String
  label : Option String
  rule : String
  rationale : Option String
  deriving Repr, DecidableEq

structure ProofStep where
  fact : Fact
  assumedBy : Option String := none
  deriving Repr, DecidableEq

structure ProofWitness where
  value : Bool
  steps : List ProofStep
  assumptions : List ProofAssumption := []
  deriving Repr, DecidableEq

structure SemanticBundle where
  version : Nat
  seed : String
  level : String
  capabilities : List String
  declarations : Declarations
  rules : RuleGroups
  renderedPolicyVd : String
  groundFacts : List Fact
  physicalTables : List PhysicalTable
  requests : List BundleRequest
  profile : String := "authorization"
  negation : String := "stratified"
  dataInvariants : List DataInvariantAst := []
  deriving Repr

structure WorkerRequest where
  id : String
  bundle : SemanticBundle
  deriving Repr

inductive OperationResult where
  | proof (witness : ProofWitness)
  | boolean (value : Bool)
  | values (values : List GroundValue)
  | tuples (tuples : List (List GroundValue))
  deriving Repr, DecidableEq

abbrev RequestResults := List (String × List (String × OperationResult))

inductive WorkerResponse where
  | ok (id : String) (requests : RequestResults)
  | error (id code message : String)
  deriving Repr

def unique [BEq α] : List α → List α
  | [] => []
  | a :: rest => if rest.contains a then unique rest else a :: unique rest

def canonicalValues (values : List GroundValue) : List GroundValue :=
  (unique values).mergeSort fun a b => compare a b != .gt

def canonicalTuples (tuples : List (List GroundValue)) : List (List GroundValue) :=
  (unique tuples).mergeSort fun a b => lexCompare a b != .gt

end VerdictSpec
