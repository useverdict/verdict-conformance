import { renderInvariantRule } from "./render-vd.js";
import type {
  DataInvariantAst,
  SemanticBundle,
  GroundValue,
  RuleTerm,
  RuleAst,
  ConditionAst,
  WhereAst,
  ComparisonOp,
  TableMappingDecl,
} from "@useverdict/oracle";

type Fixture = Pick<SemanticBundle, "seed" | "requests" | "physicalTables">;
type Atom = RuleAst["head"];
type Source = {
  name: string;
  types: string[];
  context: boolean;
  mapping?: TableMappingDecl;
  physical?: string[];
};
type Parsed = {
  invariants: DataInvariantAst[];
  sources: Source[];
  rules: RuleAst[];
  globals: SemanticBundle["declarations"]["globals"];
  dialect: "pg" | "sqlite";
  profile: "authorization" | "general";
};
const comparisons = new Map<string, ComparisonOp>([
  ["=", "eq"],
  ["==", "eq"],
  ["!=", "neq"],
  ["<", "lt"],
  ["<=", "lte"],
  [">", "gt"],
  [">=", "gte"],
]);
const scalar = ["string", "int", "bool", "timestamptz"];
const typeName = (name: string) => (name === "boolean" ? "bool" : name);
const valueType = (v: GroundValue) => (v.kind === "identity" ? v.entityType : v.kind);
const termType = (t: RuleTerm) => (t.kind === "const" ? valueType(t.value) : t.typeName);
const signature = (name: string, types: string[]) => JSON.stringify([name, ...types]);

/** Parse the scenario program independently of the SDK and retain its original source. */
export function parseScenarioPolicy(text: string, fixture: Fixture): SemanticBundle {
  const parsed = new Reader(text).program();
  const bundle: SemanticBundle = {
    ...structuredClone(fixture),
    version: 1,
    level: "physical-sql",
    capabilities: [parsed.dialect === "pg" ? "core-mapped-pg" : "core-mapped-sqlite"],
    declarations: { entities: [], predicates: [], globals: parsed.globals, tables: [] },
    profile: parsed.profile,
    rules: { helpers: [], allows: [], denies: [] },
    groundFacts: [],
    renderedPolicyVd: text,
  };
  if (bundle.requests.some((r) => r.operations.some((op) => op.kind.startsWith("sql."))))
    bundle.capabilities.push("sql-inline");
  lower(parsed, bundle);
  return bundle;
}

