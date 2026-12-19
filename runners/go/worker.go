package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"useverdict.dev/go/verdict"
	verdictpgx "useverdict.dev/go/verdict/pgx"
)

const defaultPostgresDSN = "postgres://postgres@127.0.0.1:5432/postgres?sslmode=disable"

var ruleIDPattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]*$`)

var ruleCompOps = map[string]string{
	"eq":  "=",
	"neq": "!=",
	"lt":  "<",
	"lte": "<=",
	"gt":  ">",
	"gte": ">=",
}

var kindRank = map[string]int{
	"bool":        0,
	"int":         1,
	"timestamptz": 2,
	"string":      3,
	"identity":    4,
}

type GroundValue struct {
	Kind        string `json:"kind"`
	EntityType  string `json:"entityType,omitempty"`
	ID          string `json:"id,omitempty"`
	Value       any    `json:"value,omitempty"`
	EpochMicros string `json:"epochMicros,omitempty"`
	ISO         string `json:"iso,omitempty"`
}

// MarshalJSON encodes GroundValue without dropping false booleans or empty strings.
func (g GroundValue) MarshalJSON() ([]byte, error) {
	switch g.Kind {
	case "bool":
		b, _ := g.BoolValue()
		return json.Marshal(struct {
			Kind  string `json:"kind"`
			Value bool   `json:"value"`
		}{Kind: "bool", Value: b})
	case "int":
		s, _ := g.StringValue()
		return json.Marshal(struct {
			Kind  string `json:"kind"`
			Value string `json:"value"`
		}{Kind: "int", Value: s})
	case "string":
		s, _ := g.StringValue()
		return json.Marshal(struct {
			Kind  string `json:"kind"`
			Value string `json:"value"`
		}{Kind: "string", Value: s})
	case "identity":
		return json.Marshal(struct {
			Kind       string `json:"kind"`
			EntityType string `json:"entityType"`
			ID         string `json:"id"`
		}{Kind: "identity", EntityType: g.EntityType, ID: g.ID})
	case "timestamptz":
		return json.Marshal(struct {
			Kind        string `json:"kind"`
			EpochMicros string `json:"epochMicros"`
			ISO         string `json:"iso"`
		}{Kind: "timestamptz", EpochMicros: g.EpochMicros, ISO: g.ISO})
	default:
		return nil, fmt.Errorf("unknown GroundValue kind %q", g.Kind)
	}
}

func (g GroundValue) BoolValue() (bool, error) {
	b, ok := g.Value.(bool)
	if !ok {
		return false, fmt.Errorf("expected bool value, got %T", g.Value)
	}
	return b, nil
}

func (g GroundValue) StringValue() (string, error) {
	s, ok := g.Value.(string)
	if !ok {
		return "", fmt.Errorf("expected string value, got %T", g.Value)
	}
	return s, nil
}

func (g GroundValue) Int64Value() (int64, error) {
	s, err := g.StringValue()
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(s, 10, 64)
}

func (g GroundValue) LogicalType() string {
	if g.Kind == "identity" {
		return g.EntityType
	}
	return g.Kind
}

type RuleTerm struct {
	Kind     string       `json:"kind"`
	Name     string       `json:"name,omitempty"`
	TypeName string       `json:"typeName,omitempty"`
	Value    *GroundValue `json:"value,omitempty"`
}

type ConditionAst struct {
	Kind      string         `json:"kind"`
	Predicate string         `json:"predicate,omitempty"`
	Terms     []RuleTerm     `json:"terms,omitempty"`
	Op        string         `json:"op,omitempty"`
	Left      *RuleTerm      `json:"left,omitempty"`
	Right     *RuleTerm      `json:"right,omitempty"`
	Items     []ConditionAst `json:"items,omitempty"`
}

type RuleHead struct {
	Predicate string     `json:"predicate"`
	Terms     []RuleTerm `json:"terms"`
}

type RuleAst struct {
	ID   string        `json:"id"`
	Head RuleHead      `json:"head"`
	Body *ConditionAst `json:"body,omitempty"`
}

type PredicateDecl struct {
	Name          string   `json:"name"`
	ArgTypes      []string `json:"argTypes"`
	Kind          string   `json:"kind"`
	AcceptContext bool     `json:"acceptContext,omitempty"`
}

type GlobalDecl struct {
	Name     string `json:"name"`
	TypeName string `json:"typeName"`
}

type Declarations struct {
	Entities   []string        `json:"entities"`
	Predicates []PredicateDecl `json:"predicates"`
	Globals    []GlobalDecl    `json:"globals"`
}

type Rules struct {
	Helpers []RuleAst `json:"helpers"`
	Allows  []RuleAst `json:"allows"`
	Denies  []RuleAst `json:"denies"`
}

type GroundFact struct {
	Predicate string        `json:"predicate"`
	Terms     []GroundValue `json:"terms"`
}

type QueryArg struct {
	Bound    *GroundValue `json:"bound,omitempty"`
	Free     string       `json:"free,omitempty"`
	TypeName string       `json:"typeName,omitempty"`
}

type BundleOperation struct {
	ID              string        `json:"id"`
	Kind            string        `json:"kind"`
	Actor           *GroundValue  `json:"actor,omitempty"`
	Action          string        `json:"action,omitempty"`
	Resource        *GroundValue  `json:"resource,omitempty"`
	ResourceType    string        `json:"resourceType,omitempty"`
	Candidates      []GroundValue `json:"candidates,omitempty"`
	Correlated      bool          `json:"correlated,omitempty"`
	CandidateDomain []GroundValue `json:"candidateDomain,omitempty"`
	Predicate       string        `json:"predicate,omitempty"`
	Args            []QueryArg    `json:"args,omitempty"`
}

type BundleRequest struct {
	ID              string                 `json:"id"`
	RuntimeBindings map[string]GroundValue `json:"runtimeBindings"`
	ContextFacts    []GroundFact           `json:"contextFacts"`
	Operations      []BundleOperation      `json:"operations"`
}

type SemanticBundle struct {
	Version          int             `json:"version"`
	Seed             string          `json:"seed"`
	Level            string          `json:"level"`
	Capabilities     []string        `json:"capabilities"`
	Declarations     Declarations    `json:"declarations"`
	Rules            Rules           `json:"rules"`
	RenderedPolicyVd string          `json:"renderedPolicyVd"`
	GroundFacts      []GroundFact    `json:"groundFacts"`
	Requests         []BundleRequest `json:"requests"`
}

type OperationResult struct {
	Kind   string          `json:"kind"`
	Value  *bool           `json:"value,omitempty"`
	Values []GroundValue   `json:"values,omitempty"`
	Tuples [][]GroundValue `json:"tuples,omitempty"`
}

// MarshalJSON ensures empty slices encode as [] rather than omitted or null.
func (r OperationResult) MarshalJSON() ([]byte, error) {
	switch r.Kind {
	case "boolean":
		v := false
		if r.Value != nil {
			v = *r.Value
		}
		return json.Marshal(struct {
			Kind  string `json:"kind"`
			Value bool   `json:"value"`
		}{Kind: "boolean", Value: v})
	case "values":
		vals := r.Values
		if vals == nil {
			vals = []GroundValue{}
		}
		return json.Marshal(struct {
			Kind   string        `json:"kind"`
			Values []GroundValue `json:"values"`
		}{Kind: "values", Values: vals})
	case "tuples":
		tuples := r.Tuples
		if tuples == nil {
			tuples = [][]GroundValue{}
		} else {
			normalized := make([][]GroundValue, len(tuples))
			for i, row := range tuples {
				if row == nil {
					normalized[i] = []GroundValue{}
				} else {
					normalized[i] = row
				}
			}
			tuples = normalized
		}
		return json.Marshal(struct {
			Kind   string          `json:"kind"`
			Tuples [][]GroundValue `json:"tuples"`
		}{Kind: "tuples", Tuples: tuples})
	default:
		return nil, fmt.Errorf("unknown OperationResult kind %q", r.Kind)
	}
}

func boolResult(v bool) OperationResult {
	return OperationResult{Kind: "boolean", Value: &v}
}

func valuesResult(vals []GroundValue) OperationResult {
	if vals == nil {
		vals = []GroundValue{}
	}
	return OperationResult{Kind: "values", Values: vals}
}

func tuplesResult(tuples [][]GroundValue) OperationResult {
	if tuples == nil {
		tuples = [][]GroundValue{}
	}
	return OperationResult{Kind: "tuples", Tuples: tuples}
}

type OperationOutput struct {
	ID     string          `json:"id"`
	Result OperationResult `json:"result"`
}

type RequestResult struct {
	ID         string            `json:"id"`
	Operations []OperationOutput `json:"operations"`
}

type WorkerRequest struct {
	ID     string         `json:"id"`
	Bundle SemanticBundle `json:"bundle"`
}

type WorkerError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type WorkerResponse struct {
	ID       string          `json:"id"`
	OK       bool            `json:"ok"`
	Requests []RequestResult `json:"requests,omitempty"`
	Error    *WorkerError    `json:"error,omitempty"`
}

type Level1TableSpec struct {
	Predicate string
	TableName string
	ArgTypes  []string
	Nullary   bool
}

type SynthesizedLevel1 struct {
	PolicyVd string
	DDL      []string
	Tables   map[string]Level1TableSpec
}

// Worker executes Level 1 SemanticBundles against an isolated PostgreSQL scratch schema.
type Worker struct {
	conn   *pgx.Conn
	schema string
}

func defaultPostgresURL() string {
	if url := os.Getenv("VERDICT_TEST_POSTGRES_URL"); url != "" {
		return url
	}
	return defaultPostgresDSN
}

func allocateSchemaName() (string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return fmt.Sprintf("fuzz_go_%d_%s", os.Getpid(), hex.EncodeToString(raw[:])), nil
}

// NewWorker connects to PostgreSQL and provisions a dedicated scratch schema.
func NewWorker(ctx context.Context, dsn string) (*Worker, error) {
	if dsn == "" {
		dsn = defaultPostgresURL()
	}
	schema, err := allocateSchemaName()
	if err != nil {
		return nil, fmt.Errorf("allocate scratch schema: %w", err)
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse postgres URL: %w", err)
	}
	// Avoid cross-bundle prepared statement plan collisions when table column types change across seeds.
	cfg.DefaultQueryExecMode = pgx.QueryExecModeExec
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("connect to postgres: %w", err)
	}
	w := &Worker{conn: conn, schema: schema}
	if err := w.resetSchema(ctx); err != nil {
		_ = conn.Close(ctx)
		return nil, err
	}
	return w, nil
}

func (w *Worker) Schema() string { return w.schema }

func (w *Worker) Close(ctx context.Context) error {
	if w == nil || w.conn == nil {
		return nil
	}
	_, dropErr := w.conn.Exec(ctx, fmt.Sprintf("DROP SCHEMA IF EXISTS %s CASCADE", quotePGIdent(w.schema)))
	closeErr := w.conn.Close(ctx)
	w.conn = nil
	return errors.Join(dropErr, closeErr)
}

func (w *Worker) resetSchema(ctx context.Context) error {
	qSchema := quotePGIdent(w.schema)
	if _, err := w.conn.Exec(ctx, "DROP SCHEMA IF EXISTS "+qSchema+" CASCADE"); err != nil {
		return fmt.Errorf("drop scratch schema %s: %w", w.schema, err)
	}
	if _, err := w.conn.Exec(ctx, "CREATE SCHEMA "+qSchema); err != nil {
		return fmt.Errorf("create scratch schema %s: %w", w.schema, err)
	}
	if _, err := w.conn.Exec(ctx, "SET search_path TO "+qSchema); err != nil {
		return fmt.Errorf("set search_path to %s: %w", w.schema, err)
	}
	return nil
}

// ServeStdio processes NDJSON WorkerRequest lines and writes WorkerResponse lines.
func ServeStdio(ctx context.Context, w *Worker, in io.Reader, out io.Writer) error {
	reader := bufio.NewReader(in)
	writer := bufio.NewWriter(out)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				resp := handleWorkerLine(ctx, w, []byte(trimmed))
				encoded, marshalErr := json.Marshal(resp)
				if marshalErr != nil {
					return fmt.Errorf("marshal worker response: %w", marshalErr)
				}
				if _, writeErr := writer.Write(encoded); writeErr != nil {
					return writeErr
				}
				if writeErr := writer.WriteByte('\n'); writeErr != nil {
					return writeErr
				}
				if flushErr := writer.Flush(); flushErr != nil {
					return flushErr
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

func handleWorkerLine(ctx context.Context, w *Worker, raw []byte) WorkerResponse {
	var req WorkerRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return WorkerResponse{
			ID: "",
			OK: false,
			Error: &WorkerError{
				Code:    "INVALID_JSON",
				Message: fmt.Sprintf("failed to decode worker request: %v", err),
			},
		}
	}
	results, wErr := w.EvaluateBundle(ctx, req.Bundle)
	if wErr != nil {
		return WorkerResponse{
			ID:    req.ID,
			OK:    false,
			Error: wErr,
		}
	}
	return WorkerResponse{
		ID:       req.ID,
		OK:       true,
		Requests: results,
	}
}

// EvaluateBundle provisions Level 1 ground facts into canonical PostgreSQL tables,
// constructs one AuthorizationClient, and executes all requests sequentially on it.
func (w *Worker) EvaluateBundle(ctx context.Context, bundle SemanticBundle) ([]RequestResult, *WorkerError) {
	synth, wErr := SynthesizeLevel1(bundle)
	if wErr != nil {
		return nil, wErr
	}
	if err := provisionLevel1Tables(ctx, w.conn, w.schema, synth, bundle.GroundFacts); err != nil {
		return nil, &WorkerError{Code: "PROVISION_ERROR", Message: err.Error()}
	}

	backend, err := verdictpgx.NewBackend(verdictpgx.Config{
		Conn:          w.conn,
		UseSearchPath: true,
	})
	if err != nil {
		return nil, &WorkerError{Code: "BACKEND_ERROR", Message: err.Error()}
	}

	client, err := verdict.NewAuthorizationClient(verdict.Config{
		Program: synth.PolicyVd,
		Backend: backend,
	})
	if err != nil {
		var engineErr *verdict.EngineError
		if errors.As(err, &engineErr) && engineErr.Code == "unsupported" {
			return nil, &WorkerError{
				Code:    "UNSUPPORTED_CAPABILITY",
				Message: fmt.Sprintf("verdict-go %s: %s", engineErr.Code, engineErr.Message),
			}
		}
		return nil, &WorkerError{Code: "COMPILE_ERROR", Message: fmt.Sprintf("%v\n--- policy ---\n%s", err, synth.PolicyVd)}
	}

	results := make([]RequestResult, 0, len(bundle.Requests))
	for _, req := range bundle.Requests {
		reqResult, execErr := w.executeRequest(ctx, client, req)
		if execErr != nil {
			return nil, &WorkerError{
				Code:    "EXECUTION_ERROR",
				Message: fmt.Sprintf("request %s: %v", req.ID, execErr),
			}
		}
		results = append(results, reqResult)
	}
	return results, nil
}

func provisionLevel1Tables(ctx context.Context, conn *pgx.Conn, schema string, synth SynthesizedLevel1, facts []GroundFact) error {
	qSchema := quotePGIdent(schema)
	if _, err := conn.Exec(ctx, "DROP SCHEMA IF EXISTS "+qSchema+" CASCADE"); err != nil {
		return fmt.Errorf("drop scratch schema: %w", err)
	}
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+qSchema); err != nil {
		return fmt.Errorf("create scratch schema: %w", err)
	}
	if _, err := conn.Exec(ctx, "SET search_path TO "+qSchema); err != nil {
		return fmt.Errorf("set search_path: %w", err)
	}
	for _, ddl := range synth.DDL {
		if _, err := conn.Exec(ctx, ddl); err != nil {
			return fmt.Errorf("exec ddl %q: %w", ddl, err)
		}
	}
	for _, fact := range facts {
		spec, ok := synth.Tables[fact.Predicate]
		if !ok {
			return fmt.Errorf("undeclared fact predicate %q", fact.Predicate)
		}
		if spec.Nullary {
			if len(fact.Terms) != 0 {
				return fmt.Errorf("nullary predicate %q received %d terms", fact.Predicate, len(fact.Terms))
			}
			if _, err := conn.Exec(ctx, fmt.Sprintf("INSERT INTO %s (\"present\") VALUES (TRUE)", quotePGIdent(spec.TableName))); err != nil {
				return fmt.Errorf("insert nullary fact %s: %w", fact.Predicate, err)
			}
			continue
		}
		if len(fact.Terms) != len(spec.ArgTypes) {
			return fmt.Errorf("fact %q arity mismatch: got %d, want %d", fact.Predicate, len(fact.Terms), len(spec.ArgTypes))
		}
		cols := make([]string, len(spec.ArgTypes))
		placeholders := make([]string, len(spec.ArgTypes))
		args := make([]any, len(spec.ArgTypes))
		for i, term := range fact.Terms {
			cols[i] = fmt.Sprintf(`"c%d"`, i)
			placeholders[i] = fmt.Sprintf("$%d", i+1)
			val, err := groundValueToSQLParam(term)
			if err != nil {
				return fmt.Errorf("fact %s arg %d: %w", fact.Predicate, i, err)
			}
			args[i] = val
		}
		sqlText := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
			quotePGIdent(spec.TableName), strings.Join(cols, ", "), strings.Join(placeholders, ", "))
		if _, err := conn.Exec(ctx, sqlText, args...); err != nil {
			return fmt.Errorf("insert fact %s: %w", fact.Predicate, err)
		}
	}
	return nil
}

func (w *Worker) executeRequest(ctx context.Context, client *verdict.AuthorizationClient, req BundleRequest) (RequestResult, error) {
	runtimeBindings, err := toVerdictRuntimeBindings(req.RuntimeBindings)
	if err != nil {
		return RequestResult{}, fmt.Errorf("runtime bindings: %w", err)
	}
	contextFacts, err := toVerdictContextFacts(req.ContextFacts)
	if err != nil {
		return RequestResult{}, fmt.Errorf("context facts: %w", err)
	}

	var callOpts []verdict.CallOption
	if len(runtimeBindings) > 0 {
		callOpts = append(callOpts, verdict.WithRuntimeBindings(runtimeBindings))
	}
	if len(contextFacts) > 0 {
		callOpts = append(callOpts, verdict.WithContextFacts(contextFacts))
	}

	outputs := make([]OperationOutput, 0, len(req.Operations))
	for _, op := range req.Operations {
		res, err := w.executeOperation(ctx, client, op, callOpts, runtimeBindings, contextFacts)
		if err != nil {
			return RequestResult{}, fmt.Errorf("op %s (%s): %w", op.ID, op.Kind, err)
		}
		outputs = append(outputs, OperationOutput{ID: op.ID, Result: res})
	}
	return RequestResult{ID: req.ID, Operations: outputs}, nil
}

func (w *Worker) executeOperation(
	ctx context.Context,
	client *verdict.AuthorizationClient,
	op BundleOperation,
	callOpts []verdict.CallOption,
	runtimeBindings map[string]verdict.GroundTerm,
	contextFacts []verdict.Fact,
) (OperationResult, error) {
	switch op.Kind {
	case "authorize":
		if op.Actor == nil || op.Resource == nil {
			return OperationResult{}, errors.New("authorize requires actor and resource")
		}
		actor, err := toVerdictGroundTerm(*op.Actor)
		if err != nil {
			return OperationResult{}, err
		}
		resource, err := toVerdictGroundTerm(*op.Resource)
		if err != nil {
			return OperationResult{}, err
		}
		allowed, err := client.Authorize(ctx, actor, op.Action, resource, callOpts...)
		if err != nil {
			return OperationResult{}, err
		}
		return boolResult(allowed), nil

	case "enumerate":
		if op.Actor == nil {
			return OperationResult{}, errors.New("enumerate requires actor")
		}
		actor, err := toVerdictGroundTerm(*op.Actor)
		if err != nil {
			return OperationResult{}, err
		}
		enumOpts := make([]verdict.EnumerateOption, 0, len(callOpts))
		for _, opt := range callOpts {
			enumOpts = append(enumOpts, opt)
		}
		res, err := client.Enumerate(ctx, actor, op.Action, verdict.Typed(vdTypeName(op.ResourceType)), enumOpts...)
		if err != nil {
			return OperationResult{}, err
		}
		vals := make([]GroundValue, 0, len(res.Values))
		for _, term := range res.Values {
			gv, err := fromVerdictGroundTerm(term)
			if err != nil {
				return OperationResult{}, err
			}
			vals = append(vals, gv)
		}
		return valuesResult(UniqueSortedValues(vals)), nil

	case "filter":
		if op.Actor == nil {
			return OperationResult{}, errors.New("filter requires actor")
		}
		actor, err := toVerdictGroundTerm(*op.Actor)
		if err != nil {
			return OperationResult{}, err
		}
		candidates := make([]verdict.GroundTerm, len(op.Candidates))
		for i, cand := range op.Candidates {
			term, err := toVerdictGroundTerm(cand)
			if err != nil {
				return OperationResult{}, err
			}
			candidates[i] = term
		}
		filtered, err := verdict.Filter(
			ctx,
			client,
			actor,
			op.Action,
			candidates,
			verdict.WithFilterOptions[verdict.GroundTerm](callOpts...),
		)
		if err != nil {
			return OperationResult{}, err
		}
		vals := make([]GroundValue, 0, len(filtered))
		for _, term := range filtered {
			gv, err := fromVerdictGroundTerm(term)
			if err != nil {
				return OperationResult{}, err
			}
			vals = append(vals, gv)
		}
		// Filter preserves caller input order and duplicate multiplicity.
		return valuesResult(vals), nil

	case "sql.exists":
		return w.executeSQLExists(ctx, client, op, runtimeBindings, contextFacts)

	case "sql.enumerate":
		return w.executeSQLEnumerate(ctx, client, op, runtimeBindings, contextFacts)

	case "query":
		return w.executeQuery(ctx, client, op, callOpts)

	default:
		return OperationResult{}, fmt.Errorf("unknown operation kind %q", op.Kind)
	}
}

func (w *Worker) executeSQLExists(
	ctx context.Context,
	client *verdict.AuthorizationClient,
	op BundleOperation,
	runtimeBindings map[string]verdict.GroundTerm,
	contextFacts []verdict.Fact,
) (OperationResult, error) {
	if op.Actor == nil {
		return OperationResult{}, errors.New("sql.exists requires actor")
	}
	actor, err := toVerdictGroundTerm(*op.Actor)
	if err != nil {
		return OperationResult{}, err
	}
	if len(op.CandidateDomain) == 0 {
		return valuesResult([]GroundValue{}), nil
	}

	// Group candidates by logical type so each typed SQLColumn probes candidates of matching type.
	var typeOrder []string
	groups := make(map[string][]GroundValue)
	for _, cand := range op.CandidateDomain {
		ty := cand.LogicalType()
		if _, exists := groups[ty]; !exists {
			typeOrder = append(typeOrder, ty)
		}
		groups[ty] = append(groups[ty], cand)
	}

	collected := make([]GroundValue, 0)
	for _, ty := range typeOrder {
		pgType := pgColumnType(ty)
		if err := populateCandidateTable(ctx, w.conn, "vconf_cand_exists", pgType, groups[ty]); err != nil {
			return OperationResult{}, err
		}
		col, err := verdict.Column("c.id", vdTypeName(ty))
		if err != nil {
			return OperationResult{}, err
		}
		col = col.WithPhysicalType(pgType)
		frag, err := client.SQL().IsAuthorized(actor, op.Action, col, verdict.SQLOptions{
			Correlated:      op.Correlated,
			ContextFacts:    contextFacts,
			RuntimeBindings: runtimeBindings,
		})
		if err != nil {
			return OperationResult{}, err
		}
		sqlText := fmt.Sprintf(`SELECT DISTINCT c."id" FROM "vconf_cand_exists" AS c WHERE (%s)`, frag.SQL)
		matched, err := queryTypedColumnValues(ctx, w.conn, ty, sqlText, frag.Parameters...)
		if err != nil {
			return OperationResult{}, fmt.Errorf("sql.exists (%s, correlated=%t) query failed: %w\nsql=%s", ty, op.Correlated, err, sqlText)
		}
		collected = append(collected, matched...)
	}
	return valuesResult(UniqueSortedValues(collected)), nil
}

func (w *Worker) executeSQLEnumerate(
	ctx context.Context,
	client *verdict.AuthorizationClient,
	op BundleOperation,
	runtimeBindings map[string]verdict.GroundTerm,
	contextFacts []verdict.Fact,
) (OperationResult, error) {
	if op.Actor == nil {
		return OperationResult{}, errors.New("sql.enumerate requires actor")
	}
	actor, err := toVerdictGroundTerm(*op.Actor)
	if err != nil {
		return OperationResult{}, err
	}
	pgType := pgColumnType(op.ResourceType)
	filteredDomain := make([]GroundValue, 0, len(op.CandidateDomain))
	for _, cand := range op.CandidateDomain {
		if cand.LogicalType() == op.ResourceType {
			filteredDomain = append(filteredDomain, cand)
		}
	}
	if err := populateCandidateTable(ctx, w.conn, "vconf_cand_enum", pgType, filteredDomain); err != nil {
		return OperationResult{}, err
	}
	frag, err := client.SQL().AuthorizedIDs(actor, op.Action, verdict.Typed(vdTypeName(op.ResourceType)), verdict.SQLOptions{
		PhysicalType:    pgType,
		Column:          "id",
		ContextFacts:    contextFacts,
		RuntimeBindings: runtimeBindings,
	})
	if err != nil {
		return OperationResult{}, err
	}
	joinCond := `permitted."id" = c."id"`
	if pgType == "text" {
		joinCond = `permitted."id" COLLATE "C" = c."id" COLLATE "C"`
	}
	sqlText := fmt.Sprintf(`SELECT DISTINCT c."id" FROM "vconf_cand_enum" AS c JOIN (%s) AS permitted ON %s`, frag.SQL, joinCond)
	matched, err := queryTypedColumnValues(ctx, w.conn, op.ResourceType, sqlText, frag.Parameters...)
	if err != nil {
		return OperationResult{}, fmt.Errorf("sql.enumerate (%s) query failed: %w\nsql=%s", op.ResourceType, err, sqlText)
	}
	return valuesResult(UniqueSortedValues(matched)), nil
}

func (w *Worker) executeQuery(
	ctx context.Context,
	client *verdict.AuthorizationClient,
	op BundleOperation,
	callOpts []verdict.CallOption,
) (OperationResult, error) {
	terms := make([]verdict.Term, len(op.Args))
	freeOrder := make([]string, 0)
	seenFree := make(map[string]bool)
	for i, arg := range op.Args {
		if arg.Bound != nil {
			term, err := toVerdictGroundTerm(*arg.Bound)
			if err != nil {
				return OperationResult{}, err
			}
			terms[i] = term
		} else {
			if arg.TypeName != "" {
				terms[i] = verdict.TypedVar(vdTypeName(arg.TypeName), arg.Free)
			} else {
				terms[i] = verdict.Var(arg.Free)
			}
			if !seenFree[arg.Free] {
				seenFree[arg.Free] = true
				freeOrder = append(freeOrder, arg.Free)
			}
		}
	}
	queryOpts := make([]verdict.QueryOption, 0, len(callOpts))
	for _, opt := range callOpts {
		queryOpts = append(queryOpts, opt)
	}
	res, err := client.Query(ctx, verdict.Query{Name: op.Predicate, Terms: terms}, queryOpts...)
	if err != nil {
		return OperationResult{}, err
	}
	tuples := make([][]GroundValue, 0, len(res.Bindings))
	for _, binding := range res.Bindings {
		row := make([]GroundValue, len(freeOrder))
		for i, name := range freeOrder {
			term, ok := binding[name]
			if !ok {
				return OperationResult{}, fmt.Errorf("missing query binding %q", name)
			}
			gv, err := fromVerdictGroundTerm(term)
			if err != nil {
				return OperationResult{}, err
			}
			row[i] = gv
		}
		tuples = append(tuples, row)
	}
	return tuplesResult(UniqueSortedTuples(tuples)), nil
}

func populateCandidateTable(ctx context.Context, conn *pgx.Conn, tableName, pgType string, values []GroundValue) error {
	qTable := quotePGIdent(tableName)
	if _, err := conn.Exec(ctx, "DROP TABLE IF EXISTS "+qTable); err != nil {
		return fmt.Errorf("drop candidate table %s: %w", tableName, err)
	}
	if _, err := conn.Exec(ctx, fmt.Sprintf(`CREATE TABLE %s ("id" %s NOT NULL)`, qTable, pgType)); err != nil {
		return fmt.Errorf("create candidate table %s: %w", tableName, err)
	}
	for _, val := range values {
		param, err := groundValueToSQLParam(val)
		if err != nil {
			return err
		}
		if _, err := conn.Exec(ctx, fmt.Sprintf(`INSERT INTO %s ("id") VALUES ($1)`, qTable), param); err != nil {
			return fmt.Errorf("insert candidate into %s: %w", tableName, err)
		}
	}
	return nil
}

func queryTypedColumnValues(ctx context.Context, conn *pgx.Conn, logicalType, sqlText string, args ...any) ([]GroundValue, error) {
	rows, err := conn.Query(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]GroundValue, 0)
	for rows.Next() {
		switch logicalType {
		case "int":
			var v int64
			if err := rows.Scan(&v); err != nil {
				return nil, err
			}
			out = append(out, GroundValue{Kind: "int", Value: strconv.FormatInt(v, 10)})
		case "bool":
			var v bool
			if err := rows.Scan(&v); err != nil {
				return nil, err
			}
			out = append(out, GroundValue{Kind: "bool", Value: v})
		case "string":
			var v string
			if err := rows.Scan(&v); err != nil {
				return nil, err
			}
			out = append(out, GroundValue{Kind: "string", Value: v})
		default:
			var v string
			if err := rows.Scan(&v); err != nil {
				return nil, err
			}
			out = append(out, GroundValue{Kind: "identity", EntityType: logicalType, ID: v})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// SynthesizeLevel1 projects a Level 1 deductive SemanticBundle onto canonical 1:1 NOT NULL
// PostgreSQL tables and a corresponding @database("postgres") policy string.
func SynthesizeLevel1(bundle SemanticBundle) (SynthesizedLevel1, *WorkerError) {
	if bundle.Level != "deductive" {
		return SynthesizedLevel1{}, &WorkerError{
			Code:    "UNSUPPORTED_LEVEL",
			Message: fmt.Sprintf("Go Level 1 worker supports only level \"deductive\", got %q", bundle.Level),
		}
	}
	if usesTimestamptz(bundle) {
		return SynthesizedLevel1{}, &WorkerError{
			Code:    "UNSUPPORTED_CAPABILITY",
			Message: "timestamptz is not supported in Level 1 deductive mode",
		}
	}

	var lines []string
	var ddls []string
	tables := make(map[string]Level1TableSpec)

	lines = append(lines, `@database("postgres")`, "")

	for _, gl := range bundle.Declarations.Globals {
		lines = append(lines, fmt.Sprintf("declare $%s: %s;", gl.Name, vdTypeName(gl.TypeName)))
	}
	if len(bundle.Declarations.Globals) > 0 {
		lines = append(lines, "")
	}

	allRules := make([]RuleAst, 0, len(bundle.Rules.Helpers)+len(bundle.Rules.Allows)+len(bundle.Rules.Denies))
	allRules = append(allRules, bundle.Rules.Helpers...)
	allRules = append(allRules, bundle.Rules.Allows...)
	allRules = append(allRules, bundle.Rules.Denies...)

	definedDerived := make(map[string]bool, len(allRules))
	for _, rule := range allRules {
		definedDerived[rule.Head.Predicate] = true
	}

	hasDecls := false
	for _, pred := range bundle.Declarations.Predicates {
		isEmptyDerived := pred.Kind == "derived" && !definedDerived[pred.Name]
		if pred.Kind != "fact" && !isEmptyDerived {
			continue
		}
		hasDecls = true
		tableName := "t_" + pred.Name
		if isEmptyDerived {
			tableName = "t_empty_" + pred.Name
		}
		if len(pred.ArgTypes) == 0 {
			if pred.Kind == "fact" {
				tables[pred.Name] = Level1TableSpec{
					Predicate: pred.Name,
					TableName: tableName,
					ArgTypes:  nil,
					Nullary:   true,
				}
			}
			ddls = append(ddls, fmt.Sprintf(`CREATE TABLE %s ("present" boolean NOT NULL)`, quotePGIdent(tableName)))
			nullaryHelper := "vconf_nullary_" + pred.Name
			lines = append(lines,
				fmt.Sprintf(`@table(%s, present: "boolean")`, renderVdString(tableName)),
				fmt.Sprintf("declare %s(boolean);", nullaryHelper),
				fmt.Sprintf("%s() if %s(true);", pred.Name, nullaryHelper),
			)
			if pred.Kind == "fact" && pred.AcceptContext {
				lines = append(lines,
					"@context",
					fmt.Sprintf("declare %s();", pred.Name),
				)
			}
			continue
		}

		if pred.Kind == "fact" {
			tables[pred.Name] = Level1TableSpec{
				Predicate: pred.Name,
				TableName: tableName,
				ArgTypes:  slices.Clone(pred.ArgTypes),
			}
		}
		ddlCols := make([]string, len(pred.ArgTypes))
		tableCols := make([]string, len(pred.ArgTypes))
		declTypes := make([]string, len(pred.ArgTypes))
		for i, ty := range pred.ArgTypes {
			pgType := pgColumnType(ty)
			colName := fmt.Sprintf("c%d", i)
			ddlCols[i] = fmt.Sprintf(`"%s" %s NOT NULL`, colName, pgType)
			tableCols[i] = fmt.Sprintf(`%s: %s`, colName, renderVdString(pgType))
			declTypes[i] = vdTypeName(ty)
		}
		ddls = append(ddls, fmt.Sprintf("CREATE TABLE %s (%s)", quotePGIdent(tableName), strings.Join(ddlCols, ", ")))
		lines = append(lines,
			fmt.Sprintf("@table(%s, %s)", renderVdString(tableName), strings.Join(tableCols, ", ")),
			fmt.Sprintf("declare %s(%s);", pred.Name, strings.Join(declTypes, ", ")),
		)
		if pred.Kind == "fact" && pred.AcceptContext {
			lines = append(lines,
				"@context",
				fmt.Sprintf("declare %s(%s);", pred.Name, strings.Join(declTypes, ", ")),
			)
		}
	}
	if hasDecls {
		lines = append(lines, "")
	}

	for _, rule := range allRules {
		rendered, err := renderRuleVd(rule)
		if err != nil {
			return SynthesizedLevel1{}, &WorkerError{
				Code:    "INVALID_BUNDLE",
				Message: fmt.Sprintf("render rule %s: %v", rule.ID, err),
			}
		}
		lines = append(lines, rendered)
	}

	return SynthesizedLevel1{
		PolicyVd: strings.TrimRight(strings.Join(lines, "\n"), "\n") + "\n",
		DDL:      ddls,
		Tables:   tables,
	}, nil
}

func usesTimestamptz(bundle SemanticBundle) bool {
	if slices.Contains(bundle.Capabilities, "timestamptz") {
		return true
	}
	for _, g := range bundle.Declarations.Globals {
		if g.TypeName == "timestamptz" {
			return true
		}
	}
	for _, p := range bundle.Declarations.Predicates {
		if slices.Contains(p.ArgTypes, "timestamptz") {
			return true
		}
	}
	for _, f := range bundle.GroundFacts {
		for _, t := range f.Terms {
			if t.Kind == "timestamptz" {
				return true
			}
		}
	}
	for _, req := range bundle.Requests {
		for _, v := range req.RuntimeBindings {
			if v.Kind == "timestamptz" {
				return true
			}
		}
		for _, f := range req.ContextFacts {
			for _, t := range f.Terms {
				if t.Kind == "timestamptz" {
					return true
				}
			}
		}
	}
	return false
}

func vdTypeName(typeName string) string {
	if typeName == "bool" {
		return "boolean"
	}
	return typeName
}

func pgColumnType(typeName string) string {
	switch typeName {
	case "int":
		return "bigint"
	case "bool", "boolean":
		return "boolean"
	default:
		return "text"
	}
}

func quotePGIdent(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}

func renderVdString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, ch := range s {
		switch ch {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		default:
			b.WriteRune(ch)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func renderGroundValueVd(v GroundValue) (string, error) {
	switch v.Kind {
	case "bool":
		b, err := v.BoolValue()
		if err != nil {
			return "", err
		}
		if b {
			return "true", nil
		}
		return "false", nil
	case "int":
		s, err := v.StringValue()
		if err != nil {
			return "", err
		}
		return s, nil
	case "string":
		s, err := v.StringValue()
		if err != nil {
			return "", err
		}
		return renderVdString(s), nil
	case "identity":
		return v.EntityType + ":" + renderVdString(v.ID), nil
	default:
		return "", fmt.Errorf("unsupported ground value kind %q in Level 1", v.Kind)
	}
}

func renderRuleTermVd(term RuleTerm, allowWildcard bool) (string, error) {
	switch term.Kind {
	case "var":
		return term.Name, nil
	case "global":
		return "$" + term.Name, nil
	case "const":
		if term.Value == nil {
			return "", errors.New("const rule term has nil value")
		}
		return renderGroundValueVd(*term.Value)
	case "wildcard":
		if !allowWildcard {
			return "", errors.New("wildcard cannot appear outside predicate arguments")
		}
		if term.TypeName != "" {
			return "_:" + vdTypeName(term.TypeName), nil
		}
		return "_", nil
	default:
		return "", fmt.Errorf("unknown rule term kind %q", term.Kind)
	}
}

func renderAtomVd(predicate string, terms []RuleTerm) (string, error) {
	rendered := make([]string, len(terms))
	for i, term := range terms {
		s, err := renderRuleTermVd(term, true)
		if err != nil {
			return "", err
		}
		rendered[i] = s
	}
	return fmt.Sprintf("%s(%s)", predicate, strings.Join(rendered, ", ")), nil
}

func renderConditionVd(cond ConditionAst, parentKind string) (string, error) {
	switch cond.Kind {
	case "atom":
		return renderAtomVd(cond.Predicate, cond.Terms)
	case "not":
		a, err := renderAtomVd(cond.Predicate, cond.Terms)
		if err != nil {
			return "", err
		}
		return "not " + a, nil
	case "cmp":
		if cond.Left == nil || cond.Right == nil {
			return "", errors.New("comparison requires left and right terms")
		}
		op, ok := ruleCompOps[cond.Op]
		if !ok {
			return "", fmt.Errorf("unknown comparison op %q", cond.Op)
		}
		left, err := renderRuleTermVd(*cond.Left, false)
		if err != nil {
			return "", err
		}
		right, err := renderRuleTermVd(*cond.Right, false)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("%s %s %s", left, op, right), nil
	case "and":
		if len(cond.Items) == 0 {
			return "true = true", nil
		}
		parts := make([]string, len(cond.Items))
		for i, item := range cond.Items {
			s, err := renderConditionVd(item, "and")
			if err != nil {
				return "", err
			}
			parts[i] = s
		}
		return strings.Join(parts, " and "), nil
	case "or":
		if len(cond.Items) == 0 {
			return "true = false", nil
		}
		parts := make([]string, len(cond.Items))
		for i, item := range cond.Items {
			s, err := renderConditionVd(item, "or")
			if err != nil {
				return "", err
			}
			parts[i] = s
		}
		joined := strings.Join(parts, " or ")
		if parentKind == "and" && len(parts) > 1 {
			return "(" + joined + ")", nil
		}
		return joined, nil
	default:
		return "", fmt.Errorf("unknown condition kind %q", cond.Kind)
	}
}

func renderRuleVd(rule RuleAst) (string, error) {
	head, err := renderAtomVd(rule.Head.Predicate, rule.Head.Terms)
	if err != nil {
		return "", err
	}
	label := ""
	if ruleIDPattern.MatchString(rule.ID) {
		label = rule.ID + ": "
	}
	if rule.Body == nil {
		return label + head + ";", nil
	}
	body, err := renderConditionVd(*rule.Body, "")
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s%s if %s;", label, head, body), nil
}

func groundValueToSQLParam(v GroundValue) (any, error) {
	switch v.Kind {
	case "bool":
		return v.BoolValue()
	case "int":
		return v.Int64Value()
	case "string":
		return v.StringValue()
	case "identity":
		return v.ID, nil
	default:
		return nil, fmt.Errorf("unsupported SQL parameter kind %q", v.Kind)
	}
}

func toVerdictGroundTerm(v GroundValue) (verdict.GroundTerm, error) {
	switch v.Kind {
	case "bool":
		b, err := v.BoolValue()
		if err != nil {
			return verdict.GroundTerm{}, err
		}
		return verdict.Bool(b), nil
	case "int":
		n, err := v.Int64Value()
		if err != nil {
			return verdict.GroundTerm{}, err
		}
		return verdict.Int(n), nil
	case "string":
		s, err := v.StringValue()
		if err != nil {
			return verdict.GroundTerm{}, err
		}
		return verdict.String(s), nil
	case "identity":
		return verdict.Identity(v.EntityType, v.ID), nil
	default:
		return verdict.GroundTerm{}, fmt.Errorf("unsupported GroundValue kind %q", v.Kind)
	}
}

func fromVerdictGroundTerm(t verdict.GroundTerm) (GroundValue, error) {
	switch t.Kind() {
	case "boolean":
		return GroundValue{Kind: "bool", Value: t.BoolValue()}, nil
	case "integer":
		return GroundValue{Kind: "int", Value: strconv.FormatInt(t.IntValue(), 10)}, nil
	case "string":
		return GroundValue{Kind: "string", Value: t.StringValue()}, nil
	case "identity":
		return GroundValue{Kind: "identity", EntityType: t.IdentityType(), ID: t.IdentityID()}, nil
	default:
		return GroundValue{}, fmt.Errorf("unknown verdict GroundTerm kind %q", t.Kind())
	}
}

func toVerdictRuntimeBindings(raw map[string]GroundValue) (map[string]verdict.GroundTerm, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make(map[string]verdict.GroundTerm, len(raw))
	for name, val := range raw {
		term, err := toVerdictGroundTerm(val)
		if err != nil {
			return nil, fmt.Errorf("binding %s: %w", name, err)
		}
		out[name] = term
	}
	return out, nil
}

func toVerdictContextFacts(raw []GroundFact) ([]verdict.Fact, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make([]verdict.Fact, 0, len(raw))
	for _, fact := range raw {
		terms := make([]verdict.GroundTerm, len(fact.Terms))
		for i, term := range fact.Terms {
			gt, err := toVerdictGroundTerm(term)
			if err != nil {
				return nil, fmt.Errorf("context fact %s[%d]: %w", fact.Predicate, i, err)
			}
			terms[i] = gt
		}
		out = append(out, verdict.Fact{Name: fact.Predicate, Terms: terms})
	}
	return out, nil
}

// CompareGroundValues implements the canonical GroundValue ordering:
// bool < int < timestamptz < string (UTF-8 bytes) < identity (entityType, then id UTF-8 bytes).
func CompareGroundValues(a, b GroundValue) int {
	ra, rb := kindRank[a.Kind], kindRank[b.Kind]
	if ra != rb {
		if ra < rb {
			return -1
		}
		return 1
	}
	switch a.Kind {
	case "bool":
		ab, _ := a.BoolValue()
		bb, _ := b.BoolValue()
		switch {
		case !ab && bb:
			return -1
		case ab && !bb:
			return 1
		default:
			return 0
		}
	case "int":
		as, _ := a.StringValue()
		bs, _ := b.StringValue()
		return compareSignedDecimal(as, bs)
	case "timestamptz":
		return compareSignedDecimal(a.EpochMicros, b.EpochMicros)
	case "string":
		as, _ := a.StringValue()
		bs, _ := b.StringValue()
		return strings.Compare(as, bs)
	case "identity":
		if c := strings.Compare(a.EntityType, b.EntityType); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	default:
		return strings.Compare(a.Kind, b.Kind)
	}
}

func compareSignedDecimal(a, b string) int {
	ai, aErr := strconv.ParseInt(a, 10, 64)
	bi, bErr := strconv.ParseInt(b, 10, 64)
	if aErr == nil && bErr == nil {
		switch {
		case ai < bi:
			return -1
		case ai > bi:
			return 1
		default:
			return 0
		}
	}
	var ab, bb big.Int
	ab.SetString(a, 10)
	bb.SetString(b, 10)
	return ab.Cmp(&bb)
}

func CompareTuples(a, b []GroundValue) int {
	n := min(len(a), len(b))
	for i := range n {
		if c := CompareGroundValues(a[i], b[i]); c != 0 {
			return c
		}
	}
	switch {
	case len(a) < len(b):
		return -1
	case len(a) > len(b):
		return 1
	default:
		return 0
	}
}

func UniqueSortedValues(in []GroundValue) []GroundValue {
	if len(in) == 0 {
		return []GroundValue{}
	}
	out := slices.Clone(in)
	slices.SortFunc(out, CompareGroundValues)
	dedup := out[:0]
	for i, val := range out {
		if i == 0 || CompareGroundValues(val, out[i-1]) != 0 {
			dedup = append(dedup, val)
		}
	}
	return dedup
}

func UniqueSortedTuples(in [][]GroundValue) [][]GroundValue {
	if len(in) == 0 {
		return [][]GroundValue{}
	}
	out := slices.Clone(in)
	slices.SortFunc(out, CompareTuples)
	dedup := out[:0]
	for i, row := range out {
		if i == 0 || CompareTuples(row, out[i-1]) != 0 {
			dedup = append(dedup, row)
		}
	}
	return dedup
}
