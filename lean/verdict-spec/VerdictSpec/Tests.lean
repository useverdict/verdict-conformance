import VerdictSpec.Invariant
import VerdictSpec.Json

namespace VerdictSpec

private def edge (a b : String) : Fact := ⟨"edge", [.string a, .string b]⟩
private def reach (a b : String) : Fact := ⟨"reach", [.string a, .string b]⟩
private def x := RuleTerm.var "x" "string"
private def y := RuleTerm.var "y" "string"
private def z := RuleTerm.var "z" "string"

private def recursiveRules : List RuleAst :=
  [⟨"direct", "reach", [x, y], some (.atom "edge" [x, y])⟩,
   ⟨"transitive", "reach", [x, z], some (.and [.atom "reach" [x, y], .atom "edge" [y, z]])⟩,
   ⟨"unblocked", "allow", [x, .const (.string "read"), y],
     some (.and [.atom "reach" [x, y], .not "blocked" [y]])⟩,
   ⟨"override", "deny", [.const (.string "a"), .const (.string "read"), .const (.string "b")], none⟩]

#guard ((do
  let facts ← evalCore recursiveRules [edge "a" "b", edge "b" "a", ⟨"blocked", [.string "a"]⟩] []
  pure (facts.contains (reach "a" "a") &&
    !evalAuthorize facts (.string "a") "read" (.string "b") &&
    !evalAuthorize facts (.string "b") "read" (.string "a") &&
    evalAuthorize facts (.string "b") "read" (.string "b"))) : Except String Bool).toOption == some true

#guard projectTables ["User"] [⟨"member", "members", [⟨"id", "User"⟩],
    some (.cmp "enabled" .eq (.bool true))⟩]
    [⟨"members", [[("id", some (.string "a")), ("enabled", some (.bool true))],
                  [("id", some (.string "a")), ("enabled", some (.bool true))],
                  [("id", none), ("enabled", some (.bool true))],
                  [("id", some (.string "b")), ("enabled", none)]], []⟩] [] ==
    [⟨"member", [.identity "User" "a"]⟩]

#guard coerce ["User"] "User" (.int 42) == .int 42

#guard canonicalValues [.identity "Doc" "z", .string "😀", .int 9223372036854775807,
    .timestamptz 2, .bool true, .int (-9223372036854775808), .string "",
    .timestamptz (-1), .bool false, .bool false] ==
    [.bool false, .bool true, .int (-9223372036854775808), .int 9223372036854775807,
      .timestamptz (-1), .timestamptz 2, .string "", .string "😀", .identity "Doc" "z"]

private def actor := GroundValue.identity "User" "alice"
private def doc (id : String) := GroundValue.identity "Doc" id
private def authorizationFacts : List Fact :=
  [⟨"allow", [actor, .string "read", doc "b"]⟩,
   ⟨"allow", [actor, .string "read", doc "a"]⟩,
   ⟨"allow", [actor, .string "read", doc "d"]⟩,
   ⟨"deny", [actor, .string "read", doc "d"]⟩]

private def valuesOf : OperationResult → List GroundValue
  | .values values => values
  | _ => []

#guard valuesOf (evalOperation authorizationFacts
    (.filter actor "read" [doc "b", doc "d", doc "a", doc "b"])) == [doc "b", doc "a", doc "b"]

#guard valuesOf (evalOperation authorizationFacts (.enumerate actor "read" "Doc")) == [doc "a", doc "b"]

#guard queryMatches [.free "x" (some "Doc"), .free "x" none] [doc "a", doc "a"] [] &&
  !queryMatches [.free "x" none, .free "x" none] [doc "a", doc "b"] []

private def stratifiedRules : List RuleAst :=
  [⟨"visible", "visible", [x], some (.and
     [.atom "edge" [x, .wildcard none], .not "hidden" [x]])⟩,
   ⟨"hidden", "hidden", [x], some (.atom "edge" [x, .const (.string "b")])⟩,
   ⟨"visible-range", "visible", [x], some (.and
     [.atom "edge" [.const (.string "b"), x], .not "hidden" [x]])⟩]

-- A negative dependency must inspect the completed derived relation even
-- when the dependent rule is listed first.
#guard ((do
  let facts ← evalCore stratifiedRules [edge "a" "b", edge "b" "c"] []
  pure (!facts.contains ⟨"visible", [.string "a"]⟩ &&
    facts.contains ⟨"visible", [.string "c"]⟩)) : Except String Bool).toOption == some true

private def unstratifiedRules : List RuleAst :=
  [⟨"negative-cycle", "p", [.const (.string "a")],
    some (.not "p" [.const (.string "a")])⟩]

#guard (evalCore unstratifiedRules [] []).toOption.isNone


private def projectedQuery (args : List QueryArg) : List (List GroundValue) :=
  match evalOperation [⟨"p", [.string "a", .string "a"]⟩,
      ⟨"p", [.string "a", .string "b"]⟩] (.query "p" args) with
  | .tuples rows => rows
  | _ => []

#guard projectedQuery [.bound (.string "a"), .free "y" none] ==
  [[.string "a"], [.string "b"]]
#guard projectedQuery [.bound (.string "a"), .bound (.string "b")] == [[]]
#guard projectedQuery [.free "x" none, .free "x" none] == [[.string "a"]]

private def wildcardRules : List RuleAst :=
  [⟨"typed-negation", "allowed", [], some (.not "p" [.wildcard (some "Node")])⟩]
#guard ((evalCore wildcardRules [⟨"p", [.identity "Other" "a"]⟩] []).toOption
  |>.any (·.contains ⟨"allowed", []⟩))

