package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestCompareGroundValuesCanonicalOrder(t *testing.T) {
	t.Parallel()

	ordered := []GroundValue{
		{Kind: "bool", Value: false},
		{Kind: "bool", Value: true},
		{Kind: "int", Value: "-9223372036854775808"},
		{Kind: "int", Value: "-10"},
		{Kind: "int", Value: "-2"},
		{Kind: "int", Value: "0"},
		{Kind: "int", Value: "2"},
		{Kind: "int", Value: "10"},
		{Kind: "int", Value: "9223372036854775807"},
		{Kind: "timestamptz", EpochMicros: "-1", ISO: "1969-12-31T23:59:59.999999Z"},
		{Kind: "timestamptz", EpochMicros: "0", ISO: "1970-01-01T00:00:00Z"},
		{Kind: "string", Value: ""},
		{Kind: "string", Value: "A"},
		{Kind: "string", Value: "a"},
		{Kind: "string", Value: "café"},
		{Kind: "string", Value: "\uE000"},
		{Kind: "string", Value: "\U00010000"},
		{Kind: "identity", EntityType: "Document", ID: "a"},
		{Kind: "identity", EntityType: "Document", ID: "b"},
		{Kind: "identity", EntityType: "User", ID: "a"},
	}

	shuffled := slices.Clone(ordered)
	slices.Reverse(shuffled)
	slices.SortFunc(shuffled, CompareGroundValues)

	if !reflect.DeepEqual(shuffled, ordered) {
		t.Fatalf("canonical order mismatch:\ngot:  %#v\nwant: %#v", shuffled, ordered)
	}
}

func TestSynthesizeLevel1AndCapabilityGating(t *testing.T) {
	t.Parallel()

	t.Run("rejects timestamptz capability", func(t *testing.T) {
		_, err := SynthesizeLevel1(SemanticBundle{
			Version:      1,
			Seed:         "ts-cap",
			Level:        "deductive",
			Capabilities: []string{"core-deductive", "timestamptz"},
		})
		if err == nil || err.Code != "UNSUPPORTED_CAPABILITY" {
			t.Fatalf("expected UNSUPPORTED_CAPABILITY, got %#v", err)
		}
	})

	t.Run("rejects non-deductive level", func(t *testing.T) {
		_, err := SynthesizeLevel1(SemanticBundle{
			Version:      1,
			Seed:         "l2",
			Level:        "physical-sql",
			Capabilities: []string{"core-deductive", "core-mapped-pg"},
		})
		if err == nil || err.Code != "UNSUPPORTED_LEVEL" {
			t.Fatalf("expected UNSUPPORTED_LEVEL, got %#v", err)
		}
	})

	t.Run("synthesizes tables context union nullary gate and globals", func(t *testing.T) {
		bundle := SemanticBundle{
			Version:      1,
			Seed:         "synth",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Globals: []GlobalDecl{
					{Name: "g_0", TypeName: "bool"},
					{Name: "g_1", TypeName: "int"},
				},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact", AcceptContext: true},
					{Name: "attr", ArgTypes: []string{"Document", "int"}, Kind: "fact"},
					{Name: "gate", ArgTypes: []string{}, Kind: "fact", AcceptContext: true},
				},
			},
			Rules: Rules{
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u0", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d0", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind: "and",
							Items: []ConditionAst{
								{Kind: "atom", Predicate: "direct", Terms: []RuleTerm{
									{Kind: "var", Name: "u0", TypeName: "User"},
									{Kind: "var", Name: "d0", TypeName: "Document"},
								}},
								{Kind: "atom", Predicate: "gate", Terms: nil},
							},
						},
					},
				},
			},
		}

		synth, err := SynthesizeLevel1(bundle)
		if err != nil {
			t.Fatalf("SynthesizeLevel1 unexpected error: %#v", err)
		}
		for _, want := range []string{
			`@database("postgres")`,
			`declare $g_0: boolean;`,
			`declare $g_1: int;`,
			`@table("t_direct", c0: "text", c1: "text")`,
			`declare direct(User, Document);`,
			`@context`,
			`@table("t_attr", c0: "text", c1: "bigint")`,
			`declare attr(Document, int);`,
			`@table("t_gate", present: "boolean")`,
			`declare gate();`,
		} {
			if !strings.Contains(synth.PolicyVd, want) {
				t.Errorf("policy missing %q:\n%s", want, synth.PolicyVd)
			}
		}
	})
}