// Source names may have several type signatures. The oracle needs one declaration
// per signature, and a separate base relation for a table that also has rules.
function lower(parsed: Parsed, bundle: SemanticBundle) {
  const signatures = new Map<string, string[][]>();
  const remember = (name: string, types: string[]) => {
    const options = signatures.get(name) ?? [];
    if (options.some((s) => signature(name, s) === signature(name, types))) return false;
    signatures.set(name, [...options, types]);
    return true;
  };
  for (const source of parsed.sources) {
    remember(source.name, source.types);
    if (!source.mapping) continue;
    const table = bundle.physicalTables.find((t) => t.tableName === source.mapping!.tableName);
    for (const [i, { column }] of source.mapping.columns.entries()) {
      if (table?.columns.find((c) => c.name === column)?.sqlType !== source.physical?.[i])
        throw Error("Physical type mismatch for " + source.mapping.tableName + "." + column);
    }
  }
  const blanketDenials = new Set(
    parsed.rules.filter(
      (rule) =>
        parsed.profile === "authorization" &&
        rule.head.predicate === "deny" &&
        rule.head.terms.length === 3 &&
        rule.head.terms.some((t) => t.kind === "wildcard"),
    ),
  );
  const expanded = new Map<string, RuleAst>();
  const domain = inputDomain(bundle);
  const goals = bundle.requests.flatMap((r) => r.operations.filter((op) => op.kind === "query"));
  let changed = true;
  while (changed) {
    changed = false;
    for (const rule of parsed.rules) {
      for (const candidate of specialize(
        rule,
        signatures,
        domain,
        goals,
        blanketDenials.has(rule),
      )) {
        const types = candidate.head.terms.map((t) => termType(t)!);
        if (remember(candidate.head.predicate, types)) changed = true;
        expanded.set(JSON.stringify(candidate), candidate);
      }
    }
  }
  if (parsed.invariants.length)
    bundle.dataInvariants = parsed.invariants.map((inv) => {
      const body: ConditionAst = {
        kind: "and",
        items: [...inv.conclusion, ...(inv.premise ? [inv.premise] : [])],
      };
      const typed = specialize(
        { id: inv.id, head: { predicate: "", terms: [] }, body },
        signatures,
        domain,
        [],
        false,
      );
      if (typed.length !== 1 || typed[0]!.body?.kind !== "and")
        throw Error("Ambiguous invariant " + inv.id);
      const items = typed[0]!.body.items;
      const result = {
        ...inv,
        conclusion: items.slice(0, inv.conclusion.length),
        ...(inv.premise ? { premise: items.at(-1)! } : {}),
      };
      result.rule = renderInvariantRule(result);
      return result;
    });
  const names = new Map<string, string>();
  const declared = new Set(signatures.keys());
  const fresh = (name: string) => {
    let key = name;
    while (declared.has(key)) key += "_";
    declared.add(key);
    return key;
  };
  const derived = new Set(
    [...expanded.values()].map((r) =>
      signature(
        r.head.predicate,
        r.head.terms.map((t) => termType(t)!),
      ),
    ),
  );
  const entities = new Set<string>();
  for (const [name, options] of signatures) {
    for (const [i, types] of options.entries()) {
      const key = signature(name, types);
      const inputWildcards = parsed.rules
        .filter((r) => r.head.predicate === name)
        .flatMap((r) => r.head.terms.flatMap((t, i) => (t.kind === "wildcard" ? [i] : [])));
      const auth =
        parsed.profile === "authorization" &&
        ["allow", "deny"].includes(name) &&
        types.length === 3;
      const actual = auth || i === 0 ? name : fresh(name + "__" + i);
      names.set(key, actual);
      for (const type of types) if (!scalar.includes(type)) entities.add(type);
      if (!auth)
        bundle.declarations.predicates.push({
          name: actual,
          ...(options.length > 1 ? { sourceName: name } : {}),
          ...(inputWildcards.length ? { inputWildcards } : {}),
          argTypes: types,
          kind: derived.has(key) ? "derived" : "fact",
        });
    }
  }
  bundle.declarations.entities = [...entities];
  for (const g of parsed.globals)
    if (!scalar.includes(g.typeName) && !entities.has(g.typeName))
      bundle.declarations.entities.push(g.typeName);
  for (const request of bundle.requests)
    for (const op of request.operations) {
      if (op.kind !== "query") continue;
      const options = (signatures.get(op.predicate) ?? []).filter(
        (types) =>
          types.length === op.args.length &&
          op.args.every((arg, i) =>
            "bound" in arg
              ? valueType(arg.bound) === types[i]
              : !arg.typeName || arg.typeName === types[i],
          ),
      );
      if (options.length !== 1) throw Error("Ambiguous query " + op.predicate);
      const relation = names.get(signature(op.predicate, options[0]!))!;
      if (relation !== op.predicate) op.relation = relation;
    }
  const bases = new Map<string, string>();
  for (const source of parsed.sources) {
    const key = signature(source.name, source.types);
    const actual = names.get(key)!;
    let base = actual;
    if (derived.has(key)) {
      base = bases.get(key) ?? fresh(actual + "__base");
      if (!bases.has(key)) {
        bases.set(key, base);
        bundle.declarations.predicates.push({ name: base, kind: "fact", argTypes: source.types });
        const terms = source.types.map((typeName, i) => ({
          kind: "var" as const,
          name: "v" + i,
          typeName,
        }));
        bundle.rules.helpers.push({
          id: "base_" + actual,
          head: { predicate: actual, terms },
          body: { kind: "atom", predicate: base, terms },
        });
      }
    }
    if (source.context)
      bundle.declarations.predicates.find((p) => p.name === base)!.acceptContext = true;
    if (source.mapping) bundle.declarations.tables.push({ ...source.mapping, predicate: base });
  }
  for (const request of bundle.requests) {
    for (const fact of request.contextFacts) {
      const key = signature(fact.predicate, fact.terms.map(valueType));
      const relation = bases.get(key) ?? names.get(key);
      if (relation && relation !== fact.predicate) fact.relation = relation;
    }
    for (const op of request.operations) {
      if (op.kind !== "prove") continue;
      const relation = names.get(signature(op.predicate, op.terms.map(valueType)));
      if (relation && relation !== op.predicate) op.relation = relation;
    }
  }
  const rename = (atom: Atom) => {
    const key = signature(
      atom.predicate,
      atom.terms.map((t) => termType(t)!),
    );
    const name = names.get(key);
    if (!name) throw Error("Unresolved predicate " + key);
    atom.predicate = name;
  };
  // Wildcard denials range over granted tuples. Mirror the grant rules in
  // typed helpers so no rule body depends on a terminal authorization decision.
  const grantRelations = new Map<string, string>();
  const blanketIds = new Set([...blanketDenials].map((rule) => rule.id));
  for (const rule of expanded.values()) {
    const { head, body } = rule;
    rename(head);
    if (body)
      visitAtoms(body, (atom) => {
        rename(atom);
        if (blanketIds.has(rule.id) && atom.predicate === "allow") {
          const types = atom.terms.map((t) => termType(t)!);
          const key = signature("allow", types);
          let name = grantRelations.get(key);
          if (!name) {
            name = fresh("grant_domain");
            grantRelations.set(key, name);
            bundle.declarations.predicates.push({ name, kind: "derived", argTypes: types });
          }
          atom.predicate = name;
        }
      });
    const group =
      parsed.profile === "authorization" && head.terms.length === 3 && head.predicate === "allow"
        ? bundle.rules.allows
        : parsed.profile === "authorization" && head.terms.length === 3 && head.predicate === "deny"
          ? bundle.rules.denies
          : bundle.rules.helpers;
    group.push({
      ...rule,
      id:
        "rule_" +
        (bundle.rules.helpers.length + bundle.rules.allows.length + bundle.rules.denies.length),
    });
  }
  for (const rule of bundle.rules.allows) {
    const name = grantRelations.get(
      signature(
        "allow",
        rule.head.terms.map((t) => termType(t)!),
      ),
    );
    if (name)
      bundle.rules.helpers.push({
        ...rule,
        id: rule.id + "_domain",
        head: { ...rule.head, predicate: name },
      });
  }
  for (const rule of parsed.rules)
    if (!blanketDenials.has(rule) && ![...expanded.values()].some((r) => r.id === rule.id))
      throw Error("Cannot infer types in " + rule.head.predicate);
}