private def hiddenCycle : List RuleAst :=
  [⟨"hidden-cycle", "p", [], some (.and [.not "p" [],
    .cmp .eq (.const (.int 0)) (.const (.int 1))])⟩]
#guard (evalCore hiddenCycle [] []).toOption.isNone

private def unsafeRules : List RuleAst :=
  [⟨"unsafe", "p", [x], some (.cmp .eq x y)⟩]
#guard (evalCore unsafeRules [⟨"q", [.string "a"]⟩] []).toOption.isNone

#guard timestampIso (-1) == "1969-12-31T23:59:59.999999Z"
#guard timestampIso (-1000000) == "1969-12-31T23:59:59Z"
#guard timestampIso 1 == "1970-01-01T00:00:00.000001Z"
#guard timestampIso 951782400000000 == "2000-02-29T00:00:00Z"
#guard timestampIso 9223372036854775807 == "+294247-01-10T04:00:54.775807Z"
#guard timestampIso (-9223372036854775808) == "-290308-12-21T19:59:05.224192Z"

private def wireInt (value : String) := Lean.Json.mkObj [("kind", "int"), ("value", value)]
#guard (parseValue (wireInt "001")).toOption.isNone
#guard (parseValue (wireInt "-0")).toOption.isNone
#guard (parseValue (wireInt "+1")).toOption.isNone
#guard (parseValue (wireInt "-9223372036854775808")).toOption == some (.int (-9223372036854775808))


private def invariantFixture : SemanticBundle :=
  { version := 1, seed := "case", level := "deductive", capabilities := [],
    declarations := ⟨[], [⟨"member",["string"],"fact",true⟩, ⟨"p",["string"],"fact",false⟩], [], []⟩,
    rules := ⟨[],[],[]⟩, renderedPolicyVd := "", groundFacts := [⟨"p",[.string "a"]⟩],
    physicalTables := [], requests := [],
    dataInvariants := [⟨"current",some "current","assume x = \"a\" if member(x)",none,false,
      [.cmp .eq x (.const (.string "a"))],some (.atom "member" [x])⟩] }

private def contextRequest (facts : List Fact) : BundleRequest := ⟨"r",[],facts,[]⟩
#guard (validateBundle invariantFixture).toOption.isSome
#guard holdsAllInvariants invariantFixture (contextRequest [])
#guard !holdsAllInvariants invariantFixture (contextRequest [⟨"member",[.string "b"]⟩])
#guard holdsAllInvariants invariantFixture (contextRequest [⟨"member",[.string "a"]⟩])
#guard !invariantActive invariantFixture (contextRequest []) (invariantFixture.dataInvariants.head?.getD ⟨"",none,"",none,false,[],none⟩)
private def memberFact : Fact := ⟨"member",[.string "a"]⟩
private def contextProof : ProofWitness :=
  ⟨true,[⟨memberFact,some "current"⟩],invariantFixture.dataInvariants.map assumptionOf⟩
#guard verifyAssumedProofWitness invariantFixture (contextRequest [memberFact]) memberFact contextProof
#guard !verifyAssumedProofWitness invariantFixture (contextRequest []) memberFact contextProof


private def orgFact : Fact := ⟨"doc_org", [.string "doc", .string "org"]⟩
private def tenantFact : Fact := ⟨"rls_tenant", [.string "org"]⟩
private def docGoal : Fact := ⟨"r", [.string "doc"]⟩
private def tenantPolicy : SemanticBundle :=
  let body : List ConditionAst := [.atom "doc_org" [x,y], .atom "rls_tenant" [z]]
  { invariantFixture with
    declarations := ⟨[],[⟨"doc_org",["string","string"],"fact",false⟩,
      ⟨"rls_tenant",["string"],"fact",true⟩,⟨"r",["string"],"derived",false⟩],[],[]⟩
    groundFacts := [orgFact]
    rules := ⟨[⟨"r","r",[x],some (.and (body ++ [.cmp .eq y z]))⟩],[],[]⟩
    dataInvariants := [⟨"tenant",some "tenant","assume y = z if doc_org(x, y) and rls_tenant(z)",
      none,false,[.cmp .eq y z],some (.and body)⟩] }
private def tenantWitness : ProofWitness :=
  ⟨true,[⟨orgFact,none⟩,⟨tenantFact,some "tenant"⟩,⟨docGoal,none⟩],tenantPolicy.dataInvariants.map assumptionOf⟩
#guard verifyAssumedProofWitness tenantPolicy (contextRequest [tenantFact]) docGoal tenantWitness
#guard verifyAssumedProofWitness tenantPolicy (contextRequest [tenantFact]) docGoal ⟨true,[],[]⟩
#guard !verifyAssumedProofWitness tenantPolicy (contextRequest [tenantFact]) docGoal
  { tenantWitness with steps := [⟨orgFact,none⟩,⟨docGoal,none⟩] }

private def generalAuthorize : SemanticBundle :=
  let goal : Fact := ⟨"authorize",[.string "a"]⟩
  { invariantFixture with
    profile := "general"
    declarations := ⟨[],[⟨"allow",["string"],"derived",false⟩,⟨"authorize",["string"],"fact",false⟩],
      [⟨"target","string"⟩],[]⟩
    groundFacts := [goal]
    dataInvariants := []
    rules := ⟨[⟨"allow","allow",[.global "target" "string"],none⟩],[],[]⟩
    requests := [⟨"req",[],[],[("goal",.prove goal)]⟩] }
#guard (evalBundle generalAuthorize).toOption == some [("req",[("goal",.boolean true)])]

end VerdictSpec