func TestStdioWireAndSchemaCleanup(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	worker, err := NewWorker(ctx, dsn)
	if err != nil {
		t.Fatalf("NewWorker failed: %v", err)
	}
	schema := worker.Schema()
	if !strings.HasPrefix(schema, "fuzz_go_") {
		t.Fatalf("unexpected scratch schema name: %q", schema)
	}

	// Verify unsupported capability (timestamptz + mutual recursion), unsupported level, invalid JSON, and a valid seed over stdio.
	seeds, mutualSeed := generateOracleLevel1Seeds(t, "stdio-wire", 1)
	reqs := []string{
		mustJSON(t, WorkerRequest{ID: "valid-1", Bundle: seeds[0].Bundle}),
		mustJSON(t, WorkerRequest{ID: "ts-1", Bundle: SemanticBundle{Version: 1, Seed: "ts", Level: "deductive", Capabilities: []string{"core-deductive", "timestamptz"}}}),
		mustJSON(t, WorkerRequest{ID: "mut-1", Bundle: mutualSeed.Bundle}),
		mustJSON(t, WorkerRequest{ID: "l2-1", Bundle: SemanticBundle{Version: 1, Seed: "l2", Level: "physical-sql", Capabilities: []string{"core-mapped-pg"}}}),
		"{not-json",
	}

	var out bytes.Buffer
	in := strings.NewReader(strings.Join(reqs, "\n") + "\n")
	if err := ServeStdio(ctx, worker, in, &out); err != nil {
		t.Fatalf("ServeStdio failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 5 {
		t.Fatalf("expected 5 NDJSON response lines, got %d:\n%s", len(lines), out.String())
	}

	var r0, r1, r2, r3, r4 WorkerResponse
	for i, dst := range []*WorkerResponse{&r0, &r1, &r2, &r3, &r4} {
		if err := json.Unmarshal([]byte(lines[i]), dst); err != nil {
			t.Fatalf("unmarshal response %d: %v\nline=%s", i, err, lines[i])
		}
	}

	if !r0.OK || r0.ID != "valid-1" {
		t.Fatalf("expected valid-1 ok=true, got id=%q ok=%t err=%+v", r0.ID, r0.OK, r0.Error)
	}
	if diff := diffRequestResults("go-stdio", r0.Requests, "oracle", seeds[0].Expected); diff != "" {
		t.Fatalf("stdio seed mismatch: %s", diff)
	}
	if r1.OK || r1.ID != "ts-1" || r1.Error == nil || r1.Error.Code != "UNSUPPORTED_CAPABILITY" {
		t.Fatalf("expected ts-1 UNSUPPORTED_CAPABILITY, got %#v", r1)
	}
	if r2.OK || r2.ID != "mut-1" || r2.Error == nil || r2.Error.Code != "UNSUPPORTED_CAPABILITY" || !strings.Contains(r2.Error.Message, "mutually recursive") {
		t.Fatalf("expected mut-1 UNSUPPORTED_CAPABILITY (mutually recursive), got %#v", r2)
	}
	if r3.OK || r3.ID != "l2-1" || r3.Error == nil || r3.Error.Code != "UNSUPPORTED_LEVEL" {
		t.Fatalf("expected l2-1 UNSUPPORTED_LEVEL, got %#v", r3)
	}
	if r4.OK || r4.Error == nil || r4.Error.Code != "INVALID_JSON" {
		t.Fatalf("expected invalid JSON response INVALID_JSON, got %#v", r4)
	}

	if err := worker.Close(ctx); err != nil {
		t.Fatalf("worker.Close failed: %v", err)
	}

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("verify cleanup connect: %v", err)
	}
	defer conn.Close(ctx)
	var exists bool
	if err := conn.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)", schema).Scan(&exists); err != nil {
		t.Fatalf("verify cleanup query: %v", err)
	}
	if exists {
		t.Fatalf("scratch schema %q was not dropped on Close", schema)
	}
}