function visitAtoms(body: ConditionAst, visit: (atom: Atom) => void) {
  if ("items" in body) body.items.forEach((item) => visitAtoms(item, visit));
  else if ("predicate" in body) visit(body);
}

function inputDomain(bundle: SemanticBundle): GroundValue[] {
  const values = new Map<string, GroundValue>();
  const add = (v: GroundValue) => values.set(JSON.stringify(v), v);
  for (const request of bundle.requests)
    for (const op of request.operations) {
      if ("actor" in op) {
        add(op.actor);
        add({ kind: "string", value: op.action });
      }
      if ("resource" in op) add(op.resource);
      if ("candidates" in op) op.candidates.forEach(add);
      if ("candidateDomain" in op) op.candidateDomain.forEach(add);
      if (op.kind === "query") for (const arg of op.args) if ("bound" in arg) add(arg.bound);
      if (op.kind === "prove") op.terms.forEach(add);
    }
  return [...values.values()];
}

function specialize(
  rule: RuleAst,
  signatures: Map<string, string[][]>,
  domain: GroundValue[],
  goals: Extract<SemanticBundle["requests"][number]["operations"][number], { kind: "query" }>[],
  blanketDenial: boolean,
): RuleAst[] {
  const atoms: Atom[] = [];
  if (rule.body) visitAtoms(rule.body, (a) => atoms.push(a));
  const result: RuleAst[] = [];
  const bind = (env: Map<string, string>, term: RuleTerm, type: string) => {
    if (termType(term) && termType(term) !== type) return false;
    if (term.kind === "var") {
      if (env.has(term.name) && env.get(term.name) !== type) return false;
      env.set(term.name, type);
    }
    return true;
  };
  const initial = new Map<string, string>();
  for (const atom of [rule.head, ...atoms])
    for (const t of atom.terms)
      if (t.kind === "var" && t.typeName && !bind(initial, t, t.typeName)) return [];
  const solve = (i: number, env: Map<string, string>, choices: string[][]) => {
    if (i < atoms.length) {
      const atom = atoms[i]!;
      for (const types of signatures.get(atom.predicate) ?? []) {
        const next = new Map(env);
        if (
          types.length === atom.terms.length &&
          atom.terms.every((t, j) => bind(next, t, types[j]!))
        )
          solve(i + 1, next, [...choices, types]);
      }
      return;
    }
    const copy = structuredClone(rule);
    const comparisons: Extract<ConditionAst, { kind: "cmp" }>[] = [];
    const collect = (c: ConditionAst) => {
      if ("items" in c) c.items.forEach(collect);
      else if (c.kind === "cmp") comparisons.push(c);
    };
    if (copy.body) collect(copy.body);
    for (const cmp of comparisons) {
      for (const t of [cmp.left, cmp.right])
        if (t.kind === "var") t.typeName = env.get(t.name) ?? t.typeName;
      const type = termType(cmp.left) || termType(cmp.right);
      if (!type || !bind(env, cmp.left, type) || !bind(env, cmp.right, type)) return;
      for (const t of [cmp.left, cmp.right]) if (t.kind === "var") t.typeName = type;
    }
    let index = 0;
    if (copy.body)
      visitAtoms(copy.body, (atom) => {
        atom.terms.forEach((t, j) => {
          if (t.kind === "var" || t.kind === "wildcard") t.typeName = choices[index]![j]!;
        });
        index++;
      });
    const bound = new Set(
      atoms.flatMap((a) => a.terms.flatMap((t) => (t.kind === "var" ? [t.name] : []))),
    );
    for (const cmp of comparisons)
      if (cmp.op === "eq")
        for (const t of [cmp.left, cmp.right]) if (t.kind === "var") bound.add(t.name);
    const head = copy.head;
    // Enumeration has no input resource IDs. Restrict blanket denials to the
    // actual allowed tuples so the result is independent of other requests.
    if (blanketDenial) {
      for (const types of signatures.get("allow") ?? []) {
        const bindings = new Map(env);
        if (
          types.length !== head.terms.length ||
          !head.terms.every((t, i) => bind(bindings, t, types[i]!))
        )
          continue;
        const terms = head.terms.map((t, i): RuleTerm => {
          if (t.kind === "const" || t.kind === "global") return t;
          let name = t.kind === "var" ? t.name : "__denied" + i;
          if (t.kind === "wildcard") while (bindings.has(name)) name += "_";
          return { kind: "var", name, typeName: types[i]! };
        });
        const allowed: ConditionAst = { kind: "atom", predicate: "allow", terms };
        result.push(
          structuredClone({
            ...copy,
            head: { ...head, terms },
            body: copy.body ? { kind: "and", items: [copy.body, allowed] } : allowed,
          }),
        );
      }
      return;
    }
    const ground = (j: number) => {
      if (j === head.terms.length) {
        result.push(structuredClone(copy));
        return;
      }
      const t = head.terms[j]!;
      if (t.kind === "var" && bound.has(t.name)) {
        t.typeName = env.get(t.name)!;
        ground(j + 1);
        return;
      }
      if (t.kind !== "wildcard" && t.kind !== "var") {
        ground(j + 1);
        return;
      }
      const type = termType(t);
      const queryValues = goals
        .filter((op) => op.predicate === head.predicate)
        .flatMap((op) => {
          const arg = op.args[j];
          return arg && "bound" in arg ? [arg.bound] : [];
        });
      for (const value of queryValues.length ? queryValues : domain) {
        if (type && type !== valueType(value)) continue;

        head.terms[j] = { kind: "const", value };
        ground(j + 1);
      }
      head.terms[j] = t;
    };
    ground(0);
  };
  solve(0, initial, []);
  return result;
}

