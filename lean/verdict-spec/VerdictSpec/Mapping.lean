import VerdictSpec.Types

namespace VerdictSpec

def cell (row : Row) (column : String) : Option GroundValue :=
  (row.lookup column).join

mutual
  def evalWhere (row : Row) : WhereAst → Bool
    | .isNull column => (cell row column).isNone
    | .isNotNull column => (cell row column).isSome
    | .cmp column op value =>
      (cell row column).elim false (fun actual => compareValues op actual value)
    | .and items => allWhere row items
    | .or items => anyWhere row items

  def allWhere (row : Row) : List WhereAst → Bool
    | [] => true
    | item :: rest => evalWhere row item && allWhere row rest

  def anyWhere (row : Row) : List WhereAst → Bool
    | [] => false
    | item :: rest => evalWhere row item || anyWhere row rest
end

def coerce (entities : List String) (termType : String) (value : GroundValue) : GroundValue :=
  if entities.contains termType then
    match value with
    | .string id | .identity _ id => .identity termType id
    | other => other
  else value

def projectRow (entities : List String) (mapping : TableMappingDecl) (row : Row) : Option Fact := do
  if !(mapping.whereClause.elim true (evalWhere row)) then none else
    let terms ← mapping.columns.mapM fun column =>
      (cell row column.column).map (coerce entities column.termType)
    some ⟨mapping.predicate, terms⟩

def mappedFacts (entities : List String) (mappings : List TableMappingDecl)
    (tables : List PhysicalTable) : List Fact :=
  mappings.flatMap fun mapping =>
    tables.flatMap fun table =>
      if table.tableName = mapping.tableName then
        table.rows.filterMap (projectRow entities mapping)
      else []

/-- The caller selects eligible context facts from the predicate declarations.
    The union contains only fully populated ground tuples. -/
def projectTables (entities : List String) (mappings : List TableMappingDecl)
    (tables : List PhysicalTable) (context : List Fact) : List Fact :=
  unique (mappedFacts entities mappings tables ++ context)

end VerdictSpec