func TestAOTFilterOrderAndDuplicatePreservation(t *testing.T) {
	t.Run("single resource passes FilterIDs slice through verbatim", func(t *testing.T) {
		candidates := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "User", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
		}
		// Simulate an out-of-order / extra-duplicate FilterIDs return to confirm
		// mergeAOTFilterResults does NOT mask it by re-walking candidates.
		rawKept := []string{"a", "z", "z", "z"}
		got, err := mergeAOTFilterResults(candidates, []string{"Document"}, map[string][]string{"Document": rawKept})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
			{Kind: "identity", EntityType: "Document", ID: "z"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("single-resource pass-through mismatch:\ngot:  %#v\nwant: %#v", got, want)
		}
	})

	t.Run("multiple resources consume heads in order and reject unconsumed tail", func(t *testing.T) {
		candidates := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
			{Kind: "identity", EntityType: "Document", ID: "a"},
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f1"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
		}
		got, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"b", "b"},
				"Folder":   {"f2", "f2"},
			},
		)
		if err != nil {
			t.Fatalf("unexpected error on valid multi-resource kept slices: %v", err)
		}
		want := []GroundValue{
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
			{Kind: "identity", EntityType: "Document", ID: "b"},
			{Kind: "identity", EntityType: "Folder", ID: "f2"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("multi-resource merge mismatch:\ngot:  %#v\nwant: %#v", got, want)
		}

		// Reordered kept slice (["a", "b", "b"] is not a subsequence of ["b", "a", "b"])
		// must leave an unconsumed tail and fail explicitly.
		if _, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"a", "b", "b"},
				"Folder":   {"f2"},
			},
		); err == nil {
			t.Fatalf("expected error for reordered multi-resource FilterIDs slice, got nil")
		}

		// Extra duplicate in kept slice must also leave an unconsumed tail and fail explicitly.
		if _, err := mergeAOTFilterResults(
			candidates,
			[]string{"Document", "Folder"},
			map[string][]string{
				"Document": {"b", "b", "b"},
				"Folder":   {"f2"},
			},
		); err == nil {
			t.Fatalf("expected error for extra duplicate in multi-resource FilterIDs slice, got nil")
		}
	})

	t.Run("live postgres Dynamic and AOT filter order duplicates and deny sql.exists", func(t *testing.T) {
		ctx := context.Background()
		dsn := testPostgresURL()

		actor := GroundValue{Kind: "identity", EntityType: "User", ID: "alice"}
		docZ := GroundValue{Kind: "identity", EntityType: "Document", ID: "z"}
		docA := GroundValue{Kind: "identity", EntityType: "Document", ID: "a"}
		docDenied := GroundValue{Kind: "identity", EntityType: "Document", ID: "denied"}
		crossUser := GroundValue{Kind: "identity", EntityType: "User", ID: "a"}

		bundle := SemanticBundle{
			Version:      1,
			Seed:         "aot-filter-order-dup-deny",
			Level:        "deductive",
			Capabilities: []string{"core-deductive"},
			Declarations: Declarations{
				Entities: []string{"User", "Document"},
				Predicates: []PredicateDecl{
					{Name: "direct", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
					{Name: "revoked", ArgTypes: []string{"User", "Document"}, Kind: "fact"},
				},
			},
			Rules: Rules{
				Allows: []RuleAst{
					{
						ID: "ra_0",
						Head: RuleHead{
							Predicate: "allow",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "direct",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
				Denies: []RuleAst{
					{
						ID: "rd_0",
						Head: RuleHead{
							Predicate: "deny",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "const", Value: &GroundValue{Kind: "string", Value: "read"}},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
						Body: &ConditionAst{
							Kind:      "atom",
							Predicate: "revoked",
							Terms: []RuleTerm{
								{Kind: "var", Name: "u", TypeName: "User"},
								{Kind: "var", Name: "d", TypeName: "Document"},
							},
						},
					},
				},
			},
			GroundFacts: []GroundFact{
				{Predicate: "direct", Terms: []GroundValue{actor, docZ}},
				{Predicate: "direct", Terms: []GroundValue{actor, docA}},
				{Predicate: "direct", Terms: []GroundValue{actor, docDenied}},
				{Predicate: "revoked", Terms: []GroundValue{actor, docDenied}},
			},
			Requests: []BundleRequest{
				{
					ID: "req_0",
					Operations: []BundleOperation{
						{
							ID:         "filt_order_dups",
							Kind:       "filter",
							Actor:      &actor,
							Action:     "read",
							Candidates: []GroundValue{docZ, docDenied, crossUser, docA, docZ, docA},
						},
						{
							ID:              "sqle_set_deny",
							Kind:            "sql.exists",
							Correlated:      false,
							Actor:           &actor,
							Action:          "read",
							CandidateDomain: []GroundValue{docZ, docDenied, crossUser, docA, docZ},
						},
						{
							ID:              "sqle_corr_deny",
							Kind:            "sql.exists",
							Correlated:      true,
							Actor:           &actor,
							Action:          "read",
							CandidateDomain: []GroundValue{docZ, docDenied, crossUser, docA, docZ},
						},
					},
				},
			},
		}

		want := []RequestResult{
			{
				ID: "req_0",
				Operations: []OperationOutput{
					{ID: "filt_order_dups", Result: valuesResult([]GroundValue{docZ, docA, docZ, docA})},
					{ID: "sqle_set_deny", Result: valuesResult([]GroundValue{docA, docZ})},
					{ID: "sqle_corr_deny", Result: valuesResult([]GroundValue{docA, docZ})},
				},
			},
		}

		worker, err := NewWorker(ctx, dsn)
		if err != nil {
			t.Fatalf("NewWorker failed: %v", err)
		}
		defer worker.Close(ctx)

		dynGot, wErr := worker.EvaluateBundle(ctx, bundle)
		if wErr != nil {
			t.Fatalf("Dynamic pgx failed: %#v", wErr)
		}
		if diff := diffRequestResults("dynamic-pgx", dynGot, "expected", want); diff != "" {
			t.Fatalf("Dynamic pgx mismatch: %s", diff)
		}

		aotRuns, err := EvaluateAOTBatch(ctx, dsn, []WorkerRequest{{ID: "filter-reg", Bundle: bundle}}, []string{"specialized", "shared"})
		if err != nil {
			t.Fatalf("EvaluateAOTBatch failed: %v", err)
		}
		for _, run := range aotRuns {
			if len(run.Responses) != 1 || !run.Responses[0].OK {
				t.Fatalf("AOT mode %s failed: %#v", run.Mode, run.Responses)
			}
			if diff := diffRequestResults("aot-"+run.Mode, run.Responses[0].Requests, "expected", want); diff != "" {
				t.Fatalf("AOT %s mismatch: %s", run.Mode, diff)
			}
		}
	})
}

func TestLevel1ParityDynamicAndBatchedAOT(t *testing.T) {
	ctx := context.Background()
	dsn := testPostgresURL()

	const targetSeeds = 60
	seeds, mutualSeed := generateOracleLevel1Seeds(t, "go-l1-parity", targetSeeds)
	if len(seeds) < 50 {
		t.Fatalf("expected at least 50 generated Level 1 seeds, got %d", len(seeds))
	}

	// 1. Dynamic pgx parity across all 60 seeds on one persistent worker.
	worker, err := NewWorker(ctx, dsn)
	if err != nil {
		t.Fatalf("NewWorker failed: %v", err)
	}
	defer func() {
		if closeErr := worker.Close(ctx); closeErr != nil {
			t.Errorf("worker.Close failed: %v", closeErr)
		}
	}()

	dynamicResults := make([][]RequestResult, len(seeds))
	batchRequests := make([]WorkerRequest, len(seeds)+1)
	for i, s := range seeds {
		got, wErr := worker.EvaluateBundle(ctx, s.Bundle)
		if wErr != nil {
			t.Fatalf("Dynamic pgx failed on seed %s: [%s] %s", s.Bundle.Seed, wErr.Code, wErr.Message)
		}
		if diff := diffRequestResults("dynamic-pgx", got, "oracle", s.Expected); diff != "" {
			t.Fatalf("Dynamic pgx vs oracle mismatch on seed %s:\n%s", s.Bundle.Seed, diff)
		}
		dynamicResults[i] = got
		batchRequests[i] = WorkerRequest{ID: fmt.Sprintf("seed-%d", i), Bundle: s.Bundle}
	}
	// Include one mutually-recursive seed in the AOT batch to verify clean per-item UNSUPPORTED_CAPABILITY gating.
	batchRequests[len(seeds)] = WorkerRequest{ID: "mutual-unsupported", Bundle: mutualSeed.Bundle}

	// 2. Batched verdict-gen AOT parity across BOTH specialized and shared modes in one module build.
	aotRuns, err := EvaluateAOTBatch(ctx, dsn, batchRequests, []string{"specialized", "shared"})
	if err != nil {
		t.Fatalf("EvaluateAOTBatch failed: %v", err)
	}
	if len(aotRuns) != 2 {
		t.Fatalf("expected 2 AOT mode runs, got %d", len(aotRuns))
	}
	for _, run := range aotRuns {
		if len(run.Responses) != len(batchRequests) {
			t.Fatalf("AOT mode %s returned %d responses, want %d", run.Mode, len(run.Responses), len(batchRequests))
		}
		for i := range seeds {
			resp := run.Responses[i]
			if !resp.OK {
				t.Fatalf("AOT mode %s failed on seed %s: %#v", run.Mode, seeds[i].Bundle.Seed, resp.Error)
			}
			if diff := diffRequestResults("aot-"+run.Mode, resp.Requests, "oracle", seeds[i].Expected); diff != "" {
				t.Fatalf("AOT %s vs oracle mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
			if diff := diffRequestResults("aot-"+run.Mode, resp.Requests, "dynamic-pgx", dynamicResults[i]); diff != "" {
				t.Fatalf("AOT %s vs dynamic-pgx mismatch on seed %s:\n%s", run.Mode, seeds[i].Bundle.Seed, diff)
			}
		}
		mutResp := run.Responses[len(seeds)]
		if mutResp.OK || mutResp.Error == nil || mutResp.Error.Code != "UNSUPPORTED_CAPABILITY" {
			t.Fatalf("AOT mode %s expected UNSUPPORTED_CAPABILITY for mutual recursion, got %#v", run.Mode, mutResp)
		}
	}
}

type oracleSeedFixture struct {
	Bundle   SemanticBundle  `json:"bundle"`
	Expected []RequestResult `json:"expected"`
}

func generateOracleLevel1Seeds(t *testing.T, prefix string, count int) ([]oracleSeedFixture, oracleSeedFixture) {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	script := fmt.Sprintf(`
import { generateBundle } from "./harness/fuzzer/dist/index.js";
import { evaluateBundle } from "./packages/oracle/dist/index.js";

function hasMutualRecursion(bundle) {
  const referencesMutA = (condition) => {
    if (!condition) return false;
    if (condition.kind === "atom") return condition.predicate === "mut_a";
    if (condition.kind === "and" || condition.kind === "or") return condition.items.some(referencesMutA);
    return false;
  };
  return bundle.rules.helpers.some((r) => r.head.predicate === "mut_b" && referencesMutA(r.body));
}

const target = %d;
const prefix = %q;
const supported = [];
let mutual = null;
for (let i = 0; supported.length < target || mutual === null; i++) {
  const bundle = generateBundle({ seed: prefix + "-" + i, level: "deductive" });
  if (bundle.capabilities.includes("timestamptz")) continue;
  if (hasMutualRecursion(bundle)) {
    if (mutual === null) {
      mutual = { bundle, expected: evaluateBundle(bundle) };
    }
    continue;
  }
  if (supported.length < target) {
    supported.push({ bundle, expected: evaluateBundle(bundle) });
  }
}
process.stdout.write(JSON.stringify({ supported, mutual }));
`, count, prefix)

	cmd := exec.Command("node", "--input-type=module", "-e", script)
	cmd.Dir = repoRoot
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("generate oracle Level 1 seeds failed: %v\nstderr:\n%s", err, stderr.String())
	}
	var payload struct {
		Supported []oracleSeedFixture `json:"supported"`
		Mutual    oracleSeedFixture   `json:"mutual"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
		t.Fatalf("decode oracle fixtures: %v", err)
	}
	return payload.Supported, payload.Mutual
}

func diffRequestResults(leftLabel string, left []RequestResult, rightLabel string, right []RequestResult) string {
	if len(left) != len(right) {
		return fmt.Sprintf("%s returned %d requests vs %s returned %d", leftLabel, len(left), rightLabel, len(right))
	}
	for r := range left {
		lr, rr := left[r], right[r]
		if lr.ID != rr.ID || len(lr.Operations) != len(rr.Operations) {
			return fmt.Sprintf("request %d shape mismatch between %s (%s/%d) and %s (%s/%d)",
				r, leftLabel, lr.ID, len(lr.Operations), rightLabel, rr.ID, len(rr.Operations))
		}
		for o := range lr.Operations {
			lo, ro := lr.Operations[o], rr.Operations[o]
			if lo.ID != ro.ID {
				return fmt.Sprintf("request=%s op %d id mismatch: %s=%s vs %s=%s", lr.ID, o, leftLabel, lo.ID, rightLabel, ro.ID)
			}
			lj, _ := json.Marshal(lo.Result)
			rj, _ := json.Marshal(ro.Result)
			if string(lj) != string(rj) {
				return fmt.Sprintf("request=%s op=%s mismatch:\n  %s: %s\n  %s: %s", lr.ID, lo.ID, leftLabel, lj, rightLabel, rj)
			}
		}
	}
	return ""
}

func testPostgresURL() string {
	if url := os.Getenv("VERDICT_TEST_POSTGRES_URL"); url != "" {
		return url
	}
	return defaultPostgresURL()
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return string(b)
}