class Reader {
  private tokens: string[] = [];
  private at = 0;
  private constants = new Map<string, GroundValue>();
  private globals = new Map<string, string>();
  constructor(text: string) {
    const pattern =
      /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|[$@]?[A-Za-z_]\w*|-?\d+|==|!=|<=|>=|[():;,=<>]/y;
    while (pattern.lastIndex < text.length) {
      const offset = pattern.lastIndex;
      const match = pattern.exec(text);
      if (!match) throw SyntaxError("Unexpected token at " + offset);
      if (!/^\s|^\//.test(match[0])) this.tokens.push(match[0]);
    }
  }
  private peek() {
    return this.tokens[this.at];
  }
  private take(expected?: string) {
    const token = this.tokens[this.at++];
    if (!token || (expected && token !== expected))
      throw SyntaxError("Expected " + (expected ?? "token") + " at token " + this.at);
    return token;
  }
  private accept(token: string) {
    if (this.peek() !== token) return false;
    this.take();
    return true;
  }
  private name() {
    const name = this.take();
    if (!/^[A-Za-z_]\w*$/.test(name)) throw SyntaxError("Invalid name " + name);
    return name;
  }
  private string() {
    const token = this.take();
    if (!token.startsWith('"')) throw SyntaxError("Expected string");
    return JSON.parse(token) as string;
  }
  private list<T>(item: () => T): T[] {
    this.take("(");
    const items = [item()];
    while (this.accept(",")) items.push(item());
    this.take(")");
    return items;
  }
  private term(): RuleTerm {
    const token = this.peek()!;
    if (token.startsWith('"'))
      return { kind: "const", value: { kind: "string", value: this.string() } };
    if (/^-?\d+$/.test(token)) return { kind: "const", value: { kind: "int", value: this.take() } };
    if (token === "true" || token === "false")
      return { kind: "const", value: { kind: "bool", value: this.take() === "true" } };
    if (token.startsWith("$")) {
      const name = this.take().slice(1);
      const value = this.constants.get(name);
      if (value) return { kind: "const", value };
      const typeName = this.globals.get(name);
      if (!typeName) throw SyntaxError("Unknown global " + name);
      return { kind: "global", name, typeName };
    }
    const name = this.name();
    if (this.accept(":")) {
      if (/^[A-Z]/.test(name)) {
        const id = this.peek()!.startsWith('"') ? this.string() : this.take();
        return { kind: "const", value: { kind: "identity", entityType: name, id } };
      }
      const type = typeName(this.name());
      return name === "_"
        ? { kind: "wildcard", typeName: type }
        : { kind: "var", name, typeName: type };
    }
    return name === "_" ? { kind: "wildcard" } : { kind: "var", name, typeName: "" };
  }
  private atom(): Atom {
    return { predicate: this.name(), terms: this.list(() => this.term()) };
  }
  private condition(): ConditionAst {
    const item = (): ConditionAst => {
      if (this.accept("(")) {
        const body = this.condition();
        this.take(")");
        return body;
      }
      const negated = this.accept("not");
      if (this.tokens[this.at + 1] === "(")
        return { kind: negated ? "not" : "atom", ...this.atom() };
      if (negated) throw SyntaxError("Expected negated predicate");
      const left = this.term(),
        op = comparisons.get(this.take());
      if (!op) throw SyntaxError("Expected comparison");
      return { kind: "cmp", left, op, right: this.term() };
    };
    const conjunction = (): ConditionAst => {
      const items = [item()];
      while (this.accept("and")) items.push(item());
      return items.length === 1 ? items[0]! : { kind: "and", items };
    };
    const items = [conjunction()];
    while (this.accept("or")) items.push(conjunction());
    return items.length === 1 ? items[0]! : { kind: "or", items };
  }
  private where(): WhereAst {
    const item = (): WhereAst => {
      if (this.accept("(")) {
        const value = this.where();
        this.take(")");
        return value;
      }
      const column = this.name(),
        op = comparisons.get(this.take());
      if (!op) throw SyntaxError("Missing filter operator");
      if (this.accept("null")) {
        if (op !== "eq" && op !== "neq") throw SyntaxError("Invalid null comparison");
        return { kind: op === "eq" ? "is_null" : "is_not_null", column };
      }
      const value = this.term();
      if (value.kind !== "const") throw SyntaxError("Expected filter literal");
      return { kind: "cmp", column, op, value: value.value };
    };
    const conjunction = (): WhereAst => {
      const items = [item()];
      while (this.accept("and")) items.push(item());
      return items.length === 1 ? items[0]! : { kind: "and", items };
    };
    const items = [conjunction()];
    while (this.accept("or")) items.push(conjunction());
    return items.length === 1 ? items[0]! : { kind: "or", items };
  }
  program(): Parsed {
    const parsed: Parsed = {
      invariants: [],
      sources: [],
      rules: [],
      globals: [],
      dialect: "pg",
      profile: "general",
    };
    let table: string | undefined;
    let columns: string[] = [];
    let physical: string[] = [];
    let assumptionOrdinal = 0;
    let explicitProfile = false;
    let context = false;
    let filters: WhereAst[] = [];
    while (this.peek()) {
      if (this.accept("@data_invariant")) {
        let rationale: string | undefined;
        if (this.accept("(")) {
          rationale = this.string();
          this.take(")");
        }
        const label = this.tokens[this.at + 1] === ":" ? this.name() : undefined;
        if (label) this.take(":");
        this.take("assume");
        assumptionOrdinal++;
        let negated = false;
        while (this.accept("not")) negated = !negated;
        const head = this.condition();
        const conclusion = head.kind === "and" ? head.items : [head];
        const premise = this.accept("if") ? this.condition() : undefined;
        this.take(";");
        parsed.invariants.push({
          id: label ?? "#assume_" + assumptionOrdinal,
          ...(label ? { label } : {}),
          ...(rationale ? { rationale } : {}),
          rule: "",
          negated,
          conclusion,
          ...(premise ? { premise } : {}),
        });
        continue;
      }
      if (this.accept("assume")) {
        assumptionOrdinal++;
        while (this.accept("not")) {}
        this.condition();
        if (this.accept("if")) this.condition();
        this.take(";");
        continue;
      }
      if (this.accept("@database") || this.accept("@profile")) {
        const directive = this.tokens[this.at - 1];
        this.take("(");
        const value = this.string();
        this.take(")");
        if (directive === "@database") {
          if (value !== "postgres" && value !== "sqlite") throw SyntaxError("Unknown database");
          parsed.dialect = value === "postgres" ? "pg" : "sqlite";
        } else {
          if (value !== "general" && value !== "authorization")
            throw SyntaxError("Unknown profile");
          parsed.profile = value;
          explicitProfile = true;
        }
        continue;
      }
      if (this.accept("@context")) {
        context = true;
        continue;
      }
      if (this.accept("@table")) {
        this.take("(");
        table = this.string();
        while (this.accept(",")) {
          columns.push(this.name());
          this.take(":");
          physical.push(this.string());
        }
        this.take(")");
        continue;
      }
      if (this.accept("@where")) {
        this.take("(");
        filters.push(this.where());
        this.take(")");
        continue;
      }
      if (this.accept("const")) {
        const name = this.take();
        this.take("=");
        const value = this.term();
        if (!name.startsWith("$") || value.kind !== "const") throw SyntaxError("Invalid constant");
        this.constants.set(name.slice(1), value.value);
        this.take(";");
        continue;
      }
      if (this.accept("declare")) {
        if (this.peek()?.startsWith("$")) {
          const name = this.take().slice(1);
          this.take(":");
          const type = typeName(this.name());
          this.globals.set(name, type);
          parsed.globals.push({ name, typeName: type });
        } else {
          const name = this.name();
          let typesIndex = 0;
          const types = this.list(() => {
            if (
              this.peek()?.startsWith('"') ||
              /^(?:true|false|-?\d+)$/.test(this.peek()!) ||
              (this.tokens[this.at + 1] === ":" && /^[A-Z]/.test(this.peek()!))
            ) {
              const value = this.term();
              if (value.kind !== "const") throw SyntaxError("Invalid declaration literal");
              const column = columns[typesIndex++];
              if (!column) throw SyntaxError("Missing literal column");
              filters.push({ kind: "cmp", column, op: "eq", value: value.value });
              return valueType(value.value);
            }
            typesIndex++;
            const type = this.name();
            return typeName(this.accept(":") ? this.name() : type);
          });
          if (table && columns.length !== types.length) throw SyntaxError("Wrong mapping arity");
          const mapping = table
            ? {
                predicate: name,
                tableName: table,
                columns: columns.map((column, i) => ({ column, termType: types[i]! })),
                ...(filters.length
                  ? {
                      where:
                        filters.length === 1
                          ? filters[0]!
                          : { kind: "and" as const, items: filters },
                    }
                  : {}),
              }
            : undefined;
          parsed.sources.push({ name, types, context, mapping, physical });
          physical = [];
          table = undefined;
          columns = [];
          context = false;
          filters = [];
        }
      } else {
        const label = this.tokens[this.at + 1] === ":" ? this.name() : undefined;
        if (label) this.take(":");
        const head = this.atom();
        if (
          !explicitProfile &&
          ["allow", "deny"].includes(head.predicate) &&
          head.terms.length === 3
        )
          parsed.profile = "authorization";
        parsed.rules.push({
          id: label ?? "source_" + parsed.rules.length,
          head,
          ...(this.accept("if") ? { body: this.condition() } : {}),
        });
      }
      this.take(";");
    }
    if (table || context || filters.length) throw SyntaxError("Dangling declaration annotation");
    return parsed;
  }
}
